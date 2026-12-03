/**
 * 消除 `SessionCorpus.load()` 在 **live 路径**上的全量深拷贝。
 *
 * ## 为什么
 *
 * 采样实测（一次性采样，stopCost 仅 102 ms，数据可信）：
 *   structuredClone 25.3 s / 100 s 窗口 —— 是第二大项 GC(9.5 s) 的 2.7 倍。
 *   最大调用者是 `snapshotSessionEvent`（`dsh-session`，3893 ms）。
 *
 * `load()` 的 live 路径：
 *
 *   live 路径   →  snapshotLive(session)
 *                  events: snapshotEvents().map(e => structuredClone(e))
 *
 * **原始事件本来就是不可变的**：
 *   - 落盘读取 `freezeStoredEvents()` 会 deepFreeze 每个事件，
 *     并把 eventState 标成 `shared-frozen`；
 *   - 实时追加 `createAppendEvent()` 也 deepFreeze 整个事件图；
 *   - `Session` 构造对 seed 同样 deepFreeze；
 *   - header 经 `validateSessionHeader()` 的 `deepFreeze(record)`。
 *
 * 所以对已经深冻结的值再 `structuredClone` 只是复制不可变数据。本模块只替换
 * live 路径：逐事件判断，冻结的共享引用，未冻结的才克隆（未冻结的是
 * `interruptedTurnClosers()` 补的合成 closer，通常只有 1~2 个）。
 *
 * ## 冷路径接管说明
 *
 * 配合 `load-flight`（单飞合并）与 `memo-budget`（字节预算 LRU），
 * 冷路径在命中缓存后可直接共享 `shared-frozen` 不可变事件，只克隆
 * 少量未冻结的合成 closer，任何异常均安全回退原实现。
 */

import { prototypeWith, isEventFrozen, isDeeplyFrozen, resolveDshSession } from './utils.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.fastload')

/**
 * 解析宿主 `@deepseek-ai/dsh-session` 的 `interruptedTurnClosers`。
 * @returns {Promise<((events: readonly object[]) => object[]) | undefined>} 函数或 undefined。
 */
async function resolveClosers() {
  const mod = await resolveDshSession()
  return typeof mod?.interruptedTurnClosers === 'function' ? mod.interruptedTurnClosers : undefined
}

/**
 * 安装共享式 `load()`。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installFastLoad({ sessionQuery, diag }) {
  // `SessionCorpus` 挂在 `_corpus` 上（普通字段，非 #private），可直接取得原型。
  const corpus = sessionQuery?._corpus
  const proto = prototypeWith(corpus, 'load')
  if (proto === undefined) {
    diag('FASTLOAD-SKIP SessionCorpus.load-not-found')
    return () => {}
  }

  const previous = proto[PATCHED]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.load
  // 冷路径重新接管（共享冻结事件），需要 closers 补齐未关闭的轮。

  // 成功安装必须留证：没有这一行，升级后「补丁静默失效」会看起来和正常一样。
  diag(`FASTLOAD-ARMED SessionCorpus.load (live+cold, share-frozen-events)`)

  /** 统计：live 命中次数与逐事件共享/克隆量。 */
  const stats = {
    liveHit: 0,
    coldHit: 0,
    sharedEvents: 0,
    clonedEvents: 0,
  }
  /**
   * 冷路径按原实现放行的次数。
   *
   * 这里不是「退回」而只是「不接管」——保留计数，
   * 便于确认冷路径确实没被本模块碰过。
   */
  let coldPassThrough = 0

  async function load(sessionId, signal) {
    signal?.throwIfAborted()
    const live = this._ctx?.sessions?.get(sessionId)

    if (live !== undefined) {
      const events = live.snapshotEvents()
      // 逐事件判定：冻结的共享，未冻结的克隆。
      // 不能要求全部冻结：live 会话也可能带 1~2 个未冻结的 closer，
      // 那会让整份 5 万事件退回 snapshotLive 的全量克隆（实测 shared=0）。
      let cloned = 0
      let shared = 0
      const mapped = events.map((event) => {
        if (isEventFrozen(event)) {
          shared += 1
          return event
        }
        cloned += 1
        return structuredClone(event)
      })
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      stats.liveHit += 1
      return {
        header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
        inheritedEventCount: live.inheritedEventCount,
        events: mapped,
      }
    }

    // ---- 冷路径：接管，但共享已冻结的事件 ----
    //
    // 上一版这里是「直接放行」，理由是：自己 `persistence.open()` 会和宿主并发
    // 重解码，而宿主 `coldLogMemo` 上限只有 2 条，并发窗口里两次 open 都 miss。
    //
    // 2026-12-01 情况变了：`load-flight` 已经把同一会话的并发解码合成一次，
    // 宿主的 memo（我们换成字节预算后）也会保留刚解好的结果，所以在这里
    // open/read 通常是**命中缓存**、不再付解码钱。而原实现接下来那句
    //
    //     loaded.events.map((event) => structuredClone(event))
    //
    // 是 5 万事件的会话 **一份 240 MB 的真副本**，而这些事件本来就被
    // `freezeStoredEvents()` deepFreeze 过——克隆一份不可变数据没有意义。
    //
    // 所以冷路径也接管：逐事件判定，冻结的共享引用，未冻结的（closers 补的
    // 合成事件，通常 1~2 个）才克隆。任何一步不符合预期就退回原实现。
    try {
      const persistence = this._persistence ?? this._ctx?.sessionPersistence
      if (persistence === undefined) throw new Error('persistence-unavailable')
      const options = signal === undefined ? undefined : { signal }
      const stat = await persistence.stat(sessionId, options)
      if (stat === undefined || stat.header?.id !== sessionId) throw new Error('stat-mismatch')
      const handle = await persistence.open(sessionId, 'read', options)
      let read
      try {
        read = await handle.read(0, undefined, options)
      } finally {
        try {
          await handle.close()
        } catch {
          // 关闭失败不影响已读到的内容。
        }
      }
      // 只有 shared-frozen 才共享；其它状态说明这份事件不是宿主的冻结产物。
      if (read?.eventState !== 'shared-frozen') throw new Error(`eventState=${String(read?.eventState)}`)
      if (!Array.isArray(read.events)) throw new Error('events-not-array')
      // 与宿主 `assertSessionHeadersCompatible` 同口径：同一逻辑源的两个 header 必须一致。
      const listed = stat.header
      const loaded = handle.header
      if (listed === undefined || loaded === undefined
        || listed.id !== loaded.id
        || listed.createdAt !== loaded.createdAt
        || listed.cwd !== loaded.cwd
        || listed.parentSession !== loaded.parentSession
        || listed.isSeeded !== loaded.isSeeded
        || (listed.delegationDepth ?? 0) !== (loaded.delegationDepth ?? 0)) {
        throw new Error('header-conflict')
      }
      const closers = await resolveClosers()
      const tail = typeof closers === 'function' ? closers(read.events) : []
      let shared = 0
      let cloned = 0
      const mapped = []
      for (const event of read.events) {
        if (isEventFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      for (const event of tail) {
        if (isEventFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      stats.coldHit += 1
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      return {
        header: structuredClone(loaded),
        inheritedEventCount: handle.inheritedEventCount,
        events: mapped,
      }
    } catch (error) {
      coldPassThrough += 1
      diag(`FASTLOAD-COLD-fallback ${sessionId} ${String(error)}`)
      return original.call(this, sessionId, signal)
    }
  }

  Object.defineProperty(proto, 'load', {
    value: load,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** 还原。 */
  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁：只有当前实现仍是自己装的那个时才还原。
    if (proto.load !== load) return
    Object.defineProperty(proto, 'load', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  proto[PATCHED] = restore
  // 命中统计随插件输出，便于确认改动真的走了快路径。
  const timer = setInterval(() => {
    if (stats.liveHit === 0 && stats.coldHit === 0 && coldPassThrough === 0) return
    diag(
      `FASTLOAD live=${stats.liveHit} cold=${stats.coldHit}`
      + ` coldPassThrough=${coldPassThrough}`
      + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`,
    )
    stats.liveHit = 0
    stats.coldHit = 0
    coldPassThrough = 0
    stats.sharedEvents = 0
    stats.clonedEvents = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    restore()
  }
}
