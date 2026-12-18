# dsh-background-compaction

[![npm](https://img.shields.io/npm/v/dsh-background-compaction.svg)](https://www.npmjs.com/package/dsh-background-compaction)
[![license](https://img.shields.io/npm/l/dsh-background-compaction.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.1%2B-4d6bfe)

Background context compaction for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

DSH compacts when the context is already tight, and it does it **synchronously**: the
turn stops while the model writes the summary. This plugin moves that work earlier.
It starts summarizing at a fraction of the compaction threshold, keeps the finished
summary in memory, and swaps it in at the next step boundary with **zero model
calls**. Nobody waits for a summary again.

English | [中文](README.md)

---

## Why

The slow part of compaction is not the input — the conversation prefix is already in
the provider's KV cache. It is the **output**: a handoff summary is hundreds of
tokens generated one at a time, in the middle of a turn the user is waiting on.

So the only real fix is to move the generation into a window where nobody is
waiting. That is what this plugin does:

```
turn N-1   context crosses 85% of the compaction threshold
           └─ plugin: start a detached summarization of
                      [first compactable node .. end of the previous turn]
                      (nothing is appended, nothing is locked, the user keeps working)

turn N     the summary is ready
           └─ plugin at agent/pre-step:
                compaction/start
                summarize() -> returns the held result        (0 model calls)
                compaction/summary + user/message (replace)
                compaction/end                                (milliseconds)
              request = system + checkpoint + previous turn + this turn
```

What the model sees after the swap is **the summary plus the previous turn
verbatim**, so the thread of work survives without re-reading the whole history.

## Requirements

| | |
|---|---|
| DSH | `0.3.0-rc.1` or a later `0.3.x` (declared as `engines.dsh`) |
| Node.js | `>= 22.12.0` (the DSH build itself may require more) |
| Profile | Desktop or Web. The plugin needs the host plane and the `settings.section` slot |

The DSH requirement is enforced by the host: on an older release the bundle is
skipped with `skipping profile bundle "dsh-background-compaction"` and the Plugins
page shows it as incompatible.

## Install

Install into a **profile**, not into the DSH installation.

```bash
cd ~/.dsh/profiles/desktop          # or whichever profile you use
pnpm add dsh-background-compaction@0.3.0
```

Then register the bundle and restart DSH:

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-background-compaction"] } },
  "dependencies": { "dsh-background-compaction": "0.3.0" }
}
```

Restart is required: host code is not hot-reloaded.

To work on the plugin from a checkout, use a real link instead of a copy:

```bash
pnpm add file:E:/AI/workspace/dsh-plugin/dsh-background-compaction
```

### Confirm it loaded

The host log must contain:

```
background-compaction: engine ready (auto=true, startRatio=0.85, maxFailures=2, state=…)
```

and **Settings → Background compaction** must show a page whose footer reads
`build b10`. That stamp is the only way to tell which client bundle the renderer
actually loaded; Electron keeps the previous one until the window reloads.

## Use

### Automatic

Nothing to do. Once the context reaches `thresholdTokens × autoTriggerRatio`
(default `0.85`) the plugin starts a background summarization. The next step after
the summary is ready commits it.

### `/bcompact [message]`

| Input | Behaviour |
|---|---|
| `/bcompact keep going on the login page` | starts background compaction and sends the text as a normal user message **immediately**; the turn after that one uses the summary |
| `/bcompact` | starts compaction only, produces no turn |

A command handler runs outside any turn, so it cannot call `compactRegion` (which
requires an open turn). It therefore starts the detached summary and hands the
trailing text back with `agent.followup(...)` — the same mechanism `/plan <text>`
uses. If a summary is already ready, `/bcompact` reports that instead of starting
another.

Manual compaction has a much lower usefulness floor than the automatic path:
`/bcompact` accepts a span down to **512 tokens**, while the automatic path
requires at least `thresholdTokens × minShadowedRatio` (about 6.9k tokens on a
200k window), because compacting a tiny span automatically is pure waste.

### Settings page

**Settings → Background compaction** — three fields, applied live, no restart:

| Field | Range | Meaning |
|---|---|---|
| Auto trigger ratio | `0.1 – 0.99` | start generating at `thresholdTokens × value`; default `0.85` |
| Summarization model | provider / model, or “Follow the conversation” | defaults to the model the conversation is using |
| Failure circuit breaker | `0 – 10` | stop background attempts on a summarization route after this many consecutive failures; `0` stops immediately. Failures are counted per route (`provider/model`), not process-wide, so one throttled model does not silence sessions on another route. After `failureCooldownMs` one probe is allowed through, and a success closes that route's breaker again; changing the summarization model resets the counters |

The page lists the model catalog from `ctx.remote.models.catalog()`, so a custom
`summarizationProvider` / `summarizationModel` pair can be picked from the models
this deployment actually routes.

Below the fields a read-only **Runtime status** card shows the diagnostics the
host exposes: held summaries by state (`running` / `ready`), the last swap
(`at · origin · range · shadowed tokens`), the last gate refusal, and any routes
whose breaker is currently open.

## The threshold is not 80% of the window

DSH's `thresholdTokens` is not `contextWindow × thresholdRatio` alone. The pressure
budget caps it, which puts the real trigger far lower than people expect:

```
contextWindow           200 000
reserved output          65 536   (maxTokens; defaults to headroomTokens)
messageBudget        = 200 000 − 65 536 = 134 464
pressureBudget       = 134 464 − 65 536 =  68 928
thresholdTokens      = min(200 000 × 0.8, 68 928) = 68 928
start at 85%         = 58 589
```

Every ratio in this plugin is expressed **relative to `thresholdTokens`**, never as
an absolute token count, because an absolute constant tuned for one window size
silently disables the feature on another. `test/spec.test.js` pins the 200k example
to `68928` so a change in DSH's arithmetic cannot slip through unnoticed.

## Configuration

### Bundle patch or profile patch

```yaml
- id: background-compaction
  name: 'dsh-background-compaction'
  config:
    # Every BasicCompactionEngine key is forwarded unchanged:
    # thresholdRatio, headroomTokens, retainRatio, retainTokens,
    # summarizationProvider, summarizationModel, maxTokens,
    # compactionRetries, maxOverflowRetries, modelPolicies, auto
    background:
      startRatio: 0.85           # start generating at this fraction of the threshold
      tailRatio: 0.5             # verbatim tail cap, relative to thresholdTokens; longer turns fall back to retainTokens
      minShadowedRatio: 0.1      # minimum useful span, relative to thresholdTokens
      cacheWarmMs: 300000        # skip when the last routed request is older than this
      holdTtlMs: 900000          # maximum age of a ready summary
      maxSessions: 8             # sessions that may hold a summary at once
      maxFailures: 2             # consecutive failures on one summary route before the breaker opens
      failureCooldownMs: 300000  # probe delay once the breaker is open
```

The `background` section is validated at load time, not at the first trigger: a
`startRatio` outside `(0,1)`, a negative duration, or a `minShadowedRatio` that is
not below `startRatio` fails the plugin row with an actionable message. A silently
inert configuration is worse than a broken one.

`startRatio` and `maxFailures` are only taken from YAML **until the settings page
writes the same key**; after that the settings file wins. `0` disables
`cacheWarmMs` (cold-cache gate) and `holdTtlMs` (expiry) respectively.

### Settings file

The settings page writes `<DSH_HOME>/background-compaction/config.json`
(`~/.dsh/background-compaction/config.json` by default). It can be edited by hand
and takes effect on the next load; the page saves live.

```json
{
  "$schema": 1,
  "autoTriggerRatio": 0.85,
  "summarizationModel": { "provider": "", "model": "" },
  "maxFailures": 2
}
```

Precedence: **settings file > YAML config > built-in defaults.** A key only
overrides YAML when the file actually carries it, so the page never silently pins
the fields you did not touch. An empty `provider`/`model` pair means “follow the
conversation”; the page then shows the model that is really in force.

Writes are atomic (`tmp` → `fsync` → `rename`), and a corrupt file never blocks
loading: the plugin logs the diagnostic and keeps the YAML values.

## Key behaviour in 0.3.0

### Prune before summarize

DSH's pressure path (`compactPressure`) first runs the model-free
`toolResultPruner.pruneSession()` over oversized tool results and re-measures; if
pruning alone brings the context back under `thresholdTokens` it returns without
summarizing. This plugin reproduces that ordering on the paths it owns:

- at `totalTokens ≥ thresholdTokens`, before a held summary is swapped or the
  synchronous fallback runs, the pruner runs once and the surface is re-measured;
- if the prune alone resolves the pressure, any held summary is dropped
  (`reason=pruned-below-threshold`) and no compaction happens on this step;
- if the prune leaves the context above the threshold, the swap proceeds as usual.

In the Web/Desktop composition `dsh-web-app` disables the host-plane
`tool-result-pruner` and mounts its own inside each preset's isolated group, so
the plugin resolves the pruner through `agentPresets.serviceFor(agent,
'toolResultPruner')` after trying `ctx.get('toolResultPruner')` for compositions
that keep it on the host plane. A prune that replaces a node inside a held
summary's span also invalidates that summary immediately through the
`compaction/prune` feed (`reason=pruned-into-span`).

### Long turns: the `retainTokens` fallback

The span normally ends before the latest user message so the whole latest turn
stays verbatim. A long agentic turn (many tool steps) can exceed the verbatim
cap `tailRatio × thresholdTokens` on its own. Instead of skipping the session
until the next user turn, `selectRange` then falls back to the base engine's
retention rule: it cuts inside that turn at the last tool-pairing-balanced
boundary that keeps a `retainTokens` suffix (`retainTokens` is the routed
policy's resolved value — about 21.5k tokens on the 200k defaults). The held
summary records `tailMode: 'retain'` (normal cuts are `'turn'`); the
invalidation rule then allows a tail up to `max(tailRatio × thresholdTokens, the
tail it was generated with)` and discards it once the tail grows past that.

### When a held summary is discarded

A held summary is used at most once, and only while it still describes the exact
prefix about to be compacted. Every rule below exists because a stale summary would
silently corrupt the model's view; discarding one only costs a call.

| Condition | Result |
|---|---|
| not `ready` yet | nothing to swap |
| replay fingerprint differs | `summarize()` falls through to a real call |
| routed provider/model changed | discarded |
| first surface node changed | discarded |
| the span no longer exists in the surface | discarded |
| a tool-result prune replaced a node inside the span (`compaction/prune`) | discarded immediately |
| tail larger than `max(tailRatio × thresholdTokens, its generation-time tail)` | discarded |
| older than `holdTtlMs` | discarded |
| an unmatched `compaction/start` exists | no new generation starts |
| that marker predates the latest `session/end-seed` | stale marker from an earlier process, **not** a lock |
| consecutive failures ≥ `maxFailures` on this summary route | that route's breaker opens until `failureCooldownMs`, then one probe |
| another compaction holds the lock at swap time (`busy`) | summary kept, retried at the next step boundary |

Any `compaction/start` — including `/compact` and overflow recovery — **aborts** an
in-flight background summarization immediately.

Subagent sessions (`delegationDepth > 0`) never precompute: their contexts are
short and the win does not cover the cost. They keep the native synchronous path.

## Logs and evidence

Every line the plugin emits starts with `background-compaction:`.

| Line | Meaning |
|---|---|
| `engine ready …` | the engine mounted |
| `started session=… origin=auto\|bcompact mode=turn\|retain range=… shadowed=~…t` | a background generation began |
| `held ready session=… ms=… usage=…` | the summary is usable |
| `swap hit session=… range=… shadowed=~…t modelCalls=0` | committed with no model call |
| `pruned session=… count=… removedChars=… before=… after=… threshold=… resolved=…` | the model-free tool-result prune ran at pressure |
| `discarded summary session=… reason=…` | invalidated, see the table above |
| `held failed session=… route=… failures=n/m: …` | the background call failed; counted against that route's breaker |
| `summarize miss … held=…` | fingerprint missed, a real summarization ran |
| `skip session=… reason=…` | a gate refused to start (logged once per state change) |

A successful swap also writes `<DSH_HOME>/background-compaction/last-swap.json`:

```json
{
  "at": 1765500000000,
  "sessionId": "session-…",
  "origin": "bcompact",
  "range": { "start": 4, "end": 88 },
  "shadowedTokens": 41230,
  "shadowedTokenCount": 40120,
  "summaryChars": 3180,
  "tailTokens": 4310,
  "tailMode": "turn",
  "thresholdTokens": 68928,
  "totalTokensBefore": 46840,
  "messageCount": 4,
  "messages": [
    { "role": "system", "chars": 1180, "head": "You are a coding agent…" },
    { "role": "user",   "chars": 1900, "head": "This is an automatically generated checkpoint…" },
    { "role": "user",   "chars": 220,  "head": "keep going on the login page" },
    { "role": "assistant", "chars": 3400, "head": "Sure, I'll start by…" }
  ]
}
```

`messages` comes from `session.deriveMessages()` **after** the commit. The surface is
a pure projection, so those messages are exactly what the next request sends.

`range` is the replaced surface span (`result.shadowedRange`), not the seqs of the
`compaction/*` markers. `shadowedTokens` and `tailTokens` share the route-priced
unit; `shadowedTokenCount` is the heuristic count the engine writes into the durable
log.

## Compatibility

| Plugin | DSH | Notes |
|---|---|---|
| `0.3.x` | `0.3.0-rc.1` + | current line; `engines.dsh: ^0.3.0-rc.1` |
| `0.2.x` | `0.3.0-rc.1` + | previous line without the 0.3.0 behaviour below |
| `0.1.x` | `0.2.1-rc.2 … 0.2.3` | older line, `peerDependencies` only |

### What 0.3.0 changed

- **Prune before summarize**: the pressure path runs the model-free
  `toolResultPruner` first (reachable both on the host plane and in the preset's
  isolated group). When pruning alone resolves the threshold no summary is swapped
  or generated, and a `compaction/prune` landing inside a held span invalidates
  that summary immediately.
- **Long-turn tail fallback**: when the verbatim tail exceeds the cap, selection
  falls back to the base `retainTokens` balanced cut instead of skipping the whole
  turn; `held` and `last-swap.json` record `tailMode`.
- **Per-route circuit breaker**: failures are counted per `provider/model`, so one
  failing route no longer silences sessions on another route; changing the
  summarization model resets the counters.
- **Observability**: `remote.get()` gains `diagnostics` (held counts by state, last
  swap, last skip reason, open breakers); the settings page adds a read-only
  **Runtime status** card (`build b10`).
- **Model-switch behaviour corrected**: when `agent/pre-step` carries
  `modelSelection`, the session's logged request header still names the previous
  route during pre-step, so a ready held summary is still swapped on the switch
  step (with the previous route's budget). The earlier README said it would be
  dropped by the routed-target rule; `test/swap.test.js` now pins the real
  behaviour.

### 0.3.0-rc.1 compatibility fixes (introduced in 0.2.x)

| Change | Symptom before the fix | Fix |
|---|---|---|
| `BasicCompactionEngine.static inject` gained `sessionProjections`, and the base constructor registers a projection with it | a subclass `static inject` replaces the parent table wholesale, so the engine stopped waiting for that service and crashed with `Cannot read properties of undefined (reading 'register')` whenever it was not already mounted | `static inject` now lists `sessionProjections` |
| The model catalog moved off the Session controller (`remote.session.modelCatalog()` → `remote.models.catalog()`, 0.2.3-alpha.3) | the settings page always reported “model catalog unavailable” | the client calls `ctx.remote.models.catalog()` and injects `remote.models` |
| `@deepseek-ai/dsh-session` is no longer a plugin; `Session`/`SessionStore` moved to `@deepseek-ai/dsh-session-store` and a Session is built from `SessionData` | test-only, the plugin imports neither package at runtime | `test/swap.test.js` builds the Session through `checkSessionLog` + `ArraySessionData` + `Session.fromData` |

`agent/pre-step` carries `modelSelection`, which the parent engine uses to compact
before a model switch. This plugin does not read the field: the routed-target rule
drops a held summary only once the logged route has actually moved (see the 0.3.0
note above).

## How it attaches to DSH

The Web composition keeps the token **meter** on the host plane but moves the
compaction **backend** into each agent preset:

```yaml
# dsh-web-app/cordis.patch.yml
- id: compaction-basic
  disabled: true

# dsh-web-app/presets/standard.patch.yml
- id: compaction
  name: cordis:group
  group: true
  isolate: { compaction: true, toolResultPruner: true }
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
    - id: command-compact
    - id: tool-result-pruner
```

So every agent's `ctx.compaction` comes from its preset, inside an isolated scope.
This plugin mounts **on the host plane** instead — it disables the host-plane
`compaction-basic` row and inserts its own engine there — and works through
`agent/pre-step`, which bubbles to the root:

- it commits its summary through the inherited `compactRegion`, so it does not need
  to be the agent's `ctx.compaction`;
- the preset engine stays in place as the fallback: overflow recovery, `/compact`,
  and any step where the summary did not arrive in time;
- both read the same `ctx.tokenMeter` and the same threshold arithmetic, and the
  durable `compaction/start` marker serializes them, so only one compaction runs at
  a time.

That is deliberate: **take over the timing, keep a fallback that cannot get it
wrong.**

### What is overridden

| Member | Treatment | Why |
|---|---|---|
| `static Config` | extended | adds the `background` section |
| `constructor` | overridden | splits the config, loads settings, registers hooks |
| `compactIfNeeded` | overridden | prunes first at the threshold, then prefers a held summary on the pressure path |
| `summarize` | overridden | a fingerprint hit returns the held result |
| `compactNow` | **not** overridden | it runs with `owner: null`, and the public `compactRegion` requires an open turn — a swap cannot happen there |
| `compactRegion` | not overridden | the durable transaction must stay exactly as shipped |

## Development

```bash
npm install     # DSH packages pinned to 0.3.0-rc.1
npm test        # 135 cases
```

| File | What it pins |
|---|---|
| `test/spec.test.js` | the 200k-window threshold is **68928** — the threshold arithmetic |
| `test/swap.test.js` | a full swap against a **real Session**, the model-switch step, and the prune-then-swap order, asserting the model call count does not grow |
| `test/integration.test.js` | a real Cordis `Context`, the real `BasicCompactionEngine` superclass, activation through `ctx.plugin()` the way the Loader does it, and the prune-before-summarize gate |
| `test/breaker.test.js` | the circuit breaker is scoped to the summarization route |
| `test/remote.test.js` | the client's inlined Remote contract matches the host module |
| `test/settings.test.js` | atomic writes, corrupt-file tolerance, unknown-key preservation |
| `test/policy.test.js`, `test/held.test.js`, `test/range.test.js` | the trigger gates, the invalidation matrix, and tool-pairing-balanced cut points, including the long-turn `retainTokens` fallback |

### Why the DSH packages are devDependencies

The 0.3 desktop build keeps its packages inside `resources/app.asar`, which plain
Node cannot traverse, so tests install their own copies at the pinned version.

Those copies never shadow the running host: DSH's profile resolution
(`profile-resolution` in `dsh-app-boot`) intercepts bare specifiers for a **linked**
plugin by walking its ancestor `node_modules` positions and, at the first position
whose package manifest lists the name in `peerDependencies`, resolving straight to
the installation's copy. That is why the peer ranges must stay correct — they are
the resolution contract, not just a version statement.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Plugins page shows the bundle as incompatible | DSH is older than `0.3.0-rc.1` | upgrade DSH, or stay on plugin `0.1.x` |
| Settings page says `cannot get property "remote.<ns>" without inject` | the renderer is still running the previous client bundle | fully quit and reopen DSH; the footer's `build bX` tells you which one loaded |
| Code changes have no effect and no new log lines appear | the profile holds a **copy**, not a link | reinstall with `link:`/`file:`, or use a junction |
| Settings page says `settings remote is not mounted` | `ctx.remote.$mount` failed | check the host log for `settings remote unavailable` |
| `/bcompact` answers “not enough history to compact” | the compactable span is under 512 tokens | talk a couple more turns, or read one file |
| The automatic path never fires | the context has not reached `thresholdTokens × startRatio`, or the span is under `minShadowedRatio` | check the `skip … reason=` log line; remember the threshold is ~68.9k on a 200k window, not 160k |
| Background work stopped after failures | the summarization route's breaker is open | wait `failureCooldownMs`, or set `maxFailures` higher in settings |

## License

MIT