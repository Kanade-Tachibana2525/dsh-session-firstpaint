# dsh-session-firstpaint

DSH 会话读写的加速与省内存补丁。纯运行时原型补丁，不改宿主任何包文件，卸载即还原。

本仓库分两个版本，共用同一套代码主干：

| | 基础版 | 进阶版（当前 `main`） |
|---|---|---|
| 目标 | 打开快 | 打开快 **且** 省内存 |
| 缓存里存什么 | 全量事件 | 结构 + 按需回盘正文 |
| 单会话缓存占用 | 19.1 MB | 结构态（实测 73,186 事件 409.5 MB → 27.1 MB） |
| 堆峰值 | 不降（= 全量解码峰值） | 视调用模式而定，见「内存：先看结论的边界」 |
| 代价 | 无 | 首次补正文多一次尾部回盘（0.1–1.6 s） |
| 取得方式 | `git checkout 5464eb0` | 默认 |

---

# 一、基础版：纯加速

只解决"打开慢"，不改变内存占用。

冷会话第一次打开时，`SessionController.follow` 先执行 `observeSession(sessionId)`：解压整份日志、逐行 `JSON.parse`、深度冻结、重建 `Session`、跑一遍投影 fold，之后才轮到 `paginate` 分页。这段时间主线程被同步工作占住。

## 利用 zstd 帧独立解码解决首屏等待，快 33–50×

zstd 帧带 checksum、可独立解码，帧边界能用纯结构扫描定位。插件替换 `SessionController.prototype.follow`：

1. 先启动原实现的迭代器。它在第一个 `await` 之前就建好 `EventListener`，此后产生的事件进它的缓冲队列；
2. 只读文件最后 4 MB（不足则往前扩 4 倍），从尾部往前逐帧解压，凑够消息数即停；首帧完整性由结构扫描验证；
3. 丢弃原实现那份等价 opening（同一尾部 cursor），只转发它排队中的增量事件。

无预热、无后台任务、不缓存跨请求状态。

| 日志 | 尾部读 | 首屏事件 | 耗时 |
|---|---|---|---|
| 55.0 MB | 4.00 MB | 295 | 131 ms |
| 61.4 MB | 4.00 MB | 345 | 67 ms |
| 37.2 MB | 4.00 MB | 334 | 84 ms |
| 27.4 MB | 4.00 MB | — | 97 ms |

合计磁盘读 20.0 MB，而整份读是 212.6 MB。线上 `firstpaint=114–120 ms`，完整读取约 4–6 s。

## 利用字节预算 LRU + 条数上限 + 空闲过期解决会话切换重复解码，快 380–475×

宿主把解码结果缓存在 `coldLogMemo`，容量为 `COLD_LOG_MEMO_MAX_ENTRIES = 2`。在三个以上长会话间切换时互相挤出，切回来重新解码。

5 个最大会话，按顺序开第二遍：

| | A 61.4 MB | B 57.8 MB | C 43.5 MB | D 41.0 MB | E 28.8 MB |
|---|---|---|---|---|---|
| 宿主（2 条） | 7 ms | 3329 ms | 2687 ms | — | — |
| 插件 | 9 ms | 7 ms | 8 ms | 7 ms | 7 ms |

命中率 2/5 → 5/5。

只有字节预算是不够的。原实现有 `memo.size > 1` 的守卫，单条超大条目永远留得下：两条大会话把 `used` 顶到 1755 MB，而预算是 500 MB。**没有"不用了就放"的语义**才是老数据赖着不走的根因，条目只在超预算时被挤出，实测能赖几个小时。

中途试过"按事件数硬拒"（>2 万事件不缓存），线上实测证明是错的：打开一个会话并不是只请求一次，`ea31eafb`（36,040 事件）在 **11 秒内被三路请求各解一遍**（1854 + 6136 + 6136 ms，每次 +100~140 MB 堆）。单飞合并只能合并同时并发的调用，隔几秒的重复它管不了；缓存正是用来吸收这种短时重复的，硬拒等于自断。结果是峰值反而更高（3042 MB vs 2616 MB）、护栏多打了八次全量回收。

现在三条策略一起用：

| 维度 | 值 | 管什么 |
|---|---|---|
| 字节预算 | 500 MB | 留下哪些条目 |
| 条数上限 | 3 | 突发——连续打开几个大会话 |
| 空闲过期 | 30 秒 | 滞留——最近没有写入就整批释放 |

30 秒的依据就是上面那个突发窗口（同一会话三次解码跨 11 秒）。判据用"距上次写入的时间"而不是逐条时间戳：宿主命中时会自己 `delete + set` 把条目移到队尾、**不经过 `memoizeStoredLog`**，逐条时间戳看不到这次命中。

```
MEMOBUDGET-IDLE-SWEEP idle=31s entries=64 used=333MB after=0MB
```

热重载时会**接管**宿主里已有的条目（`MEMOBUDGET-ADOPT`）：新实例拿到空账本，上一次实例的条目否则再也不会被淘汰。实测每次 HMR 都接管到当次残留的条目，例如 `MEMOBUDGET-ADOPT entries=1 used=11MB evicted=0 after=11MB`。

## 利用单飞合并解决并发重复解码，四次并发解码从 8.6–15.3 s 降到 4.7 s

`SessionObservationReader.acquire()` 先查 `cachedEntry()`，未命中就直接 `loadSource()`，**没有 in-flight 合并**。并发进来时每个调用方都看到空缓存，于是各解一遍。打开一个 20 MB / 19,347 事件的会话，实测同一时刻四次整份解码：

| 调用方 | 耗时 |
|---|---|
| `WebController.follow` → `HistoryController.usingObservation` | 4614 ms |
| `ApiSessionAgentController.resume` | 6198 ms |
| `Proxy.list`（网关 RPC） | 9976 ms |
| `dsh-agent-loop`（raceAbort） | 15331 ms |

这些解码是同步切片，尾部读被挤在后面：`EMIT firstpaint=11391ms`（同会话正常 139 ms），整次打开 38.3 s。

`lib/load-flight.js` 给 `loadSource` 加单飞：按会话 id 合并，第一个调用方 decode、其余 join。共享解码**不带调用方 signal**（一个调用方取消不该带走其他人的结果），但每个调用方仍用自己的 signal 决定要不要继续等。实测三路并发合成一次：`LOAD-FLIGHT lead done=4678ms waiters=2`。

## 利用已冻结对象共享引用解决全量深拷贝，快 720–1121×、零堆增长

`dsh-session-query` 的 `snapshotLive()` 对每个事件做 `structuredClone`。事件本身不可变，四条路径都做过 `deepFreeze`：

| 路径 | 位置 |
|---|---|
| 落盘读取 | `freezeStoredEvents()`，标 `eventState: 'shared-frozen'` |
| 实时追加 | `createAppendEvent()` |
| Session 构造 | `constructor` seed 分支 |
| header | `validateSessionHeader()` |

`lib/fast-load.js` 替换 `SessionCorpus.prototype.load`：冻结的事件共享引用，未冻结的才 `structuredClone`。

33 MB / 43,950 事件会话：

| 做法 | 耗时 | 堆 |
|---|---|---|
| `structuredClone` 全部事件 | 1441～2243 ms | +418 MB |
| 共享同一批引用 | 2 ms | +0 |

## 利用进程内强制 mark-compact 解决临界堆 OOM，回收 57×、耗时 52 ms

两次 OOM 形态相同：几十秒内连开十几个大会话把堆推到 3.8 GB（上限 4192 MB）。

`lib/heap-guard.js` 用 `node:inspector` 的 `HeapProfiler.collectGarbage` 在进程内强制一次全量 mark-compact，不需要 `--expose-gc`、不改启动参数。实测（独立进程）：丢弃引用后强制一次，230 MB → 4 MB，52 ms；后续 8 ms。平时开销只有每 1.5 秒一次 `memoryUsage()`。

采集**无收益时退避**：回收量 < 128 MB 且回收率 < 5% 时判为无收益，冷却按十倍递增（3 s → 30 s → 300 s），堆降到"阈值 − 64 MB"以下时复位。因为饱和态下对象全可达，每次强制回收实测要 2.2–2.5 s 才收回 5–26 MB，每三秒触发一次等于 40% 主线程花在收不动的回收上。

## 利用推模型 + 成员集合判据解决列表缓存失效，1.27–1.38 s 降到 0 ms

`persistence.list()` 每 15 分钟被调用一次，每次 1.27~1.38 秒（1,899 个会话，逐个解压 header 帧）。原先是 15 秒 TTL，永远撞不上，`cacheHits` 恒为 0。

改成推模型：根目录装 `fs.watch`（建立 0.6 ms、1 个句柄），不脏就直接返回缓存，**命中时完全不碰文件系统**。

判据本身才是难点。第一版"任何事件都置脏"在线上实测 90 秒收到 **114 个事件**——全是正在流式写入的 3 个会话的文件 change，于是缓存永远是脏的。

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

所以判据收窄为：**`rename` 一律算，`change` 只在 depth ≤1 时算**。

安全性：监听器出错则永久置脏；拿不到 `root` 就完全不缓存；取消信号先于缓存判断；另有 15 分钟上限兜住尚未落盘的会话。

## 利用消息窗口收敛解决热开膨胀，payload 减 30–46%

原实现热开使用 `maxMessages: 500` + `turnWindow: { minMessages: 50, minTurns: 2 }`。膨胀来自 `minTurns: 2`：大会话单轮即 300+ 事件，500 的硬预算没机会生效。

插件对热开同样接管：去掉 `turnWindow`，`maxMessages` 收到上限。`hasMore` 仍由 `paginate` 如实返回，滚到顶部照常触发 `loadOlder`。

| | 500/2轮 | 500/1轮 | 60/无turn窗 |
|---|---|---|---|
| 会话1 | 327 事件 / 1.31 MB | 327 / 1.31 | 345 / 1.37 |
| 会话2 | 749 事件 / 1.68 MB | 749 / 1.68 | 430 / 0.90 |
| 会话3 | 637 事件 / 1.20 MB | 630 / 1.18 | 355 / 0.66 |

## 利用无渲染节点字段解决快照冗余，payload 减 50.2%

以下字段不参与首屏渲染，从快照中移除：

| 字段 | 依据 |
|---|---|
| `assistant/message.data.stream` | 客户端仅 trajectory 取 `firstTokenTime`，置 `[]` 后返回 `undefined`，调用处有 `??` 兜底 |
| `request/header.data.header.tools` | 仅"请求详情"面板使用，消费方为 `Array.isArray(rawTools) ? rawTools : []` |
| `job/registered` / `job/settled` 的 `label` | 工具命令原文，同轮 `tool/call.arguments` 已逐字包含 |
| 同上 `owner` | 恒等于本会话 id |

8 个最大会话的尾部窗口（各 20 条消息）：合计 2221 KB → 1105 KB（50.2%）。

`tool/call.arguments` 与 `tool/result.content` **保留**。折叠行的摘要由它们算出（`dsh-client-ui-tool` 的 `deriveSummary()` 解析 `argsRaw`），且本插件丢弃了宿主的完整 opening，尾部窗口是客户端唯一副本，裁掉后展开的工具卡片无法补回。

---

# 二、进阶版：省内存

在基础版之上，把解码缓存从"存正文"改成"存结构 + 按需回盘"。

## 利用结构化缓存解决正文常驻，堆从 409.5 MB 降到 27.1 MB（15.1×）

基础版把解码缓存从 2 条扩到 500 MB 预算，反而让更多正文常驻。实测一个 63.6 MB / 73,186 事件的会话：

| | 事件数 | JSON | 堆 |
|---|---|---|---|
| 全量 | 73,186 | 195.6 MB | **409.5 MB** |
| 瘦身 | 73,186 | 67.0 MB | **27.1 MB** |

99% 的体积在 `data` 上，而 `foldSurface` 只需要 `type` / `seq` / `surfaceOp` / `sourceEventSeqs`。

## 三步改造

### 1. `lib/slim-events.js` —— 利用按块白名单解决缓存体积，JSON 降到 34.3%

在宿主 `memoizeStoredLog`（`persistence-jsonl:2847`）处接入。宿主的顺序是：

```
readZstdPrefix          ← 全量解码
validateStoredEvents    ← 用完整事件校验（此处还没瘦身，正确）
freezeStoredEvents      ← 深冻结
memoizeStoredLog        ← 存入 coldLogMemo  ← 插在这里
```

前面的校验全部针对完整事件，不受影响；之后所有从 memo 取数据的路径拿到瘦身事件。

瘦身规则是**按块类型白名单**：

```js
const TRIMMABLE_BLOCK_TYPES = new Set(['text', 'reasoning'])
```

只有 `text` / `reasoning` 的正文被清空，`image` / `tool-call` / `tool-addition` / `tool-removal` / 未知类型一律原样保留。

这条规则是两次线上事故换来的。第一版是 allowlist：只保留观察到 `foldSurface` 需要的字段。离线检查全过（`nodes`、`replacements`、`derived`、`toolHistory` 全部逐字节一致），上线第一条消息就返回：

```
{"code":"empty_message_content","param":"messages[1].content"}
```

以及更早的 `messages is not iterable`。`hasPromptRequest`（`dsh-api-session-controller:965`）会遍历 `agent/inbox/spliced.data.inserted`，被 allowlist 丢掉了。

第二版改成"保留 tool 块、其余整段替换成占位文本"，结果 `image` 块被删，`image/offload` 校验失败：

```
invalid seed event at index 9625: image/offload: image index 0 does not exist
```

整个会话无法 resume。该会话实测块构成：

| 块类型 | 数量 | 总体积 | 占比 |
|---|---|---|---|
| `text` | 16,479 | 14.39 MB | 41.4% |
| `tool-call` | 10,562 | 12.95 MB | 37.3% |
| `reasoning` | 3,552 | 7.26 MB | 20.9% |
| `image` | 761 | 0.15 MB | 0.4% |

`image` 只占 0.4% —— 精简它省不了什么，却能毁掉整个会话。

### 2. `lib/slim-memo.js` —— 利用深冻结解决瘦身结果被整份深拷贝，克隆数降到 0

包装 `memoizeStoredLog`，把 `stored.events` 换成瘦身版本再交给原实现。必须装在 `memo-budget` **外层**：`memo-budget` 用 `estimateBytes` 算体积，只有它拿到的 `events` 已经是瘦身的，才会按 200 B/条而不是 4600 B/条记账。

**瘦身结果必须深冻结**，这不是洁癖：

```js
if (Object.isFrozen(event)) { shared += 1; mapped.push(event) }
else { cloned += 1; mapped.push(structuredClone(event)) }
```

`slimEvents` 产出全新对象，天生未冻结。只冻结外层数组不够——判定看的是**每个事件**。实测：

```
只冻结数组:  shared=0        cloned=100191
深冻结:      shared=100191   cloned=0
```

未冻结时每个事件都走 `structuredClone`，线上实测 `shared=7756 cloned=766844`，那 76 万次深拷贝把堆从 2,085 MB 顶到 2,375 MB，再被 GC 清回 763 MB。**尖峰是垃圾不是驻留，但它把瘦身省下的 302 MB 基本吃掉。**

`lib/utils.js` 的 `freezeStoredEvent` / `freezeStoredEvents` 照抄宿主 `freezeStoredEvent` 的形状——迭代待办栈，不用递归，深工具参数不会爆栈。

### 3. `lib/surface-body.js` —— 利用 surface 节点尾部集中解决正文回盘，快 10–41×

`Session.deriveMessages()`（`types/index.js:858`）**直接读 `this.log[seq]`**，绕过 `snapshotEvents`。所以任何挂在 `snapshotEvents` 上的补正文都无效，必须挂 `SessionStore.prepare`。

关键观测（13 个大会话）：surface 节点只占全部事件的 0.4%–3.8%，且 **100% 落在最后 10%–30%**。所以按它们的 min–max 跨度回盘很便宜：

| 会话 | 全量回盘 | 只回盘 surface 跨度 | 加速 |
|---|---|---|---|
| c6fe563f（99,529 条 / 72 MB） | 6,673 ms | **541 ms** | 12× |
| 8a18bdc6（73,186 条 / 64 MB） | 5,874 ms | **142 ms** | 41× |
| 759b2019（63,602 条 / 55 MB） | 4,609 ms | **463 ms** | 10× |
| 67aa8cad（72,247 条 / 54 MB） | 4,406 ms | **326 ms** | 14× |

替换 `log[seq]` 之后必须把 `derived` / `derivedNodes` / `derivedGeneration` 一并重置，否则 `deriveMessages()` 会因 `derivedNodes` 已到 `nodes.length` 而跳过重算，返回旧的占位结果。

回盘拿到的事件也要用同一个 `freezeStoredEvent` 深冻结——这里早先是个只冻结到 block 层的本地函数，导致补完正文的事件全部走深拷贝分支。

### 4. `lib/write-guard.js` —— 利用写盘前逐条回盘校验解决不可逆损坏，正常路径零开销

宿主的写盘入口（`persistence-jsonl:2921 persistBatch` / `:3203 materialize`）接收调用方传来的一批事件。若那批事件来自被瘦身的 `session.log`，空正文会被**永久写进 `session.v4.jsonl.zstd`**——不可逆损坏。

风险点：`agent-loop:1676` 的 `session.snapshotEvents(stored.storedCount)` 直接切 `session.log`，然后 `handle.append(suffix)` 落盘。

本层在写盘前逐条检查：发现占位正文就按 seq 从磁盘回盘替换；读不到就把该条从批次剔除并告警——**宁可少写一条，不可写坏一条**。正常发消息的批次是 1~2 条新事件（不含占位），零开销。

## 进阶版实测

### 瘦身效果

| | 事件数 | JSON | 堆 |
|---|---|---|---|
| 全量 | 73,186 | 195.6 MB | 409.5 MB |
| 瘦身 | 73,186 | 67.0 MB | **27.1 MB** |

瘦身事件集合从 `foldSurface` 的角度与完整版**逐字节相同**（`nodes` / `replacements` 在三个会话上比较一致）。

### 内存：先看结论的边界

这里必须说清楚一件事：**瘦身省的是"缓存里存什么"，不是"峰值有多高"**。

同一次进程运行（40 分钟 / 400+ 采样点），按加载的版本切分：

| 时期 | 采样点 | 峰值 | 均值 | P50 | P90 |
|---|---|---|---|---|---|
| 0.5.1 无冻结 | 148 | 2,375 MB | 885 MB | 782 | 1,292 |
| 0.5.2 slim 冻结 | 86 | 1,710 MB | 946 MB | 962 | 1,266 |
| 0.5.3 全冻结 | 180 | 2,310 MB | 1,216 MB | 1,175 | 1,460 |

**0.5.3 期的均值反而最高。** 原因是残余状态，不是新代码退化：

```
20:47:35  FASTLOAD-CLONE id=session-a84d0598 cloned=43189
20:47:45  FASTLOAD-CLONE id=session-a84d0598 cloned=43189   ← 10 秒内又整份克隆一次
20:47:46  heap=2043MB
```

`a84d0598`（43,189 条）和 `c6fe563f`（99,430 条）是在进程启动的**第 68 秒**解码的，当时加载的还是 0.5.1，没有深度冻结。它们的内存对象不会因为热重载而重建——每次切回这两个会话，`live` 路径就整份克隆一次。

把 0.5.3 期按"当分钟是否发生克隆"拆开：

| | 采样点 | 峰值 | 均值 |
|---|---|---|---|
| 有克隆的分钟 | 152 | 2,310 MB | 1,244 MB |
| 无克隆的分钟 | 30 | 1,463 MB | 1,049 MB |

也就是说：**只有在两个旧会话被反复克隆时，内存才会冲到 2 GB 以上。** 其余时间峰值 1,463 MB。

### 干净环境的预期

同一进程里，0.5.3 加载后新解码的 5 个会话（`759b2019` / `2a077d04` / `67aa8cad` / `86cab85f` / `7cfcd6b0`）**从未出现克隆**，说明冻结点确实补全了。

要得到纯净的对比，需要重启一次让所有会话重新解码。这一点本文档不给出"重启后一定降到 X MB"的承诺——没有测过就是没有测过。

### 回盘成本

```
SURFACEBODY prepared=5 slimSeeds=5 loaded=5 failed=0 | nodes=4725 replaced=2530 cost=1589ms
```

4,725 个 surface 节点里补 2,530 个，1.6 秒。相比该会话全量解码的 7.4 秒仍是 4.6 倍加速，但比基础版（不回盘）慢。这是进阶版唯一新增的延迟。
# 三、两版共用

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

省略 `projections` 是有原因的：`ProjectionValueStore.seed()` 会按 `asOfSeq` 清掉更晚的行，给空 baseline 会抹掉列表阶段已到达的投影值。

## 已知限制

- 投影值要等完整读取跑完才到（`todos` / `plan` / `inbox` / `goal` 等 key 会短暂读 `undefined`）；
- 窗口起点不做 `turn/start` 对齐，可能从一轮对话中间开始显示，往上滚一屏自动补齐；
- 原实现的全量读取仍会发生（省的是首屏等待与尾部读 I/O）；
- **进阶版**：首次打开大会话会多一次 0.1–1.6 秒的尾部回盘（只补 surface 节点）。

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
| 解码缓存 | `MEMO-MISS` / `MEMOBUDGET-ADOPT` / `MEMOBUDGET-PRESSURE` | 谁解了多大、接管了多少旧条目 |
| 空闲释放 | `MEMOBUDGET-IDLE-SWEEP` | 空闲多久后释放、释放了几条多少 MB |
| 列表缓存 | `QUERYFAST list calls=/cacheHits=` / `LIST-WATCH-ERROR` | 列表命中率、监听器是否失效 |
| 强制回收 | `HEAPGUARD-ARMED` / `HEAPGUARD gc` / `HEAPGUARD reset` | 回收前后、耗时、冷却与退避 |
| 冻结共享 | `FASTLOAD live=/cold=/shared=/cloned=` | 走了哪条路径、克隆了多少事件 |
| 克隆归因 | `FASTLOAD-CLONE ... by type:count` | 未冻结事件按类型分布，只在 `cloned > 0` 时输出 |
| 瘦身 | `SLIMMEMO stored=/slimmed=/saved=` | 瘦身了几条、省了多少 MB |
| 正文回盘 | `SURFACEBODY nodes=/need=/replaced=/span=` | 补了多少个节点、跨多大区间、耗时 |
| 写盘防护 | `WRITEGUARD` | 是否拦截了空正文写盘 |

`PROFILE` 通过替换 `readStoredLog` / `decodeStoredLog` / `readZstdPrefix` 得到分段：

```
read            = total − decode
validate+freeze = decode − unzip+parse
```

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
    windowEnabled: false         # 日志滑窗（v4-dual，影响所有读历史的宿主插件）
    windowEvents: 2000
    profileThresholdMs: 200      # 冷读记录阈值
    stallThresholdMs: 120        # 卡顿阈值
    gcThresholdMs: 150           # GC 阈值
    sample: false                # 一次性 CPU 采样
    sampleWindowMs: 60000
    sampleIntervalUs: 10000
```

进阶版的瘦身/回盘/写盘防护**没有开关**，装上即生效。

## 停用与还原

```yaml
- id: session-firstpaint
  disabled: true
```

卸载时 `ctx.effect` 的还原函数把补丁换回原方法。HMR 下旧 fiber 的 cleanup 可能晚于新 fiber 的 apply，因此 `PATCHED` 存还原函数本身：新装载先调用它摘掉旧包装，还原时核对原型方法是否仍是自己装的。

`memo-budget` 以 `open` 所在原型为主锚点定位宿主对象，依次尝试 `open` 原型 → 其上层 → 全链 → 实例自身，失败时把原型链写入日志（`MEMOBUDGET-SKIP ... chain=...`），命中时日志带 `via=open-proto`。

## 自测

```sh
node test.mjs     # 26 个离线用例，不进宿主
node e2e.mjs      # 20 项真实宿主验证，需要本机装了 dsh
```

`test.mjs` 用 `node:zlib` 现场造带 checksum 的同格式日志，覆盖：冷会话命中、已 attach 透传、无产物退回、还原后原型恢复、子代理地址不拦截、配置传入与首屏裁剪、冷开记录、热开窗口收敛，以及 0.5.5 修的瘦身标记、导出/Fork 补正文、写盘拒写、HMR 不叠包、memo 对账、heap-guard 让路、负缓存与分帧。

`e2e.mjs` 用**已安装的宿主包**起一个 Cordis Context，把 1~3 个真实大会话复制到临时目录后跑：

- 瘦身事件必须通过宿主 `Reflect.ownKeys` / `isJsonValue` / `materializeAppendBatch`
- ZIP/JSONL 导出与 Markdown 导出的正文必须完整，而 `coldLogMemo` 仍是瘦身态
- Fork 观察到的 seed 必须能直接 `Session.create`
- 普通 `observeSession` 仍走瘦身（不为 Fork 拖慢全量），surface 节点正文已补
- 找不到真身时写盘必须被拒
- 未闭合 turn 的收尾事件不能丢

宿主位置按 `DSH_INSTALL_DIR` → `npm root -g` → 常见全局目录解析，找不到时打印 `SKIP` 并以 0 退出。

## 合并策略

本仓库明确拒绝哪些改动、判定依据、以及第三方 PR 的审查要求，见 [MERGE-POLICY.md](MERGE-POLICY.md)。

要点：只动插件不动宿主；不重新引入已知故障模式；不为了微小性能移除诊断度量；影响面大的行为变更必须单独提案并附竞态测试。

## 风险清单

按"会不会毁数据"排序。前四条是**不可逆**的，改动时优先核对。

### 一、不可逆：写坏会话文件

| 风险 | 触发条件 | 防护 |
|---|---|---|
| 空正文被写盘 | 写盘批次来自被瘦身的 `session.log`（`agent-loop:1676` 会直接切 log 再 append） | `lib/write-guard.js` 逐条回盘替换，读不到就**拒写报错**（不再剔除，避免 seq 断层） |
| 整份重压成单帧 | 修文件时把多帧合并 | 只重压受影响的帧，其余字节原样拷贝 |
| `seq` 断号或重号 | 插删事件后没重编号 | 写入前校验 `seq === 行号-1` |
| 帧 0 不是单行 | header 与事件混帧 | 帧 0 恒为一行 header，以 `\n` 结尾 |

改会话文件的铁律：先备份 → 只改受影响帧 → 写临时文件 → 用宿主 `Session.fromRestore` 验证通过 → 原子替换。

### 二、不可逆：破坏会话可读性

| 风险 | 触发条件 | 防护 |
|---|---|---|
| `image` 块被删 | 瘦身整段替换 content | 按块白名单，只清 `text`/`reasoning` |
| `imageIndexes` 语义误判 | 把它当 content 数组下标（实为「第几张图」） | 用宿主 `imageOffloadProjection.project()` 回放验证 |
| `content` 变成 `undefined` | `delete` 或 `= undefined` 清字段 | 数组字段清成 `[]`，类型不变 |
| 多块空正文不回盘 | 检测侧仍用单块判断 | 判据为"所有块都是空 text/reasoning" |

`image` 只占 0.4% 体积，却能让整个会话无法 resume——**收益极小的瘦身不做**。

### 三、OOM 与堆压力

| 风险 | 触发条件 | 防护 |
|---|---|---|
| 峰值冲到 V8 上限 | 几十秒内连开十几个大会话（实测 3.8 GB / 4192 MB） | `heap-guard` 强制 mark-compact，2800 MB 触发 |
| 强制 GC 本身吃满主线程 | 饱和态下每次回收要 2.2–2.5 s 才收回 5–26 MB | 回收量 < 128 MB 且回收率 < 5% 判为无收益，冷却十倍递增（3 s → 30 s → 300 s） |
| 缓存条目赖着不走 | 只在超预算时淘汰，实测能赖几小时 | 条数上限 3 + 空闲 30 s 整批释放 |
| 瘦身结果未冻结 → 整份深拷贝 | `slimEvents` 产出新对象，天生未冻结 | `freezeStoredEvent` 深冻结后再入 memo |
| 回盘事件未深冻结 | 用了只冻结到 block 层的本地实现 | 统一用 `utils.freezeStoredEvent` |
| 堆高时热重载 | 进程 Private≈4.0 GB / heap≈3.5 GB 时做 profile HMR 会 OOM 崩掉 | 此时禁止连续改配置触发重载 |

`detach()` 不是内存解救方案：它等于 `store.delete(id)` + `emitDisposed`，客户端会收到 disposed 并把会话从列表移除。实测 `EVICT acted=4` 后堆反而从 2974 MB 涨到 3515 MB。

### 四、行为错误（可恢复，但难排查）

| 风险 | 触发条件 | 防护 |
|---|---|---|
| 并发 open 被误伤 | 新 open 就 abort 上一个冷 open | 只中止 `clientSignal?.aborted === true` 的旧流 |
| 单个调用方取消带走其他人 | 共享解码绑了调用方 signal | 共享解码不带 signal，各自 `raceAbort` |
| 上翻页跳页 | 改写 `loadOlder` 回包 | `historyRewrite` 默认 false |
| 列表缓存永远脏 | 任何事件都置脏（实测 90 s 收到 114 个事件） | `rename` 全算，`change` 只看 depth ≤1 |
| 投影值被抹掉 | 首屏给空 `projections` baseline | 省略字段，不传空值 |
| 热开窗口膨胀 | 保留 `turnWindow.minTurns: 2` | 去掉 `turnWindow`，`maxMessages` 收上限 |

### 五、性能回归

| 风险 | 触发条件 | 防护 |
|---|---|---|
| 按事件数硬拒缓存 | 「>2 万事件不缓存」 | 已实测证伪：峰值反而更高（3042 vs 2616 MB） |
| 关键路径同步 I/O | 每行 `statSync` + `appendFileSync` | 内存缓冲 + 250 ms 批量落盘 |
| 深拷贝 anchor 触发滚动异常 | 首屏窗口过小，首次上翻插入量倍数过大 | `maxMessages: 80`（上翻/首屏 1.17×） |

### 六、环境相关

| 风险 | 说明 |
|---|---|
| 日志时间戳是 UTC | 看时间线时先换算本地时区，否则会误判事件顺序 |
| 热重载换不掉内存对象 | 已解码的 Session 不会因 HMR 重建；旧代码解码的对象会一直持有到进程重启 |
| 诊断日志无输出 | 插件未加载（`disabled: true`）或 `apply` 未执行，先查 `INSTALL` 行 |

## 版本历史

完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。

| 版本 | 内容 |
|---|---|
| 0.5.3 | `surface-body` 改用宿主同款深冻结 |
| 0.5.2 | `slim-memo` 深冻结瘦身结果 |
| 0.5.1 | 多块空正文重填（400 修复）、`content` 清成 `[]` |
| 0.5.0 | 结构化缓存 + 按需回盘（进阶版起点） |
| 0.4.5 | 移除投影快捷路径（基础版最后状态） |
| 0.4.4 | 回退引用计数取消 |
| 0.4.3 | 部分合并 PR #1（仅 bug 修复） |