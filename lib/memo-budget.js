/**
 * 解码结果缓存扩容：把宿主的「固定 2 条」换成「字节预算 + LRU」。
 *
 * 动机（实测数据，2026-11-20）：
 *   宿主 `dsh-session-persistence-jsonl` 用 `coldLogMemo` 缓存已解码的会话，
 *   容量写死为 `COLD_LOG_MEMO_MAX_ENTRIES = 2`。缓存命中时重复打开只要 7 ms，
 *   未命中要重新走「解压 + 逐行 JSON.parse + 格式解码 + 深冻结」：
 *
 *     A=61.4MB  B=57.8MB  C=43.5MB
 *     1st A = 4374ms    1st B = 3555ms    2nd A = 7ms(命中)
 *     1st C = 2687ms    3rd A = 7ms       2nd B = 3329ms(被挤出)
 *
 *   两个位置在实际使用中不够：用户在 3~4 个长会话之间来回切换时，
 *   每切回来一次就要重新解码 2~4 秒。这是「打开会话要等 2 秒」的直接来源。
 *
 * CPU profile（开 4 个最大会话，采样 19219 ms）说明这段开销花在哪里：
 *   consumeEventLine 7726ms(40.2%) / decodeFrame 2957ms(15.4%)
 *   GC 1464ms(7.6%) / freezeStoredEvent 1144ms(6.0%) / utf8Slice 1049ms(5.5%)
 *   —— 全都是命中缓存时被完全省掉的。
 *
 * 每条缓存的内存代价（实测 heapUsed 差值）：
 *   61.4 MB / 78557 事件 → +356.7 MB
 *   57.8 MB / 66203 事件 → +293.3 MB
 *   约 4.6 KB/事件。
 *
 * 安全边界：
 *   - 只替换 `memoizeStoredLog` 的淘汰策略，不改任何事件内容、不做额外校验；
 *   - 缓存值仍是宿主自己产出的冻结对象，驱逐只是丢弃引用，消费者手上
 *     已有的引用不受影响（最多损失一次命中，不会读到旧内容）；
 *   - 键仍是会话 id，值仍带 `revision`，宿主的 `readStoredLog` 命中前
 *     照旧比对文件身份，文件一变就不复用；
 *   - 堆压力兜底：插入后若 `heapUsed` 超过高水位，立刻回收到半预算，
 *     避免把 4192 MB 的堆上限吃光。
 */

import { callerOf } from './profile.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.memoBudget')

/** 默认预算：900 MB。约可容纳 4 个 40 MB 会话，或几十个中等会话。 */
const DEFAULT_BUDGET_BYTES = 900 * 1024 * 1024

/** 堆压力高水位：超过就立刻收缩，给宿主其余缓存留出余量。 */
const DEFAULT_HEAP_HIGH_WATER_BYTES = 2600 * 1024 * 1024

/**
 * 缓存最多驻留几条解码结果。
 *
 * 只按字节预算不够：`evictTo` 有「至少留 1 条」的守卫，而单条大会话就是
 * 100~300 MB，于是两条就能把 used 顶到 1755 MB（预算 500 MB 形同虚设）。
 * 按条数封顶才能给突发期（连续打开几个大会话）定上界。
 */
const MAX_ENTRIES = 3

/**
 * 空闲多久之后整批释放缓存。
 *
 * 实测「老数据赖在内存里」的根源是：条目只在超预算时被挤出，没有「不用了就放」
 * 的语义。日志里两条大会话常驻 1755 MB 达数小时。
 *
 * 取 30 秒的依据是突发窗口的实测长度：同一个 `ea31eafb`（36,040 事件）在
 * 11 秒内被三路请求各解一次（1854 + 6136 + 6136 ms）。30 秒足以覆盖这种
 * 短时重复，过后立刻释放。
 */
const IDLE_SWEEP_MS = 30000

/** 每个事件驻留堆的实测估值（字节）。 */
const PER_EVENT_BYTES = 4600

/**
 * 在原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 收集原型链上每一层的「自有方法名」，用于诊断定位失败。
 * @param {object} target - 服务实例。
 * @returns {string[]} 每层一行描述。
 */
function describeChain(target) {
  const out = []
  let depth = 0
  for (let proto = Object.getPrototypeOf(target); proto !== null && depth < 8; proto = Object.getPrototypeOf(proto)) {
    const ctor = proto?.constructor?.name ?? '(anon)'
    const names = Object.getOwnPropertyNames(proto)
      .filter(name => typeof Object.getOwnPropertyDescriptor(proto, name)?.value === 'function')
      .slice(0, 40)
    out.push(`${depth}:${ctor}[${names.join(',')}]`)
    depth += 1
  }
  return out
}

/**
 * 找到可以安全定义 `memoizeStoredLog` 的宿主对象。
 *
 * 热重载后实测出现过一次 `MEMOBUDGET-SKIP`，说明静态猜测原型链不够稳。
 * 这里按四档依次尝试，并且**以 `open` 所在的原型为主锚点**——`profile.js`
 * 用同一条 `prototypeWith(persistence, 'open')` 稳定命中，说明这个锚点是可靠的：
 *
 *   1. `open` 所在原型自己拥有 `memoizeStoredLog`（正常情况）
 *   2. 从 `open` 所在原型继续向上找 `memoizeStoredLog`
 *   3. 全链搜索 `memoizeStoredLog`
 *   4. 实例自身属性（宿主可能用箭头函数字段）
 *
 * @param {object} persistence - `ctx.sessionPersistence`。
 * @returns {{ host: object, how: string } | undefined} 可定义方法的对象与命中方式。
 */
function resolveHost(persistence) {
  if (persistence === null || persistence === undefined) return undefined

  const own = (obj, name) => typeof Object.getOwnPropertyDescriptor(obj, name)?.value === 'function'

  const openProto = prototypeWith(persistence, 'open')
  if (openProto !== undefined) {
    if (own(openProto, 'memoizeStoredLog')) return { host: openProto, how: 'open-proto' }
    for (let proto = Object.getPrototypeOf(openProto); proto !== null; proto = Object.getPrototypeOf(proto)) {
      if (own(proto, 'memoizeStoredLog')) return { host: proto, how: 'open-proto-up' }
    }
  }

  const anywhere = prototypeWith(persistence, 'memoizeStoredLog')
  if (anywhere !== undefined) return { host: anywhere, how: 'chain' }

  if (own(persistence, 'memoizeStoredLog')) return { host: persistence, how: 'own' }

  return undefined
}

/**
 * 估算一条缓存条目的驻留堆。
 * @param {object} stored - 宿主的已解码对象。
 * @returns {number} 估算字节数。
 */
function estimateBytes(stored) {
  const events = stored?.events
  const count = Array.isArray(events) ? events.length : 0
  return count * PER_EVENT_BYTES
}

/**
 * 安装解码缓存扩容。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.budgetBytes - 缓存字节预算。
 * @param {number | undefined} options.heapHighWaterBytes - 堆压力高水位。
 * @returns {{ stop: Function, stats: Function }} 卸载与统计接口。
 */
export function installMemoBudget({
  persistence,
  diag,
  budgetBytes,
  heapHighWaterBytes,
}) {
  const resolved = resolveHost(persistence)
  if (resolved === undefined) {
    // 定位失败时把整条原型链打出来，下次不用再猜。
    const chain = persistence === null || persistence === undefined
      ? 'none'
      : describeChain(persistence).join(' | ')
    diag(`MEMOBUDGET-SKIP memoizeStoredLog-not-found chain=${chain}`)
    return { stop() {}, stats() { return {} } }
  }
  const proto = resolved.host
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.memoizeStoredLog
  const budget = typeof budgetBytes === 'number' && budgetBytes > 0
    ? budgetBytes
    : DEFAULT_BUDGET_BYTES
  const highWater = typeof heapHighWaterBytes === 'number' && heapHighWaterBytes > 0
    ? heapHighWaterBytes
    : DEFAULT_HEAP_HIGH_WATER_BYTES

  /** id → 估算字节，与宿主 Map 同步维护。 */
  const sizes = new Map()
  let usedBytes = 0
  let evicted = 0
  let stored = 0
  let misses = 0
  let idleSweeps = 0
  let pressureSweeps = 0
  /** 最近一次写入或读取访问时间；0 表示当前没有缓存条目。 */
  let lastWriteAt = 0

  /** 轻量包装 coldLogMemo.get，把空闲过期升级为按最后访问时间滑动过期。 */
  const wrappedMemo = persistence?.coldLogMemo instanceof Map
    && !Object.prototype.hasOwnProperty.call(persistence.coldLogMemo, 'get')
    ? persistence.coldLogMemo
    : undefined
  if (wrappedMemo !== undefined) {
    const baseGet = Map.prototype.get
    Object.defineProperty(wrappedMemo, 'get', {
      value(key) {
        const hit = baseGet.call(this, key)
        if (hit !== undefined) lastWriteAt = Date.now()
        return hit
      },
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }

  /**
   * 接管宿主里**已经存在**的 memo 条目。
   *
   * 热重载不会清空宿主的 `coldLogMemo`，但新装的实例账本是空的：那些条目的
   * 字节数没人记，`usedBytes` 就恒为偏小，预算永远管不到它们——实测重载后
   * 宿主里还留着约 1.3 GB 上一次实例的解码结果，而且不会再被淘汰。
   *
   * 所以安装时先盘点一次，再立刻按当前预算收缩。
   *
   * @param {object} owner - 持有 `coldLogMemo` 的宿主对象。
   */
  function adoptExisting(owner) {
    try {
      const memo = owner?.coldLogMemo
      if (!(memo instanceof Map) || memo.size === 0) return
      let adopted = 0
      for (const [id, value] of memo) {
        const size = estimateBytes(value)
        sizes.set(id, size)
        usedBytes += size
        adopted += 1
      }
      const before = usedBytes
      const evictedBefore = evicted
      currentId = undefined
      evictTo(memo, budget)
      diag(
        `MEMOBUDGET-ADOPT entries=${adopted} used=${(before / 1048576).toFixed(0)}MB`
        + ` evicted=${evicted - evictedBefore} after=${(usedBytes / 1048576).toFixed(0)}MB`,
      )
    } catch {
      // 盘点失败时按空账本运行，不影响正确性。
    }
  }

  /**
   * 从队首按 LRU 淘汰，直到满足目标预算。
   * @param {Map} memo - 宿主的 coldLogMemo。
   * @param {number} target - 目标预算（字节）。
   */
  function evictTo(memo, target) {
    while (usedBytes > target && memo.size > 1) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      // 跳过刚插入的那一条（它在队尾，正常情况下不会被选到）。
      if (oldest === currentId) break
      const size = sizes.get(oldest) ?? 0
      memo.delete(oldest)
      sizes.delete(oldest)
      usedBytes -= size
      evicted += 1
    }
  }

  /**
   * 按「条数上限」把队首淘汰到不超过 `maxEntries` 条。
   *
   * 与 {@link evictTo} 的区别：这里不看字节，只看条数，且**允许淘汰到 0 条**。
   * 用于给突发期封顶——连续打开几个大会话时，最多只驻留 {@link MAX_ENTRIES} 份。
   *
   * @param {Map} memo - 宿主的 coldLogMemo。
   */
  function evictToCount(memo) {
    while (memo.size > MAX_ENTRIES) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      const size = sizes.get(oldest) ?? 0
      memo.delete(oldest)
      sizes.delete(oldest)
      usedBytes -= size
      evicted += 1
    }
  }

  let currentId

  /**
   * 替换宿主的 memoizeStoredLog：同样的 Map 语义，换成「字节预算 + 条数上限 + 空闲过期」。
   *
   * ## 为什么是这三条一起
   *
   * 2026-12-02 两次 OOM 与后续实测把三种单一策略都证伪了：
   *
   *   - **只按字节预算**：`evictTo` 有「至少留 1 条」的守卫，两条 300MB 级大会话
   *     就把 `used` 顶到 1755MB，预算 500MB 形同虚设。
   *   - **按事件数硬拒**（上一版）：超过 2 万事件不入缓存。结果是同一个
   *     `ea31eafb`（36,040 事件）在 11 秒内被三路请求各解一次
   *     （1854 + 6136 + 6136 ms，每次 +100~140MB 堆），
   *     峰值反而比缓存时更高（3042MB vs 2616MB），还额外触发 8 次强 GC。
   *     ——缓存本来就是用来吸收这种短时重复的，硬拒等于自断。
   *
   * 所以改成：**照常缓存**（吸收突发重复），但用「条数上限」给突发封顶，
   * 用「空闲过期」保证不再使用时自动释放。ids 按最近使用排序由宿主维护：
   * 命中时它会 `coldLogMemo.delete(id); set(id, value)`，队尾即最近使用。
   *
   * @param {string} id - 会话 id。
   * @param {object} value - 宿主的已解码对象。
   */
  function memoizeStoredLog(id, value) {
    const memo = this.coldLogMemo
    if (!(memo instanceof Map)) {
      // 宿主内部结构变了：退回原实现，宁可少缓存也不要写坏。
      return original.call(this, id, value)
    }
    const size = estimateBytes(value)
    const eventCount = Array.isArray(value?.events) ? value.events.length : 0

    const previous = sizes.get(id)
    if (previous !== undefined) usedBytes -= previous
    memo.delete(id)
    memo.set(id, value)
    sizes.set(id, size)
    usedBytes += size
    stored += 1
    // 观测：memoizeStoredLog 只在「宿主解完一份日志」时被调用，
    // 所以每一次写入就等价于一次 memo 未命中。用它来判断那条 3.4 s 的
    // PROFILE-READ 到底是命中了 memo、还是又把整份日志解了一遍。
    misses += 1
    if (size >= 1048576) {
      diag(
        `MEMO-MISS ${id} size=${(size / 1048576).toFixed(1)}MB events=${eventCount}`
        + ` misses=${misses} entries=${memo.size} used=${(usedBytes / 1048576).toFixed(0)}MB`
        + ` by=${callerOf()}`,
      )
    }
    currentId = id
    lastWriteAt = Date.now()

    // 先按条数封顶（突发期用），再按字节预算收缩。
    evictToCount(memo)
    evictTo(memo, budget)

    // 堆压力兜底：插入后立刻看一眼真实堆占用。
    try {
      const heapUsed = process.memoryUsage().heapUsed
      if (heapUsed > highWater && usedBytes > 0) {
        pressureSweeps += 1
        const before = usedBytes
        evictTo(memo, Math.floor(budget / 2))
        diag(
          `MEMOBUDGET-PRESSURE heap=${(heapUsed / 1048576).toFixed(0)}MB`
          + ` used=${(before / 1048576).toFixed(0)}MB`
          + ` after=${(usedBytes / 1048576).toFixed(0)}MB`,
        )
      }
    } catch {
      // memoryUsage 不可用（极少见）时不做兜底，不影响正确性。
    }
  }

  /**
   * 空闲过期：连续 {@link IDLE_SWEEP_MS} 毫秒没有被写入/命中，就整批释放。
   *
   * 判据用的是「距上次写入的时间」而不是逐条时间戳。原因是宿主命中时会自己
   * `delete + set` 把条目移到队尾，**不经过 `memoizeStoredLog`**，逐条时间戳
   * 无法反映真实命中时刻；而「最近有没有人在写」这个信号是可靠的：
   * 只要有人在开/切会话，`memoizeStoredLog` 就会被调用。
   *
   * 这正好对应最初要解决的问题——老数据赖在内存里不走：以前只有超预算才淘汰，
   * 实测能赖几小时；现在只要空闲半分钟就全部放掉。
   */
  function sweepIdle() {
    try {
      if (lastWriteAt === 0) return
      const idle = Date.now() - lastWriteAt
      if (idle < IDLE_SWEEP_MS) return
      // 宿主当前实例的 coldLogMemo（persistence 是本函数外层参数）。
      const memo = persistence?.coldLogMemo
      if (!(memo instanceof Map) || memo.size === 0) {
        lastWriteAt = 0
        return
      }
      const before = usedBytes
      const entriesBefore = memo.size
      for (const [id, row] of sizes) {
        if (memo.get(id) !== undefined) memo.delete(id)
        sizes.delete(id)
        usedBytes -= row
      }
      memo.clear()
      sizes.clear()
      usedBytes = 0
      lastWriteAt = 0
      idleSweeps += 1
      diag(
        `MEMOBUDGET-IDLE-SWEEP idle=${Math.round(idle / 1000)}s`
        + ` entries=${entriesBefore} used=${(before / 1048576).toFixed(0)}MB after=0MB`,
      )
    } catch {
      // 清理想失败不影响正确性，下一轮再试。
    }
  }

  Object.defineProperty(proto, 'memoizeStoredLog', {
    value: memoizeStoredLog,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  diag(
    `MEMOBUDGET-ARMED budget=${(budget / 1048576).toFixed(0)}MB`
    + ` highWater=${(highWater / 1048576).toFixed(0)}MB`
    + ` maxEntries=${MAX_ENTRIES} idleSweep=${IDLE_SWEEP_MS / 1000}s`
    + ` perEvent=${PER_EVENT_BYTES}B`
    + ` hostCap=2 via=${resolved.how}`,
  )
  // 接管上一次实例（或宿主自己）留在 coldLogMemo 里的条目，并立刻收缩到预算内。
  adoptExisting(persistence)

  // 空闲过期：5 秒扫一次，只有距上次写入超过 30 秒才真的释放。
  // `unref` 掉，避免这个定时器拖住进程退出。
  const timer = setInterval(sweepIdle, 5000)
  if (typeof timer.unref === 'function') timer.unref()

  function stop() {
    clearInterval(timer)
    if (wrappedMemo !== undefined) {
      delete wrappedMemo.get
    }
    if (proto.memoizeStoredLog !== memoizeStoredLog) return
    Object.defineProperty(proto, 'memoizeStoredLog', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
    sizes.clear()
    usedBytes = 0
    lastWriteAt = 0
  }

  proto[PATCHED] = stop

  function evictAll() {
    const memo = persistence?.coldLogMemo
    const before = usedBytes
    const entries = sizes.size
    if (memo instanceof Map) {
      for (const id of sizes.keys()) memo.delete(id)
      memo.clear()
    }
    sizes.clear()
    usedBytes = 0
    lastWriteAt = 0
    if (entries > 0) {
      pressureSweeps += 1
      diag(`MEMOBUDGET-EVICT-ALL entries=${entries} freed=${(before / 1048576).toFixed(0)}MB`)
    }
  }

  return {
    stop,
    evictAll,
    /** 读取统计，供诊断输出。 */
    stats() {
      return {
        stored,
        evicted,
        idleSweeps,
        pressureSweeps,
        usedBytes,
        entries: sizes.size,
        budget,
        highWater,
      }
    },
  }
}

/** 供外部读取的默认值。 */
export const MEMO_BUDGET_DEFAULTS = {
  budgetBytes: DEFAULT_BUDGET_BYTES,
  heapHighWaterBytes: DEFAULT_HEAP_HIGH_WATER_BYTES,
  perEventBytes: PER_EVENT_BYTES,
}
