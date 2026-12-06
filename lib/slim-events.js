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

/**
 * `content` 里**可以清空正文**的块类型。
 *
 * 白名单式：只有这些块的 `text` 会被清掉，其余块（`image` / `tool-call` /
 * `tool-addition` / `tool-removal` / 任何未知类型）一律原样保留。
 *
 * ## 为什么必须按块白名单，不能整段替换（线上事故）
 *
 * 早先的做法是「保留 tool-addition/tool-removal，其余全部替换成占位文本」。
 * 结果 `image` 块被删掉，于是 `image/offload` 校验失败：
 *
 *     resume failed for session "session-6e78a916-…": SessionQueryError:
 *     stored session "…" is corrupt: invalid seed event at index 9625:
 *     image/offload: image index 0 does not exist (gateway/internal)
 *
 * ## `imageIndexes` 的真实语义（2026-12-07 用宿主源码核实，勿再误判）
 *
 * 它**不是** `content` 数组下标，而是「**第几张图片**」的序号 —— 只数 `image`
 * 块、按 `content` 深度优先出现顺序从 0 计。判定依据是宿主
 * `dsh-compaction-image-offload/lib/types/project-message.js` 的
 * `offloadMessageImages`：它对该消息内每个 `image` 块递增 `imageIndex`，
 * 只在 `imageIndex === indexes[selected]` 时把该块标记 `offloaded: true`。
 *
 * 因此下面这种消息（`content = [text, image]`）声明 `imageIndexes: [0]` 是
 * **完全正确**的：第 0 张图片就是 `content[1]`。
 *
 *     {"type":"text",  "text":"<path>…png</path>"}
 *     {"type":"image", "source":{…}}
 *
 * 只数 image 块，所以清掉 image 块会让序号越界，整个会话**无法 resume** ——
 * 这才是上面那条报错的成因。
 *
 * 曾经据此误以为「声明 [0] 但图片在 content[1]」是宿主 bug，把 79 处
 * `[0]` 批量改成 `[1]`，反而把 3 个本来正常的会话改坏。判据必须用宿主真实的
 * `imageOffloadProjection.project()` 回放，不能用 content 下标去核对。
 *
 * 该会话实测的块构成：
 *
 * | 块类型 | 数量 | 总体积 | 占比 | 平均 |
 * |---|---|---|---|---|
 * | `text` | 16,479 | 14.39 MB | 41.4% | 916 B |
 * | `tool-call` | 10,562 | 12.95 MB | 37.3% | 1,286 B |
 * | `reasoning` | 3,552 | 7.26 MB | 20.9% | 2,144 B |
 * | `image` | 761 | 0.15 MB | 0.4% | 207 B |
 *
 * `image` 只占 0.4% —— 精简它省不了什么，却能毁掉整个会话。
 */
const TRIMMABLE_BLOCK_TYPES = new Set(['text', 'reasoning'])

/**
 * `text` / `reasoning` 块被清空时保留的空文本块。
 *
 * 必须是非空块：`deriveEventMessage`（surface.js:94）对 `content.length === 0`
 * 的 `system` / `developer` / `assistant` 返回 `null`，会让消息从 `derived`
 * 里整个消失（实测 1,502 → 776 条）。
 */
const EMPTY_TEXT_BLOCK = Object.freeze({ type: 'text', text: '' })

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

  // ---- 消息类：只清 trimmable 块的正文，其余块原样保留 ----
  //
  // ## 逐块处理，不整段替换（线上事故）
  //
  // 早先写的是「没有 tool 块就用占位替换整个 content」。这会连 `image`
  // 和 `tool-call` 一起丢掉：
  //   - 丢 `image` → `image/offload` 的 `imageIndexes` 越界 → 会话无法 resume
  //   - 丢 `tool-call` → 工具调用记录消失
  //
  // 现在只对 `TRIMMABLE_BLOCK_TYPES`（text / reasoning）清正文，其余块
  // （image / tool-call / tool-addition / tool-removal / 未知类型）原样带走。
  const message = event.type === 'user/message' ? data : data.message
  if (MESSAGE_TYPES.has(event.type) && message !== null && typeof message === 'object') {
    const originalContent = Array.isArray(message.content) ? message.content : []
    const content = []
    for (const block of originalContent) {
      if (block === null || typeof block !== 'object') { content.push(block); continue }
      if (!TRIMMABLE_BLOCK_TYPES.has(block.type)) {
        // image / tool-call / tool-addition / tool-removal / 未知类型：完整保留
        content.push(block)
        continue
      }
      // text / reasoning：只留类型，正文清空
      const trimmed = { ...block }
      if (typeof trimmed.text === 'string') trimmed.text = ''
      content.push(trimmed)
    }
    // ## 空 content 的两处相反约束
    //
    // ① `deriveEventMessage`（surface.js:94）对 `content.length === 0` 的
    //    `system` / `developer` / `assistant` 返回 `null`，消息会从 `derived`
    //    里消失（实测 1,502 → 776 条）。
    // ② 但**原本就空**的消息必须保持空 —— 宿主用 `length === 0` 表达「空节点
    //    只占 surface 位置，不进历史」。塞占位会多出消息（实测 → 1,516 条）。
    //
    // 所以：原本非空但被清光了 → 留一个空文本块；原本就空 → 保持空。
    const slimContent = content.length > 0
      ? content
      : originalContent.length > 0
        ? [{ ...EMPTY_TEXT_BLOCK }]
        : []
    const slimMessage = { ...message, content: slimContent }
    if (event.type === 'user/message') Object.assign(keep, slimMessage)
    else keep.message = slimMessage
  }

  // ---- 流数据：必须是数组，内容可空 ----
  //
  // `assistant/message` / `assistant/attempt` 的 `stream` 只用于取首个 token
  // 时间（`firstTokenTime`）；`assertAssistantSettlementShape:214` 只要求它是数组。
  if (Array.isArray(data.stream)) keep.stream = []

  // ---- 黑名单：长字符串字段 ----
  //
  // ## 必须 `delete`，不能赋 `undefined`（线上事故）
  //
  // 早先写的是 `keep[field] = undefined`。键还在、值是 `undefined`，
  // 于是 `data.content` 存在但为 `undefined`，而 consumer 写的是：
  //
  //     function isPendingResult(content) {
  //       const text = content.find((block) => block.type === "text")
  //
  // `content` 传进来是 `undefined` → `Cannot read properties of undefined
  // (reading 'find')`，整份会话 projection 失败、历史加载报错。
  //
  // `delete` 后 `data.content` 是 `undefined`（属性不存在），与「字段本来
  // 就没这个属性」等价 —— 而 consumer 用可选链/存在性判断时就不会踩。
  // 实测 `dsh-user-questions:124`、`dsh-sdk-jsonrpc-server:522` 都是这个模式。
  const slimFields = SLIM_STRING_FIELDS[event.type]
  if (slimFields !== undefined) {
    for (const field of slimFields) {
      delete keep[field]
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

export { MESSAGE_TYPES, TRIMMABLE_BLOCK_TYPES, EMPTY_TEXT_BLOCK, SLIM_STRING_FIELDS }
