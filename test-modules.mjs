/**
 * 核心模块单元测试（无 node:zlib zstd 依赖，可在 Node 18+ 独立运行）。
 *
 * 覆盖：load-flight、query-fast、fast-load、memo-budget、heap-guard、history-cap。
 * 运行：node test-modules.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { installLoadFlight } from './lib/load-flight.js'
import { installQueryFastPath } from './lib/query-fast.js'
import { installFastLoad } from './lib/fast-load.js'
import { installMemoBudget } from './lib/memo-budget.js'
import { installHeapGuard } from './lib/heap-guard.js'
import { installHistoryCap } from './lib/history-cap.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? '  √' : '  ×'} ${label}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实得 ${JSON.stringify(actual)}`}`)
}

console.log('模块测试 1：load-flight 引用计数取消与单飞合并')
{
  let calls = 0
  let seenSignal
  let abortedObserved = false
  let resolveDecode
  class FakeReader {
    loadSource(_p, _id, signal) {
      calls += 1
      seenSignal = signal
      signal.addEventListener('abort', () => { abortedObserved = true })
      return new Promise((res) => { resolveDecode = res })
    }
  }
  const reader = new FakeReader()
  const restore = installLoadFlight({ sessionQuery: { _observations: reader }, diag: () => {} })
  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = reader.loadSource({}, 's1', c1.signal).catch(e => e.name)
  const p2 = reader.loadSource({}, 's1', c2.signal).catch(e => e.name)
  c1.abort()
  await new Promise(r => setTimeout(r, 10))
  check('仅一个 waiter 取消时不中止底层解码', abortedObserved, false)
  c2.abort()
  await new Promise(r => setTimeout(r, 10))
  check('全部 waiter 取消后中止底层解码', abortedObserved && seenSignal.aborted, true)
  resolveDecode('ok')
  const [r1, r2] = await Promise.all([p1, p2])
  check('两个取消方都收到 AbortError', [r1, r2], ['AbortError', 'AbortError'])
  check('底层只触发 1 次解码', calls, 1)
  restore()
}

console.log('模块测试 2：query-fast list() 单飞、浅拷贝与 HMR 守卫')
{
  const tmpRoot = mkdtempSync(join(tmpdir(), 'qf-'))
  try {
    let listCalls = 0
    let resolveList
    class FakePersistence {
      constructor(root) { this.root = root }
      list() {
        listCalls += 1
        if (listCalls === 1) return new Promise((res) => { resolveList = res })
        return Promise.resolve([{ id: 'b' }, { id: 'a' }])
      }
    }
    const persistence = new FakePersistence(tmpRoot)
    const restore1 = installQueryFastPath({ sessionQuery: {}, persistence, diag: () => {} })
    const p1 = persistence.list()
    const p2 = persistence.list()
    resolveList([{ id: 'b' }, { id: 'a' }])
    const [res1, res2] = await Promise.all([p1, p2])
    check('并发 list() 合并为 1 次真实调用', listCalls, 1)
    res1.sort((x, y) => x.id.localeCompare(y.id))
    const res3 = await persistence.list()
    check('外部原地 sort 不污染内部缓存', res3.map(x => x.id), ['b', 'a'])
    check('并发返回各自独立数组副本', res2.map(x => x.id), ['b', 'a'])

    // HMR 重复安装应自动摘旧
    const restore2 = installQueryFastPath({ sessionQuery: {}, persistence, diag: () => {} })
    restore2()
    restore1()
    check('HMR 摘旧后还原到原始 list', FakePersistence.prototype.list.name, 'list')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

console.log('模块测试 3：fast-load 浅冻结防脏写与 live 共享')
{
  const frozenEv = Object.freeze({ type: 'user/message', seq: 1, data: Object.freeze({ text: 'hi' }) })
  const shallowEv = Object.freeze({ type: 'user/message', seq: 2, data: { text: 'mutable' } })
  const header = Object.freeze({ id: 's1' })
  class FakeCorpus {
    load() { return { header, inheritedEventCount: 0, events: [] } }
  }
  const corpus = new FakeCorpus()
  corpus._ctx = {
    sessions: {
      get: () => ({
        header,
        inheritedEventCount: 0,
        snapshotEvents: () => [frozenEv, shallowEv],
      }),
    },
  }
  const restore = installFastLoad({ sessionQuery: { _corpus: corpus }, diag: () => {} })
  const loaded = await corpus.load('s1')
  check('深冻结事件共享同一引用', loaded.events[0] === frozenEv, true)
  check('浅冻结 data 未冻结时走克隆', loaded.events[1] !== shallowEv, true)
  restore()
  check('fast-load 还原后恢复原型', FakeCorpus.prototype.load.name, 'load')
}

console.log('模块测试 4：memo-budget HMR 守卫、滑动过期与 evictAll')
{
  class FakePersistence {
    constructor() { this.coldLogMemo = new Map() }
    memoizeStoredLog(id, val) {
      this.coldLogMemo.set(id, val)
    }
  }
  const p = new FakePersistence()
  const m1 = installMemoBudget({ persistence: p, diag: () => {} })
  p.memoizeStoredLog('s1', { events: [{ type: 'x' }] })
  check('命中 get 正常返回缓存', p.coldLogMemo.get('s1') !== undefined, true)
  const m2 = installMemoBudget({ persistence: p, diag: () => {} })
  m2.evictAll()
  check('evictAll 清空缓存条目', p.coldLogMemo.size, 0)
  check('evictAll 账本归零', m2.stats().entries, 0)
  m2.stop()
  m1.stop()
  check('stop 后还原 coldLogMemo.get 为原型方法', Object.prototype.hasOwnProperty.call(p.coldLogMemo, 'get'), false)
}

console.log('模块测试 5：heap-guard 全局 HMR 守卫')
{
  const g1 = installHeapGuard({ highWaterMb: 999999, diag: () => {} })
  const g2 = installHeapGuard({ highWaterMb: 999999, diag: () => {} })
  const sym = Symbol.for('dsh.sessionFirstpaint.heapGuard.stop')
  check('全局标记指向最新守卫', globalThis[sym] === g2, true)
  g2()
  g1()
  check('全部停止后清理全局标记', globalThis[sym], undefined)
}

console.log('模块测试 6：history-cap rewrite=false 透传与 rewrite=true 收窄')
{
  const seen = []
  class FakeHistoryController {
    async events(request) {
      seen.push(request)
      return { records: [], hasMore: false }
    }
  }
  const origEvents = FakeHistoryController.prototype.events
  const ctrl = new FakeHistoryController()
  const restoreFalse = installHistoryCap({
    sessionController: { historyController: ctrl },
    rewrite: false,
    trimStream: false,
    diag: () => {},
  })
  check('rewrite=false 时已替换 prototype.events', FakeHistoryController.prototype.events !== origEvents, true)
  const req = { beforeSeq: 100, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }
  await ctrl.events(req)
  check('rewrite=false 时原样透传请求', seen[0] === req, true)
  check('maxMessages 保持 500', seen[0].maxMessages, 500)
  restoreFalse()
  check('restoreFalse 后还原 prototype.events', FakeHistoryController.prototype.events === origEvents, true)

  const restoreTrue = installHistoryCap({
    sessionController: { historyController: ctrl },
    rewrite: true,
    pageEvents: 120,
    turnMinMessages: 1,
    trimStream: false,
    diag: () => {},
  })
  await ctrl.events(req)
  check('rewrite=true 时生成新请求对象', seen[1] !== req, true)
  check('rewrite=true 时保留 maxMessages 500', seen[1]?.maxMessages, 500)
  check('rewrite=true 时收窄 turnWindow.minMessages 为 1', seen[1]?.turnWindow?.minMessages, 1)
  restoreTrue()
  check('restoreTrue 后还原 prototype.events', FakeHistoryController.prototype.events === origEvents, true)
}

console.log(failures === 0 ? '\n模块单测全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
