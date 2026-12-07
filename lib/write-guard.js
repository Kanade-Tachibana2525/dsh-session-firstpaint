/**
 * 磁盘写入防护：**绝不允许把正文被清空的事件写进会话文件。**
 *
 * ## 为什么必须有这一层
 *
 * `lib/slim-memo.js` 会把 `coldLogMemo` 里的事件正文清空（换占位空文本）。
 * 而宿主的写盘路径（persistence-jsonl:2921 `persistBatch` 等）接收的是
 * **调用方传来的一批事件**，如果那批事件来自被瘦身的 `session.log`，
 * 空正文就会被写进 `session.v4.jsonl.zstd` —— **永久数据损坏**。
 *
 * 会话文件是用户不可再生的资产（实测铁律：分帧结构、seq 密集、不能整份重压）。
 * 一旦写坏，恢复极难。所以宁可在写盘前多花一次回盘，也不能冒这个风险。
 *
 * ## 实测的写盘路径（4 条）
 *
 * | 入口 | 用途 | 风险 |
 * |---|---|---|
 * | `persistBatch` | 常规 append / 首次 materialize | **高**（`appendUnstoredSuffix` 会传 `session.log` 切片） |
 * | `persistHeader` | 空会话落盘（`events` 恒为 `[]`） | 无 |
 * | `materialize` | 原子重写整份 | **高**（若是重写已有会话） |
 * | `truncateTornTail` | 截断撕裂尾帧 | 无（只截断） |
 *
 * 只防护前两类有风险的。
 *
 * ## 怎么防
 *
 * 写盘前逐条检查：如果发现「正文是占位空文本」的事件，先用 `RangeReader`
 * 从磁盘读回该 seq 的真实事件替换。读不到就把该事件从批次里剔除并告警
 * （宁可少写一条，不可写坏一条）。
 *
 * ## 成本
 *
 * 只在「批次里真的有占位事件」时才回盘。正常发消息的批次是 1–2 条新事件，
 * 不含占位，所以零成本。只有 `appendUnstoredSuffix` 那种「批量补写历史」
 * 才会触发，而那种情形本来就不该发生（`storedCount` 应等于已有条数）。
 */

import { createRangeReader } from './range-reader.js'
import { isSlimmedEvent } from './slim-events.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.writeGuard')

/** 正文可能被清空的事件类型。 */
const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

/**
 * 判断一个事件的正文是否被瘦身清空过。
 *
 * ## 只认 Symbol 标记（第三次修正）
 *
 * 前两版都是靠内容猜，都漏：
 *   1. `content.length === 1 && content[0].text === ''` —— 只认单块；
 *   2. 后来改成"所有块都是空 text/reasoning" —— 遇到混合块
 *      （`[reasoning, text(""), tool-call]`）里带 `tool-call` 就判为「有正文」，
 *      于是瘦身空正文可能被误写回磁盘，**不可逆损坏**。
 *
 * 而磁盘上本来就存在 1,908 条合法的「文本块全空」消息，靠内容判断还会
 * 反过来误伤（把宿主本来空的也当成要回盘）。
 *
 * 所以和 `surface-body.js` 用同一个判据：只认 `slimEvent` 打的标记。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否缺正文。
 */
function isPlaceholderBody(event) {
  if (event === null || typeof event !== 'object') return false
  if (!MESSAGE_EVENT_TYPES.has(event.type)) return false
  return isSlimmedEvent(event)
}

/**
 * 在原型链上找「自己拥有」指定方法的原型。
 *
 * @param {object} target - 实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 原型。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 安装写盘防护。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {string | undefined} [options.sessionsRoot] - 会话根目录。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installWriteGuard({ persistence, sessionsRoot, diag }) {
  const proto = prototypeWith(persistence, 'persistBatch')
  if (proto === undefined) {
    diag('WRITEGUARD-SKIP persistBatch-not-found')
    return () => {}
  }

  const existing = proto[PATCHED]
  if (existing !== undefined) return () => {}

  const rangeReader = createRangeReader({ sessionsRoot, diag })
  const originalPersistBatch = proto.persistBatch
  const originalMaterialize = proto.materialize
  const stats = { batches: 0, guarded: 0, repaired: 0, dropped: 0, failed: 0 }

  /**
   * 把一批事件里的占位正文换成真实事件。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 待写入的事件。
   * @returns {object[]} 修复后的事件数组（可能原样）。
   */
  function repairBatch(sessionId, events) {
    if (!Array.isArray(events) || events.length === 0) return events
    let dirty = false
    for (const event of events) {
      if (isPlaceholderBody(event)) { dirty = true; break }
    }
    if (!dirty) return events

    stats.guarded += 1
    // 算需要修的 seq 范围
    let lo = Number.POSITIVE_INFINITY
    let hi = -1
    for (const event of events) {
      if (!isPlaceholderBody(event)) continue
      const seq = event.seq
      if (typeof seq !== 'number') continue
      if (seq < lo) lo = seq
      if (seq > hi) hi = seq
    }
    if (hi < 0) return events

    let real
    try {
      real = rangeReader({ id: sessionId }, lo, hi + 1)
    } catch (error) {
      stats.failed += 1
      diag(`WRITEGUARD-READ-FAIL id=${String(sessionId).slice(0, 16)} [${lo},${hi + 1}) ${String(error)}`)
      return dropPlaceholders(sessionId, events)
    }
    if (!Array.isArray(real) || real.length === 0) {
      stats.failed += 1
      return dropPlaceholders(sessionId, events)
    }
    const bySeq = new Map()
    for (const event of real) {
      if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
    }
    let repaired = 0
    const out = []
    for (const event of events) {
      if (!isPlaceholderBody(event)) { out.push(event); continue }
      const hit = bySeq.get(event.seq)
      if (hit === undefined || isPlaceholderBody(hit)) {
        // 读回来还是空 → 宁可少写一条也不写坏
        stats.dropped += 1
        diag(`WRITEGUARD-DROP id=${String(sessionId).slice(0, 16)} seq=${event.seq} ${event.type}`)
        continue
      }
      out.push(hit)
      repaired += 1
    }
    stats.repaired += repaired
    if (repaired > 0) {
      diag(`WRITEGUARD-REPAIRED id=${String(sessionId).slice(0, 16)} repaired=${repaired} range=[${lo},${hi + 1})`)
    }
    return out
  }

  /**
   * 读不到真实事件时：剔除占位条目，保住其余。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 批次。
   * @returns {object[]} 剔除后的事件。
   */
  function dropPlaceholders(sessionId, events) {
    const out = []
    for (const event of events) {
      if (isPlaceholderBody(event)) {
        stats.dropped += 1
        diag(`WRITEGUARD-DROP id=${String(sessionId).slice(0, 16)} seq=${event.seq} ${event.type} (no-read)`)
        continue
      }
      out.push(event)
    }
    return out
  }

  /**
   * 包装 `persistBatch`。
   *
   * @param {object} header - 会话 header。
   * @param {readonly object[]} events - 待写入批次。
   * @param {boolean} isMaterialized - 是否已有 artifact。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @returns {Promise<void>} 写入结果。
   */
  async function persistBatch(header, events, isMaterialized, inheritedEventCount) {
    stats.batches += 1
    const id = header?.id
    if (typeof id !== 'string') return originalPersistBatch.call(this, header, events, isMaterialized, inheritedEventCount)
    const fixed = repairBatch(id, events)
    return originalPersistBatch.call(this, header, fixed, isMaterialized, inheritedEventCount)
  }

  /**
   * 包装 `materialize`（原子重写整份）。
   *
   * @param {object} meta - 会话元信息。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @param {readonly object[]} events - 全部事件。
   * @returns {Promise<void>} 写入结果。
   */
  async function materialize(meta, inheritedEventCount, events) {
    const id = meta?.id
    if (typeof id !== 'string') return originalMaterialize.call(this, meta, inheritedEventCount, events)
    const fixed = repairBatch(id, events)
    return originalMaterialize.call(this, meta, inheritedEventCount, fixed)
  }

  Object.defineProperty(proto, 'persistBatch', {
    value: persistBatch,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  if (typeof originalMaterialize === 'function') {
    Object.defineProperty(proto, 'materialize', {
      value: materialize,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }

  const timer = setInterval(() => {
    if (stats.batches === 0 && stats.guarded === 0) return
    if (stats.guarded > 0 || stats.failed > 0) {
      diag(
        `WRITEGUARD batches=${stats.batches} guarded=${stats.guarded}`
        + ` repaired=${stats.repaired} dropped=${stats.dropped} failed=${stats.failed}`,
      )
    }
    stats.batches = 0
    stats.guarded = 0
    stats.repaired = 0
    stats.dropped = 0
    stats.failed = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  diag('WRITEGUARD-ARMED persistBatch/materialize（拒绝把空正文写盘）')

  return () => {
    clearInterval(timer)
    if (proto.persistBatch === persistBatch) {
      Object.defineProperty(proto, 'persistBatch', {
        value: originalPersistBatch,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    if (proto.materialize === materialize) {
      Object.defineProperty(proto, 'materialize', {
        value: originalMaterialize,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    delete proto[PATCHED]
    diag('WRITEGUARD stopped')
  }
}

export { isPlaceholderBody }
