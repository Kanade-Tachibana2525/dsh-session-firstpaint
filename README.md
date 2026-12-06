# dsh-session-firstpaint

冷会话首屏只解压日志尾部若干 zstd 帧就交出快照，完整读取转到后台。

## 问题

冷会话第一次打开时，`SessionController.follow` 先执行 `observeSession(sessionId)`：解压整份日志、逐行 `JSON.parse`、深度冻结、重建 `Session`、跑一遍投影 fold，之后才轮到 `paginate` 分页。

这段时间主线程被同步工作占住，首屏要等数秒，发送和终止按钮同时点不动。

## 利用 zstd 帧独立解码解决首屏等待

zstd 帧带 checksum、可独立解码，帧边界能用纯结构扫描定位。插件替换 `SessionController.prototype.follow`：

1. 先启动原实现的迭代器。它在第一个 `await` 之前就建好 `EventListener`，此后产生的事件进它的缓冲队列；
2. 只读文件最后 4 MB（不足则往前扩 4 倍），从尾部往前逐帧解压，凑够消息数即停；首帧完整性由结构扫描验证；
3. 丢弃原实现那份等价 opening（同一尾部 cursor），只转发它排队中的增量事件。

无预热、无后台任务、不缓存跨请求状态。

## 利用字节预算 LRU 解决会话切换重复解码

宿主把解码结果缓存在 `coldLogMemo`，容量为 `COLD_LOG_MEMO_MAX_ENTRIES = 2`。两个位置在三个以上长会话间切换时互相挤出，切回来重新解码。

`lib/memo-budget.js` 只替换淘汰策略：字节预算 + LRU（默认 1500 MB）。缓存值仍是宿主自己的冻结对象，驱逐只丢引用，`revision` 比对不动。插入后 `heapUsed` 超过高水位（默认 3000 MB）时回收到半预算。

## 利用已冻结对象解决全量深拷贝

`dsh-session-query` 的 `snapshotLive()` 对每个事件做 `structuredClone`。事件本身不可变，四条路径都做过 `deepFreeze`：

| 路径 | 位置 |
|---|---|
| 落盘读取 | `freezeStoredEvents()`，标 `eventState: 'shared-frozen'` |
| 实时追加 | `createAppendEvent()` |
| Session 构造 | `constructor` seed 分支 |
| header | `validateSessionHeader()` |

`lib/fast-load.js` 替换 `SessionCorpus.prototype.load`：全部事件与 header 都已冻结时共享引用，否则退回原实现。每 60 秒输出 `FASTLOAD hits=N coldFallback=M`。

## 利用单飞合并解决并发重复解码

`SessionObservationReader.acquire()` 先查 `cachedEntry()`，未命中就直接 `loadSource()`，**没有 in-flight 合并**。并发进来时每个调用方都看到空缓存，于是各解一遍。打开一个 20 MB / 19,347 事件的会话，实测同一时刻四次整份解码：

| 调用方 | 耗时 |
|---|---|
| `WebController.follow` → `HistoryController.usingObservation` | 4614 ms |
| `ApiSessionAgentController.resume` | 6198 ms |
| `Proxy.list`（网关 RPC） | 9976 ms |
| `dsh-agent-loop`（raceAbort） | 15331 ms |

这些解码是同步切片，尾部读被挤在后面：`EMIT firstpaint=11391ms`（同会话正常 139 ms），整次打开 38.3 s。

`lib/load-flight.js` 给 `loadSource` 加单飞：按会话 id 合并，第一个调用方 decode、其余 join。共享解码**不带调用方 signal**（一个调用方取消不该带走其他人的结果），但每个调用方仍用自己的 signal 决定要不要继续等。实测三路并发合成一次：`LOAD-FLIGHT lead done=4678ms waiters=2`。

## 利用进程内强制回收解决临界堆

两次 OOM 形态相同：几十秒内连开十几个大会话把堆推到 3.8 GB（上限 4192 MB）。

`lib/heap-guard.js` 用 `node:inspector` 的 `HeapProfiler.collectGarbage` 在进程内强制一次全量 mark-compact，不需要 `--expose-gc`、不改启动参数。实测（独立进程）：丢弃引用后强制一次，230 MB → 4 MB，52 ms；后续 8 ms。平时开销只有每 1.5 秒一次 `memoryUsage()`。

采集**无收益时退避**：一次回收 < 32 MB 就把冷却放大十倍（3 s → 30 s → 300 s），堆降到「阈值 − 256 MB」以下时复位。因为饱和态下对象全可达，每次强制回收实测要 2.2–2.5 s 才收回 5–26 MB，每三秒触发一次等于 40% 主线程花在收不动的回收上。

## 用「条数上限 + 空闲过期」管住解码缓存

字节预算原先有 `memo.size > 1` 的守卫，单条超大条目永远留得下：两条大会话把 `used` 顶到 1755 MB，而预算是 500 MB。**没有「不用了就放」的语义**才是老数据赖着不走的根因——条目只在超预算时被挤出，实测能赖几个小时。

中途试过「按事件数硬拒」（>2 万事件不缓存），线上实测证明是错的：打开一个会话并不是只请求一次，`ea31eafb`（36,040 事件）在 **11 秒内被三路请求各解一遍**（1854 + 6136 + 6136 ms，每次 +100~140 MB 堆）。`load-flight` 只能合并同时并发的调用，隔几秒的重复它管不了；缓存正是用来吸收这种短时重复的，硬拒等于自断。结果是峰值反而更高（3042 MB vs 2616 MB）、护栏多打了八次全量回收。

现在三条策略一起用：

| 维度 | 值 | 管什么 |
|---|---|---|
| 字节预算 | 500 MB | 留下哪些条目 |
| 条数上限 | 3 | 突发——连续打开几个大会话 |
| 空闲过期 | 30 秒 | 滞留——最近没有写入就整批释放 |

30 秒的依据就是上面那个突发窗口（同一会话三次解码跨 11 秒）。判据用「距上次写入的时间」而不是逐条时间戳：宿主命中时会自己 `delete + set` 把条目移到队尾、**不经过 `memoizeStoredLog`**，逐条时间戳看不到这次命中。实测释放：

```
MEMOBUDGET-IDLE-SWEEP idle=35s entries=1 used=158MB after=0MB
```

重新安装时会**接管**宿主里已有的条目（`MEMOBUDGET-ADOPT`）：热重载给新实例一个空账本，上一次实例的条目否则再也不会被淘汰。实测 `entries=6 used=980MB evicted=4 after=359MB`。
## 用「成员集合」判据缓存会话列表

`persistence.list()` 每 15 分钟被调用一次，每次 1.27~1.38 秒（1,899 个会话，逐个解压 header 帧）。原先是 15 秒 TTL，永远撞不上，`cacheHits` 恒为 0。

改成推模型：根目录装 `fs.watch`（建立 0.6 ms、1 个句柄），不脏就直接返回缓存，**命中时完全不碰文件系统**。

判据本身才是难点。第一版「任何事件都置脏」在线上实测 90 秒收到 **114 个事件**——全部是正在流式写入的 3 个会话的文件 change，于是缓存永远是脏的。

回到第一性原理：列表的**成员集合只由目录结构决定**。会话文件 append 确实会改变快照里的 `revision` 与 `sizeBytes`，但唯一的消费方 `summarizeCold` 只解构 `header` 与 `formatStatus`：

```js
summarizeCold({ header, formatStatus }) { ... }
```

没有任何人读 `revision`/`sizeBytes`，所以内容写入对列表结果没有影响，让它失效纯属浪费。

实测事件形态（Windows）：

| 动作 | 事件 |
|---|---|
| 会话文件 append | `change` depth=2（`项目\会话目录`）、`change` depth=3（`…\日志`） |
| 新建会话目录 | `change` depth=1（`项目`）、`rename` depth=2（`…\新会话`）、`rename` depth=3 |

所以判据收窄为：**`rename` 一律算，`change` 只在 depth ≤1 时算**。depth=2 的 `change` 只是会话目录 mtime 变化，属于内容而非成员。

安全性：监听器出错则永久置脏；拿不到 `root` 就完全不缓存；取消信号先于缓存判断；另有 15 分钟上限兜住 `tracker.pendingEntries()` 里尚未落盘的会话——最坏情况是列表滞后一个刷新周期，不会永久错误。
## 利用消息窗口收敛解决热开膨胀

原实现热开使用 `maxMessages: 500` + `turnWindow: { minMessages: 50, minTurns: 2 }`。膨胀来自 `minTurns: 2`：大会话单轮即 300+ 事件，500 的硬预算没机会生效。

插件对热开同样接管：去掉 `turnWindow`，`maxMessages` 收到上限。`hasMore` 仍由 `paginate` 如实返回，滚到顶部照常触发 `loadOlder`。

## 利用无渲染节点字段解决快照冗余

以下字段不参与首屏渲染，从快照中移除：

| 字段 | 依据 |
|---|---|
| `assistant/message.data.stream` | 客户端仅 trajectory 取 `firstTokenTime`，置 `[]` 后返回 `undefined`，调用处有 `??` 兜底 |
| `request/header.data.header.tools` | 仅「请求详情」面板使用，消费方为 `Array.isArray(rawTools) ? rawTools : []` |
| `job/registered` / `job/settled` 的 `label` | 工具命令原文，同轮 `tool/call.arguments` 已逐字包含 |
| 同上 `owner` | 恒等于本会话 id |

`job/*` 在客户端没有渲染节点：19 个引用它的文件里只有 `dsh-api-session-controller` 的已知类型白名单包含这两个类型。

`tool/call.arguments` 与 `tool/result.content` 保留。折叠行的摘要由它们算出（`dsh-client-ui-tool` 的 `deriveSummary()` 解析 `argsRaw`，兜底读 `firstLine(argsRaw)`）。本插件丢弃了宿主的完整 opening，尾部窗口是客户端唯一副本，裁掉后展开的工具卡片无法补回。

## 翻页不改写回包

改写 `loadOlder` 返回的页会导致上翻跳页。客户端的 `ChatViewport.historyConsumption()` 在 `native` 分支（用户正在滚动、`overflow-anchor` 可用）不做锚点补偿，依赖浏览器 `overflow-anchor`；同一文件的 `createFlowMotion` 在滚动动效激活时把 `overflowAnchor` 置为 `none`。

`historyRewrite` 默认 `false`，保留 `HISTORY-COST` 与 `HISTORY-PAGE` 两组计时。

## 命中条件

同时满足才走快路径，否则完全透传：

- 地址是普通会话（`kind: 'session'`）；
- `ctx.sessions.get(id) === undefined`；
- `sessionPersistence.stat(id)` 有当前格式代的 `.jsonl.zstd` 产物；
- 尾部解析得到连续且 seq 合法的窗口。

## 首屏契约

| 客户端要求 | 满足方式 |
|---|---|
| 末条记录 seq 等于 opening cursor | cursor 取真实尾部 seq |
| `assistantStream` 必须存在 | 给 `{ revision: 0 }` |
| `projections` 可缺 | 省略字段 |
| 记录连续 | 尾部窗口连续，已校验 seq |

省略 `projections`：`ProjectionValueStore.seed()` 会按 `asOfSeq` 清掉更晚的行，给空 baseline 会抹掉列表阶段已到达的投影值。

## 已知限制

- 投影值要等完整读取跑完才到（`todos` / `plan` / `inbox` / `goal` 等 key 会短暂读 `undefined`）；
- 窗口起点不做 `turn/start` 对齐，可能从一轮对话中间开始显示，往上滚一屏自动补齐；
- 原实现的全量读取仍会发生（省的是首屏等待与尾部读 I/O）。

## 诊断埋点

只读埋点写入 `$DSH_HOME/session-firstpaint.log`（内存缓冲 + 250 ms 批量落盘）。

| 埋点 | 输出行 | 含义 |
|---|---|---|
| 冷开首屏 | `BEGIN` / `HIT` / `EMIT` / `OPENING` | 首屏耗时、读取字节数 |
| 热开窗口 | `WARM` / `WARM-OPEN` | 窗口是否收窄、热开首帧耗时 |
| 主线程卡顿 | `LAG` | 卡顿时长、距冷开的毫秒数 |
| 冷读分段 | `PROFILE` | 读文件 / 解压+parse / 校验+冻结 |
| GC 归因 | `GCS` | 卡顿是否由 GC 引起 |
| 单飞合并 | `LOAD-FLIGHT lead` / `LOAD-FLIGHT join` | 该会话解了几次、几路在等 |
| 解码缓存 | `MEMO-MISS` / `MEMOBUDGET-ADOPT` / `MEMOBUDGET-PRESSURE` | 谁解了多大（含 events 数）、接管了多少旧条目 |
| 空闲释放 | `MEMOBUDGET-IDLE-SWEEP` | 空闲多久后释放、释放了几条多少 MB |
| 列表缓存 | `QUERYFAST list calls=/cacheHits=` / `LIST-WATCH-ERROR` | 列表命中率、监听器是否失效 |
| 强制回收 | `HEAPGUARD-ARMED` / `HEAPGUARD gc` / `HEAPGUARD reset` | 回收前后、耗时、冷却与退避 |

`PROFILE` 通过替换 `readStoredLog` / `decodeStoredLog` / `readZstdPrefix` 得到分段：

```
read            = total − decode
validate+freeze = decode − unzip+parse
```

`GCS` 的 `topGc` 给出最慢的几次 GC，`topStall` 给出最长的主线程阻塞。阈值默认 200 ms（`PROFILE`）/ 300 ms。

## 配置

```yaml
- id: session-firstpaint
  name: dsh-session-firstpaint
  config:
    maxMessages: 80              # 冷开与热开共用的消息上限
    turnWindow: 3                # 首屏窗口轮数（0 = 按消息数硬截）
    turnMinMessages: 20          # 不足就再多吃一轮的阈值
    turnMaxTurns: 4              # 最多吃到的轮数
    memoBudgetMb: 500            # 解码缓存字节预算（另有条数上限 3、空闲 30s 释放）
    memoHeapHighWaterMb: 3000    # 堆压力高水位
    heapGuardMb: 2800            # 超过就强制一次全量 GC
    heapGuardCooldownMs: 3000    # 两次强制 GC 的最小间隔
    heapGuardIntervalMs: 1500    # 堆检查周期
    historyPageEvents: 300       # 翻页统计阈值
    historyTurnMinMessages: 1    # 翻页请求里的 turnWindow.minMessages
    historyTrimStream: true      # 清空翻页回包里的 assistant stream
    historyRewrite: false        # 改写翻页回包（会跳页）
    prefetchMessages: 5          # 首屏预缓存消息数
    prefetchBudgetKb: 8192       # 预缓存内存上限
    prefetchDelayMs: 30000       # 启动后延迟
    profileThresholdMs: 200      # 冷读记录阈值
    stallThresholdMs: 120        # 卡顿阈值
    gcThresholdMs: 150           # GC 阈值
    sample: false                # 一次性 CPU 采样
    sampleWindowMs: 60000
    sampleIntervalUs: 10000
```

## 合并策略

本仓库明确拒绝哪些改动、判定依据、以及第三方 PR 的审查要求，见 [MERGE-POLICY.md](MERGE-POLICY.md)。

要点：只动插件不动宿主；不重新引入已知故障模式；不为了微小性能移除诊断度量；影响面大的行为变更必须单独提案并附竞态测试。

## 停用与还原

```yaml
- id: session-firstpaint
  disabled: true
```

卸载时 `ctx.effect` 的还原函数把 `prototype.follow` 换回原方法。HMR 下旧 fiber 的 cleanup 可能晚于新 fiber 的 apply，因此 `PATCHED` 存还原函数本身：新装载先调用它摘掉旧包装，还原时核对 `proto.follow` 是否仍是自己装的。

`memo-budget` 以 `open` 所在原型为主锚点定位宿主对象，依次尝试 `open` 原型 → 其上层 → 全链 → 实例自身，失败时把原型链写入日志（`MEMOBUDGET-SKIP ... chain=...`），命中时日志带 `via=open-proto`。

## 自测

```sh
node test.mjs
```

八个用例：冷会话命中、已 attach 透传、无产物退回、还原后原型恢复、子代理地址不拦截、配置传入与首屏裁剪字段、冷开记录不被热开覆盖、热开窗口收敛。测试用 `node:zlib` 现场造带 checksum 的同格式日志。

## 性能对比

### 冷开全量解码（被消除的部分）

| 日志 | 解压后 | 事件 | 耗时 |
|---|---|---|---|
| 54.0 MB | 175.7 MB | 63234 | 解压 3.6 s + 解析 2.4 s + 冻结 0.24 s |
| 36.1 MB | 129.6 MB | 44380 | 解压 2.3 s + 解析 1.8 s |

### 首屏

| 日志 | 尾部读 | 首屏事件 | 耗时 |
|---|---|---|---|
| 55.0 MB | 4.00 MB | 295 | 131 ms |
| 61.4 MB | 4.00 MB | 345 | 67 ms |
| 37.2 MB | 4.00 MB | 334 | 84 ms |
| 31.7 MB | 4.00 MB | — | 86 ms |
| 27.4 MB | 4.00 MB | — | 97 ms |

合计磁盘读 20.0 MB，整份读为 212.6 MB。线上 `firstpaint=114–120 ms`，完整读取约 4–6 s。

### 解码缓存

5 个最大会话，按顺序开第二遍：

| | A 61.4 MB | B 57.8 MB | C 43.5 MB | D 41.0 MB | E 28.8 MB |
|---|---|---|---|---|---|
| 宿主（2 条） | 7 ms | 3329 ms | 2687 ms | — | — |
| 1500 MB 预算 | 9 ms | 7 ms | 8 ms | 7 ms | 7 ms |

命中率 2/5 → 5/5。`heapUsed` 峰值 1380 MB（上限 4192 MB），驻留约 4.6 KB/事件（61.4 MB / 78557 事件 → +357 MB）。

4 个最大会话的 CPU 采样（19219 ms）显示命中时省掉的部分：

```
consumeEventLine  7726 ms  40.2%     decodeFrame   2957 ms  15.4%
GC                1464 ms   7.6%     freeze        1144 ms   6.0%
utf8Slice         1049 ms   5.5%     行校验         243 ms   1.3%
```

### 快照裁剪

8 个最大会话的尾部窗口（各 20 条消息）：

| 压缩后 | 事件 | 原始 | 裁剪后 | 比例 |
|---|---|---|---|---|
| 61.4 MB | 159 | 261 KB | 129 KB | 49.4% |
| 57.9 MB | 120 | 380 KB | 137 KB | 36.1% |
| 43.8 MB | 132 | 206 KB | 108 KB | 52.4% |
| 41.0 MB | 116 | 396 KB | 181 KB | 45.7% |
| 28.8 MB | 77 | 114 KB | 68 KB | 59.6% |
| 25.2 MB | 163 | 429 KB | 331 KB | 77.2% |
| 22.3 MB | 111 | 308 KB | 88 KB | 28.6% |
| 20.0 MB | 104 | 127 KB | 63 KB | 49.6% |
| 合计 | — | 2221 KB | 1105 KB | 50.2% |

校验（103 个 job 事件、89 个 `tool/result`、90 个 `tool/call`）：`job.label` 与 `job.owner` 残留 0；`tool/result.content` 保留 89/89；`tool/call.arguments` 保留 89/90（1 个本身为空串）；`tool/ptc-dispatch.arguments` 保留 43/43。

### 热开窗口

| | 500/2轮 | 500/1轮 | 60/无turn窗 |
|---|---|---|---|
| 会话1 | 327 事件 / 1.31 MB | 327 / 1.31 | 345 / 1.37 |
| 会话2 | 749 事件 / 1.68 MB | 749 / 1.68 | 430 / 0.90 |
| 会话3 | 637 事件 / 1.20 MB | 630 / 1.18 | 355 / 0.66 |

配合快照裁剪后：1.31 → 0.91 MB、1.68 → 0.83 MB、1.20 → 0.60 MB。

### 上翻页与首屏的比例

`loadOlder` 的参数是客户端常量（`maxMessages: 500` + `minTurns: 2`），插件不改写这一页。首屏窗口压得越小，第一次上翻需要一次性插入的量相对首屏就越大；插入量越高，浏览器 `overflow-anchor` 越容易在快速滚动时放弃锚定。

4 个最大会话，按 `maxMessages` 遍历：

| maxMessages | 首屏事件 | 首屏 KB | 首次上翻事件 | 上翻 KB | 上翻/首屏 |
|---|---|---|---|---|---|
| 20 | 123 | 460 | 335 | 1401 | 3.27x |
| 50 | 312 | 1094 | 449 | 1784 | 1.50x |
| 80 | 495 | 1619 | 491 | 2145 | 1.17x |
| 120 | 755 | 2370 | 435 | 1211 | 0.49x |
| 200 | 1263 | 4028 | 571 | 1551 | 0.48x |
| 500 | 3087 | 10796 | 387 | 1140 | 0.14x |

取 80：倍数降到 1.17x，首屏仍有 121 ms，读字节不变（尾部窗口本来就是 4 MB）。

| maxMessages | 首屏事件 | payload | 读字节 | 解码帧 | 耗时 |
|---|---|---|---|---|---|
| 20 | 122 | 129 KB | 4096 KB | 70 | 51 ms |
| 50 | 308 | 346 KB | 4096 KB | 165 | 83 ms |
| 80 | 489 | 533 KB | 4096 KB | 271 | 121 ms |
| 120 | 751 | 949 KB | 4096 KB | 408 | 150 ms |

### 深拷贝

33 MB / 43950 事件会话：

| 做法 | 耗时 | 堆 |
|---|---|---|
| `structuredClone` 全部事件 | 1441～2243 ms | +418 MB |
| 共享同一批引用 | 2 ms | +0 |
