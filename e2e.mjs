/**
 * 真实宿主端到端验证：用**已安装的** dsh 宿主包启动，跑真实会话。
 *
 * `test.mjs` 是纯离线自测（假 ctx），验证不了宿主的 JSON 校验、`open/read`
 * 语义、`coldLogMemo`、`materializeAppendBatch` 这些真正出过故障的地方。
 * 本脚本直接用宿主的插件类起一个 Cordis Context，因此：
 *
 *   - 瘦身事件是否被宿主 `isJsonValue` / `materializeAppendBatch` 接受
 *   - 导出（ZIP/JSONL/Markdown）、Fork、写盘防线是否还能拿到真正文
 *
 * 全部由宿主自己的代码判定。
 *
 * ## 用法
 *
 *   node e2e.mjs
 *
 * 宿主位置按下面顺序解析，第一个可用的生效：
 *
 *   1. `DSH_INSTALL_DIR`（指向 `@deepseek-ai/dsh` 包目录）
 *   2. `npm root -g` 下的 `@deepseek-ai/dsh`
 *   3. 常见全局目录（Windows 的 `%APPDATA%\npm`、POSIX 的 `/usr/local/lib`）
 *
 * 找不到宿主时打印 SKIP 并以 0 退出，所以放进 CI 也不会误报。
 *
 * ## 副作用
 *
 * 只读真实会话：先整体复制到临时目录，并把 `USERPROFILE` / `HOME` 指向临时
 * 目录，所以宿主和插件的诊断日志都不会写到真实家目录。
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PLUGIN_DIR = dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ''))

/** 候选宿主包目录（`@deepseek-ai/dsh`），按优先级排列。 */
function hostCandidates() {
  const list = []
  if (process.env.DSH_INSTALL_DIR !== undefined && process.env.DSH_INSTALL_DIR !== '') {
    list.push(process.env.DSH_INSTALL_DIR)
  }
  if (process.env.DSH_HOST_ROOT !== undefined && process.env.DSH_HOST_ROOT !== '') {
    list.push(process.env.DSH_HOST_ROOT)
  }
  const globalRoots = []
  if (process.env.APPDATA !== undefined) globalRoots.push(join(process.env.APPDATA, 'npm', 'node_modules'))
  globalRoots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules')
  for (const root of globalRoots) {
    list.push(join(root, '@deepseek-ai', 'dsh'))
    list.push(join(root, 'dsh'))
  }
  return list
}

function resolveHost() {
  for (const candidate of hostCandidates()) {
    const nm = join(candidate, 'node_modules', '@deepseek-ai')
    if (existsSync(join(nm, 'cordis', 'lib', 'index.js'))
      && existsSync(join(nm, 'dsh-session-query', 'lib', 'index.js'))) {
      return { root: candidate, nm }
    }
  }
  return undefined
}

const host = resolveHost()
if (host === undefined) {
  console.log('SKIP: 未找到已安装的 dsh 宿主；设置 DSH_INSTALL_DIR 指向 @deepseek-ai/dsh 包目录后重试。')
  process.exit(0)
}

const hostUrl = (name) => pathToFileURL(join(host.nm, name, 'lib', 'index.js')).href
const pluginUrl = (rel) => pathToFileURL(join(PLUGIN_DIR, rel)).href

const { Context } = await import(hostUrl('cordis'))
const utilValues = await import(hostUrl('dsh-util-values'))
const dshSession = await import(hostUrl('dsh-session'))
const dshPersistence = await import(hostUrl('dsh-session-persistence'))
const persistenceJsonl = await import(hostUrl('dsh-session-persistence-jsonl'))
const sessionQueryPlugin = await import(hostUrl('dsh-session-query'))
const logExport = await import(hostUrl('dsh-session-log-export'))

const plugin = await import(pluginUrl('index.js'))
const slimEventsMod = await import(pluginUrl('lib/slim-events.js'))
const utilsMod = await import(pluginUrl('lib/utils.js'))

/** 真实会话根目录：优先 `DSH_HOME`，否则 `~/.dsh/sessions`。 */
const realSessions = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
  ? join(process.env.DSH_HOME, 'sessions')
  : join(homedir(), '.dsh', 'sessions')

if (!existsSync(realSessions)) {
  console.log(`SKIP: 没有真实会话目录 ${realSessions}；离线自测请用 node test.mjs。`)
  process.exit(0)
}

/** 挑体积最大的几个真实会话（大会话才暴露得出正文丢失）。 */
function pickSamples(root, limit) {
  const { readdirSync, statSync } = process.getBuiltinModule('node:fs')
  const found = []
  let workspaces = []
  try {
    workspaces = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory())
  } catch {
    return []
  }
  for (const ws of workspaces) {
    const wsPath = join(root, ws.name)
    let entries = []
    try {
      entries = readdirSync(wsPath, { withFileTypes: true }).filter(e => e.isDirectory())
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = join(wsPath, entry.name, 'session.v4.jsonl.zstd')
      try {
        const info = statSync(path)
        found.push({ ws: ws.name, id: entry.name, size: info.size })
      } catch {
        // 不是 v4 会话或已被删，跳过。
      }
    }
  }
  found.sort((a, b) => b.size - a.size)
  return found.slice(0, limit)
}

let failures = 0
function check(label, ok, detail) {
  if (!ok) failures += 1
  console.log(`${ok ? '  √' : '  ×'} ${label}${detail === undefined ? '' : `  [${detail}]`}`)
}

/** 一条事件里所有文本块的字节数。 */
function textLen(event) {
  let n = 0
  const collect = (content) => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (typeof block?.text === 'string') n += block.text.length
    }
  }
  collect(event?.type === 'user/message' ? event?.data?.content : event?.data?.message?.content)
  collect(event?.data?.content)
  return n
}

function totalText(events) {
  let n = 0
  for (const event of events) n += textLen(event)
  return n
}

const workRoot = mkdtempSync(join(tmpdir(), 'firstpaint-e2e-'))
const prevProfile = process.env.USERPROFILE
const prevHome = process.env.HOME
const prevInstall = process.env.DSH_INSTALL_DIR
process.env.USERPROFILE = workRoot
process.env.HOME = workRoot
process.env.DSH_INSTALL_DIR = host.root

const sessRoot = join(workRoot, '.dsh', 'sessions')
mkdirSync(sessRoot, { recursive: true })

async function boot({ withPlugin }) {
  const ctx = new Context()
  ctx.logger = {
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, extend: () => ctx.logger,
  }
  ctx.provide('storageDomain', { register: () => () => {} })
  ctx.provide('sessionProjections', {
    snapshot: () => ({ asOfSeq: 0, values: {} }),
    register: () => () => {},
    collect: () => ({}),
  })
  ctx.provide('workspaceRegistry', { list: () => [], get: () => undefined })

  await ctx.plugin(persistenceJsonl, { root: sessRoot, compression: 'zstd', listConcurrency: 4 }).await()
  await ctx.plugin(dshSession.default).await()
  await ctx.plugin(sessionQueryPlugin.default, {}).await()

  ctx.provide('sessionController', { follow: async function* follow() {} })
  ctx.provide('sessionProjectionCache', {
    get: async () => undefined,
    hydratePrepared: (_s, evs) => ({ asOfSeq: evs.at(-1)?.seq ?? 0, values: {} }),
    coldSnapshot: (_m, _i, evs) => ({ asOfSeq: evs.at(-1)?.seq ?? 0, values: {} }),
  })

  if (withPlugin) await ctx.plugin(plugin, { windowedLog: false }).await()
  return ctx
}

async function readAll(ctx, id) {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    return (await handle.read(0)).events
  } finally {
    await handle.close()
  }
}

try {
  const samples = pickSamples(realSessions, 3)
  if (samples.length === 0) {
    console.log(`SKIP: ${realSessions} 下没有 v4 会话日志。`)
    process.exit(0)
  }
  for (const s of samples) {
    mkdirSync(join(sessRoot, s.ws), { recursive: true })
    cpSync(join(realSessions, s.ws, s.id), join(sessRoot, s.ws, s.id), { recursive: true })
  }
  const sid = samples[0].id
  console.log(`宿主 ${host.root}`)
  console.log(`样本 ${samples.map(s => s.id.slice(0, 18)).join(', ')}\n`)

  // C0：closers 解析（fast-load 的前提）
  {
    const ctx = await boot({ withPlugin: false })
    const listed = await ctx.sessionPersistence.list()
    check('宿主能列出会话副本', listed.length >= samples.length, `${listed.length} 个`)
    const dsh = await utilsMod.resolveDshSession()
    check('resolveDshSession 拿到 interruptedTurnClosers',
      typeof dsh?.interruptedTurnClosers === 'function', typeof dsh?.interruptedTurnClosers)
    await ctx.fiber.dispose()
  }

  let baselineText = 0
  {
    const ctx = await boot({ withPlugin: false })
    const events = await readAll(ctx, sid)
    baselineText = totalText(events)
    check('基线：未装插件时全量读有正文', baselineText > 1000, `${events.length} 条 / ${baselineText} 字`)
    await ctx.fiber.dispose()
  }

  const ctx = await boot({ withPlugin: true })

  // 瘦身本身仍要生效，且产物必须满足宿主 JSON 校验
  {
    const events = await readAll(ctx, sid)
    const memo = ctx.sessionPersistence.coldLogMemo?.get(sid)
    check('coldLogMemo 存瘦身条目', memo?.slim === true, `slim=${memo?.slim}`)
    const slimmed = events.filter(e => slimEventsMod.isSlimmedEvent(e))
    check('读回的事件确实被瘦身', slimmed.length > 0, `${slimmed.length}/${events.length}`)
    check('瘦身后正文大幅下降', totalText(events) < baselineText / 2, `${totalText(events)} 字`)

    const sample = slimmed.find(e => (e.data?.message ?? e.data)?.content) ?? slimmed[0]
    check('瘦身事件不含 Symbol 自有键（宿主 Reflect.ownKeys 校验）',
      Reflect.ownKeys(sample).every(k => typeof k === 'string'))
    check('瘦身事件通过宿主 isJsonValue', utilValues.isJsonValue(sample) === true)
    let err = null
    try { dshPersistence.materializeAppendBatch(events) } catch (e) { err = `${e.name}: ${e.message}` }
    check('materializeAppendBatch 接受瘦身事件（Fork/写入不崩）', err === null, err ?? 'ok')
  }

  // 导出：ZIP/JSONL
  {
    const text = await logExport.readSessionLogText(ctx.sessionPersistence, sid)
    const lines = (text ?? '').split('\n').filter(Boolean)
    const events = []
    for (const line of lines.slice(1)) {
      try { events.push(JSON.parse(line)) } catch { /* 末行容错 */ }
    }
    check('导出 JSONL 正文完整（不丢正文）', totalText(events) > baselineText * 0.9,
      `${events.length} 条 / ${totalText(events)} 字（基线 ${baselineText}）`)
    check('导出后 coldLogMemo 仍是瘦身态（内存没被撑回去）',
      ctx.sessionPersistence.coldLogMemo?.get(sid)?.slim === true)
  }

  // 导出：Markdown
  {
    const res = await ctx.sessionQuery.readSession(sid)
    check('readSession 正文完整（Markdown 不丢正文）', totalText(res.events) > baselineText * 0.9,
      `${res.events.length} 条 / ${totalText(res.events)} 字`)
  }

  // 普通观察仍走瘦身；surface 节点正文已补
  {
    let normalText = 0
    const obs = await ctx.sessionQuery.observeSession(sid)
    try { normalText = totalText(obs.events) } finally { obs[Symbol.dispose]?.() }
    check('普通 observeSession 仍是瘦身（不为 Fork 拖慢全量）', normalText < baselineText / 2,
      `${normalText} 字`)

    const inspected = await ctx.sessionQuery.inspectSession(sid, (session) => {
      let nodes = 0
      let text = 0
      for (const seq of session.surface.nodes) {
        const event = session.log[seq]
        if (event === undefined) continue
        nodes += 1
        text += textLen(event)
      }
      return { nodes, text }
    })
    check('surface 节点正文已补回（发消息不会 400）', inspected.text > 0,
      `${inspected.nodes} 节点 / ${inspected.text} 字`)
  }

  // Fork：观察结果必须可直接当 seed
  {
    const callerPath = join(workRoot, 'fork-caller.js')
    const { writeFileSync } = process.getBuiltinModule('node:fs')
    writeFileSync(callerPath, 'export function callForkObserve(q, id) { return q.observeSession(id) }\n')
    const { callForkObserve } = await import(pathToFileURL(callerPath).href)
    const obs = await callForkObserve(ctx.sessionQuery, sid)
    const seed = obs.events
    check('Fork 观察拿到完整正文（子会话不空白）', totalText(seed) > baselineText * 0.9,
      `${seed.length} 条 / ${totalText(seed)} 字`)
    const meta = { version: 4, id: sid, createdAt: 1, isSeeded: true, delegationDepth: 0 }
    let err = null
    try {
      dshPersistence.materializeAppendBatch(seed)
      dshSession.Session.create(sid, seed, meta, seed.length, undefined)
    } catch (e) { err = `${e.name}: ${e.message}` } finally { obs[Symbol.dispose]?.() }
    check('Fork seed 通过宿主 materialize / Session.create', err === null, err ?? 'ok')
  }

  // 写盘防线：找不到真身时必须拒写
  {
    const slim = slimEventsMod.slimEvent({
      type: 'user/message', seq: 0, time: 1,
      data: { id: 'u', role: 'user', content: [{ type: 'text', text: 'x'.repeat(64) }] },
    })
    let threw = null
    try {
      await ctx.sessionPersistence.persistBatch(
        { version: 4, id: 'session-absent-e2e', createdAt: 1, isSeeded: false, delegationDepth: 0 },
        [slim], true, 0,
      )
    } catch (e) { threw = `${e.name}: ${e.message}` }
    check('无法回盘时写盘被拒（不写坏会话文件）', threw !== null, threw ?? 'no-throw')
  }

  // 宿主自带列表缓存时插件自动退让
  {
    const raw = await ctx.sessionPersistence.listArtifacts()
    check('listArtifacts 与宿主返回结构一致（新版自动退让）',
      Array.isArray(raw) ? raw.length >= 1 : raw !== undefined,
      Array.isArray(raw) ? `Array(${raw.length})` : typeof raw)
  }

  await ctx.fiber.dispose()

  // 未闭合 turn 的收尾事件不能丢
  {
    const last = samples[samples.length - 1].id
    const rawCtx = await boot({ withPlugin: false })
    const rawEvents = await readAll(rawCtx, last)
    await rawCtx.fiber.dispose()

    const patchedCtx = await boot({ withPlugin: true })
    const corpusLoaded = await patchedCtx.sessionQuery._corpus.load(last)
    const patchedEvents = await readAll(patchedCtx, last)
    await patchedCtx.fiber.dispose()

    check('事件总数不丢（收尾 closer 保留）', patchedEvents.length === rawEvents.length,
      `${patchedEvents.length} vs ${rawEvents.length}`)
    const rawEnds = rawEvents.filter(e => e.type === 'turn/end').length
    const gotEnds = corpusLoaded.events.filter(e => e.type === 'turn/end').length
    check('turn/end 数量一致', gotEnds === rawEnds, `${gotEnds} vs ${rawEnds}`)
  }
} finally {
  const logPath = join(workRoot, '.dsh', 'session-firstpaint.log')
  if (existsSync(logPath)) {
    const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
    console.log('\n--- 插件诊断日志（末 20 行）---')
    for (const line of lines.slice(-20)) console.log(line)
  }
  rmSync(workRoot, { recursive: true, force: true })
  if (prevProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = prevProfile
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevInstall === undefined) delete process.env.DSH_INSTALL_DIR
  else process.env.DSH_INSTALL_DIR = prevInstall
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
