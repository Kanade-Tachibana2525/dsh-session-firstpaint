/**
 * 共用的按区间回盘正文补全辅助。
 *
 * `lib/slim-memo.js` 清空正文并登记在全局 `WeakSet` 后，所有展示、导出、Fork
 * 与写盘防线都通过同一个 `rangeReader` 按需从磁盘补回原始事件，避免各自复制
 * 一份 `lo/hi` 扫描、分块和 `bySeq` 映射逻辑。
 */

import { isSlimmedEvent } from './slim-events.js'
import { freezeStoredEvent } from './utils.js'

/** 单次 rangeRead 的默认最大 seq 跨度，避免稀疏缺失把中间无关帧一次全解。 */
const DEFAULT_REFILL_CHUNK = 2000

/**
 * 把列表里带瘦身标记的事件从磁盘按需补回真身。
 *
 * 没有任何瘦身事件时直接原样返回，零额外分配。
 *
 * @template T
 * @param {readonly T[]} items - 事件列表或包裹记录列表。
 * @param {string} sessionId - 用于定位磁盘日志的会话 id。
 * @param {(session: object, from: number, to: number) => object[] | undefined} rangeReader - 区间读取器。
 * @param {object} [options] - 补全选项。
 * @param {boolean} [options.freeze] - 是否深冻结补回的事件（默认 false）。
 * @param {number} [options.chunk] - 单次区间读取最大跨度（默认 2000）。
 * @param {(item: T) => object | undefined} [options.extract] - 从元素取出事件对象。
 * @param {(item: T, hit: object) => T} [options.replace] - 用真身替换元素。
 * @returns {{ items: readonly T[], refilled: number, complete: boolean }} 补全结果。
 */
export function refillEventsFromDisk(items, sessionId, rangeReader, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { items, refilled: 0, complete: true }
  }
  const extract = options.extract ?? ((item) => item)
  const replace = options.replace ?? ((_item, hit) => hit)
  const freeze = options.freeze === true
  const chunk = typeof options.chunk === 'number' && options.chunk > 0
    ? options.chunk
    : DEFAULT_REFILL_CHUNK

  const needed = []
  for (let index = 0; index < items.length; index += 1) {
    const event = extract(items[index])
    if (!isSlimmedEvent(event)) continue
    const seq = event.seq
    if (typeof seq !== 'number') continue
    needed.push({ index, seq })
  }
  if (needed.length === 0) {
    return { items, refilled: 0, complete: true }
  }
  if (rangeReader === undefined || typeof sessionId !== 'string' || sessionId === '') {
    return { items, refilled: 0, complete: false }
  }

  needed.sort((a, b) => a.seq - b.seq)
  const out = items.slice()
  let refilled = 0
  let complete = true

  let pos = 0
  while (pos < needed.length) {
    const lo = needed[pos].seq
    const maxHi = needed[needed.length - 1].seq + 1
    const hi = Math.min(maxHi, lo + chunk)
    let posEnd = pos + 1
    while (posEnd < needed.length && needed[posEnd].seq < hi) posEnd += 1

    let real
    try {
      real = rangeReader({ id: sessionId }, lo, hi)
    } catch {
      complete = false
      pos = posEnd
      continue
    }
    if (!Array.isArray(real) || real.length === 0) {
      complete = false
      pos = posEnd
      continue
    }

    const bySeq = new Map()
    for (const event of real) {
      if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
    }

    for (let cursor = pos; cursor < posEnd; cursor += 1) {
      const target = needed[cursor]
      const hit = bySeq.get(target.seq)
      if (hit === undefined || isSlimmedEvent(hit)) {
        complete = false
        continue
      }
      const nextEvent = freeze ? freezeStoredEvent(hit) : hit
      out[target.index] = replace(out[target.index], nextEvent)
      refilled += 1
    }
    pos = posEnd
  }

  return {
    items: refilled > 0 ? out : items,
    refilled,
    complete,
  }
}
