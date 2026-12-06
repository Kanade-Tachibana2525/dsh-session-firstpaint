/**
 * 把 `surface-body` 接到 `SessionStore.prepare`。
 *
 * ## 为什么挂 prepare
 *
 * 瘦身事件经 `prepare(id, { seed })` 构造出 `Session`。这时候：
 *   - `session.log` 里是瘦身事件（正文占位）
 *   - `surface.nodes` 可以立刻算（fold 不需要正文）
 *   - 但 `deriveMessages()` 尚未被调用
 *
 * 所以 `prepare` 返回前是**唯一**能安全补正文的时机：此时还没有人读过
 * `derived`，补完再重置缓存不会影响任何消费者。
 *
 * ## 为什么不挂在 snapshotEvents（上一版的做法，已废弃）
 *
 * `deriveMessages()`（types/index.js:858）直接读 `this.log[seq]`，**绕过**
 * `snapshotEvents`。挂在那里的补丁对发消息路径完全无效，导致线上 400：
 *
 *     {"code":"empty_message_content","param":"messages[1].content"}
 *
 * 挂在 `prepare` 是唯一的正确位置。
 *
 * ## 幂等
 *
 * 用 Session 实例上的 Symbol 标记。热重载时 `prepare` 会重新包装，但
 * `loader.load()` 内部有 `SURFACE_LOADED` 判断，不会重复回盘。
 */

import { SURFACE_LOADED } from './surface-body.js'

/** 打补丁标记（挂在 store 原型上）。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.surfaceBodyPatch')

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
 * 判断一份 seed 是否为瘦身产物。
 *
 * 只看前 200 条（实测占位出现在第 10 条左右）。命不中说明不是瘦身来的，
 * 不需要补。
 *
 * @param {unknown} seed - `prepare` 的 seed 参数。
 * @returns {boolean} 是否含占位。
 */
function seedLooksSlim(seed) {
  if (!Array.isArray(seed) || seed.length === 0) return false
  const limit = Math.min(seed.length, 200)
  for (let i = 0; i < limit; i++) {
    const event = seed[i]
    if (event === null || typeof event !== 'object') continue
    const message = event.type === 'user/message' ? event.data : event.data?.message
    const content = message?.content
    if (!Array.isArray(content) || content.length !== 1) continue
    if (content[0]?.type === 'text' && content[0]?.text === '') return true
  }
  return false
}

/**
 * 安装两阶段正文补全。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`。
 * @param {object} options.loader - `SurfaceBodyLoader` 实例。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installSurfaceBody({ sessions, loader, diag }) {
  const storeProto = prototypeWith(sessions, 'prepare')
  if (storeProto === undefined) {
    diag('SURFACEBODY-SKIP prepare-not-found')
    return () => {}
  }

  // 幂等：原型上已有补丁就只更新 loader 引用
  const existing = storeProto[PATCHED]
  if (existing !== undefined) {
    existing.loader = loader
    return () => {}
  }

  const originalPrepare = storeProto.prepare
  const holder = { loader }
  const stats = { prepared: 0, slimSeeds: 0, loaded: 0, failed: 0 }

  function prepare(id, options) {
    const session = originalPrepare.call(this, id, options)
    stats.prepared += 1
    try {
      if (seedLooksSlim(options?.seed)) {
        stats.slimSeeds += 1
        const ok = holder.loader.load(session)
        if (ok) stats.loaded += 1
      }
    } catch (error) {
      stats.failed += 1
      diag(`SURFACEBODY-ERROR ${String(error)}`)
    }
    return session
  }

  Object.defineProperty(storeProto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  Object.defineProperty(storeProto, PATCHED, {
    value: { originalPrepare, prepare, holder },
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.prepared === 0) return
    const snap = holder.loader.snapshot()
    diag(
      `SURFACEBODY prepared=${stats.prepared} slimSeeds=${stats.slimSeeds}`
      + ` loaded=${stats.loaded} failed=${stats.failed}`
      + ` | nodes=${snap.nodes} replaced=${snap.replaced} cost=${snap.ms}ms`,
    )
    stats.prepared = 0
    stats.slimSeeds = 0
    stats.loaded = 0
    stats.failed = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  diag('SURFACEBODY-ARMED prepare（只给 surface 节点补正文，尾部跨度回盘）')

  return () => {
    clearInterval(timer)
    const marker = storeProto[PATCHED]
    if (marker !== undefined && marker.prepare === storeProto.prepare) {
      Object.defineProperty(storeProto, 'prepare', {
        value: marker.originalPrepare,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    delete storeProto[PATCHED]
    diag('SURFACEBODY stopped')
  }
}

export { SURFACE_LOADED, seedLooksSlim }
