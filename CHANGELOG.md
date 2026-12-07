# Changelog

## 0.5.5

Audit of 0.5.4 against host 0.2.2-rc.3 / rc.5 (the relevant packages are
byte-identical in both). Every item below was reproduced on the real host and
then re-verified with `node e2e.mjs`, which boots the installed host plugins
plus this plugin over copies of three real sessions (up to 13,768 events /
5.8 M characters).

### Symbol marker removed: `Reflect.ownKeys` no longer sees anything foreign

`0.5.4` hung `SLIMMED_EVENT` on every cleared event. The host validates with
`enumerableStringKeys` → `Reflect.ownKeys`, so **any** Symbol key makes
`isJsonValue` false and `snapshotJsonValue` undefined. Consequences measured on
rc.3 and rc.5:

| path | symptom |
|---|---|
| `SessionController.fork` → `materializeAppendBatch` | fork failed outright |
| `handle.append` → `materializeAppendBatch` | append rejected |
| `Session.create` | `seed event at index N is not losslessly JSON-serializable` |

The marker now lives in a `WeakSet` registered on `globalThis` under
`Symbol.for('dsh.sessionFirstpaint.slimmedEvents')`, so it still survives HMR
but never touches the event object:

```js
if (slimmed) getSlimmedSet().add(out)   // no own key at all
```

`lib/refill.js` (new) adds the one missing piece: `slimEvent(slimEvent(x))`
must keep the mark, because a second pass sees cleared text and cannot tell
"slimmed" from "host-original empty". Verified:
`Reflect.ownKeys(slim) === ['type','seq','time','data','…']` — strings only,
and `isJsonValue(slim) === true`.

### Export lost 67 % of the content (ZIP/JSONL) and 84 % (Markdown)

`readSessionLogText` reads through `persistence.open(id,'read')` →
`readStoredLog`, which returns `coldLogMemo` verbatim — i.e. slimmed events. The
ZIP/JSONL path never went through the display refill, so a 8.5 MB log exported
as 2.8 MB of empty bodies. Markdown went through `sessionQuery.readSession`,
which hands `loaded.events` straight to `formatSessionMarkdown`.

Now both observe entry points refill from disk and keep the memo slim:

| export path | before | after |
|---|---|---|
| `readSessionLogText` (ZIP/JSONL) | 0 of 3,808 slimmed bodies restored | 13,768 / 13,768, 5,818,458 characters |
| `readSession` (Markdown) | same | 13,768 events, 5,818,458 characters |
| `coldLogMemo` after export | — | still `slim: true` |

`lib/slim-memo.js` also skips memo entries whose `status !== 'current'`
(historical/prepared generations must not be re-slimmed) and bypasses the cache
while re-reading, so the un-slimmed copy never replaces the slim one.

### Fork built children out of empty bodies

`fork` takes `observeSession(sessionId).events` as the seed. With a slimmed memo
that seed is hollow, so the child session starts with empty messages. Worse, the
crash in the table above aborted the fork before it could even be reported.

`observeSession` now refills **only when the caller is `fork`** (stack probe for
`dsh-api-session-controller`'s `fork` / a `fork-caller` frame). The returned
lease is wrapped through spread plus an explicit `retain` / `Symbol.dispose`
forward, so disposal and pinning semantics are unchanged. If a slimmed event
cannot be read back from disk the fork is refused instead of silently producing
a hollow child:

```js
if (!complete) throw new Error(`fork refused: could not refill slimmed events …`)
```

Plain `observeSession` (subagent catalog, `list-children`, …) still returns the
slim lease — measured 0 characters, i.e. the performance path was not traded
away for this fix.

### Write guard silently dropped events (seq gaps)

`isPlaceholderBody` only recognised the Symbol, so after a `structuredClone`
the guard stopped matching. It also ignored `tool/ptc-dispatch`, and
`materialize` was not registered under `PATCHED`, so re-installing stacked
wrappers.

When the refill failed the guard **removed** the offending events from the batch
— that writes a log with a hole in it, which `assertContiguous` rejects later.
It now refuses the write:

```
WRITEGUARD-REFUSE id=session-absent-e2e refilled=0
Error: write-guard refused to persist unrecoverable slimmed placeholder(s)
```

### Heap guard and decode activity were not connected

`load-activity.js` existed but nothing consumed it, so the forced GC could fire
in the middle of a synchronous full decode. `heap-guard` now calls
`activeLoads()` and defers above the soft threshold (never above the hard one),
counting the deferrals for the log line. It also keeps a single global instance
(`Symbol.for('dsh.sessionFirstpaint.heapGuard.stop')`) so HMR cannot leak an
inspector session or a timer.

### `listArtifacts` cache must yield to newer hosts

The module re-implements `listArtifacts`. On hosts that already cache headers
(`listedHeaders`) or return a non-array, the self-check compared against
`[]` and enabled the cache — and the `mineRes`/`theirs` race could throw. It now
detects `listedHeaders`, compares only when the host really returns an array,
and restores the original method the moment it finds a mismatch.

### Smaller fixes carried in from the audit branches

| file | fix |
|---|---|
| `lib/slim-events.js` | count saved bytes per cleared field instead of `JSON.stringify` on every whole event (two full serialisations per event) |
| `lib/fast-load.js` | resolve `interruptedTurnClosers` through `resolveDshSession`, and fall back to the original `load` when it is unavailable (was silently dropping synthetic closers: 18 events instead of 20) |
| `lib/query-fast.js` | `readSession` did not re-install under `PATCHED` (stacked wrappers); the list cache never refreshed `cachedAt` once the 15-minute age limit fired |
| `lib/history-cap.js` | `refillPageBodies` only ran for hot sessions, and `stripStreams` overwrote refilled records |
| `lib/surface-body.js` | marked `SURFACE_LOADED` even when the refill failed, so it never retried; share the injected `rangeReader` |
| `lib/surface-body-patch.js` | `seedLooksSlim` only recognised single-block messages; a second install now retargets the loader instead of being a no-op |
| `lib/range-reader.js` | negative cache could never be cleared; `DSH_HOME` was ignored |
| `lib/tail-read.js` | a torn tail byte rejected the whole 4 MB window and re-read the file from the start |
| `lib/frame-split.js` | `chunkEvents` ignored `eventsPerFrame` |
| `lib/catalog-fast.js` | served a stale disk projection for **live** sessions; stats were never reset |
| `lib/profile.js` | `installQueryProbe`'s dispose overwrote an outer `readSession` wrapper |
| `lib/memo-budget.js` | did not reconcile `coldLogMemo.delete` done by the host itself (phantom 4.6 MB) |
| `index.js` | cold-fallback and un-narrowed `follow` branches skipped `refillSnapshotBodies`; one shared `rangeReader` for every consumer instead of one per module |

### Verification

```
node test.mjs   # 26 offline cases
node e2e.mjs    # 20 checks against the installed host + real sessions
```

`e2e.mjs` resolves the host from `DSH_INSTALL_DIR` (or the global npm root), so it
skips cleanly on machines without an installation.

## 0.5.4

Fixes the blank-history regression reported as issue #3: after 0.5.3, opening a
large session and scrolling back, or switching away and back, showed every user
message and assistant reply as empty text, with only the timing rows, images and
empty bubbles left.

### `lib/slim-events.js` + `lib/surface-body.js` — mixed-block messages were never refilled

`mayNeedBody` returned false as soon as it saw any `image`/`tool-call` block:

```js
if (block.type !== 'text' && block.type !== 'reasoning') return false
```

So a message shaped `[reasoning, text(""), tool-call]` -- which is what an
assistant turn that calls a tool looks like after per-block clearing -- counted
as "has body" and was never refilled. Measured on c6fe563f:

| | before | after |
|---|---|---|
| mixed-block messages detected | 0 | 10,544 |
| empty text blocks in `deriveMessages` | 1,194 / 1,194 (100%) | 0 / 1,198 |

The obvious fix -- "refill when every text block is empty" -- is also wrong, and
that is why this took three attempts. I scanned all 2,236 sessions, 678,948
message events: the disk already contains **1,908** legitimately empty-text
messages, all shaped `[reasoning(""), tool-call]` because the model produced no
reasoning content. They are byte-identical to slim output. No content-based
predicate can separate them: it either misses real slimmed events or refills
host-original empty ones.

So the clearing side now marks what it cleared:

```js
const SLIMMED_EVENT = Symbol.for('dsh.sessionFirstpaint.slimmedEvent')
```

Non-enumerable and globally registered, so it survives HMR, stays out of
`JSON.stringify`/`Object.keys`/`structuredClone`, and never reaches disk.
`slimEvent` sets it only when it actually blanked a non-empty text block;
`surface-body.mayNeedBody` and `write-guard.isPlaceholderBody` now read only
the marker.

The write guard mattered separately: its old single-block test
(`content.length === 1 && content[0].text === ''`) missed multi-block and mixed
cases, so slimmed empty bodies could be written back to disk irreversibly.

### `lib/history-cap.js` + `index.js` — display paths never refilled at all

`surface-body` only refills `session.surface.nodes`, which is the tail context
sent to the model. The two paths the user actually looks at are different
entries and were untouched:

- `HistoryController.events()` -- scrolling back and jump-to-seq. Returns any
  interval, not the tail.
- `SessionController.follow()` snapshot -- the first screen when switching back
  to a session that is already in `coldLogMemo`.

Both now refill before returning, using the same `rangeReader` the windowed log
uses (shared frame-index cache). Only events carrying the marker are replaced;
everything else keeps its reference. Measured:

| path | records | empty text blocks |
|---|---|---|
| history page | 200 | 221 -> 0 |
| follow snapshot | 80 | 68 -> 0 |

Cost is one range read per page: 200 events across a 719-seq span took 476 ms,
80 events took 409 ms. Both are skipped entirely when the page holds no marked
event, so a session that has not been through slim pays nothing.

### Not fixed: the `prepare` signature claim in issue #3

The report says `SessionStore.prepare(data, options)` has no `options.seed`, so
`seedLooksSlim` is always false. That does not hold on this host: `0.2.2-rc.5`
wires `prepare(id, options)` with `options.seed` present, and the live log shows
the refill working (`SLIMMEMO stored=1` then
`SURFACEBODY prepared=2 slimSeeds=2 loaded=2 | nodes=2032 replaced=1212`). The
report is against `0.2.3-alpha.4`, which may have changed the signature. Not
changing anything until that version's actual signature is known.

### Diagnostic

`fast-load` now logs which event types were cloned:
`FASTLOAD-CLONE id=… cloned=N by step/start:… assistant/message:…`. Only emitted
when `cloned > 0`.

This is how both freeze bugs in 0.5.2/0.5.3 were found: `cloned` refused to reach
zero and the aggregate line said nothing about why. The breakdown showed whole
sessions un-frozen in one shot (43,189 and 99,430 events, every type), which
pointed at "decoded before the fix landed" rather than "one event type missed".

Verified clean: five sessions decoded after 0.5.3 load (759b2019, 2a077d04,
67aa8cad, 86cab85f, 7cfcd6b0) never appear in `FASTLOAD-CLONE`. The only two ids
that still do are sessions decoded during the first 68 seconds of the process,
before the fix was loaded; their counts are byte-identical on every occurrence
(43,189 and 99,430), so they are the same stale objects being re-cloned, not an
ongoing leak.

## 0.5.3

`lib/surface-body.js` had its own `freezeEvent` that stopped at the block level.
It froze `event`, `data`, `message`, the `content` array and each block, but not
objects nested inside a block -- a `tool-call`'s `arguments`, an `image`'s
`source`. `fast-load` decides per event with `Object.isFrozen`, so every event
refilled from disk still took the `structuredClone` branch, and refilled events
are most of a slimmed session's surface nodes.

Measured after 0.5.2 was loaded: `cloned=198860`, `215945`, `414805` on
successive minutes while `shared` stayed in the thousands, i.e. the earlier fix
had not reached this path at all.

Now uses `freezeStoredEvent` from `lib/utils.js`, the same iterative
host-equivalent helper that `slim-memo` uses. Verified on c6fe563f:
`snapshotEvents()` returns 100,269 events, all 100,269 frozen, zero unfrozen.
`deriveMessages` still yields 1,209 messages with zero empty bodies.

## 0.5.2

`slimEvents` builds new objects, so its result is never frozen. `slim-memo`
froze only the outer array, but that is not what the consumer checks:

```js
if (Object.isFrozen(event)) { shared += 1; mapped.push(event) }
else { cloned += 1; mapped.push(structuredClone(event)) }
```

The check is per event, so every slimmed event took the clone branch. Measured
on the live profile (c6fe563f): `shared=7756 cloned=766844`. Those 766,844
`structuredClone` copies drove the heap from 2,085 MB to 2,375 MB in five seconds
and GC dropped it back to 763 MB -- the spike was garbage, not residency, but it
more than ate the 302 MB of residency the slimming had just saved.

`lib/utils.js` gains `freezeStoredEvent` / `freezeStoredEvents`, copied in shape
from the host's own `freezeStoredEvent` (iterative pending stack, not recursion,
so deep tool arguments cannot blow the stack). `slim-memo` deep-freezes before
handing the events to `coldLogMemo`.

Measured on c6fe563f with 100,191 events:

| | shared | cloned |
|---|---|---|
| array frozen only | 0 | 100,191 |
| deep frozen | 100,191 | 0 |

## 0.5.1

Two crashes that both took down history loading for a whole session, both mine,
both on the same code path, and the second one was my own "fix" for the first.

Symptom, identical both times: open the session, it works; send a message and it
returns 400; switch away and back and the history fails to load.

### `lib/surface-body.js` — refill multi-block emptied messages (400)

`slim-events.js` clears prose per block: it empties `text`/`reasoning` in place
and keeps `image`/`tool-call` blocks untouched. A message with three text blocks
therefore becomes `[{text:''},{text:''},{text:''}]` -- three empty blocks, not
one.

`mayNeedBody` still tested the single-block shape from before that change:

```js
return content.length === 1 && content[0].text === ''
```

Multi-block emptied messages were judged "has body", never refilled, and reached
the request body with empty text:

```
400: [code=empty_message_content] param=messages[1].content
```

On c6fe563f (99,709 events) 592 surface nodes were emptied; the old predicate
caught 587 and missed 5, and `messages[1]` was one of the 5.

The test is now inverted: a message needs a body only when **every** block is
`text`/`reasoning` with empty text. Any `image`/`tool-call`/unknown block, or any
non-empty text, means nothing was cleared. `content.length === 0` still returns
false so `dsh-mnemon` `memory-snapshot-retired` events keep being dropped by
`deriveEventMessage` instead of being revived into empty messages.

### `lib/slim-events.js` — clear fields to `[]`, do not delete the key

This is the "switch away and back and loading fails" half:

```
failed to project session "session-c6fe563f-…":
Cannot read properties of undefined (reading 'find')
```

The 0.5.0 tree had `keep[field] = undefined`. I changed it to
`delete keep[field]` and argued in the comment that "attribute absent is
equivalent to never having had the attribute". That argument is wrong.
Consumers need the array itself and never check key existence:

```js
function isPendingResult(content) {
  const text = content.find((block) => block.type === 'text')
}
```

Both forms leave `content` as `undefined`. Both crash on this line. Switching one
to the other did not fix anything; it only made the code look fixed.

An array field is now cleared to `[]`, keeping its type: `.find()` returns
undefined and `.length` is 0, which is what these consumers already handle.

`tool/ptc-dispatch.content` is not cleared wholesale either. `dsh-user-questions:240`
parses `{pending:true}` out of `ask_user_question`'s content to decide whether a
question is still open; clearing it drops the question from `active`. So
`ask_user_question` keeps its content -- 109 events across all 2231 sessions,
1.8 KB in the largest one -- while every other dispatch still clears (13.49 MB in
that same session).

`web/deepseek-search-llm-request.body` is no longer slimmed at all: nothing in
memory reads it, and one 99,709-event session has 12 such events totalling
0.01 MB of body. It was the only place touching nested structure for no gain.

### Verification

| Check | Result |
|---|---|
| `isPendingResult` on c6fe563f, old `delete` form | crashes **5/5** |
| `isPendingResult` on c6fe563f, new `[]` form | crashes **0/5** |
| `tool/ptc-dispatch` content not an array, all 2231 sessions | **0 / 224,754** |
| `mayNeedBody` unit cases | **8/8** |
| Host `deriveMessages` empty-body messages after refill | **0** on 5 large sessions |
| Host `userQuestionProjectionDefinition` view, raw vs slim | identical |
| `test.mjs` | passes |

Both releases exist because I changed one side of a contract and did not check
the side that reads it. The 0.5.0 comment claiming `delete` was safe was written
without running the consumer; the number in it ("实测 dsh-user-questions:124")
described the symptom, not the fix.

## 0.5.0

Slims what `coldLogMemo` holds so a large session stops costing 400 MB, then puts the message bodies back where the host actually reads them. Peak-heap on the same workload went from **409.5 MB to 27.1 MB** (measured isolated, 63.6 MB / 73,186-event session). Four bugs found on the live machine along the way, two of them mine.

### `lib/slim-events.js` + `lib/slim-memo.js` — the cache holds structure, not prose

The host keeps decoded sessions in `coldLogMemo` with two entries. `lib/memo-budget.js` widened that to a byte budget in 0.3.0, but the entries are the full decoded logs: 105.5 MB of JSON for one 39,000-event session, and **99% of it is `data`** while `foldSurface` needs only `type` / `seq` / `surfaceOp` / `sourceEventSeqs`.

`slim-memo` wraps `memoizeStoredLog` (the host's own insert point) and swaps `stored.events` for a slimmed copy before it lands in the cache:

| | events | JSON | heap |
|---|---|---|---|
| full | 73,186 | 195.6 MB | **409.5 MB** |
| slim | 73,186 | 67.0 MB | **27.1 MB** |

The slimmed set is byte-identical to the full one from `foldSurface`'s point of view — `nodes` and `replacements` compare equal on all three sessions tested.

### The slim rule is a denylist, and that is the whole lesson

The first version was an allowlist: keep the fields `foldSurface` was observed to need, drop the rest. Offline that passed every check — `nodes`, `replacements`, `derived`, `toolHistory`, `append`, all identical. On the live machine the first sent message returned:

```
{"code":"empty_message_content","param":"messages[1].content"}
```

and before that, `messages is not iterable`.

`hasPromptRequest` (`dsh-api-session-controller:965`) does this:

```js
const messages = event.type === "agent/inbox/spliced" ? event.data.inserted : [event.data]
for (const message of messages) { ... }
```

`agent/inbox/spliced.inserted` is a message array. The allowlist did not name it, so it was dropped and the loop got `undefined`.

That session has **48 distinct event types**. An allowlist covering a dozen of them cannot be right, and when it is wrong the failure is a runtime crash, not a degradation. Every subsequent version copies `data` whole (`{ ...data }`) and only replaces things it can name:

| dropped / replaced | why it is safe |
|---|---|
| `message.content` body blocks | `assertToolResultRewrite:403` nulls `content` before comparing; bodies come back through `surface-body` |
| `assistant/message.stream`, `assistant/attempt.stream` | only feeds `firstTokenTime`; `assertAssistantSettlementShape:214` requires an array, not content |
| `tool/ptc-dispatch.content` | rendered content, re-read on demand |
| `web/deepseek-search-llm-request.body` | trace-panel only |

Everything else survives untouched, including `agent/inbox/spliced.inserted`, `todos`, `shadowedSeqs`, `files`, `targets`.

The cost of the correction is size: 6.9% of the original with the allowlist, **34–41% with the denylist**. That is the price of not crashing when the host adds a 49th event type.

### Empty `content` has two contradictory meanings

`deriveEventMessage` (`surface.js:94`) returns `null` for `content.length === 0` on `system` / `developer` / `assistant`, so those nodes produce no message. That cuts both ways:

- Blanking an originally non-empty body makes the message vanish — measured **1,502 → 776** derived messages.
- Padding an originally-empty body makes one appear — measured **1,508 → 1,516**.

Both were hit in sequence. The rule that satisfies both: keep tool blocks if present, else pad if the body was non-empty, else leave it empty.

### `lib/surface-body.js` + `lib/surface-body-patch.js` — bodies are read from `log`, not from `snapshotEvents`

The first attempt at restoring bodies wrapped `Session.prototype.snapshotEvents`. That was wrong, and the 400 above is what it produced.

`Session.deriveMessages()` (`types/index.js:858`) reads **`this.log[seq]` directly**:

```js
const msg = this.deriveEventMessage(this.log[seq]);
```

It never calls `snapshotEvents`. Anything wrapped there is invisible to the send path. The only safe moment is `SessionStore.prepare`, before anyone has read `derived`.

Which seqs need bodies is not guessable, so `surface-body` runs the fold and reads `surface.nodes`. The measurement that made this affordable:

| session | events | surface nodes | % | seq position |
|---|---|---|---|---|
| c6fe563f | 99,529 | 1,068 | 1.07% | **100% in the last 10–30%** |
| 8a18bdc6 | 73,186 | 623 | 0.84% | 100% |
| 67aa8cad | 72,247 | 1,626 | 2.24% | 100% |
| a84d0598 | 39,846 | 680 | 1.71% | 100% |

8 of 8 sessions: every surface node sits in the tail. So the read is a narrow span, not the whole file:

| session | full read-back | span read-back | speed-up |
|---|---|---|---|
| c6fe563f | 6,673 ms | **541 ms** | 12× |
| 8a18bdc6 | 5,874 ms | **142 ms** | 41× |
| 67aa8cad | 4,406 ms | **326 ms** | 14× |
| a84d0598 | 2,649 ms | **140 ms** | 19× |

Measured live after the fix:

```
SURFACEBODY id=session-a84d0598 nodes=791 need=787 replaced=787 span=[37672,40223) cost=272ms
```

`replaced` equals `need`, and the span is 6.3% of the file.

Replacing `log[seq]` is not enough by itself: `deriveMessages` short-circuits when `derivedNodes` already equals `nodes.length`, so it keeps serving the placeholder result. `derived`, `derivedNodes` and `derivedGeneration` all have to be reset together. Measured before and after: first message body 27 characters (placeholder) versus 13,198 (real).

### Predicted surface instead of folding — 15/18, and rejected

The fold is not free, so predicting `surface` from the log alone was tried: a message-type event is a surface node unless some `shadowedSeqs` or a `surfaceOp.replace` range covers it.

| result | sessions |
|---|---|
| exact | 15 / 18 |
| one node short | 3 / 18 |

The three misses are all the same shape: a `replace` event that is itself later covered by another `replace` range but survives anyway, because it is the replacement rather than the replaced. `sourceEventSeqs` on the covering event enumerates direct sources and does not include it.

The errors are in the safe direction (one extra node keeps one extra body), but a heuristic that is "usually right" against a fold that is "always right" is not worth the risk on a path that decides whether the user's messages are readable. The fold runs.

### `lib/write-guard.js` — nothing with a blanked body may reach the session file

This is the part that matters most: `session.v4.jsonl.zstd` is not reproducible.

`persistence-jsonl:2921 persistBatch` receives whatever batch the caller hands it. `agent-loop:1676` hands it this:

```js
const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount));
if (suffix.length > 0) await stored.handle.append(suffix);
```

That slices `session.log`. If the slice contains slimmed events, the bodies are written to disk permanently.

The guard wraps `persistBatch` and `materialize`. Any event whose body is a placeholder is replaced by its real version read back from disk; anything that cannot be read back is **dropped from the batch and logged** — losing one event is recoverable, writing a blank body over a real one is not.

Cost is zero on the normal path: a sent message is one or two fresh events with real bodies, so the batch is returned untouched. Measured:

| case | result |
|---|---|
| 50 placeholder events | 0 remain, 50/50 bodies match disk |
| clean batch | 0 ms, passed through |
| unreadable session | 0 events written, `WRITEGUARD-DROP` logged |
| `materialize` | same protection |

One false positive, and it is inert: a real `assistant/message` at seq 17,490 has `[{type:"text",text:""}]` as its actual content. It is indistinguishable from a placeholder by shape, so the guard reads it back, finds the same empty content, and keeps it.

### `lib/range-reader.js` — the frame index was never invalidated

`RANGE id=6e78a916 [104434,105148) events=0 cost=0ms frames=43055` while the file held 43,396 frames.

The index was built once and reused forever. Sessions grow while open, so a cached index describes a shorter file, the frame lookup misses, and the reader returns an empty array — reported as success. It now records the file size it was built against and rebuilds on a mismatch (`RANGE-REINDEX`), and warns when a non-empty request yields no events (`RANGE-EMPTY`).

### `lib/memo-budget.js` — two corrections

**Slim entries were billed at full size.** `estimateBytes` used a flat 4,600 B/event. A slimmed entry measures ~200 B/event, so a 13.6 MB entry was accounted as 321 MB, the budget filled early, and usable small sessions were evicted. Slim entries (`stored.slim`) now bill at 200 B/event.

**The idle sweep deleted everything.** After 31 s with no new write it ran `memo.clear()`, regardless of how expensive an entry was to rebuild. With slim entries that meant a 13.6 MB session costing 5.4 s to decode was dropped 31 s after being opened:

```
MEMOBUDGET-IDLE-SWEEP idle=31s entries=1 used=11MB after=0MB
PROFILE-OPEN ... open=5449ms decode=5448ms
```

Entries at or above 8 MB are now kept through the sweep and left to the byte budget, which still evicts them under pressure.

### `lib/windowed-log.js` — `stop()` restored nothing

`stop()` deliberately left the `Session.prototype` patches in place. After a hot reload the old patch — and the old `rangeRead` closure it captured — kept serving already-windowed sessions. That closure held a stale frame index, which is the `events=0` above, and it is why the `range-reader` fix appeared to do nothing for a whole session: the fixed module was loaded but never called.

`stop()` now records the original `eventAt` / `snapshotEvents` descriptors and restores them, reporting `protoRestored=`.

### Smaller corrections

- `body-hydrate` and `body-hydrate-patch` are removed. Both were built on the `snapshotEvents` mistake described above; their comments record why the approach fails so it is not retried.
- `lib/write-guard.js` and `lib/surface-body*.js` are new; `lib/range-reader.js`, `lib/windowed-log.js`, `lib/frame-split.js`, `lib/loads-probe.js`, `lib/list-artifacts-cache.js` and `lib/load-activity.js` were never published before this release.
- Unreferenced modules (`base-seq`, `checkpoint`, `checkpoint-scheduler`, `lazy-decode`, `lazy-session`, `release-holders`, `scan-index`) are gitignored rather than shipped.

### Verification

| check | result |
|---|---|
| `foldSurface` nodes/replacements, full vs slim | identical, 3 sessions |
| `derived` count and role/id sequence | identical, 3 sessions |
| `toolHistory` | identical, 3 sessions |
| `Session.append` seq | correct |
| `hasPromptRequest` replay over all 48 event types | 0 failures, 1,132 unique messages, 536 receipts |
| field-level diff, all 48 event types | 0 fields lost outside the denylist |
| array-typed fields still arrays | pass |
| `agent/inbox/spliced.inserted` intact | 1,108 / 1,358 / 3,346 events |
| derived bodies vs full | 613/613, 708/708, 1,062/1,062 |
| write guard | 50 placeholders → 0 written; clean batch 0 ms |
| live `SURFACEBODY` | `need=787 replaced=787 cost=272ms` |
| live write-guard warnings | 0 |

Peak heap on the same 63.6 MB session: **409.5 MB → 27.1 MB**.

## 0.4.4

### `lib/catalog-fast.js` — subagent catalogue reads stop decoding the parent log

`dsh-subagent`'s `listChildren` does exactly one thing:

    const parent = await query.observeSession(parentSessionId, { signal })
    const entries = parent.projections?.values.subagentCatalog

It reads `projections` and never touches `events`. But `observeSession` goes through
`acquire()` → `loadSource()` (full decode) → `sessions.prepare(seed)` → fold the
projections. And `listDescendants` calls `readChildren(entry.id)` for **every**
descendant, so a 254-child tree costs 254 full decodes.

Measured on `6e78a916` (43.5 MB compressed, 82,444 lines, 156 MB decompressed):

| | per call |
|---|---|
| zstd decompress | 3.6 s |
| JSON.parse all lines | 1.6 s |
| peak heap | **+342 MB** |
| events actually needed (`subagent/catalog`) | **240 of 82,444 lines = 0.291%** |

The projection cache already holds the folded result
(`session_projcache/sessions/<id>.json`, `record.rows.subagentCatalog.val`, a
`chunkedList` of 64-entry chunks). Verified by replaying the folder independently:
240 entries computed, 240 in cache, **240/240 identical**.

The patch wraps `SessionQueryEngine.prototype.observeSession` and returns a
projection-only observation when the caller is `listChildren`. Everything else goes
straight to the original.

### Why this injection point, after two failures

| attempt | injection point | why it failed |
|---|---|---|
| 1 | `SessionObservationReader.read()` | 13 shared call sites, shipped without verifying them |
| 2 | exported `listChildren` function | ESM namespace is read-only, and same-file callers use lexical binding |
| **3** | **`prototype.observeSession`** | all 10 host call sites use `ctx.sessionQuery.observeSession(...)` — property access, so a prototype swap takes effect |

Caller detection uses the stack, and the stack is not the obvious one: cordis wraps
service methods in a `Proxy` whose `apply` trap runs `Reflect.apply`, so the caller
frame sits below `at Object.apply (cordis/lib/index.js:122)`. Capturing only the
first few frames shows just the proxy; the real caller appears around frame 3.

The allowlist matches either of the host's two equivalent `listChildren`
implementations (`dsh-subagent/lib/index.js` is the one that actually runs) and
rejects the 23 unrelated calls seen during a session, including
`HistoryController.usingObservation` → `WebController.follow`.

### Two bugs found by the failure data

- **Filename assumption.** The cache file is named after the session id verbatim
  (`<table>/<key>.json` from storage-domain). DSH session ids come in two forms —
  `0048592f-…` (1,888 files) and `session-0045f28f-…` (184 files) — so hardcoding
  `session-${id}` missed 93% of them. Both forms are tried now.
- **Allowlist matched the wrong module.** The first version only matched
  `list-children.js`, but the runtime uses the copy inlined in `index.js`, so the
  path never matched. Matching now keys on `at listChildren` plus the package.

### Live result

`CATFAST hits=337 pass=23 noFile=0 shape=0 err=0` after expanding a subagent list —
337 cache hits, zero errors, zero unreadable files. The 23 passes are the
non-`listChildren` calls, which behave exactly as before.

### Safety

- `row.ver !== 6` (the host's `stateVersion`) is rejected, as is a missing row, an
  empty `head`, and any read/parse error — each falls back to the original.
- The returned observation carries `projections` only; reading `.events` throws
  rather than pretending to be empty. Callers outside the allowlist never receive
  it.
- `retain()` and `[Symbol.dispose]` are present with host-compatible names.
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