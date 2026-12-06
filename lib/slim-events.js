/**
 * 会话事件瘦身：只砍**明确可以砍的大字段**，其余一律原样保留。
 *
 * ## 血泪教训：为什么从「白名单」改成「黑名单」
 *
 * ### 第一版（白名单，已废弃）—— 线上直接崩掉发消息
 *
 * 第一版按「折需要什么字段」列白名单：
 *
 *     const KEEP_DATA_KEYS = ['headerSeq', 'turn', 'step', 'reason', ...]
 *
 * 脱机验证全过（fold / derived / toolHistory / append 都对），但线上重启后
 * 一发消息就报 `messages is not iterable`。
 *
 * 根因：宿主的 `hasPromptRequest`（api-session-controller:965）这样取消息——
 *
 *     const messages = event.type === "agent/inbox/spliced" ? event.data.inserted : [event.data]
 *     for (const message of messages) { ... }
 *
 * `agent/inbox/spliced` 的 `data.inserted` 是消息数组，被白名单整个丢掉，
 * 于是 `messages` 为 `undefined`，`for...of` 抛 `is not iterable`。
 *
 * 实测这条会话有 **48 种**事件类型，白名单只覆盖了十几种。白名单方式
 * 在「宿主随时可能新增事件类型」的前提下**必然漏**，而漏掉的后果是运行时崩溃，
 * 不是降级。
 *
 * ### 现在的做法：黑名单
 *
 * **默认保留 `data` 的全部字段**，只砍「体积大且明确只用于展示/回放」的部分：
 *
 * | 砍掉 | 依据 | 实测占比 |
 * |---|---|---|
 * | `message.content` 的正文块 | `assertToolResultRewrite:403` 比较前把 content 置 `null`；正文走回盘 | 主体 |
 * | `assistant/message.stream` / `assistant/attempt.stream` | 只用于取首个 token 时间；构造校验只要求是数组 | 5,698 处 |
 * | `tool/ptc-dispatch.content` | 工具内容，展示时回盘 | 少量 |
 * | `web/deepseek-search-llm-request.body` | 搜索请求体，仅在追踪时用 | 少量 |
 * | 未引用的 `request/header.tools` | 只有被 `developer/message.headerSeq` 引用的才需要 | 见下 |
 *
 * **其余全部原样保留**，包括 `agent/inbox/spliced.inserted`、`todos`、
 * `shadowedSeqs`、`files`、`targets` 等所有数组字段。
 *
 * ## 必须保留的硬约束（逐条实测过，不能动）
 *
 * | 字段 | 依据 |
 * |---|---|
 * | `type` / `seq` / `time` | `applySurfaceEvent` 定位 |
 * | `surfaceOp` / `sourceEventSeqs` | `validateSurfaceMetadata` |
 * | `message.id` / `role` / `source` / `content`（数组） | `assertMessageEventShape:257-274` |
 * | `content` 里的 `tool-addition` / `tool-removal` 块 | `validateSessionEventData:260` 要求与 `headerSeq` 共存 |
 * | `data.headerSeq` | 同上 |
 * | `data.header.config`（含 provider/model） | `assertCurrentLlmShape:179` |
 * | `data.header.tools`（**每一条**都要） | `ToolHistoryProjection.apply:711` 给每条 header 建 Map，并用最新一条填 `active` |
 * | `data.turn` / `step` / **`stream`（必须是数组）** | `assertAssistantSettlementShape:214` |
 * | `source.kind` / `source.callId` / `message.toolCallId` | `assertMessageEventShape:267-297` |
 * | **`agent/inbox/spliced.inserted`（必须是数组）** | `hasPromptRequest:965` 直接 `for...of` |
 *
 * ## 空 content 的语义（两处冲突，必须都满足）
 *
 * ① `deriveEventMessage`（surface.js:94）对 `content.length === 0` 的
 *    `system` / `developer` / `assistant` 返回 `null`。把有内容的消息清成空
 *    数组会让它从 `derived` 里消失（实测 1,502 条掉到 776 条）。
 * ② 但**原本就空**的消息必须保持空 —— 宿主用 `length === 0` 表达「空节点只占
 *    surface 位置，不进历史」。塞占位会让 `derived` 多出消息（实测涨到 1,516 条）。
 *
 * 所以：原本非空 → 留占位块；原本就空 → 保持空。
 */

/** 消息类事件类型（与宿主 `isMessageEventType` 一致）。 */
const MESSAGE_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

/** `content` 里必须保留的块类型（校验需要）。 */
const KEEP_BLOCK_TYPES = new Set(['tool-addition', 'tool-removal'])

/**
 * 正文被清空时用的占位内容块。
 *
 * 必须非空：`deriveEventMessage`（surface.js:94）对空 `content` 返回 `null`，
 * 会让 `system` / `developer` / `assistant` 三类消息整个从 `derived` 里消失。
 */
const PLACEHOLDER_CONTENT = Object.freeze([
  Object.freeze({ type: 'text', text: '' }),
])

/**
 * 需要精简的 `data` 字段（黑名单）。
 *
 * 只有这些会被替换成轻量值，**其余字段一律原样保留**。
 */
const SLIM_STRING_FIELDS = {
  // 工具派发的内容（展示时回盘）
  'tool/ptc-dispatch': ['content'],
  // 搜索请求体（只在追踪面板用）
  'web/deepseek-search-llm-request': ['body'],
}

/**
 * 从事件集合里收集「被引用的 header seq」。
 *
 * 供统计用。**注意**：即使没被引用，`header.tools` 也必须保留 ——
 * `ToolHistoryProjection` 需要每一条。
 *
 * @param {readonly object[]} events - 完整事件集合。
 * @returns {Set<number>} 被引用的 header seq。
 */
export function collectReferencedHeaders(events) {
  const referenced = new Set()
  for (const event of events) {
    if (event?.type !== 'developer/message') continue
    const headerSeq = event.data?.headerSeq
    if (typeof headerSeq === 'number') referenced.add(headerSeq)
  }
  return referenced
}

/**
 * 一条事件的 JSON 字节数。
 *
 * @param {object} event - 会话事件。
 * @returns {number} 字节数。
 */
export function eventBytes(event) {
  try {
    return JSON.stringify(event).length
  } catch {
    return 0
  }
}

/**
 * 瘦身一条事件。
 *
 * @param {object} event - 原始会话事件。
 * @returns {object} 瘦身后的事件（新对象，不修改输入）。
 */
export function slimEvent(event) {
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs

  const data = event.data
  if (data === null || typeof data !== 'object') {
    out.data = data
    return out
  }

  // ---- 默认：整份 data 浅拷贝（所有字段原样保留）----
  const keep = { ...data }

  // ---- 消息类：精简 content ----
  const message = event.type === 'user/message' ? data : data.message
  if (MESSAGE_TYPES.has(event.type) && message !== null && typeof message === 'object') {
    const originalContent = Array.isArray(message.content) ? message.content : []
    const toolBlocks = originalContent.filter((block) => block !== null && typeof block === 'object'
      && KEEP_BLOCK_TYPES.has(block.type))
    // 两处约束见文件头注释
    const content = toolBlocks.length > 0
      ? toolBlocks
      : originalContent.length > 0
        ? PLACEHOLDER_CONTENT.map((block) => ({ ...block }))
        : []
    const slimMessage = { ...message, content }
    if (event.type === 'user/message') Object.assign(keep, slimMessage)
    else keep.message = slimMessage
  }

  // ---- 流数据：必须是数组，内容可空 ----
  //
  // `assistant/message` / `assistant/attempt` 的 `stream` 只用于取首个 token
  // 时间（`firstTokenTime`）；`assertAssistantSettlementShape:214` 只要求它是数组。
  if (Array.isArray(data.stream)) keep.stream = []

  // ---- 黑名单：长字符串字段 ----
  const slimFields = SLIM_STRING_FIELDS[event.type]
  if (slimFields !== undefined) {
    for (const field of slimFields) {
      if (keep[field] !== undefined) keep[field] = undefined
    }
  }

  out.data = keep
  return out
}

/**
 * 瘦身一个完整的事件集合。
 *
 * @param {readonly object[]} events - 原始事件（按 seq 升序）。
 * @returns {{ events: object[], savedBytes: number, referenced: Set<number> }} 结果。
 */
export function slimEvents(events) {
  const referenced = collectReferencedHeaders(events)
  const out = new Array(events.length)
  let before = 0
  let after = 0
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    out[i] = slimEvent(event)
    before += eventBytes(event)
    after += eventBytes(out[i])
  }
  return { events: out, savedBytes: before - after, referenced }
}

export { MESSAGE_TYPES, KEEP_BLOCK_TYPES, SLIM_STRING_FIELDS }
