/**
 * 堆压力护栏：堆接近上限时主动请求一次全量 GC。
 *
 * ## 为什么
 *
 * 2026-12-01 两次 OOM（0:09、1:05）都是「几十秒内连开十几个大会话」把堆推到
 * 3.8 GB（V8 上限 4192 MB）。日志证据：
 *
 *   17:05:11 heap=2441MB → 17:05:28 heap=2935MB → 17:05:30 heap=3034MB
 *   期间 `GC 164ms incremental` 跑完 heap 反而 2787MB，`GC 188ms` 跑完 3364MB
 *
 * 也就是分配速率超过新生代清理能力，而 major GC 触发时又没把该收的收掉。
 *
 * ## 手段
 *
 * `node:inspector` 的 `HeapProfiler.collectGarbage` 可以在**进程内**强制一次
 * 全量 mark-compact，不需要改启动参数、不需要 `--expose-gc`。实测（独立进程）：
 *
 *   丢弃引用后第一次：230 MB → 4 MB，52 ms
 *   随后两次：8–9 ms
 *
 * 开销：平时每秒只读一次 `process.memoryUsage().heapUsed`（微秒级），
 * 只在超过阈值时发一次 collect。阈值取得比上限低很多（默认 2800 MB），
 * 正常态（实测空闲 982 MB）永不触发。
 *
 * ## 边界
 *
 * - 护栏只能收「本该回收但没回收」的部分；如果临界时的对象都可达，它收不掉，
 *   只把撞上限的时间往后推。真正定位仍要看 `PROFILE-OPEN … by=` 那批日志。
 * - 拿不到 inspector（被禁用/连不上）时整体降级为空操作，只留一条 SKIP 日志。
 * - 与外部调试器（9230 那个前端）互不影响：这里连的是本进程后端，不是开端口。
 */

import { Session } from 'node:inspector'

/** 默认触发阈值：堆用到 2800 MB 就开始主动收。 */
const DEFAULT_HIGH_WATER_MB = 2800

/** 两次强制 GC 的最小间隔：避免连续触发把主线程按住。 */
const DEFAULT_COOLDOWN_MS = 3000

/** 检查周期：1.5 s 一次，开销只有一次 memoryUsage()。 */
const DEFAULT_INTERVAL_MS = 1500

/** 一次 GC 至少回收这么多才算是「有收益」，否则退避。 */
const USEFUL_RECLAIM_BYTES = 32 * 1024 * 1024

/** 退避后的冷却上限：饱和态下最多每 5 分钟试一次。 */
const MAX_COOLDOWN_MS = 300000

/** 全局单例卸载标记，避免热重载双开 inspector Session 与定时器。 */
const ACTIVE_STOP = Symbol.for('dsh.sessionFirstpaint.heapGuard.stop')

/** 堆回落到「阈值 − 这个余量」以下时复位退避。 */
const RESET_MARGIN_BYTES = 256 * 1024 * 1024

/**
 * 安装护栏。
 *
 * @param {object} options - 安装参数。
 * @param {number | undefined} options.highWaterMb - 触发阈值（MB）。
 * @param {number | undefined} options.cooldownMs - 两次强制 GC 最小间隔。
 * @param {number | undefined} options.intervalMs - 检查周期。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installHeapGuard({ highWaterMb, cooldownMs, intervalMs, onPressureRelief, diag }) {
  if (typeof globalThis[ACTIVE_STOP] === 'function') {
    try {
      globalThis[ACTIVE_STOP]()
    } catch {
      // 旧守卫清理失败不阻止新守卫安装。
    }
  }
  const highWater = (typeof highWaterMb === 'number' && highWaterMb > 0 ? highWaterMb : DEFAULT_HIGH_WATER_MB) * 1048576
  const cooldown = typeof cooldownMs === 'number' && cooldownMs > 0 ? cooldownMs : DEFAULT_COOLDOWN_MS
  const period = typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS

  let session
  let connected = false
  let unavailable = false
  let inFlight = false
  let stopped = false
  let lastAt = 0
  let timer
  let hits = 0
  /** 连续「无收益」GC 的次数，用于放大冷却。 */
  let backoff = 0
  /** 当前生效的冷却（基础值，退避后放大）。 */
  let cooldownNow = cooldown

  /** 惰性建立进程内 inspector 会话；失败一次就永久降级。 */
  function ensure() {
    if (connected) return true
    if (unavailable) return false
    try {
      const instance = new Session()
      instance.connect()
      session = instance
      connected = true
      return true
    } catch (error) {
      unavailable = true
      diag(`HEAPGUARD-SKIP inspector 不可用：${String(error)}`)
      return false
    }
  }

  /** 发一次 collectGarbage 并等回调。 */
  function collect() {
    return new Promise((resolve) => {
      try {
        session.post('HeapProfiler.collectGarbage', () => resolve())
      } catch (error) {
        unavailable = true
        diag(`HEAPGUARD-SKIP 发送失败：${String(error)}`)
        resolve()
      }
    })
  }

  /** 一次检查。 */
  async function tick() {
    if (stopped || inFlight) return
    const used = process.memoryUsage().heapUsed
    // 堆已经回落到「阈值 − 复位余量」以下：说明压力过去了，恢复基础冷却。
    if (used <= highWater - RESET_MARGIN_BYTES && backoff !== 0) {
      backoff = 0
      cooldownNow = cooldown
      diag(`HEAPGUARD reset heap=${(used / 1048576).toFixed(0)}MB cooldown=${cooldownNow}ms`)
    }
    if (used <= highWater) return
    if (Date.now() - lastAt < cooldownNow) return
    inFlight = true
    try {
      if (typeof onPressureRelief === 'function') {
        try {
          await onPressureRelief()
        } catch {
          // 缓存泄压异常不阻塞后续护栏判断。
        }
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (stopped) return
        const afterRelief = process.memoryUsage().heapUsed
        if (afterRelief <= highWater) {
          lastAt = Date.now()
          diag(
            `HEAPGUARD relief-only before=${(used / 1048576).toFixed(0)}MB`
            + ` after=${(afterRelief / 1048576).toFixed(0)}MB`,
          )
          return
        }
      }
      if (!ensure()) {
        stop()
        return
      }
      lastAt = Date.now()
      const startedAt = performance.now()
      await collect()
      if (stopped) return
      const after = process.memoryUsage().heapUsed
      hits += 1
      const reclaimed = used - after
      if (reclaimed < USEFUL_RECLAIM_BYTES) {
        backoff = Math.min(backoff + 1, 3)
        cooldownNow = Math.min(cooldown * 10 ** backoff, MAX_COOLDOWN_MS)
      } else {
        backoff = 0
        cooldownNow = cooldown
      }
      diag(
        `HEAPGUARD gc before=${(used / 1048576).toFixed(0)}MB`
        + ` after=${(after / 1048576).toFixed(0)}MB`
        + ` reclaimed=${(reclaimed / 1048576).toFixed(0)}MB`
        + ` cost=${(performance.now() - startedAt).toFixed(0)}ms`
        + ` hits=${hits}`
        + ` cooldown=${cooldownNow}ms backoff=${backoff}`,
      )
    } finally {
      inFlight = false
    }
  }

  function stop() {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    try {
      session?.disconnect()
    } catch {
      // 断开失败不影响卸载。
    }
    session = undefined
    connected = false
    if (globalThis[ACTIVE_STOP] === stop) delete globalThis[ACTIVE_STOP]
  }

  // 自检：装的时候就尝试一次连接，让「装好了但拿不到 inspector」当场可见。
  if (!ensure()) {
    diag(`HEAPGUARD-DISABLED highWater=${(highWater / 1048576).toFixed(0)}MB（inspector 不可用）`)
    return () => {}
  }
  diag(
    `HEAPGUARD-ARMED ok highWater=${(highWater / 1048576).toFixed(0)}MB`
    + ` cooldown=${cooldown}ms interval=${period}ms`,
  )
  globalThis[ACTIVE_STOP] = stop
  timer = setInterval(() => { void tick() }, period)
  if (typeof timer.unref === 'function') timer.unref()

  return stop
}
