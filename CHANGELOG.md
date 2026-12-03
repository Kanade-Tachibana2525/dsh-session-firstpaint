# Changelog

## 0.4.5

### Removes the projection fast path — it broke subagent loading

A path that skipped the full decode when only projections were needed, since
`listChildren` reads nothing but `projections.values.subagentCatalog`. Measured
justification was strong: 198 subagent child sessions all had `subagentCatalog`
in the projection cache, and decoding them all costs about 840 MB of heap for a
few dozen catalogue rows.

The implementation replaced `SessionObservationReader.read()` wholesale. That
method is the single entry point behind `observeSession`, shared by 13 call
sites. Unit tests covered the `listChildren` path (8/8) but not the rest.

On the live profile: **opening a session reported "无法加载子智能体" for part of
the subagent list**, and the plugin logged no violations — the failure was
inside a blind spot, not a path the allowlist covered.

Most likely cause: `subagentCatalog` is not among the wire-visible projections
that `viewCheckpoint` exposes (`hydrate()` skips registrations with
`def.wire === undefined`), so the returned `projections` had no such key at all.

Removed outright — module, import and mount — rather than left disabled, so it
cannot be re-enabled by accident. Recorded as rule 3 of MERGE-POLICY.md: do not
replace a host's single-entry method; if it must be replaced, enumerate every
caller and verify every field they read.

### Also removed: diagnostic caller capture in `load-flight`

The `LOAD-FLIGHT who` line (stack capture at `loadSource` entry, capped at 400
leads) was added to identify what was driving the decode bursts. It did its job
well enough to show the bursts coincide with user-driven session switching
(`WARM-BURST switches=1`), not background polling. With the projection path gone
there is no consumer for it, so it was removed to keep the hot path clean.

### State after this release

| item | state |
|---|---|
| ref-counted cancellation | reverted in 0.4.4 |
| projection fast path | removed |
| all six other rejected PR items | absent (audited) |
| modules | 12, all load |
| `test.mjs` | passes |
## 0.4.4

### Reverts an accidental merge of code that 0.4.3 documented as rejected

0.4.3 states, in both the commit message and this file, that `lib/load-flight.js`
ref-counted cancellation (`waitWithRefCount`, `activeWaiters`) was **not merged**,
because it changes abort semantics on the decode path and shipped without a
reproducible race test.

The code was merged anyway. Taking `load-flight.js` wholesale from the PR to pick
up its `prototypeWith` extraction also pulled in the ref-counted cancellation
that lived in the same file. The tests passed, the sync check passed, and the
documentation disagreed with what was actually running.

Found while adding caller attribution to trace a decode storm: the running
`load-flight.js` contained `waitWithRefCount`, which the 0.4.3 notes claim it does
not.

Reverted to the `b57eedb` (0.4.2) implementation:

- `slot.shared = original.call(this, persistence, sessionId, undefined)` — the
  shared decode again runs without any caller's signal
- per-caller cancellation goes through `raceAbort(slot.shared, signal)`, so a
  cancelled caller stops waiting but never discards the result for the others

Audited the other six rejected items at the same time; all are clean:

| rejected item | file | state |
|---|---|---|
| ref-counted cancellation | `lib/load-flight.js` | reverted |
| `inFlight` coalescing | `lib/query-fast.js` | absent |
| wrapping host `coldLogMemo.get` | `lib/memo-budget.js` | absent |
| `heap-guard` pressure-relief chain | `lib/heap-guard.js` | absent |
| `sample.js` `.unref()` | `lib/sample.js` | absent |
| payload measurement removal | `lib/tail-read.js` | absent |
| `evictAll` | `lib/memo-budget.js` | absent |

### Process note

`git checkout <pr-ref> -- <path>` takes the whole file. When a file contains both
an accepted refactor and a rejected behaviour change, that command silently
merges the rejected part. The check that would have caught it — grepping the
running source for each rejected symbol — is now part of the audit above.
## 0.4.3

Partial merge of PR #1 (`dbb452a`). Only the bug fixes and behaviour-preserving
cleanups; every optimization that changed semantics or cost a diagnostic was
rejected.

### Bug fixes

- **`markClean` could move the generation backwards.** A late stale computation
  acknowledging an older generation wiped a newer dirty state, so the cache
  returned a stale list. Guarded with `seen <= cleanGeneration`.
- **A watcher error did not stop the cache.** The handler set
  `cleanGeneration = -1` but `isDirty()` read `generation !== cleanGeneration`,
  so a later `markClean` could still flatten it. The handler now sets
  `closed = true` (which `isDirty()` already treats as permanently dirty) and
  closes the watcher.
- **Cache hits returned the cached array by reference.** `listSessions` clones
  and sorts its input, so a caller mutating in place corrupted the cache. Hits
  now return `cached.slice()`.
- **`memo-budget` had no hot-reload guard.** A reload stacked
  `new wrapper → old wrapper → original`, freezing the previous instance's
  ledger so `usedBytes` stayed low and the budget stopped working. Added the
  `PATCHED` symbol and the detach-before-install step the other modules have.
- **A short tail window returned an incomplete page.** When the tail slice held
  fewer turns or messages than requested, `collectWindow` used to return what it
  had, so the outer 4× expansion never ran and first paint could show a single
  turn. It now returns `undefined` to request a wider window.
- **Cache replacement could be overwritten by a stale computation.** Added
  `cachedGeneration` so only a forward generation replaces the cached list.

### Refactor (verified as behaviour-preserving)

`lib/utils.js` collects `prototypeWith`, `isDeeplyFrozen`, `isEventFrozen` and
`resolveDshSession`, which had drifted into four separate copies.

`isEventFrozen` is *not* a pure move: it additionally requires `event.data` to be
frozen. That is a tightening, not a behaviour change — the host's
`freezeStoredEvent` walks the whole graph with an explicit stack, so `data` is
always frozen on this path. Verified against the host source before merging.

### Accepted optimizations

- `collectWindow` builds `chunks.push(events)` then one `reverse().flat()`
  instead of `[...events, ...collected]`, which rebuilt the whole array per
  frame (O(frames × events)). Same resulting order.
- `scanZstdFrames` skips RFC 8878 skippable frames (`0x184D2A50..0x184D2A5F`)
  instead of throwing "frame header corrupt". Not observed in this host's logs,
  but the format allows them.
- `prefetch` default budget 4 MB → 8 MB (the profile already sets 8192 KB).
- `prefetch` gains `clear()` for heap-pressure release; no caller yet.

### Rejected

- **`sample.js` adding `unref()` to the sampling timer.** The existing comment
  records why it must stay a strong timer: without it the sample never ends and
  the profiler is never stopped, which was a root cause of a previous hang. The
  PR reintroduces it, so it was not taken.
- **Dropping the payload byte measurement** in favour of a
  `DSH_FIRSTPAINT_DEBUG` opt-in. `rawKB`/`trimmedKB` is the only metric for how
  much first-paint trimming actually saves, and it has been the evidence behind
  several sizing decisions. Two `JSON.stringify` passes over a few hundred
  events costs far less than losing it. Reverted to always measuring.
- **`query-fast` in-flight coalescing of `list()`.** It changes cancellation
  semantics (a shared computation cannot honour any one caller's signal) and
  needs the new `cachedGeneration` machinery. The generation guard was kept; the
  coalescing was not.
- **Wrapping the host's `coldLogMemo.get`** to turn the idle sweep into a sliding
  expiry. That installs an own property on a host-owned Map and depends on
  `delete` to restore it; a failed unload leaves the host object modified.
- `test-modules.mjs` — its cases assert the unmerged behaviour above, so it was
  dropped rather than leaving permanently red checks.

### Verification

| check | result |
|---|---|
| 12 modules load | pass |
| `test.mjs` | pass |
| memo regression (incl. double-install HMR) | 11/11 |
| list membership regression (incl. cache pollution) | 5/5 |
| list generation/race regression | 6/6 |
## 0.4.2

### `persistence.list` — replace the TTL with a push-model membership cache

The cache added in 0.3.0 never hit: a 15-second TTL against callers that list
every 15 minutes. Measured over a full day, `cacheHits=0` in every single
window, and each call paid 1.27-1.38 s to walk 1,899 sessions and decompress
every header frame.

The first attempt was a pull model: recompute a content fingerprint (readdir
plus stat, ~200 ms) and reuse the cached result when it matched. It worked, but
it still touched the filesystem on every call. A watcher is strictly better —
a hit costs nothing at all.

`fs.watch(root, { recursive: true })` measured at 0.6 ms to set up, one handle,
and it delivers events for the session files that are being written.

### The invalidation predicate is the whole problem

The first version marked the cache dirty on **any** event. On the live machine
that produced 114 events in 90 seconds — all of them `change` on the files of
the three sessions actively streaming — so the cache was permanently dirty and
never hit.

Going back to first principles: the member set of `persistence.list()` is
decided by the directory tree alone. Appending to a session file does change
`revision` and `sizeBytes` in the returned snapshots, but the only consumer of
that snapshot (`summarizeCold` in `dsh-api-session-controller`) destructures
just `header` and `formatStatus`:

```js
summarizeCold({ header, formatStatus }) { ... }
```

Nothing reads `revision` or `sizeBytes`. Content writes cannot affect the list,
and invalidating on them is pure waste.

The event shapes were measured rather than assumed:

| action | events |
|---|---|
| append to a session file | `change` depth 2 (`project\session`), `change` depth 3 (`...\log`) |
| create a session directory | `change` depth 1 (`project`), `rename` depth 2 (`...\new-session`), `rename` depth 3 |

So the predicate is: **`rename` always counts, plus `change` at depth <= 1**.
A depth-2 `change` is only the session directory's mtime moving, which is
content, not membership.

### Two bugs found while testing

- **A boolean dirty flag loses events.** Marking clean after an `await` wipes any
  event that arrived during the computation, returning a stale list. Replaced
  with a generation counter: the value is sampled before the await and only that
  value is acknowledged afterwards, so later events keep it dirty.
- **Depth <= 2 was too coarse.** The append path emits a depth-2 `change` for the
  session directory itself, which the first predicate treated as a membership
  change. The tests caught it (`会话文件 append → 必须仍命中` failed); the event
  shapes above are what fixed it.

### Safety

- The watcher erroring out marks the cache permanently dirty (and logs once).
- No `root` on the instance means no caching at all — identical to the old path.
- Cancelled calls still throw before the cache is consulted.
- A fallback maximum age of 15 minutes covers `tracker.pendingEntries()` sessions
  that have not reached the filesystem yet, so the worst case is a list that lags
  by one refresh cycle — never a permanently wrong list.

### Verification

Isolated-process tests, all passing:

| case | result |
|---|---|
| first call goes to the real implementation | pass |
| five appends to a session file do not invalidate | pass |
| a new session directory invalidates | pass |
| deleting a log file invalidates | pass |
| a membership change *during* computation is not lost | pass |
| an unchanged repeat hits the cache | pass |
| a cancelled call never returns the cache | pass |

Live effect is not yet measurable to the same standard: the log shows `LIST-SLOW`
once at 21:57 (the mandatory first computation after the reload) and then no
further entries before activity stopped for the night. The predicate is verified;
the hit rate on a working day is not.
## 0.4.1

### Reverts the event-count cutoff from 0.4.0 — it made things worse

0.4.0 refused to cache any session above 20,000 events, on the theory that the
sessions being switched between are small. Measured on the live profile, the
opposite happened.

The open path requests the same session from several callers in sequence rather
than once. `ea31eafb` (36,040 events) was decoded **three times in 11 seconds**:

```
17:41:27  PROFILE-OPEN open=1855ms decode=1854ms heap=+133MB   MEMO-SKIP-OVERSIZE
17:41:29                                                      MEMO-SKIP-OVERSIZE
17:41:33  PROFILE-OPEN open=6137ms decode=6136ms heap=+103MB   MEMO-SKIP-OVERSIZE
17:41:38  PROFILE-OPEN open=8263ms decode=6136ms heap=+142MB   MEMO-SKIP-OVERSIZE
```

`load-flight` only merges callers that are concurrent; requests a few seconds
apart still each decode. With the cache refusing the entry, all three decoded.
Peak heap went **up** (3042 MB versus 2616 MB before the cutoff) and the heap
guard fired eight full collections at roughly 1.5 s each. The cache is what
absorbs exactly this kind of short-window repetition, so refusing it was
self-defeating.

### Replaced by three cooperating limits

`lib/memo-budget.js` now caches oversized sessions again and bounds residency
three ways:

| limit | value | what it bounds |
|---|---|---|
| byte budget | 500 MB | which entries stay |
| entry count | 3 | bursts — several large sessions opened back to back |
| idle sweep | 30 s | stale residency — released once nothing has been written |

The idle sweep is the part that addresses the original complaint. Before, an
entry was only ever removed when the byte budget overflowed, and two large
sessions sat at `used=1755MB` for hours. Now 30 seconds after the last
`memoizeStoredLog` the whole cache is released:

```
MEMOBUDGET-IDLE-SWEEP idle=35s entries=1 used=158MB after=0MB
```

The sweep keys off time-since-last-write rather than a per-entry timestamp,
because the host maintains recency itself on a hit — it does
`coldLogMemo.delete(id); set(id, value)` without calling `memoizeStoredLog`, so a
per-entry timestamp would not see the hit. "Has anyone written recently" is the
reliable signal, and 30 s covers the measured burst window (11 s for three
decodes of one session).

`MEMO-MISS` also records `events=` now, and `MEMOBUDGET-ARMED` reports
`maxEntries=` and `idleSweep=` so the active policy is visible in the log.

Verified in an isolated process before reload: oversized sessions are cached
again, the count limit holds at 3, the byte budget still evicts, a hit produces
no new `MEMO-MISS`, and a real 35-second wait produced the sweep above.
## 0.4.0

Two new modules and four corrections, all of them removing work rather than
caching more.

### `lib/load-flight.js` — one decode per session, not four

`SessionObservationReader.acquire()` checks `cachedEntry()` and, on a miss, calls
`loadSource()` directly. There is no in-flight merge, so concurrent callers all see
an empty cache and each decode the whole log. Opening one 20 MB / 19,347-event
session produced four decodes:

```
WebController.follow -> HistoryController.usingObservation   open=4614ms
ApiSessionAgentController.resume                             open=6198ms
Proxy.list (gateway RPC)                                     open=9976ms
dsh-agent-loop (raceAbort)                                   open=15331ms
```

Those decodes are synchronous slices. The tail read that serves first-paint queued
behind them: `EMIT firstpaint=11391ms` where the same session normally paints in
139 ms; the whole open took 38.3 s.

The patch wraps `SessionObservationReader.prototype.loadSource` with single-flight
keyed by session id. The shared decode runs **without** any caller's signal — a
cancelled caller must not discard the result for the others — while each caller
still races its own signal against the shared promise. Measured after:
`LOAD-FLIGHT lead done=4678ms waiters=2`, three callers, one decode.

### `lib/heap-guard.js` — force a collection near the ceiling

Both OOM crashes were the same shape: a dozen large sessions opened within tens of
seconds pushed the heap to 3.8 GB of the 4192 MB limit.

`node:inspector`'s `HeapProfiler.collectGarbage` can force a full mark-compact
in-process, with no `--expose-gc` and no startup flags. Measured standalone:
dropping references and forcing once took 230 MB to 4 MB in 52 ms; later passes
8 ms. The guard polls `heapUsed` every 1.5 s and collects only above 2800 MB with a
3 s cooldown, and backs off tenfold per unproductive pass (under 32 MB reclaimed,
3 s → 30 s → 300 s) because at saturation the objects are reachable and each full
collection cost 2.2–2.5 s to recover 5–26 MB.

### `lib/memo-budget.js` — oversized sessions are not cached

The byte budget had a `memo.size > 1` guard, so a single oversized entry always
survived. Two large sessions held `used=1755MB` against a 500 MB budget.

Standalone cold-decode cost (read + frame scan + zstd + `JSON.parse`, without
freeze or clone):

| session | size | events | total |
|---|---|---|---|
| 759b2019 | 50.9 MB | 57,880 | 5421 ms |
| 34a25a9c | 24.8 MB | 52,587 | 2528 ms |
| ea31eafb | 25.1 MB | 36,040 | 2594 ms |
| 310865a9 | 25.5 MB | 45,129 | 1952 ms |
| a84d0598 | 21.3 MB | 22,139 | 1823 ms |

Sessions above `MAX_CACHED_EVENTS = 20000` events are now refused outright, and a
stale entry of the same id is dropped so it stops occupying quota. The threshold is
safe because the observed `MEMO-MISS` size median is 2.9 MB.

Re-installing also adopts entries the host already holds (`MEMOBUDGET-ADOPT`),
because a hot reload otherwise leaves them permanently unaccounted:
`entries=6 used=980MB evicted=4 after=359MB`.

### `lib/fast-load.js` — cold path shares frozen events

The cold pass-through was justified by racing the host into a double decode;
`load-flight` merges those now, and the pass-through left the host's own
`structuredClone` of already-deep-frozen events in place — about 240 MB for 52,583
events. The cold path shares every frozen event and clones only synthetic closers,
guarded by `eventState === 'shared-frozen'` and header identity.
Measured: `FASTLOAD live=0 cold=6 shared=199979 cloned=0`.

### `lib/prefetch.js` — warm the sessions that get opened

`ENTRY_MAX_BYTES` 256 KB → 3 MB (turn-aligned windows are 384 KB–1.33 MB, so 35 of
42 targets were rejected); targets sorted by file `mtime` newest first
(`persistence.list()` is ascending session id, so building in that order kept
whichever ids sorted last); and a full budget stops the pass instead of building all
42 and evicting — `built=9/42 skippedBudget=32` in 2.2 s.

### Caller attribution

`PROFILE-OPEN` now records who triggered the decode, stripping plugin, Node
internals and the Cordis service-proxy frame, keeping up to eight frames with async
continuations and shortening paths to `package/lib/file:line`. This is what named
the four concurrent decodes.
## 0.3.0

Decoded-session cache is no longer capped at two entries, and the first-paint
snapshot drops the fields nothing renders.

The host memoises decoded sessions in `coldLogMemo` with a hard-coded capacity of
`COLD_LOG_MEMO_MAX_ENTRIES = 2`. Two slots are not enough when a user moves between
three or four long sessions: every hop evicts the one before it, so coming back
costs a full decode again. Measured on this profile:

- A 61.4 MB / B 57.8 MB / C 43.5 MB opened in order: 4374 / 3555 / 2687 ms
- A again: 7 ms (hit). B again: **3329 ms** — B had been evicted by C

`lib/memo-budget.js` replaces only the eviction policy: a byte budget with LRU
(default 1500 MB) instead of two entries. The cached values are still the host's
own frozen objects; eviction drops a reference, it never mutates anything, and the
`revision` comparison that guards reuse is untouched. A heap-pressure sweep after
each insert trims back to half the budget if `heapUsed` passes a high-water mark
(default 3000 MB).

Measured with five of the largest sessions, second pass in order:

| | A 61.4 MB | B 57.8 MB | C 43.5 MB | D 41.0 MB | E 28.8 MB |
|---|---|---|---|---|---|
| host (2 entries) | 7 ms | **3329 ms** | **2687 ms** | — | — |
| 1500 MB budget | 9 ms | 7 ms | 8 ms | 7 ms | 7 ms |

Hit rate goes from 2/5 to 5/5; `heapUsed` peaks at 1380 MB of a 4192 MB limit.
Residency is about 4.6 KB per event (61.4 MB / 78557 events grows the heap by 357 MB).

A CPU profile of four large opens (19219 ms sampled) shows what a hit avoids:

```
consumeEventLine  7726 ms  40.2%     decodeFrame   2957 ms  15.4%
GC                1464 ms   7.6%     freeze        1144 ms   6.0%
utf8Slice         1049 ms   5.5%     row checks     243 ms   1.3%
```

First-paint trimming now also drops `job/registered` and `job/settled` `label` —
the tool command text, which the `tool/call` of the same turn already carries
verbatim — and their `owner`, which is always the session's own id. Neither type has
any renderer in the client: of the 19 files that mention them, only the API
controller's known-type allowlist includes them. Across eight large sessions the
tail window goes from 2221 KB to 1105 KB (50.2%); `job.label` alone accounts for
75 KB of a 950 KB sample.

Collapsed tool details are deliberately left intact. `tool/call.arguments` and
`tool/result.content` are what the collapsed row itself renders — `deriveSummary()`
in the tool UI parses `argsRaw` and falls back to `firstLine(argsRaw)`. And because
this plugin discards the host's full opening to avoid a duplicate decode, the tail
window is the only copy the client ever gets: truncating those fields would leave
an expanded tool card permanently empty.

History paging no longer rewrites the returned page. The client's `native`
consumption branch performs no anchor compensation and relies on the browser's
`overflow-anchor`, which the same file sets to `none` while scroll motion is
active; the two together made upstream scrolling jump. `historyRewrite` defaults
to `false` and only the timing probes remain.

Also fixed: `memo-budget` located the host object by a static prototype walk, which
produced a `MEMOBUDGET-SKIP` after a hot reload. It now anchors on the prototype
that owns `open` (the path `profile.js` uses) and falls back through three more
strategies, logging the whole prototype chain when none match.
