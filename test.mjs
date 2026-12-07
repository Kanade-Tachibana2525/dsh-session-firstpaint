/**
 * 离线自测：用假的 ctx / SessionController / 会话日志，验证 follow 包装的三条路径。
 *
 * 不进宿主、不碰真实会话。运行：node test.mjs
 */

import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constants, zstdCompressSync } from 'node:zlib'

import { apply, lastColdOpen } from './index.js'
import { installCatalogFastPath } from './lib/catalog-fast.js'
import { installFastLoad } from './lib/fast-load.js'
import { installFrameSplit } from './lib/frame-split.js'
import { installHeapGuard } from './lib/heap-guard.js'
import { installHistoryCap } from './lib/history-cap.js'
import { installListArtifactsCache } from './lib/list-artifacts-cache.js'
import { activeLoads, beginLoad, endLoad, takeDrainStats } from './lib/load-activity.js'
import { installMemoBudget } from './lib/memo-budget.js'
import { installQueryProbe } from './lib/profile.js'
import { installQueryFastPath } from './lib/query-fast.js'
import { createRangeReader } from './lib/range-reader.js'
import { isSlimmedEvent, slimEvent, slimEvents } from './lib/slim-events.js'
import { installSlimMemo } from './lib/slim-memo.js'
import { installSurfaceBody, seedLooksSlim, SURFACE_LOADED } from './lib/surface-body-patch.js'
import { SurfaceBodyLoader } from './lib/surface-body.js'
import { readTailEventsFromFile } from './lib/tail-read.js'
import { installWriteGuard, isPlaceholderBody } from './lib/write-guard.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? '  √' : '  ×'} ${label}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实得 ${JSON.stringify(actual)}`}`)
}

/** 把一批事件编码成一个带 checksum 的 zstd 帧（与宿主 compressZstdFrame 等价）。 */
function frame(lines) {
  const text = lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
}

/** 造一份 header + 若干事件帧的会话日志。 */
function writeLog(dir, header, eventFrames) {
  const path = join(dir, 'session.v4.jsonl.zstd')
  const parts = [frame([JSON.stringify(header)])]
  for (const lines of eventFrames) parts.push(frame(lines))
  writeFileSync(path, Buffer.concat(parts))
  return path
}

/** 造事件：多轮对话，每轮 turn/start → user/assistant 交替 → turn/end。 */
function makeEvents(count) {
  const events = []
  let seq = 0
  let turn = 0
  let made = 0
  while (made < count) {
    turn += 1
    events.push({ type: 'turn/start', seq: seq++, time: 1, data: { turn } })
    // 每轮 10 条消息，模拟真实会话「一轮含多次消息」的形态。
    for (let index = 0; index < 10 && made < count; index += 1) {
      events.push({
        type: index % 2 === 0 ? 'user/message' : 'assistant/message',
        seq: seq++,
        time: 2 + made,
        data: { turn, step: 1, message: { id: `m-${made}`, role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `#${made}` }] } },
      })
      made += 1
    }
    events.push({ type: 'turn/end', seq: seq++, time: 999, data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

/** 建一个可用的假上下文：follow 只吐 opening + 一个追加帧，便于观察转交行为。 */
function makeHarness({ cold, tailPath, header, originalFrames, config }) {
  class FakeController {
    async *follow(request, signal) {
      for (const value of originalFrames) {
        if (signal?.aborted === true) return
        yield value
      }
    }
  }
  const proto = FakeController.prototype
  // 插件现在注册两个 effect（follow 补丁 + 分段计时），必须都收集，
  // 否则后一个会覆盖前一个，测试结束时 follow 补丁不会被还原。
  const cleaners = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    sessions: {
      get: (id) => (cold ? undefined : { id }),
    },
    sessionPersistence: {
      stat: async () => (tailPath === undefined ? undefined : { header, location: { kind: 'jsonl', path: tailPath } }),
    },
    // 插件现在也注入 sessionQuery（用于 shared load 补丁）；
    // 这里给一个没有 _corpus 的空对象，fast-load 会自行跳过。
    sessionQuery: {},
    effect: (fn) => {
      cleaners.push(fn())
    },
    get sessionController() {
      return controller
    },
  }
  const controller = new FakeController()
  apply(ctx, config)
  return { ctx, proto, controller, restore: () => { for (const clean of cleaners) clean?.() } }
}

const dir = mkdtempSync(join(tmpdir(), 'firstpaint-'))
try {
  const header = { version: 4, id: 'session-test', createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }
  const events = makeEvents(300)
  // 每 20 个事件一帧，模拟真实分帧。
  const frames = []
  for (let index = 0; index < events.length; index += 20) frames.push(events.slice(index, index + 20))
  const path = writeLog(dir, header, frames)

  console.log('用例 1：冷会话命中尾部读')
  {
    const opening = { type: 'snapshot', cursor: 500, records: [], hasMore: true, assistantStream: { revision: 0 } }
    const appended = { type: 'event', event: { type: 'assistant/message', seq: 501, time: 1, data: {} } }
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening, appended] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('首帧是尾部快照', out[0]?.type, 'snapshot')
    check('快照里有事件记录', out[0]?.records.length > 0, true)
    check('cursor 等于末条 seq', out[0]?.cursor, events.at(-1).seq)
    check('hasMore 为真', out[0]?.hasMore, true)
    check('快照不带 projections 字段', Object.hasOwn(out[0] ?? {}, 'projections'), false)
    check('assistantStream 存在', out[0]?.assistantStream, { revision: 0 })
    check('原实现的 opening 被丢弃', out.filter(item => item.type === 'snapshot').length, 1)
    check('增量帧被转发', out.length, 2)
    check('转发的是 appended', out[1], appended)
    h.restore()
  }

  console.log('用例 2：已 attach 的会话走原实现')
  {
    const opening = { type: 'snapshot', cursor: 7, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: false, tailPath: path, header, originalFrames: [opening] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('原样透传', out, [opening])
    h.restore()
  }

  console.log('用例 3：无持久化产物时退回原实现')
  {
    const opening = { type: 'snapshot', cursor: 3, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: undefined, header, originalFrames: [opening] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('退回后仍是原 opening', out, [opening])
    h.restore()
  }

  console.log('用例 4：还原后 prototype 恢复')
  {
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [] })
    const patched = h.proto.follow.name
    h.restore()
    check('还原后 follow 名字回到原样', h.proto.follow.name, 'follow')
    check('打补丁期间函数已被替换', typeof patched, 'string')
  }

  console.log('用例 5：子代理地址不拦截')
  {
    const opening = { type: 'snapshot', cursor: 9, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening] })
    const out = []
    const address = { kind: 'subagent', parentSessionId: 'p', childSessionId: 'c', mode: 'unknown' }
    for await (const item of h.controller.follow({ address }, new AbortController().signal)) out.push(item)
    check('子代理走原实现', out, [opening])
    h.restore()
  }

  console.log('用例 6：config 从 apply 传入而不是读 ctx.config（曾因读 ctx.config 全部 MISS）')
  {
    // 这个 case 用带 stream / header.tools 的真实结构，同时验证裁剪。
    const richFrames = [[
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'request/header', seq: 1, time: 2, data: { header: { config: { model: 'x' }, tools: [{ name: 'a', schema: 'y'.repeat(500) }] } } },
      { type: 'assistant/message', seq: 2, time: 3, data: { turn: 1, step: 1, message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: 'z'.repeat(500) } }] } },
      { type: 'tool/call', seq: 3, time: 4, data: { turn: 1, step: 1, callId: 'c1', name: 'n', arguments: { big: 'q'.repeat(400) } } },
      { type: 'tool/result', seq: 4, time: 5, data: { turn: 1, step: 1, message: { id: 'r', role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'r'.repeat(400) }] }, meta: {} } },
      { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
    ]]
    const richPath = writeLog(dir, header, richFrames)
    const opening = { type: 'snapshot', cursor: 5, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: richPath, header, originalFrames: [opening], config: { maxMessages: 7 } })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) out.push(item)
    check('传了 config 仍能命中（不再 MISS）', out[0]?.type, 'snapshot')
    const events = out[0].records.map(record => record.event)
    const am = events.find(event => event.type === 'assistant/message')
    const rh = events.find(event => event.type === 'request/header')
    const tr = events.find(event => event.type === 'tool/result')
    const tc = events.find(event => event.type === 'tool/call')
    check('assistant.stream 清空', am.data.stream, [])
    check('assistant.message 保留', am.data.message.content.length, 1)
    check('header.tools 删除', Object.hasOwn(rh.data.header, 'tools'), false)
    check('header.config 保留', rh.data.header.config, { model: 'x' })
    check('tool/result 正文保留', tr.data.message.content[0].text.length, 400)
    check('tool/call 参数保留', tc.data.arguments.big.length, 400)
    check('seq 仍连续', events.every((event, index) => index === 0 || event.seq === events[index - 1].seq + 1), true)
    h.restore()
  }

  console.log('用例 7：冷开记录最近一次会话，热会话不覆盖')
  {
    const opening = { type: 'snapshot', cursor: 5, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const cold = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening] })
    for await (const _ of cold.controller.follow({ address: { kind: 'session', sessionId: 'session-cold' } }, new AbortController().signal)) { /* 消费完 */ }
    const afterCold = lastColdOpen()
    check('记录的是冷会话 id', afterCold.sessionId, 'session-cold')
    check('记录了时间戳', afterCold.at > 0, true)
    cold.restore()

    const warm = makeHarness({ cold: false, tailPath: path, header, originalFrames: [opening] })
    for await (const _ of warm.controller.follow({ address: { kind: 'session', sessionId: 'session-warm' } }, new AbortController().signal)) { /* 消费完 */ }
    check('热会话不覆盖冷开记录', lastColdOpen().sessionId, 'session-cold')
    warm.restore()
  }

  console.log('用例 8：热会话窗口被收敛到上限（滑动窗口）')
  {
    // 原实现那边记录收到的 request，验证插件的收窄真的传下去了。
    const seen = []
    class RecordingController {
      async *follow(request) {
        seen.push({ maxMessages: request.maxMessages, minMessages: request.turnWindow?.minMessages, minTurns: request.turnWindow?.minTurns })
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: true, assistantStream: { revision: 0 } }
      }
    }
    const proto = RecordingController.prototype
    const controller = new RecordingController()
    const cleaners = []
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners.push(fn()) },
      get sessionController() { return controller },
    }
    apply(ctx, { maxMessages: 60 })

    // 客户端默认值：maxMessages 500 + turnWindow{minMessages:50,minTurns:2}
    const clientRequest = {
      address: { kind: 'session', sessionId: 'session-warm' },
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
      activate: true,
      assistantStream: true,
    }
    for await (const _ of controller.follow(clientRequest, new AbortController().signal)) { /* 消费完 */ }
    check('热开 maxMessages 收到 60', seen[0]?.maxMessages, 60)
    check('turnWindow 被去掉（它才是窗口膨胀主因）', seen[0]?.minTurns, undefined)
    check('turnWindow.minMessages 也去掉', seen[0]?.minMessages, undefined)
    check('原始请求对象未被修改', clientRequest.maxMessages, 500)
    check('原始请求的 turnWindow 未被修改', clientRequest.turnWindow.minTurns, 2)
    for (const c of cleaners) c?.()

    // 已经是小窗口时不重复包装
    const seen2 = []
    class SmallController {
      async *follow(request) {
        seen2.push(request.maxMessages)
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, assistantStream: { revision: 0 } }
      }
    }
    const c2 = new SmallController()
    const cleaners2 = []
    const ctx2 = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners2.push(fn()) },
      get sessionController() { return c2 },
    }
    apply(ctx2, { maxMessages: 60 })
    for await (const _ of c2.follow({ address: { kind: 'session', sessionId: 'w' }, maxMessages: 40 }, new AbortController().signal)) { /* 消费完 */ }
    check('已小于上限时不改动', seen2[0], 40)
    for (const c of cleaners2) c?.()

    // 未指定 maxMessages 时按客户端 500 处理
    const seen3 = []
    class DefaultController {
      async *follow(request) {
        seen3.push(request.maxMessages)
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, assistantStream: { revision: 0 } }
      }
    }
    const c3 = new DefaultController()
    const cleaners3 = []
    const ctx3 = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners3.push(fn()) },
      get sessionController() { return c3 },
    }
    apply(ctx3, { maxMessages: 60 })
    for await (const _ of c3.follow({ address: { kind: 'session', sessionId: 'w' } }, new AbortController().signal)) { /* 消费完 */ }
    check('未指定时按 500 收窄到 60', seen3[0], 60)
    for (const c of cleaners3) c?.()
  }

  console.log('用例 9：slim-events 标记不附着 Symbol 属性且跨二次瘦身保留')
  {
    const userOrig = {
      type: 'user/message',
      seq: 0,
      time: 1,
      data: { id: 'u1', role: 'user', content: [{ type: 'image', source: { kind: 'file' } }, { type: 'text', text: '真实文本' }] },
    }
    const ptcOrig = {
      type: 'tool/ptc-dispatch',
      seq: 1,
      time: 2,
      data: { name: 'run', content: [{ type: 'text', text: '输出' }] },
    }
    const slimUser = slimEvent(userOrig)
    const slimPtc = slimEvent(ptcOrig)
    check('user 混合块被标为 slimmed', isSlimmedEvent(slimUser), true)
    check('ptc-dispatch 被标为 slimmed', isSlimmedEvent(slimPtc), true)
    check('Reflect.ownKeys 不含 Symbol 键（满足 lossless JSON）', Reflect.ownKeys(slimUser).every(k => typeof k === 'string'), true)
    const reslimUser = slimEvent(slimUser)
    check('二次瘦身仍保留 slimmed 标记', isSlimmedEvent(reslimUser), true)
  }

  console.log('用例 10：slim-memo 跳过已瘦身对象且不丢失标记')
  {
    const storedMap = new Map()
    class FakePersistence {
      constructor() { this.coldLogMemo = storedMap }
      memoizeStoredLog(id, stored) { storedMap.set(id, stored) }
    }
    const p = new FakePersistence()
    const sm = installSlimMemo({ persistence: p, diag: () => {} })
    const orig = {
      type: 'user/message',
      seq: 0,
      time: 1,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '正文' }] },
    }
    p.memoizeStoredLog('s1', { events: [orig] })
    const first = storedMap.get('s1')
    check('首次瘦身标记 slim=true', first.slim, true)
    check('首次事件进入 WeakSet', isSlimmedEvent(first.events[0]), true)

    p.memoizeStoredLog('s2', first)
    const second = storedMap.get('s2')
    check('已瘦身对象直接透传不二次拷贝', second === first, true)
    check('透传后标记仍在', isSlimmedEvent(second.events[0]), true)
    sm.stop()
  }

  console.log('用例 11：surface-body-patch 识别多块/混合块且失败不误标完成')
  {
    const multiOrig = {
      type: 'assistant/message',
      seq: 0,
      time: 1,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答' }, { type: 'tool-call', callId: 'c1', name: 't' }] },
        stream: [],
      },
    }
    const slimMulti = slimEvent(multiOrig)
    check('seedLooksSlim 识别多块混合瘦身事件', seedLooksSlim([slimMulti]), true)

    let loader1Calls = 0
    let loader2Calls = 0
    class FakeSessions {
      prepare(_id, options) {
        return { id: 's-miss', log: [...(options?.seed ?? [])], derived: [], derivedNodes: 0, derivedGeneration: 0, surface: { nodes: [0] } }
      }
    }
    const sessions = new FakeSessions()
    const stop1 = installSurfaceBody({ sessions, loader: { load: () => { loader1Calls += 1; return true }, snapshot: () => ({ nodes: 0, replaced: 0, ms: 0 }) }, diag: () => {} })
    const stop2 = installSurfaceBody({ sessions, loader: { load: () => { loader2Calls += 1; return true }, snapshot: () => ({ nodes: 0, replaced: 0, ms: 0 }) }, diag: () => {} })
    sessions.prepare('s-miss', { seed: [slimMulti] })
    check('重复安装后切换到新 holder.loader', [loader1Calls, loader2Calls], [0, 1])
    stop2()
    stop1()

    const failingLoader = new SurfaceBodyLoader({ sessionsRoot: dir, diag: () => {} })
    const failSession = { id: 'session-not-on-disk', log: [slimMulti], derived: [], derivedNodes: 0, derivedGeneration: 0, surface: { nodes: [0] } }
    check('回盘失败返回 false', failingLoader.load(failSession), false)
    check('回盘失败不打 SURFACE_LOADED 标记', failSession[SURFACE_LOADED], undefined)

    const retryRoot = join(dir, 'retry-sessions')
    const retryDir = join(retryRoot, 'ws1', 'session-retry')
    mkdirSync(retryDir, { recursive: true })
    const retryLoader1 = new SurfaceBodyLoader({ sessionsRoot: retryRoot, diag: () => {} })
    const retrySession = { id: 'session-retry', log: [slimMulti], derived: [], derivedNodes: 0, derivedGeneration: 0, surface: { nodes: [0] } }
    check('首次无文件时回盘失败且不锁死', retryLoader1.load(retrySession), false)
    check('首次失败后 SURFACE_LOADED 仍为 undefined', retrySession[SURFACE_LOADED], undefined)
    writeLog(retryDir, { version: 4, id: 'session-retry', createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [[multiOrig]])
    const retryLoader2 = new SurfaceBodyLoader({ sessionsRoot: retryRoot, diag: () => {} })
    check('文件落盘后同一 session 重试回盘成功', retryLoader2.load(retrySession), true)
    check('重试补回正文且标记 SURFACE_LOADED', [retrySession.log[0].data.message.content[1].text, retrySession[SURFACE_LOADED]], ['答', true])
  }

  console.log('用例 12：write-guard 拦截 tool/ptc-dispatch、HMR 替换不叠包且无法回盘时拒写报错')
  {
    const ptcOrig = { type: 'tool/ptc-dispatch', seq: 0, time: 1, data: { name: 'exec', content: [{ type: 'text', text: 'secret' }] } }
    const ptcSlim = slimEvent(ptcOrig)
    check('isPlaceholderBody 识别 tool/ptc-dispatch', isPlaceholderBody(ptcSlim), true)

    const wgRoot = join(dir, 'wg-sessions')
    const wgSid = 'session-wg-ok'
    const wgDir = join(wgRoot, 'ws1', wgSid)
    mkdirSync(wgDir, { recursive: true })
    writeLog(wgDir, { version: 4, id: wgSid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [[ptcOrig]])

    class FakeWriter {
      async persistBatch(_h, events) { return events }
    }
    const w = new FakeWriter()
    const origPersist = FakeWriter.prototype.persistBatch
    const g1 = installWriteGuard({ persistence: w, sessionsRoot: wgRoot, diag: () => {} })
    const g2 = installWriteGuard({ persistence: w, sessionsRoot: wgRoot, diag: () => {} })
    const repaired = await w.persistBatch({ id: wgSid }, [ptcSlim], true, 0)
    check('存在真实文件时回盘还原 ptc-dispatch 原文', repaired[0]?.data?.content?.[0]?.text, 'secret')

    let refusedErr = false
    try {
      await w.persistBatch({ id: 'session-nofile' }, [ptcSlim], true, 0)
    } catch {
      refusedErr = true
    }
    check('无真实文件时拒写报错（不制造 seq 断层）', refusedErr, true)
    g2()
    g1()
    check('卸载后还原 persistBatch（HMR 替换干净）', FakeWriter.prototype.persistBatch === origPersist, true)
  }

  console.log('用例 13：history-cap 翻页补正文不被 stripStreams 抹空，冷会话也补回')
  {
    const rootDir = join(dir, 'hist-sessions')
    const sid = 'session-hist-refill'
    const sDir = join(rootDir, 'ws1', sid)
    mkdirSync(sDir, { recursive: true })
    const origEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '问题正文' }] } },
      { type: 'assistant/message', seq: 2, time: 3, data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '回答正文' }] }, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: '答' } }] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    writeLog(sDir, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [origEvents])
    const slimRecs = origEvents.map(e => ({ type: 'event', event: slimEvent(e) }))

    class FakeHistory {
      constructor(sessions) { this.ctx = { sessions } }
      async events() { return { records: slimRecs, hasMore: false } }
    }
    const rr = createRangeReader({ sessionsRoot: rootDir, diag: () => {} })
    const histCold = new FakeHistory(new Map())
    const stopCap = installHistoryCap({
      sessionController: { historyController: histCold },
      trimStream: true,
      rangeReader: rr,
      diag: () => {},
    })
    const coldPage = await histCold.events({ address: { kind: 'session', sessionId: sid }, beforeSeq: 4 })
    check('冷会话翻页补回 user 正文', coldPage.records[1].event.data.content[0].text, '问题正文')
    check('补回 assistant 正文未被 stripStreams 抹空', coldPage.records[2].event.data.message.content[0].text, '回答正文')
    check('补回后的 assistant.stream 被正常裁剪', coldPage.records[2].event.data.stream, [])
    stopCap()
  }

  console.log('用例 14：follow 热未收窄与冷回退路径均补回 snapshot 正文')
  {
    const rootDir = join(dir, 'follow-sessions')
    const sid = 'session-follow-refill'
    const sDir = join(rootDir, 'ws1', sid)
    mkdirSync(sDir, { recursive: true })
    const origEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '热未收窄正文' }] } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    writeLog(sDir, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [origEvents])
    const slimSnap = {
      type: 'snapshot',
      cursor: 2,
      records: origEvents.map(e => ({ type: 'event', event: slimEvent(e) })),
      hasMore: false,
      assistantStream: { revision: 0 },
    }

    // (a) 热会话请求未触发收窄（maxMessages <= cap 且无 turnWindow）
    class WarmUnnarrowedController {
      async *follow() { yield slimSnap }
    }
    const cWarm = new WarmUnnarrowedController()
    const cleanersWarm = []
    apply({
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: sid }) },
      sessionPersistence: { root: rootDir, stat: async () => undefined },
      sessionQuery: {},
      effect: fn => cleanersWarm.push(fn()),
      get sessionController() { return cWarm },
    }, { maxMessages: 60 })
    const warmOut = []
    for await (const f of cWarm.follow({ address: { kind: 'session', sessionId: sid }, maxMessages: 30 }, new AbortController().signal)) {
      warmOut.push(f)
    }
    check('热未收窄 snapshot 正文已补回', warmOut[0].records[1].event.data.content[0].text, '热未收窄正文')
    for (const c of cleanersWarm) c?.()

    // (b) 冷会话尾部读失败回退原实现（stat 返回 undefined 触发回退）
    class ColdFallbackController {
      async *follow() { yield slimSnap }
    }
    const cCold = new ColdFallbackController()
    const cleanersCold = []
    apply({
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => undefined },
      sessionPersistence: { root: rootDir, stat: async () => undefined },
      sessionQuery: {},
      effect: fn => cleanersCold.push(fn()),
      get sessionController() { return cCold },
    }, { maxMessages: 60 })
    const coldOut = []
    for await (const f of cCold.follow({ address: { kind: 'session', sessionId: sid }, maxMessages: 30 }, new AbortController().signal)) {
      coldOut.push(f)
    }
    check('冷回退 snapshot 正文已补回', coldOut[0].records[1].event.data.content[0].text, '热未收窄正文')
    for (const c of cleanersCold) c?.()
  }

  console.log('用例 15：fast-load 在缺少 closers 时退回原实现，有 closers 时补齐闭合事件')
  {
    const frozenTurn = Object.freeze({ type: 'turn/start', seq: 0, time: 1, data: Object.freeze({ turn: 1 }) })
    const syntheticEnd = { type: 'turn/end', seq: 1, time: 2, data: { turn: 1 } }
    const headerObj = Object.freeze({ version: 4, id: 's-fast', createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 })
    const makePersistence = () => ({
      stat: async () => ({ header: headerObj }),
      open: async () => ({
        header: headerObj,
        inheritedEventCount: 0,
        read: async () => ({ eventState: 'shared-frozen', events: [frozenTurn] }),
        close: async () => {},
      }),
    })

    // (a) 显式声明「宿主里拿不到 closers」→ 退回 original，保住合成 closer
    let origCalls = 0
    class FallbackCorpus {
      constructor(p) { this._persistence = p; this._ctx = { sessions: new Map() } }
      async load() {
        origCalls += 1
        return { header: headerObj, inheritedEventCount: 0, events: [frozenTurn, syntheticEnd] }
      }
    }
    const pA = makePersistence()
    const cA = new FallbackCorpus(pA)
    const stopA = installFastLoad({ sessionQuery: { _corpus: cA }, persistence: pA, diag: () => {}, closers: null })
    const resFallback = await cA.load('s-fast')
    check('缺少 closers 时退回原实现（origCalls=1）', origCalls, 1)
    check('退回后保留合成 closer', resFallback.events.length, 2)
    stopA()

    // (b) 注入 closers → 走快路径，共享冻结事件并附带合成 closer
    let fastOrigCalls = 0
    class FastCorpus {
      constructor(p) { this._persistence = p; this._ctx = { sessions: new Map() } }
      async load() {
        fastOrigCalls += 1
        return { header: headerObj, inheritedEventCount: 0, events: [] }
      }
    }
    const pB = makePersistence()
    const cB = new FastCorpus(pB)
    const stopB = installFastLoad({
      sessionQuery: { _corpus: cB },
      persistence: pB,
      diag: () => {},
      closers: () => [syntheticEnd],
    })
    const resFast = await cB.load('s-fast')
    check('closers 就绪时命中冷路径（不再退回）', fastOrigCalls, 0)
    check('共享冻结事件且补回 synthetic closer', [resFast.events[0] === frozenTurn, resFast.events.length], [true, 2])
    stopB()
  }

  console.log('用例 16：query-fast 防止 readSession 叠包且 15 分钟过期后恢复缓存命中')
  {
    const listRoot = join(dir, 'query-list-root')
    mkdirSync(listRoot, { recursive: true })
    let listCalls = 0
    class FakePersistence {
      constructor() { this.root = listRoot }
      async list() {
        listCalls += 1
        return [{ header: { id: `s-${listCalls}` } }]
      }
    }
    class FakeQuery {
      async readSession() { return { session: {}, inheritedEventCount: 0, events: [] } }
      async listSessions() { return [] }
    }
    const qp = new FakePersistence()
    const qq = new FakeQuery()
    const origReadSession = FakeQuery.prototype.readSession

    const stop1 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    const afterFirstRead = FakeQuery.prototype.readSession
    const stop2 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    check('readSession 重装先摘旧补丁（不叠包）', FakeQuery.prototype.readSession !== afterFirstRead, true)

    const realNow = Date.now
    let nowMs = 1_000_000
    Date.now = () => nowMs
    try {
      await qp.list()
      await qp.list()
      check('首次命中缓存（只调 1 次原 list）', listCalls, 1)

      // 超过 LIST_FINGERPRINT_MAX_AGE_MS (900_000ms) 且期间无 rename 事件
      nowMs += 910_000
      await qp.list()
      await qp.list()
      await qp.list()
      check('15 分钟到期重算后刷新 cachedAt，后续继续命中', listCalls, 2)
    } finally {
      Date.now = realNow
      stop2()
    }
    check('仅执行新还原函数即可直接还原到 origReadSession（无叠包）', FakeQuery.prototype.readSession === origReadSession, true)
    stop1()
  }

  console.log('用例 17：range-reader 不写入负缓存、文件迁移重定位与 DSH_HOME 支持')
  {
    const homeA = join(dir, 'dsh-home-a')
    const sessionsA = join(homeA, 'sessions')
    const sid = 'session-range-test'
    const ws1 = join(sessionsA, 'ws1', sid)
    const ws2 = join(sessionsA, 'ws2', sid)
    mkdirSync(join(sessionsA, 'ws1'), { recursive: true })
    mkdirSync(join(sessionsA, 'ws2'), { recursive: true })

    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = homeA
    try {
      const rr = createRangeReader({ diag: () => {} })
      // 1. 首次找不到时不应永久负缓存
      check('首次不存在返回 undefined', rr({ id: sid }, 0, 1), undefined)

      // 2. 落盘后同一 reader 实例应立刻定位成功
      mkdirSync(ws1, { recursive: true })
      const ev = { type: 'user/message', seq: 0, time: 1, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: 'range-ok' }] } }
      writeLog(ws1, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [[ev]])
      const found1 = rr({ id: sid }, 0, 1)
      check('新建落盘后同一 reader 命中（无负缓存）', found1?.[0]?.data?.content?.[0]?.text, 'range-ok')

      // 3. 文件迁移到 ws2 后，ENOENT 应同步失效 pathCache 并重新定位
      renameSync(ws1, ws2)
      const found2 = rr({ id: sid }, 0, 1)
      check('迁移目录后重新定位成功', found2?.[0]?.data?.content?.[0]?.text, 'range-ok')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  }

  console.log('用例 18：frame-split 遵守 eventsPerFrame 配置')
  {
    const encodedFrames = []
    class FakePersistence {
      constructor() { this.compression = 'zstd' }
      async encodeMaterialization(_meta, _inherited, events) {
        encodedFrames.push(`header:${events.length}`)
        return Buffer.from(`H:${events.length}\n`)
      }
      async encodeEventBatch(events) {
        encodedFrames.push(`batch:${events.length}`)
        return Buffer.from(`B:${events.length}\n`)
      }
    }
    const fp = new FakePersistence()
    const stopSplit = installFrameSplit({ persistence: fp, eventsPerFrame: 10, diag: () => {} })
    const batch25 = Array.from({ length: 25 }, (_, i) => ({ seq: i }))
    await fp.encodeMaterialization({ id: 's' }, 0, batch25)
    check('25 条事件按 limit=10 切为 header+10+10+5', encodedFrames, ['header:0', 'batch:10', 'batch:10', 'batch:5'])
    stopSplit()
  }

  console.log('用例 19：tail-read 遇到末尾 torn tail 仍走尾部切片读取')
  {
    const tornPath = join(dir, 'torn-tail.jsonl.zstd')
    const skippableSize = 4 * 1024 * 1024 + 16384
    const skipHdr = Buffer.alloc(8)
    skipHdr.writeUInt32LE(0x184D2A50, 0)
    skipHdr.writeUInt32LE(skippableSize, 4)
    const skipFrame = Buffer.concat([skipHdr, Buffer.alloc(skippableSize)])
    const tailEvents = makeEvents(60)
    const tailFrames = []
    for (let i = 0; i < tailEvents.length; i += 15) tailFrames.push(frame(tailEvents.slice(i, i + 15)))
    const tornResidue = Buffer.from([0x28, 0xb5, 0x2f])
    writeFileSync(tornPath, Buffer.concat([frame([JSON.stringify(header)]), skipFrame, ...tailFrames, tornResidue]))

    const res = await readTailEventsFromFile({ path: tornPath, maxMessages: 30, turnWindow: 3 })
    check('torn tail 时仍命中尾部读取（fromFileStart=false）', res?.fromFileStart, false)
    check('torn tail 时仅读取 4MB 尾窗而非全文件', res?.bytesRead, 4 * 1024 * 1024)
    check('torn tail 时返回完整末尾 cursor', res?.cursor, tailEvents.at(-1).seq)
  }

  console.log('用例 20：catalog-fast 在 live 会话时不短路（退回原实现读取内存态）')
  {
    const cacheDir = join(dir, 'projcache')
    mkdirSync(cacheDir, { recursive: true })
    const sid = 'session-cat-live'
    writeFileSync(join(cacheDir, `${sid}.json`), JSON.stringify({
      record: {
        rows: {
          subagentCatalog: {
            ver: 6,
            seq: 10,
            val: {
              inheritedEventCount: 0,
              head: { values: [{ version: 1, childId: 'disk-old', childCreatedAt: 1 }], previous: null },
            },
          },
        },
      },
    }))

    const callerPath = join(dir, 'list-children.js')
    writeFileSync(callerPath, 'export function callObserve(q, id) { return q.observeSession(id) }\n')
    const { callObserve } = await import(pathToFileURL(callerPath).href)

    const liveMap = new Map()
    class FakeQuery {
      async observeSession(id) {
        return { source: 'live-orig', header: { id }, projections: { values: { subagentCatalog: [{ id: 'mem-new' }] } } }
      }
    }
    const q = new FakeQuery()
    const stopCat = installCatalogFastPath({ sessionQuery: q, sessions: liveMap, cacheDir, diag: () => {} })

    const coldRes = await callObserve(q, sid)
    check('冷会话 list-children 命中磁盘 projcache', coldRes.projections.values.subagentCatalog[0]?.id, 'disk-old')

    liveMap.set(sid, { id: sid })
    const liveRes = await callObserve(q, sid)
    check('live 会话退回原实现而不返回过期磁盘缓存', [liveRes.source, liveRes.projections.values.subagentCatalog[0]?.id], ['live-orig', 'mem-new'])
    stopCat()
  }

  console.log('用例 21：profile installQueryProbe 卸载时不覆写后装的 query-fast 包装')
  {
    class FakePersistence { async list() { return [] } }
    class FakeQuery {
      async readSurface() { return {} }
      async readSession() { return { session: {}, inheritedEventCount: 0, events: [] } }
      async listSessions() { return [] }
    }
    const qp = new FakePersistence()
    const qq = new FakeQuery()
    const origSurface = FakeQuery.prototype.readSurface
    const origReadSession = FakeQuery.prototype.readSession

    const stopProbe1 = installQueryProbe({ sessionQuery: qq, diag: () => {} })
    const probeReadSession1 = FakeQuery.prototype.readSession
    const stopFast1 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    const fastReadSession1 = FakeQuery.prototype.readSession

    stopProbe1()
    check('未被外层接管的 readSurface 已还原', FakeQuery.prototype.readSurface === origSurface, true)
    check('已被 query-fast 接管的 readSession 未被 probe 覆盖', FakeQuery.prototype.readSession === fastReadSession1, true)
    stopFast1()
    check('再卸载 query-fast 后退回其捕获的 probeReadSession', FakeQuery.prototype.readSession === probeReadSession1, true)
    Object.defineProperty(FakeQuery.prototype, 'readSession', { value: origReadSession, writable: true, configurable: true, enumerable: false })

    const stopProbe2 = installQueryProbe({ sessionQuery: qq, diag: () => {} })
    const stopFast2 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    stopFast2()
    stopProbe2()
    check('正常逆序卸载后 readSession 完全回到 origReadSession', FakeQuery.prototype.readSession === origReadSession, true)
  }

  console.log('用例 22：memo-budget 在宿主直接删除 coldLogMemo 后被动对账')
  {
    const memo = new Map()
    class FakePersistence {
      constructor() { this.coldLogMemo = memo }
      memoizeStoredLog(id, v) { memo.set(id, v) }
    }
    const p = new FakePersistence()
    const mb = installMemoBudget({ persistence: p, diag: () => {}, budgetBytes: 50 * 1024 * 1024 })
    p.memoizeStoredLog('s1', { events: [{ seq: 0 }, { seq: 1 }] })
    p.memoizeStoredLog('s2', { events: [{ seq: 0 }] })
    check('写入两条后账本 entries=2', mb.stats().entries, 2)

    memo.delete('s1')
    memo.delete('s2')
    const afterHostDelete = mb.stats()
    check('宿主删缓存后对账 entries 归零', afterHostDelete.entries, 0)
    check('宿主删缓存后对账 usedBytes 归零', afterHostDelete.usedBytes, 0)
    check('未篡改宿主 coldLogMemo.delete 方法', memo.delete === Map.prototype.delete, true)
    mb.stop()
  }

  console.log('用例 23：slim-memo 在导出调用栈自动回盘还原正文且不污染 coldLogMemo')
  {
    const expRoot = join(dir, 'exp-sessions')
    const sid = 'session-exp-refill'
    const sDir = join(expRoot, 'ws1', sid)
    mkdirSync(sDir, { recursive: true })
    const origEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '完整导出正文' }] } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    writeLog(sDir, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [origEvents])

    const memo = new Map()
    class FakeExportPersistence {
      constructor() { this.coldLogMemo = memo }
      memoizeStoredLog(id, v) { memo.set(id, v) }
      async readStoredLog(_p, id) { return memo.get(id) }
    }
    const ep = new FakeExportPersistence()
    const rr = createRangeReader({ sessionsRoot: expRoot, diag: () => {} })
    const sm = installSlimMemo({ persistence: ep, rangeReader: rr, diag: () => {} })
    ep.memoizeStoredLog(sid, { status: 'current', events: origEvents })
    ep.memoizeStoredLog('s-prep', { status: 'prepared', events: origEvents })
    check('status=prepared 跳过瘦身', memo.get('s-prep')?.slim, undefined)

    const expCallerPath = join(dir, 'export-caller.js')
    writeFileSync(expCallerPath, 'export function callReadStored(p, id) { return p.readStoredLog("dummy", id) }\n')
    const { callReadStored } = await import(pathToFileURL(expCallerPath).href)

    const normalStored = await ep.readStoredLog('dummy', sid)
    check('非导出路径仍拿到瘦身缓存', isSlimmedEvent(normalStored.events[1]), true)
    const exportStored = await callReadStored(ep, sid)
    check('导出调用拿到完整正文', exportStored.events[1].data.content[0].text, '完整导出正文')
    check('导出后 coldLogMemo 自身仍保持瘦身', isSlimmedEvent(memo.get(sid).events[1]), true)
    sm.stop()
  }

  console.log('用例 24：query-fast 在 readSession（Markdown）和 Fork observeSession 自动补正文')
  {
    const qfRoot = join(dir, 'qf-sessions')
    const sid = 'session-qf-refill'
    const sDir = join(qfRoot, 'ws1', sid)
    mkdirSync(sDir, { recursive: true })
    const origEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        surfaceOp: 'append',
        data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真实Markdown与Fork正文' }] },
      },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    writeLog(sDir, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [origEvents])
    const slimEvs = slimEvents(origEvents).events

    let disposed = false
    class FakeQFQuery {
      constructor() {
        this._corpus = {
          load: async () => ({ header: { id: sid }, inheritedEventCount: 0, events: slimEvs }),
        }
      }
      async readSession() {
        return { session: { id: sid }, inheritedEventCount: 0, events: slimEvs.map((e) => structuredClone(e)) }
      }
      async observeSession() {
        return {
          source: 'prepared',
          header: { id: sid },
          inheritedEventCount: 0,
          events: slimEvs,
          retain: () => ({ events: slimEvs, [Symbol.dispose]: () => {} }),
          [Symbol.dispose]: () => { disposed = true },
        }
      }
      async listSessions() { return [] }
    }
    const qfq = new FakeQFQuery()
    const rr = createRangeReader({ sessionsRoot: qfRoot, diag: () => {} })
    const stopQf = installQueryFastPath({
      sessionQuery: qfq,
      persistence: { root: qfRoot, async list() { return [] } },
      rangeReader: rr,
      diag: () => {},
    })

    const readRes = await qfq.readSession(sid)
    check('readSession 补回正文', readRes.events[1].data.content[0].text, '真实Markdown与Fork正文')

    const forkCallerPath = join(dir, 'fork-caller.js')
    writeFileSync(forkCallerPath, 'export function callForkObserve(q, id) { return q.observeSession(id) }\n')
    const { callForkObserve } = await import(pathToFileURL(forkCallerPath).href)

    const normalObs = await qfq.observeSession(sid)
    check('普通 observeSession 保持瘦身', isSlimmedEvent(normalObs.events[1]), true)
    const forkObs = await callForkObserve(qfq, sid)
    check('Fork observeSession 自动补回正文', forkObs.events[1].data.content[0].text, '真实Markdown与Fork正文')
    forkObs[Symbol.dispose]()
    check('Fork 包装 lease 正确透传 Symbol.dispose', disposed, true)
    stopQf()
  }

  console.log('用例 25：list-artifacts-cache 在新版宿主（listedHeaders 或非数组返回）自动退让')
  {
    let origCalls = 0
    class ModernPersist {
      constructor() { this.listedHeaders = new Map() }
      async listArtifacts() { origCalls += 1; return { artifacts: [], revisions: {} } }
      async readGenerationHeader() { return undefined }
    }
    const mp = new ModernPersist()
    const stopModern = installListArtifactsCache({ persistence: mp, diag: () => {} })
    check('存在 listedHeaders 时不包装 listArtifacts', ModernPersist.prototype.listArtifacts.name, 'listArtifacts')
    stopModern()

    class NonArrayPersist {
      async listGenerations() { return [] }
      async listArtifacts() { origCalls += 1; return { artifacts: [1], revisions: {} } }
      async readGenerationHeader() { return undefined }
    }
    const np = new NonArrayPersist()
    const origFn = NonArrayPersist.prototype.listArtifacts
    const stopNa = installListArtifactsCache({ persistence: np, diag: () => {} })
    const outNa = await np.listArtifacts()
    check('非数组返回直接透传并自动还原原方法', [Array.isArray(outNa), NonArrayPersist.prototype.listArtifacts === origFn], [false, true])
    stopNa()
  }

  console.log('用例 26：heap-guard 接线 load-activity 与 slimEvents 省字节统计')
  {
    const prevHeap = process.memoryUsage
    process.memoryUsage = () => ({ heapUsed: 3000 * 1024 * 1024 })
    try {
      beginLoad()
      const stopHg = installHeapGuard({ highWaterMb: 2800, intervalMs: 20, diag: () => {} })
      await new Promise((r) => setTimeout(r, 60))
      const drain = takeDrainStats()
      check('活跃解码期间 heap-guard 让路并累计 deferred', [activeLoads(), drain.deferred >= 1], [1, true])
      stopHg()
    } finally {
      endLoad()
      process.memoryUsage = prevHeap
    }

    const slimRes = slimEvents([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, data: { id: 'u', role: 'user', content: [{ type: 'text', text: 'A'.repeat(256) }] } },
    ])
    check('slimEvents 不用整条 JSON.stringify 也能准确统计 savedBytes', slimRes.savedBytes, 256)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)

