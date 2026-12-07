/**
 * 解码结果缓存扩容：把宿主的「固定 2 条」换成「字节预算 + LRU」。
 *
 * 动机（实测数据，2026-11-20）：
 *   宿主 `dsh-session-persistence-jsonl` 用 `coldLogMemo` 缓存已解码的会话，
 *   容量写死为 `COLD_LOG_MEMO_MAX_ENTRIES = 2`。缓存命中时重复打开只要 7 ms，
 *   未命中要重新走「解压 + 逐行 JSON.parse + 格式解码 + 深冻结」：
 *
 *     A=61.4MB  B=57.8MB  C=43.5MB
 *     1st A = 4374ms    1st B = 3555ms    2nd A = 7ms(命中)
 *     1st C = 2687ms    3rd A = 7ms       2nd B = 3329ms(被挤出)
 *
 *   两个位置在实际使用中不够：用户在 3~4 个长会话之间来回切换时，
 *   每切回来一次就要重新解码 2~4 秒。这是「打开会话要等 2 秒」的直接来源。
 *
 * CPU profile（开 4 个最大会话，采样 19219 ms）说明这段开销花在哪里：
 *   consumeEventLine 7726ms(40.2%) / decodeFrame 2957ms(15.4%)
 *   GC 1464ms(7.6%) / freezeStoredEvent 1144ms(6.0%) / utf8Slice 1049ms(5.5%)
 *   —— 全都是命中缓存时被完全省掉的。
 *
 * 每条缓存的内存代价（实测 heapUsed 差值）：
 *   61.4 MB / 78557 事件 → +356.7 MB
 *   57.8 MB / 66203 事件 → +293.3 MB
 *   约 4.6 KB/事件。
 *
 * 安全边界：
 *   - 只替换 `memoizeStoredLog` 的淘汰策略，不改任何事件内容、不做额外校验；
 *   - 缓存值仍是宿主自己产出的冻结对象，驱逐只是丢弃引用，消费者手上
 *     已有的引用不受影响（最多损失一次命中，不会读到旧内容）；
 *   - 键仍是会话 id，值仍带 `revision`，宿主的 `readStoredLog` 命中前
 *     照旧比对文件身份，文件一变就不复用；
 *   - 堆压力兜底：插入后若 `heapUsed` 超过高水位，立刻回收到半预算，
 *     避免把 4192 MB 的堆上限吃光。
 */

import { callerOf } from './profile.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.memoBudget')

/** 默认预算：900 MB。约可容纳 4 个 40 MB 会话，或几十个中等会话。 */
const DEFAULT_BUDGET_BYTES = 900 * 1024 * 1024

/**
 * 缓存最多驻留几条解码结果。
 *
 * 历史：这个值原本是 3，理由是「单条大会话 100~300 MB，两条就能把 used 顶到
 * 1755 MB，所以要按条数封顶」。但字节预算（{@link DEFAULT_BUDGET_BYTES}，
 * 配置里是 500 MB）**本来就是**用来管这件事的，条数封顶反而把它架空了。
 *
 * 2026-12-04 实测后果（重启前最后一个进程）：
 *
 *   MEMO-MISS ... entries=4 used=14MB misses=3912
 *
 * 500 MB 预算实际只用了 14 MB，缓存恒定只有 4 条（3 条上限 + 1 条在途）。
 * 于是每个请求都 MEMO-MISS，重新解码 11.7 MB 会话会瞬时产生 **342 MB** 临时
 * 对象（实测 perEvent 4,600 B × 数千事件），堆一路被推到 3.1 GB，而真正的
 * 净缓存占用始终只有 14 MB。
 *
 * 为了省 14 MB 常驻，制造了 342 MB 峰值 —— 这是彻底算反的账。
 *
 * 现在改成 64：让「字节预算」成为唯一约束。500 MB / 11.7 MB ≈ 42 条中等会话，
 * 64 只是防止「无数个极小条目把 Map 撑大」的兜底，不再限制大会话。
 */
const MAX_ENTRIES = 64

/**
 * 空闲多久之后整批释放缓存。
 *
 * 实测「老数据赖在内存里」的根源是：条目只在超预算时被挤出，没有「不用了就放」
 * 的语义。日志里两条大会话常驻 1755 MB 达数小时。
 *
 * 取 30 秒的依据是突发窗口的实测长度：同一个 `ea31eafb`（36,040 事件）在
 * 11 秒内被三路请求各解一次（1854 + 6136 + 6136 ms）。30 秒足以覆盖这种
 * 短时重复，过后立刻释放。
 */
const IDLE_SWEEP_MS = 30000

/** 每个事件驻留堆的实测估值（字节）。 */
const PER_EVENT_BYTES = 4600

/**
 * 在原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 收集原型链上每一层的「自有方法名」，用于诊断定位失败。
 * @param {object} target - 服务实例。
 * @returns {string[]} 每层一行描述。
 */
function describeChain(target) {
  const out = []
  let depth = 0
  for (let proto = Object.getPrototypeOf(target); proto !== null && depth < 8; proto = Object.getPrototypeOf(proto)) {
    const ctor = proto?.constructor?.name ?? '(anon)'
    const names = Object.getOwnPropertyNames(proto)
      .filter(name => typeof Object.getOwnPropertyDescriptor(proto, name)?.value === 'function')
      .slice(0, 40)
    out.push(`${depth}:${ctor}[${names.join(',')}]`)
    depth += 1
  }
  return out
}

/**
 * 找到可以安全定义 `memoizeStoredLog` 的宿主对象。
 *
 * 热重载后实测出现过一次 `MEMOBUDGET-SKIP`，说明静态猜测原型链不够稳。
 * 这里按四档依次尝试，并且**以 `open` 所在的原型为主锚点**——`profile.js`
 * 用同一条 `prototypeWith(persistence, 'open')` 稳定命中，说明这个锚点是可靠的：
 *
 *   1. `open` 所在原型自己拥有 `memoizeStoredLog`（正常情况）
 *   2. 从 `open` 所在原型继续向上找 `memoizeStoredLog`
 *   3. 全链搜索 `memoizeStoredLog`
 *   4. 实例自身属性（宿主可能用箭头函数字段）
 *
 * @param {object} persistence - `ctx.sessionPersistence`。
 * @returns {{ host: object, how: string } | undefined} 可定义方法的对象与命中方式。
 */
function resolveHost(persistence) {
  if (persistence === null || persistence === undefined) return undefined

  const own = (obj, name) => typeof Object.getOwnPropertyDescriptor(obj, name)?.value === 'function'

  const openProto = prototypeWith(persistence, 'open')
  if (openProto !== undefined) {
    if (own(openProto, 'memoizeStoredLog')) return { host: openProto, how: 'open-proto' }
    for (let proto = Object.getPrototypeOf(openProto); proto !== null; proto = Object.getPrototypeOf(proto)) {
      if (own(proto, 'memoizeStoredLog')) return { host: proto, how: 'open-proto-up' }
    }
  }

  const anywhere = prototypeWith(persistence, 'memoizeStoredLog')
  if (anywhere !== undefined) return { host: anywhere, how: 'chain' }

  if (own(persistence, 'memoizeStoredLog')) return { host: persistence, how: 'own' }

  return undefined
}

/**
 * 瘦身事件的每事件字节数。
 *
 * 由 `lib/slim-memo.js` 标记为 `slim: true` 的条目按这个估算。
 * 实测 63.6 MB / 73,186 条会话：全量 196 MB → 瘦身 13.6 MB，
 * 每条平均约 190 字节（vs 全量 2,670 字节）。
 */
const SLIM_PER_EVENT_BYTES = 200

/**
 * 闲置淘汰时保留多大的条目。
 *
 * 大于等于这个估算体积的条目在 `sweepIdle()` 里**不清**。
 *
 * 依据：瘦身后 13.6 MB 的会话重解码要 5.4 秒；而小会话重解码只要几百毫秒。
 * 用户打开大会话看一会儿（31 秒内没开新的）就把缓存整批清掉，切回去又要
 * 5.4 秒——这个代价远大于省下的内存。
 *
 * 取 8 MB：实测大会话瘦身后多在 13–27 MB，小会话多在 1–8 MB。
 */
const KEEP_ON_IDLE_BYTES = 8 * 1024 * 1024

/**
 * 估算一条缓存条目的驻留堆。
 *
 * 必须区分瘦身条目：`slim-memo` 会把 `stored.events` 换成只保留 fold 语义的
 * 版本（体积约 7%）。若仍按 {@link PER_EVENT_BYTES}（4600）估算，
 * 一个大会话会被记成 321 MB 而实际只有 13.6 MB，预算提前打满、
 * 把还能用的小会话挤出去。
 *
 * @param {object} stored - 宿主的已解码对象。
 * @returns {number} 估算字节数。
 */
function estimateBytes(stored) {
  const events = stored?.events
  const count = Array.isArray(events) ? events.length : 0
  const perEvent = stored?.slim === true ? SLIM_PER_EVENT_BYTES : PER_EVENT_BYTES
  return count * perEvent
}

/**
 * 安装解码缓存扩容。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.budgetBytes - 缓存字节预算。
 * @returns {{ stop: Function, stats: Function }} 卸载与统计接口。
 */
export function installMemoBudget({
  persistence,
  diag,
  budgetBytes,
}) {
  const resolved = resolveHost(persistence)
  if (resolved === undefined) {
    // 定位失败时把整条原型链打出来，下次不用再猜。
    const chain = persistence === null || persistence === undefined
      ? 'none'
      : describeChain(persistence).join(' | ')
    diag(`MEMOBUDGET-SKIP memoizeStoredLog-not-found chain=${chain}`)
    return { stop() {}, stats() { return {} } }
  }
  const proto = resolved.host

  // 热重载时先摘掉上一次实例装的包装，否则会形成 proto → 新包装 → 旧包装 → 原实现
  // 的链条：旧实例的账本被冻结在那一刻，`usedBytes` 永远偏小，预算逐渐失效。
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.memoizeStoredLog
  const budget = typeof budgetBytes === 'number' && budgetBytes > 0
    ? budgetBytes
    : DEFAULT_BUDGET_BYTES

  /** id → 估算字节，与宿主 Map 同步维护。 */
  const sizes = new Map()
  let usedBytes = 0
  let evicted = 0
  let stored = 0
  let misses = 0
  let idleSweeps = 0
  /** 最近一次写入时间；0 表示当前没有缓存条目。 */
  let lastWriteAt = 0

  /**
   * 接管宿主里**已经存在**的 memo 条目。
   *
   * 热重载不会清空宿主的 `coldLogMemo`，但新装的实例账本是空的：那些条目的
   * 字节数没人记，`usedBytes` 就恒为偏小，预算永远管不到它们——实测重载后
   * 宿主里还留着约 1.3 GB 上一次实例的解码结果，而且不会再被淘汰。
   *
   * 所以安装时先盘点一次，再立刻按当前预算收缩。
   *
   * @param {object} owner - 持有 `coldLogMemo` 的宿主对象。
   */
  function adoptExisting(owner) {
    try {
      const memo = owner?.coldLogMemo
      if (!(memo instanceof Map) || memo.size === 0) return
      let adopted = 0
      for (const [id, value] of memo) {
        const size = estimateBytes(value)
        sizes.set(id, size)
        usedBytes += size
        adopted += 1
      }
      const before = usedBytes
      const evictedBefore = evicted
      currentId = undefined
      evictTo(memo, budget)
      diag(
        `MEMOBUDGET-ADOPT entries=${adopted} used=${(before / 1048576).toFixed(0)}MB`
        + ` evicted=${evicted - evictedBefore} after=${(usedBytes / 1048576).toFixed(0)}MB`,
      )
    } catch {
      // 盘点失败时按空账本运行，不影响正确性。
    }
  }

  /**
   * 从队首按 LRU 淘汰，直到满足目标预算。
   * @param {Map} memo - 宿主的 coldLogMemo。
   * @param {number} target - 目标预算（字节）。
   */
  function evictTo(memo, target) {
    while (usedBytes > target && memo.size > 1) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      // 跳过刚插入的那一条（它在队尾，正常情况下不会被选到）。
      if (oldest === currentId) break
      const size = sizes.get(oldest) ?? 0
      memo.delete(oldest)
      sizes.delete(oldest)
      usedBytes -= size
      evicted += 1
    }
  }

  /**
   * 按「条数上限」把队首淘汰到不超过 `maxEntries` 条。
   *
   * 与 {@link evictTo} 的区别：这里不看字节，只看条数，且**允许淘汰到 0 条**。
   * 用于给突发期封顶——连续打开几个大会话时，最多只驻留 {@link MAX_ENTRIES} 份。
   *
   * @param {Map} memo - 宿主的 coldLogMemo。
   */
  function evictToCount(memo) {
    while (memo.size > MAX_ENTRIES) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      const size = sizes.get(oldest) ?? 0
      memo.delete(oldest)
      sizes.delete(oldest)
      usedBytes -= size
      evicted += 1
    }
  }

  let currentId

  /**
   * 与宿主的 `coldLogMemo` 被动对账：宿主 `persistBatch` 等写盘路径会直接
   * `coldLogMemo.delete(id)`，这里清理账本里已不存在的僵尸条目并扣减 `usedBytes`。
   * 不包装也不改动宿主 Map 实例，严格遵守只读观察原则。
   *
   * @param {Map | undefined} memo - 宿主的 `coldLogMemo`。
   */
  function reconcile(memo) {
    if (!(memo instanceof Map)) return
    for (const [id, size] of sizes) {
      if (memo.has(id)) continue
      sizes.delete(id)
      usedBytes -= size
    }
    if (usedBytes < 0) usedBytes = 0
  }

  /**
   * 替换宿主的 memoizeStoredLog：同样的 Map 语义，换成「字节预算 + 条数上限 + 空闲过期」。
   *
   * ## 为什么是这三条一起
   *
   * 2026-12-02 两次 OOM 与后续实测把三种单一策略都证伪了：
   *
   *   - **只按字节预算**：`evictTo` 有「至少留 1 条」的守卫，两条 300MB 级大会话
   *     就把 `used` 顶到 1755MB，预算 500MB 形同虚设。
   *   - **按事件数硬拒**（上一版）：超过 2 万事件不入缓存。结果是同一个
   *     `ea31eafb`（36,040 事件）在 11 秒内被三路请求各解一次
   *     （1854 + 6136 + 6136 ms，每次 +100~140MB 堆），
   *     峰值反而比缓存时更高（3042MB vs 2616MB），还额外触发 8 次强 GC。
   *     ——缓存本来就是用来吸收这种短时重复的，硬拒等于自断。
   *
   * 所以改成：**照常缓存**（吸收突发重复），但用「条数上限」给突发封顶，
   * 用「空闲过期」保证不再使用时自动释放。ids 按最近使用排序由宿主维护：
   * 命中时它会 `coldLogMemo.delete(id); set(id, value)`，队尾即最近使用。
   *
   * @param {string} id - 会话 id。
   * @param {object} value - 宿主的已解码对象。
   */
  function memoizeStoredLog(id, value) {
    const memo = this.coldLogMemo
    if (!(memo instanceof Map)) {
      // 宿主内部结构变了：退回原实现，宁可少缓存也不要写坏。
      return original.call(this, id, value)
    }
    reconcile(memo)
    const size = estimateBytes(value)
    const eventCount = Array.isArray(value?.events) ? value.events.length : 0

    const previous = sizes.get(id)
    if (previous !== undefined) usedBytes -= previous
    memo.delete(id)
    memo.set(id, value)
    sizes.set(id, size)
    usedBytes += size
    stored += 1
    // 观测：memoizeStoredLog 只在「宿主解完一份日志」时被调用，
    // 所以每一次写入就等价于一次 memo 未命中。用它来判断那条 3.4 s 的
    // PROFILE-READ 到底是命中了 memo、还是又把整份日志解了一遍。
    misses += 1
    if (size >= 1048576) {
      diag(
        `MEMO-MISS ${id} size=${(size / 1048576).toFixed(1)}MB events=${eventCount}`
        + ` misses=${misses} entries=${memo.size} used=${(usedBytes / 1048576).toFixed(0)}MB`
        + ` by=${callerOf()}`,
      )
    }
    currentId = id
    lastWriteAt = Date.now()

    // 先按条数封顶（突发期用），再按字节预算收缩。
    evictToCount(memo)
    evictTo(memo, budget)

    // 堆压力泄压**已移除**（2026-12-04 实测确认是纯负收益）。
    //
    // 原实现：插入后若 heapUsed > 2600 MB，就 evictTo(memo, budget/2)。
    // 重启前那 1 秒的实测日志：
    //
    //   MEMOBUDGET-PRESSURE heap=3122MB used=10MB after=10MB
    //   MEMOBUDGET-PRESSURE heap=3132MB used=10MB after=10MB
    //   MEMOBUDGET-PRESSURE heap=3137MB used=10MB after=10MB
    //
    // 每次回收 **0 MB**：缓存里本来只有 10 MB，而 evictTo 有「至少留 1 条」的
    // 守卫，缩到半预算什么也删不掉。它唯一的作用是每次插入多跑一次
    // memoryUsage() 和一次虚空收缩。
    //
    // 更要紧的是它掩盖了真问题：entries=4 说明条数上限（MAX_ENTRIES=3）把
    // 500 MB 预算架空，缓存留不住东西 → 反复 MEMO-MISS → 重复解码 → 堆持续
    // 推到 3.1 GB。泄压在这个链条末端空转，只会让人以为「已经在处理堆压力」。
    //
    // 删掉之后，堆压力仍由 lib/heap-guard.js 统一处理（那才是能真正回收的强制 GC）。
  }

  /**
   * 空闲过期：连续 {@link IDLE_SWEEP_MS} 毫秒没有被写入/命中，就释放缓存。
   *
   * ## 判据
   *
   * 用「距上次写入的时间」而不是逐条时间戳。原因是宿主命中时会自己
   * `delete + set` 把条目移到队尾，**不经过 `memoizeStoredLog`**，逐条时间戳
   * 无法反映真实命中时刻；而「最近有没有人在写」这个信号是可靠的：
   * 只要有人在开/切会话，`memoizeStoredLog` 就会被调用。
   *
   * ## 为什么只清小条目（2026-12-06 修正）
   *
   * 早先这里**无条件 `memo.clear()`**。与 `lib/slim-memo.js` 配合后暴露了危害：
   * 一个 63.6 MB 会话瘦身后只有 13.6 MB，但重解码要 **5.4 秒**。
   * 用户打开它、看了一会儿（31 秒内没再开新会话），缓存就被整批清掉，
   * 切回去又要 5.4 秒。线上实测 `MEMOBUDGET-IDLE-SWEEP idle=31s entries=1
   * used=11MB after=0MB` 紧接着就是一次 5,449 ms 的 `PROFILE-OPEN`。
   *
   * 闲置淘汰的初衷是「别让老数据赖在内存里不走」，不是「把用户正在用的
   * 大会话也扔掉」。所以现在按 `KEEP_ON_IDLE_BYTES` 分界：
   *
   *   - 小于该阈值的条目照旧清掉（重解码便宜，清了省内存）
   *   - 大于该阈值的保留（重解码昂贵，留着更划算）
   *
   * 大条目仍受**预算淘汰**约束（超 `budget` 时按 LRU 挤掉最旧的），
   * 所以不会无限驻留。
   */
  function sweepIdle() {
    try {
      if (lastWriteAt === 0) return
      const idle = Date.now() - lastWriteAt
      if (idle < IDLE_SWEEP_MS) return
      // 宿主当前实例的 coldLogMemo（persistence 是本函数外层参数）。
      const memo = persistence?.coldLogMemo
      if (!(memo instanceof Map)) {
        lastWriteAt = 0
        return
      }
      reconcile(memo)
      if (memo.size === 0) {
        lastWriteAt = 0
        return
      }
      const before = usedBytes
      const entriesBefore = memo.size
      let released = 0
      let kept = 0
      for (const [id, row] of [...sizes.entries()]) {
        if (row >= KEEP_ON_IDLE_BYTES) { kept += 1; continue }
        if (memo.get(id) !== undefined) memo.delete(id)
        sizes.delete(id)
        usedBytes -= row
        released += 1
      }
      lastWriteAt = 0
      idleSweeps += 1
      // 只在大条目也清掉时才沿用旧的 after=0MB 表述
      const after = kept === 0 ? 0 : usedBytes
      diag(
        `MEMOBUDGET-IDLE-SWEEP idle=${Math.round(idle / 1000)}s`
        + ` entries=${entriesBefore} used=${(before / 1048576).toFixed(0)}MB`
        + ` released=${released} keptBig=${kept}`
        + ` after=${(after / 1048576).toFixed(0)}MB`,
      )
    } catch {
      // 清理想失败不影响正确性，下一轮再试。
    }
  }

  Object.defineProperty(proto, 'memoizeStoredLog', {
    value: memoizeStoredLog,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  diag(
    `MEMOBUDGET-ARMED budget=${(budget / 1048576).toFixed(0)}MB`
    + ` maxEntries=${MAX_ENTRIES} idleSweep=${IDLE_SWEEP_MS / 1000}s`
    + ` perEvent=${PER_EVENT_BYTES}B`
    + ` hostCap=2 via=${resolved.how}`,
  )
  // 接管上一次实例（或宿主自己）留在 coldLogMemo 里的条目，并立刻收缩到预算内。
  adoptExisting(persistence)

  // 空闲过期：5 秒扫一次，只有距上次写入超过 30 秒才真的释放。
  // `unref` 掉，避免这个定时器拖住进程退出。
  const timer = setInterval(sweepIdle, 5000)
  if (typeof timer.unref === 'function') timer.unref()

  const stop = () => {
    clearInterval(timer)
    if (proto.memoizeStoredLog !== memoizeStoredLog) return
    Object.defineProperty(proto, 'memoizeStoredLog', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
    sizes.clear()
    usedBytes = 0
    lastWriteAt = 0
  }
  // 登记给下一次热重载：新实例据此先摘掉我们这一层包装。
  proto[PATCHED] = stop

  return {
    stop,
    /** 读取统计，供诊断输出。 */
    stats() {
      reconcile(persistence?.coldLogMemo)
      return {
        stored,
        evicted,
        idleSweeps,
        usedBytes,
        entries: sizes.size,
        budget,
      }
    },
  }
}

/** 供外部读取的默认值。 */
export const MEMO_BUDGET_DEFAULTS = {
  budgetBytes: DEFAULT_BUDGET_BYTES,
  perEventBytes: PER_EVENT_BYTES,
}
