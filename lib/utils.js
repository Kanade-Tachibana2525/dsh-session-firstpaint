/**
 * 公共运行时补丁工具与冻结判定辅助。
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * 诊断用短 id。
 *
 * 会话 id 形如 `session-1bf3cfc9-66b2-44ca-...`，直接 `slice(0, 8)` 会得到
 * 恒定的 `"session-"`，让所有会话在日志里无法区分。这里跳过 `session-` 前缀。
 *
 * @param {unknown} id - 会话 id。
 * @returns {string} 8 字符的可区分短 id。
 */
export function shortId(id) {
  const text = String(id ?? '')
  const stripped = text.startsWith('session-') ? text.slice('session-'.length) : text
  return stripped.slice(0, 8)
}

/**
 * 在对象原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
export function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * O(1) 判定事件是否可安全共享（顶层与 data 均已冻结）。
 * @param {unknown} event - 待判定事件。
 * @returns {boolean} 是否冻结。
 */
export function isEventFrozen(event) {
  return event !== null
    && typeof event === 'object'
    && Object.isFrozen(event)
    && (event.data === null || typeof event.data !== 'object' || Object.isFrozen(event.data))
}

/**
 * 判断一个值是否已被深冻结（header 等小对象用）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 整张图是否都冻结。
 */
export function isDeeplyFrozen(value) {
  const pending = [value]
  const seen = new Set()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (!Object.isFrozen(node)) return false
    for (const key of Object.keys(node)) pending.push(node[key])
  }
  return true
}

let dshSessionPromise

/**
 * 解析宿主 `@deepseek-ai/dsh-session` 模块（兼容 Electron asar、全局 npm `dsh web` 及自定义安装目录）。
 * @returns {Promise<object | undefined>} 模块命名空间或 undefined。
 */
export function resolveDshSession() {
  if (dshSessionPromise !== undefined) return dshSessionPromise
  dshSessionPromise = (async () => {
    try {
      const mod = await import('@deepseek-ai/dsh-session')
      if (mod !== null && typeof mod === 'object') return mod
    } catch {
      // 裸包名解析不到（如插件经 Junction 链接在仓库目录），继续尝试宿主入口解析。
    }

    const candidates = []
    if (typeof process.argv[1] === 'string' && process.argv[1] !== '') {
      try {
        const req = createRequire(process.argv[1])
        candidates.push(req.resolve('@deepseek-ai/dsh-session'))
      } catch {
        // 入口脚本路径下未找到，继续试其它候选。
      }
    }

    const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    candidates.push(join(dshHome, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))

    const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
    if (resources !== undefined) {
      candidates.push(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
      candidates.push(join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
    }

    const install = process.env.DSH_INSTALL_DIR
    if (typeof install === 'string' && install !== '') {
      candidates.push(join(install, 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
      candidates.push(join(install, '..', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
    }

    for (const candidate of candidates) {
      try {
        const url = candidate.startsWith('file:') ? candidate : pathToFileURL(candidate).href
        const mod = await import(url)
        if (mod !== null && typeof mod === 'object') return mod
      } catch {
        // 这个候选不可用，试下一个。
      }
    }
    return undefined
  })()
  return dshSessionPromise
}
