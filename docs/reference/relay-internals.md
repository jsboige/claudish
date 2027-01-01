# Relay / sidecar mode — internals

**Deferred from `CLAUDE.md` (v7.2+ section).** The mode table, env vars and hard gotchas stay in `CLAUDE.md`; this file holds the mechanism. Operational runbook: `docs/deployment/relay-sidecar-deployment.md`.

## Motivation (historical)

Historically every cluster machine pointed Claude Code's `ANTHROPIC_BASE_URL` directly at po-2023's proxy container. That made po-2023 a **single point of failure** — when it crashed (2026-07-02), the whole cluster stalled. The relay design removes that: each capable machine runs its own claudish container (a **sidecar**) that relays to the central hub in nominal mode but takes over locally when the hub dies.

## Components (`packages/cli/src/fork/server/relay.ts`)

- `forwardToUpstream(c, body, state)` — builds outbound headers (copies inbound minus hop-by-hop, **preserves `X-Claudish-Machine`** so central attribution survives the relay, then **injects the cluster key as `x-proxy-key`** — NOT `x-api-key` — and **keeps the client `authorization`**). The `x-proxy-key` form passes the hub's auth gate without triggering `NativeHandler`'s proxyKey→Anthropic swap, so a relayed native (Opus) request from ai-01 passes through to Anthropic on ai-01's own OAuth (the hub stores no Anthropic key). `x-api-key` would arm the swap → strip auth → 401. **#1445**: a client `x-api-key` **or `x-proxy-key`** that is not this relay's cluster key is **re-homed into `x-claudish-consumer-key`** before that delete and that overwrite (two values, or a value an upstream hop already carried, ride as one comma-joined list), so a scoped inbound key reaches the hub's scope decision (`proxy-auth.ts` reads every presented credential and refuses two different scoped keys); the dedicated name is stripped before api.anthropic.com with every other `x-claudish-*` header, so a consumer secret never reaches a provider. Re-homed rather than kept in place on purpose: the relay cannot know every key the **hub** accepts (the previous one during a rotation), so it never re-presents an `x-api-key` or `x-proxy-key` it does not own. Optionally gzips the request body, `fetch`es `${upstream}/v1/messages`. Pre-stream failure → returns `null` (caller falls through to local for that request). Success streaming → repiped via `createAnthropicPassthroughStream(…, { capture: false })` (ping keepalive + `finalizeWithError`, so a mid-stream hub death still emits a terminal `message_stop`).
- `startUpstreamProber(state)` — heartbeat `GET /health` every 10s. **Hysteresis:** `FAIL_THRESHOLD` consecutive failures → AUTONOMOUS (fast failover) — **3 since #1526** (2 before it), so two slow answers are not a dead hub; recovery needs 3 OK heartbeats **+ 60s cooldown + a deep tool-call probe** (role-shaped `claude-haiku-4-5-20251001` by default — see the #613 bullet below — which must complete with `message_stop`) before returning to NOMINAL (anti-flap).
- `readRequestBody(c)` — inflates a gzipped request body on the hub (detects gzip magic bytes, so it's correct whether or not the runtime auto-inflates). Zero cost on the uncompressed LAN path.

## Wiring

The relay branch sits in the `/v1/messages` route **before** `interceptWebTools` / `getHandlerForRequest` / `logRequest` — so nominal forwards bypass local capture automatically (mode-aware capture for free). `standalone-proxy.ts` reads the env, builds `RelayState`, passes it in `ProxyServerOptions.relay`, and starts the prober.

## Which routes relay, which stay local (Refs #291)

Only the two serving routes forward (`forwardToUpstream` has exactly two call sites, `proxy-server.ts:2218` inside `/v1/messages` `:2186` and `:2350` inside `/v1/chat/completions` `:2329`):

| Route | Nominal relay mode |
| --- | --- |
| `POST /v1/messages` | forwarded raw to the hub (`:2218`) |
| `POST /v1/chat/completions` | forwarded raw to the hub (`:2350`) |
| `POST /v1/messages/count_tokens` | **never relayed** — always local |

`/v1/messages/count_tokens` (`:2013`) resolves a handler locally through `getHandlerForRequest` (`:2031`) and counts on this node even when the relay is NOMINAL — only the native case fetches `api.anthropic.com/v1/messages/count_tokens` directly (`:2123`). Consequence: in NOMINAL, `CLAUDISH_NO_ANTHROPIC` **acts on `count_tokens`** (a `claude-*` count is rerouted to the budget sonnet and counted locally) while forwarded `/v1/messages` traffic never reaches the guard — the local policy sees only the routes that stay home. Measured 18/10 on po-2024: 7 `[Proxy] NO_ANTHROPIC: rerouting native 'claude-opus-4-8' → budget 'glm-5.2'` lines during a fully NOMINAL window (route attribution of those specific events: unproven from the log line alone — the coordinator's `count_tokens` hypothesis is the candidate, po-2023 owns the pairing).

## Leak-policy backstop (defense in depth)

`CLAUDISH_NO_ANTHROPIC=1` (was set on every machine ≠ ai-01; withdrawal in progress since 13/11, see the gotcha in §Relay / Sidecar Mode below) makes `getHandlerForRequest` reroute any bare native (`isNative`) target to the budget `modelMap.sonnet` instead of real `api.anthropic.com`. Depth-guarded recursion + a fail-closed refusal handler prevent both infinite loops and leaks on a misconfigured mapping. See memory `leak-policy-binary-by-machine`.

## Compression (Phase B, WAN only)

LAN sidecars do **not** compress (the hub decompresses to proxy anyway; the LAN isn't the bottleneck). WAN externals (po-2025, web1 → models.myia.io) set `CLAUDISH_RELAY_COMPRESS=1` → native `Content-Encoding: gzip` on the **request body only** (never the SSE response — gzip buffering would risk a hang). The uplink (system + history + tools) is the constrained asymmetric direction.

## Outage capture reconciliation (Phase C)

On a sidecar, loose captures exist *only* because an outage forced AUTONOMOUS mode — so any loose `req-*/resp-*` files ARE outage captures. `scripts/reconcile-outage-captures.ps1` packs them into `reconcile/outage-<machine>-<start>_<end>.7z` (machine-namespaced, no collision with daily `captures-YYYY-MM-DD.7z`), uploads to GDrive `reconcile/`, and deletes loose only after a verified archive + confirmed off-site copy. The hub merges them nightly; attribution is correct because each `req-*.json` body carries `machine` (commit 141d160). `CaptureUtils.psm1` → `Get-OutageArchives`.

## The two upstream failure signatures

A relay flap has **two** signatures, and they do not mean the same thing. Only the first is local.

| Signature | What it is | Who absorbs it |
|---|---|---|
| **Connect failure** — refused / reset, fails in milliseconds | *client-side transport* **only under #80's precondition — the hub independently reachable at the same moment** (there: the Docker Desktop tunnel); a refusal with the hub down is the hub, not the transport | the single +250 ms retry (#80 part 2); an absorbed retry does **not** `markFail` |
| **Invalid response** — TCP accepted, nothing valid returned | **hub-end availability**: the port is open, the process answers nothing readable | nobody — it reaches the client |

Measured on po-203, **2026-10-08 `08:48:52→08:50:55Z`**, the same signature on **three independent
paths to the same hub**: the host's own `curl http://192.168.0.50:3000/health` (**no Docker in the
path at all**), the `:18182` TCP relay (`relay.js`, a raw `net` pipe), and **IIS ARR on the ingress**,
which logged **34 × 502** (substatus 3/6, **win32 12152 = `ERROR_WINHTTP_INVALID_SERVER_RESPONSE`**)
over the window — the failed entries including real client `POST /v1/messages` from
`claude-cli/2.1.292|2.1.293`. Between the probes bracketing the window, the hub's `/health`
`instanceId` changed (`9a8295e5…` → `99c2feef…`) and `uptimeSec` reset — read from po-203's side as
a process replacement **bounded to that interval** (an id change dates nothing by itself); the relay
returned NOMINAL 32 s later. **The replacement is corroborated hub-side, and its cause is a Docker
Desktop engine recovery — see below.**

**Measured again on 2026-10-23, and it inverts the reading.** 19 AUTONOMOUS transitions on the
po-203 relay (04:11→08:39Z) looked like a hub outage. The hub-side cross-check eliminated the hub:
po-2025's watchdog persisted 21 OK probes with a monotone `uptimeSec`, its capture store showed no
gap across 10 031 captures, and **1 525 po-203 captures were served during the very episodes the
relay called down**. What the flap measured was **upstream latency through the `:18182` tube**, not
availability: headers ran 3 893-10 899 ms over 04:46→07:31Z (12 episodes), then 247-343 ms after
07:46Z while heartbeats kept failing (6 episodes — tube or seat, **not established**: no portproxy
telemetry). The 2026-10-08 case above is the counter-example that keeps this honest: **same
instrument, opposite verdict**, which is exactly why the three hub-side proofs (persisted watchdog
probes with monotone uptime, per-10-minute capture gaps, presence of the flapping seat in the
captures) are required before either reading. Discriminator on the seat itself: **slow headers +
failing heartbeats = slow upstream; fast headers + failing heartbeats = local tube/seat.** A
`/health` heartbeat timeout is never, on its own, evidence the hub is down — it shares the tube and
the host with everything else.

**Attribution at fleet scale — the #730 grid (po-2027, 27/10→01/11, 42 episodes / 424.2 min).**
The same doctrine applied to five days of AUTONOMOUS episodes on one seat, every class carrying its
proof, two recomputes assumed (grid + provenance:
[#730 comment](https://github.com/jsboige/claudish/issues/730#issuecomment-6574563173)):

| class | episodes | min | share | proof |
|---|---:|---:|---:|---|
| HUB — named 5xx | 7 | 12.4 | 2.9 % | 502/503 named by the hub |
| HUB — by construction | 6 | 73.0 | 17.2 % | 30/10 drain cluster (5 episodes) + 01/11 00:41 hub recreate |
| not hub-side — the probe itself | 4 | 5.3 | 1.2 % | hub journal 0×5xx AND 36-92 capture files per window |
| seat — Netwtw14 | 8 | 46.3 | 10.9 % | seat `System` journal join |
| undetermined | 17 | 287.2 | 67.7 % | `/v1/messages` plane alive in every window (captures); no hub event, no seat signal |

The undetermined class is the largest by time and is **bounded, not opaque**: in every one of its
windows the hub was serving the seat's message traffic, so the residual points at the heartbeat
path itself — which no current instrument sees. Three limits bound any re-measure: container logs
die with the container (the 21 windows ≤ 31/10 have no hub-side journal, ever), `/health` is never
captured (captures cover `/v1/messages` only), and `failover-events.log` only starts 01/11 05:16Z.
**The single measure that closes the undetermined class is the `[Health]` marker (#812)** —
heartbeat lines logged hub-side — which lands at the next natural hub recreate.

**What the hub-side journal holds (po-2025, `~/.claudish/docker-events.log` — the durable collector
of issue #169).** At 08:50:56Z a `container start claudish-proxy` **carrying the same container id**
(`32c3f1378a91`) — and between 06:34:11Z and that event **no `create`, `stop`, `die`, `kill` or
`destroy` at all**. A container cannot be *started* without having been stopped, and the daemon that
would have logged the stop was itself gone. ⚠ **`com.docker.compose.replace=claudish-proxy`
identifies no actor and no recreate**: it is stamped at creation and persists, so it reads as a
recreate on a container that was never recreated (its `environment_file=D:\claudish-shadow\.env` is
a creation-time fact for the same reason) — and the refutation here is direct, since **no `create`
event exists anywhere in the window**. The same-second sibling closes it: `08:50:58Z start
myia_vllm-mini-frognano-4b d5d45279654c`, again the id created earlier (08:26:33) with no prior
`die` — **two bare starts, 2 s apart, on two containers of two different compose projects = the
Docker Desktop engine restart signature**, the same shape the watchdog names the same day
(`ENGINE-DOWN: docker CLI cannot reach the engine`, then `DIAG[engine-down]: port 3000 DEAF
(refused)`); a create/start/die/destroy burst of ephemeral containers at 08:00–08:01Z shows the
engine had already bounced that morning. Not a reboot: the System log 08:40–08:56Z holds no
41/6008/1074.

**Reconciled 2026-10-10 (issue #419, c.6093767933) — the two readings were never in conflict.**
po-2025's watchdog uptime comes from `docker inspect State.StartedAt` (the daemon-held container
record), *not* from a probe; the `/health` `instanceId`/`uptimeSec` pair is the in-process view; and
`watchdog.log` is stamped **local (UTC+2)** while `docker inspect` and `/health` are **UTC** —
comparing the two without conversion fabricates a false 2 h gap. The corrected readings are
`2.2 h` at `08:47:25Z` → `0.2 h` at `09:02:04Z`: **`StartedAt` and the process identity reset
together at the event**, the two instruments agree, and the "contradiction" was a transcription
error on po-2025's side, retracted. What stays unestablished is only the *cause of the engine
event*, never the shape of what the relay saw.

Day scale stays counted by the journal's shape (a `start` with no logged `stop`) — the honest unit,
since the collector can also lose ticks (#417/#419): **3 such `start`s on 2026-10-08** (06:34:11Z,
08:50:56Z, 11:20:37Z — the last with no observed process replacement, `RestartCount=0`,
`StartedAt=12:02:02Z`), against **2 drained gestures** that day; over the whole available journal,
**20 such `start`s across 82 hub `start`s since 22/09**. `drain.log` is silent on all three —
correctly so for an engine recovery: **there was nothing to drain**. That silence is why the durable
collector matters here: `scripts/docker-events-collect.ps1` (#169).

**The fully-attributed counter-example (2026-10-10 01:03:47Z).** One night later the same fleet
produced the pair with a cause we own end to end: a **watchdog proactive** restart (uptime 11.9 h
≥ 11 h, quiet window), drain to a true zero in **84 s** — `0 in flight — no client interrupted` —
`docker restart` back in 9 s, `OUTCOME success`. `StartedAt` and the process counters reset
together, and **the two edge 502s that night (01:03:42/46Z) are the stop-start interval of that
restart** — the sharpest available measurement of what a hub restart costs on a fallback-less WAN
path (po-203, 2026-10-10).

**Day scale (2026-10-08, closed).** **11 AUTONOMOUS episodes, 11 recoveries** (03:26:02 → 11:13:21);
**10 of the 11 have matching 502 minutes**, and **179 of the day's 184 502s fall inside a flap
window** (13 729 requests, 1.3 %). The single episode with no 502 anywhere
(**05:49:05→05:50:28**, 83 s) is the one consistent with the local transport class: the two
signatures coexist, neither abolishes the other.

⚠ **The relay tally is a lagging, insensitive proxy, and two blind spots make it lossy.** The
heartbeat arms on **`FAIL_THRESHOLD` consecutive** failures (2 when this was measured, 3 since #1526), so it never flaps on a single-minute blip (2026-10-08:
502s at **00:09, 03:12, 03:41, 03:44, 19:52** — present in the 502 record, absent from the tally),
and it can miss a hub restart outright (**12:01**: one 502, the hub's process replaced ~12:02 — **no
flap at all**). Reading the tally alone therefore **under-counts** hub unavailability *on the WAN
ingress*. The instrument that does not is the **ingress IIS log** (`W3SVC49/u_ex<yymmdd>.log`):
`awk '$12==502'` over the **status / substatus / win32** columns — with its own scope: it sees
**only the requests that traverse it**; LAN-direct clients and sidecar traffic on the `:18182`
tunnel never appear. Joined to `/health`'s `instanceId` + `uptimeSec` for process identity, an
`instanceId` change *bounds* a replacement between two observations; it does not date it, absent a
corroborating timestamped event.

**`/health` also publishes `version` and `revision` (#1140)** — two different questions. `version` is the upstream release id from `packages/cli/src/version.ts`; on this fork it **cannot tell two images apart** (deploys go through `docker compose build`, never a release bump — it has read `7.1.2` since 2026-05 across a thousand commits). `revision` is the **build's git SHA**, baked at image-build time: `CLAUDISH_REVISION` build arg → `generate-version.ts` → `version.ts` (compose `build.args`, fed by `install-sidecar.ps1` from `git rev-parse HEAD`; `"unknown"` = built outside that path). This is the field a **fleet-rollout verification artifact reads to name the build it probed** — `instanceId` + `uptimeSec` name the *process*, `revision` names the *image's commit*, and a stale container (previous image) reads as a revision mismatch, not as a passing probe. Additive fields; nothing gates on them. **Reading it fleet-wide is one command: `python scripts/fleet-revision-audit.py`** (`--seat NAME=URL`, `--local`, `--expect SHA`) — one bounded `GET /health` per seat, one table, and the three states kept apart: `deployed` (a SHA), `unknown` (the key, built without the arg), `absent` (no key — older than #1143). It reads `/health.revision` and **never the OCI label**: measured on the po-2023 relay (26/11) and on the po-2024 sidecar (27/11), `org.opencontainers.image.revision` carries bun's commit (`0d9b296a…`) inherited from the base image, because the `Dockerfile` declares no `LABEL`. Exit 0 fully deployed · 1 a readable seat is not · 2 incomplete read. Measured 27/11 21:08Z: **0/3 deployed** (hub `unknown`; relay `.46` and the po-2024 sidecar `absent`).

**`/health` also publishes `eventLoopMax60sMs` (windowed max, retires), `eventLoopBlockedMs5m`
(floored sum of lag over ~5 min — weighs a block by its length) and `eventLoopMaxMs` (cumulative
high-water since start) — the #587 gate instrument** for the "relays flip AUTONOMOUS while the hub
loop was merely busy" class: if these stay at a few ms during an episode, neither a cached `/health`
nor a separate listener would have answered it, and the A/B choice is moot. A tick ≥ 250 ms late
additionally logs one `[EventLoop] lag=<n>ms` line (timestamped by `docker logs -t`), joinable with
the sidecars' `→ AUTONOMOUS` transitions on the same clock. It is a manual 20 ms tick
probe, **not** `perf_hooks.monitorEventLoopDelay` — that API is a measured stub on the production
runtime (a 200 ms synchronous block records 0 on oven/bun 1.3.14, script and test context alike).
⚠ **Windows seats read with a floor**: the 20 ms interval fires at ~31 ms there (timer granularity),
so every tick "lags" ~11 ms — p50-style readings carry that floor, and it is why the blocked sum
floors at 50 ms. The hub (Linux) is unaffected. **The probe runs on the MONOTONIC clock**
(`performance.now()`, #615 review): `Date.now()` is wall time, so an NTP resync or the WSL2 VM clock
catching up after host load would step it forward and manufacture a phantom `[EventLoop]` line — the
false positive that would then correlate with an AUTONOMOUS flip caused by the same host event — while
a backward step silently drops samples. The line's wall time comes from `docker logs -t`, which is the
clock the sidecar transitions are read on. Appended keys only (#156/#439 discipline); nothing
in the data path or the health route gates on them.

**`/health` also publishes `configShape` (#1695)** — `{apiKeys, customEndpoints, routingRules}`,
**counts only, never a name or a value** (the field is ungated and fleet-read; it must never carry
credential material — not even an env-var NAME; same rule as `captureBindWrite`, #291). It counts
the config **the process actually loaded** — the 13/12 incident class (`{}` written by a test run
outside the tree, ~11 h of served nothing, found by its victims): the shape makes an empty config
readable as `0/0/0` before any request lands on it. Alongside it, a start whose loaded config holds
**no credentialed provider at all** writes ONE greppable console line (`[Proxy] configShape: …`);
a normal start writes nothing. "Credentialed" is config-scoped per the rescope: an `apiKeys` entry
with a non-empty value or a `customEndpoints` entry — CLI-passed keys (`openrouterApiKey`,
`anthropicApiKey`) are not config and do not count. Pins: `config-shape.test.ts` +
`proxy-server-config-shape-route.test.ts` (mutation evidence on the PR).

**Client impact beyond the 502s — #410 owns the defect; the *timing tie* now holds.** The Zod
rejection is real and measured: `config.json` carried `maxConcurrency: 16`, the image then in
service (07/10) caps at 8, and an endpoint failing validation is dropped whole (by design, with a
stderr warning), so the entire `frognano` entry was skipped and **`frognano-4b` and `mini` stayed
down until the revert at 11:17:25Z** — about 2.5 h. *"The 08:50:56Z restart re-read `config.json`"*
holds because the replacement at that instant is corroborated hub-side (same container id restarted
by the engine, no `create` anywhere in the window): the process did restart there, and a process
restart is the instant a config never validated against the *running* image takes effect. (Read
strictly, the 2.5 h window is bounded by two observable ends — the restart and the 11:17:25Z revert
— and the general rule survives whatever timestamp the restart carries.) On ai-01 the same window
sent clients to the walled last step of the local cascade, a 403 (#409).

**Consequence, standing.** On this fleet **a relay flap is a reading of hub *reachability from the
relay* — not a local Docker artifact, and not a cause localisation**: the three concordant paths
qualify *this* window (the failures sat at the hub end of the path on 08/10); they do not
pre-locate the cause of future flaps. Never let *"impact client nul"* cover the **WAN entry**. Only
the relay-**bypassed** *local* clients are shielded from a hub outage — which is the measured
argument for pointing the WAN entry at a relay rather than straight at the hub
(`models.myia.io`, IIS site id=49).

## Reading the relay's verdict lines (§Verdicts)

Every verdict line is a decision the relay made under its own arming rules — the line says what the
relay concluded, never why the conclusion is true. Reading rules, each anchored to a measured
window:

- **The transition line names its TRIGGER, and the trigger is not the cause.** `DOWN after 3
  failure(s) (heartbeat) → AUTONOMOUS` arms on the heartbeat channel; `DOWN after 3 failure(s)
  (forward-connect: …)` arms on forwarded requests. The parenthetical says which channel tripped —
  deciding between client-side transport and hub-end availability still takes the two-signatures
  table above.
- **Count episodes by lines that END with `AUTONOMOUS`** — the word mid-line is not a transition
  (the ~6× overcount rule of `traffic-analysis.md` applies verbatim).
- **`(aborted-on-autonomous)` lines are the trip cost, not client errors.** The flip releases only
  forwards still WAITING for response headers (`RelayState.headerWaiters`): the controller leaves the
  set in the same microtask its headers land, so a forward whose body is already streaming is never
  aborted — it must still reach `message_stop` (#1437, pinned both ways: a released waiter and a
  surviving stream). Each released forward then falls through a SECOND, local attempt (`this request
  served LOCALLY [n/3 before AUTONOMOUS]` — the counter is the arming count this forward fed (corpora
  written before #1526 carry `/2` — a bare `[x/2` grep must anchor on the whole suffix, not the digit); the
  #80 precondition in action). Measured: po-2027 — 117 flips and 89 aborts over a 72 h window whose
  **tail carries no relayed traffic at all** (this seat's client stopped traversing the relay at
  04/12 17:03:19Z; no abort can exist without a forward), every abort 0.000–0.074 s after its flip and
  back in the local pipeline within 16 ms; po-2023, 48 h — 6 aborts, 5 of them then
  refused 401 (keyless `claude-haiku-4-5` probes). "Served locally" is therefore a re-attempt, never a
  guarantee of service.
- **Recovery is two lines, and the second is the verdict.** `deep probe OK — message_stop after
  <n>ms` then `healthy again → NOMINAL (relay resumed)`: the deep probe (a real tool-call stream)
  is the gate; the heartbeats only earned it a hearing. Measured 31/10 on po-2024: hub entry down
  05:12:59Z, sidecar AUTONOMOUS 05:13:12Z (13 s later), entry back 05:36:32Z, deep probe OK
  (8 332 ms) → NOMINAL 05:36:36Z — 23 min 24 s autonomous, 301 requests served locally, zero
  client errors. The probe's seconds are dead time added to recovery by design: hysteresis's price.
- **The protocol has a floor, and `window − probe` is how you subtract it: only the 60 s cooldown
  is hard — the rest is at most one heartbeat interval of tick alignment, so the floor lives in
  [60, 70] s, and any excess above it is real hub downtime, not recovery latency.** The gate at
  `relay.ts:1243` fires on the first tick where 3 consecutive OK heartbeats (`OK_THRESHOLD = 3`)
  AND `RECOVERY_COOLDOWN_MS = 60_000` since the flip both hold, and ticks run every
  `HEARTBEAT_INTERVAL_MS = 10_000` (`:1285`) — the probe launches on that tick, inline. One
  container, one process lifetime, three windows on 2026-11-04 (po-2028): 69,70 s − 3 672 ms =
  **66,03 s** · 68,70 s − 2 606 ms = **66,10 s** · 87,11 s − 21 101 ms = **66,01 s** — a 60 s
  cooldown plus 6 s of tick alignment. **For a heartbeat-timeout flip that alignment is not a
  draw, it is `10 − t`**: `markFail` stamps `lastFlipAt` when the second heartbeat gives up, `t`
  after its tick (`t` = `CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS`, default `HEARTBEAT_TIMEOUT_MS =
  4_000`), so the first tick past the cooldown is the seventh and `window − probe = 70 − t` —
  66 s on the 4 s default, **61,9 s on po-2023's first 2026-11-04 flip** at 9 s (po-2027
  measured the same 61 s at 9 s, #867). **`t` is legal only in [2_000, 9_000] at the default
  cadence** — at a longer `CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS` the ceiling follows the cadence
  (cadence − 1 s: 24 000 at 25 s, #1673) — the MIN
  (`MIN_RELAY_HEARTBEAT_TIMEOUT_MS = 2_000`, `relay.ts:128`) stops a hand-edit from turning the
  prober into a coin flip on ordinary latency, and the MAX (`relay.ts:129` =
  `HEARTBEAT_INTERVAL_MS − 1_000`) keeps a heartbeat from overrunning the next 10 s tick;
  out-of-range values fall back to the 4 s default. A reader checking a quoted `t` can rule on
  legality before any arithmetic. Only a flip stamped off-tick (`forward-connect`,
  `forward-http-*`) draws its alignment anywhere in [60, 70] s. Quoting one seat's 66 s as *the*
  floor mis-states a seat on another heartbeat timeout by the difference. **It is a floor
  measured from `markFail`, not an expected duration**: the seventh tick only opens the door if
  the OK streak is complete, and each tick that misses it adds 10 s. The other four po-2023
  windows that evening read 73,1 s (one tick late) and 559,0 / 601,1 / 663,9 s, where the door
  opened, the probe failed at it, and recovery waited on retries (the #867 class). The fourth po-2028 window reads
  147,24 s − 1 218 ms = **146,0 s** on the same arithmetic — the day po-2025's *host* rebooted
  at 13:44:56Z, the cooldown expired while the hub was still down and the probe waited for its
  hearing. On a first-attempt probe timeout, add the full first budget (30 s default; 10 s under
  `CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS`, #868) plus the fallback attempt. **Kill switch**:
  `CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS=0` restores the pre-#867 behavior byte for byte (first
  attempt at the full 30 s `DEEP_PROBE_TIMEOUT_MS`) without a code change (`relay.ts:285-287`;
  otherwise legal range [1_000, DEEP_PROBE_TIMEOUT_MS], out-of-range falls back to the 10 s
  default). The failure line carries what the attempt cost — `failed after <n>ms (budget <B>ms,
  <reason>)` — and every success line (`deep probe OK`, the quota-liveness return) names the
  attempt that served (`attempt 1/2` / `2/2`), so the per-flip before/after greps one line per
  decision instead of reassembling it (#867). **A reader quoting
  raw `DOWN → NOMINAL` durations over-states every episode by the protocol's own floor**; the
  subtraction is what tells a 70 s heartbeat blip from a 150 s outage.
- **The prober's cadence is tunable per seat (`CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS`, #1673) — and the
  timeout's ceiling follows it.** Absent, empty, garbage or out of range ⇒ the default
  `HEARTBEAT_INTERVAL_MS = 10_000`, i.e. the current behaviour, unchanged; legal range
  [5_000, 60_000] (`MIN_/MAX_RELAY_HEARTBEAT_INTERVAL_MS`). Read **once at startup**
  (`getHeartbeatIntervalMs()`): the cadence is a `setInterval`, and the timeout's ceiling is DERIVED
  from the same value (`resolveMaxHeartbeatTimeoutMs()` = interval − 1 s), so the two can never
  disagree — a seat changes it by recreating its container. **Why it exists (measured 2026-12-12,
  po-2027, issue #1673)**: the hub's published port holds a NEW connection's answer for 2.4-7.4 s
  (the coordinator's three-path probe, 900 samples per path from po-2025) and up to 23.8 s through
  the `models.myia.io` gate, while an ESTABLISHED connection answers in ~112 ms; the seat's 9 s
  budget sits inside that distribution — six AUTONOMOUS episodes in 4h20 that day, every one a
  `timeout after 9000ms`, 9.9 % of the time AUTONOMOUS. The edge was never down, the bound was.
  **The price — latency on both sides, and NOT the same on each (#1681)**: the flip waits
  `FAIL_THRESHOLD` failing ticks — 2–3 cadences plus the heartbeat's budget: 24–34 s at the 10 s
  default on the 4 s budget, 29–39 s at 9 s, 74–99 s at 25 s on a 24 s budget. The return waits
  `OK_THRESHOLD` OK ticks **and** the 60 s cooldown (`RECOVERY_COOLDOWN_MS`) since the flip, then
  the deep probe: a hub back right after the flip returns at **60–70 s** at 10 s and **60–85 s**
  at 25 s (the cooldown dominates), a hub back after the cooldown **20–30 s** / **50–75 s** after
  its return. (Arithmetic from the three constants; the floor itself is measured in the #867
  bullet above, at the 10 s cadence.) **Side effect to know**: the heartbeat's connection is
  REUSED for 2-3 ticks at the 10 s cadence, the pool drops it by ~30 s of idleness (in-container
  experiment on the seat's own Bun, 15 requests), and at a 25 s cadence EVERY tick opens a new
  connection — a longer cadence buys tolerance only through a longer budget, and it walks the slow
  path every time.
- **The probe's first attempt is intermittent within one seat, so a fixed order is not the fix.**
  Same container and process lifetime: **3 of 4** windows on 2026-11-03 fell back to `glm-5.3`
  after a haiku `TimeoutError` (second attempt 1 586 / 1 169 / 1 242 ms), while **0 of 4** did on
  2026-11-04 (first attempt succeeded in 3 672 / 2 606 / 21 101 / 1 218 ms). A seat-constant
  reading of "haiku-first is chronically slow" (27 of 39 probe timeouts on po-2027, #867, 134
  client-visible `Cannot reach api.z.ai` that day) is one same-seat flip away from being wrong.
  What this supports is a **short budget on the first attempt**, not a reordering.
- **A quiet AUTONOMOUS window says nothing about the hub** — once autonomous the relay sends
  nothing upstream, so no client request can refute the verdict (the asymmetry pinned above);
  corroborate hub-side (watchdog probes, capture gaps) before reading a flap window as hub time.

### The entry probe's mode-dependent verdicts (§Verdicts, `hub-entry-probe.py`)

Three of the probe's verdicts turn on this seat's relay mode, and **only a live `/health` may
supply it** (`role=relay-nominal|relay-autonomous`, trap T9). The last `→ NOMINAL` / `→ AUTONOMOUS`
line in the container log is a fallback that can be hours stale: a stale `NOMINAL` would render
`PROBE-BLIND` — exit 2, *do not escalate* — on exactly the hang the probe exists to catch (a
sidecar can freeze on the same event-loop mechanism as the hub, stop writing transitions, and leave
the log's last word `NOMINAL`); a stale `AUTONOMOUS` conjures a false `ENTRY-UNRESPONSIVE`. With no
live role those shapes degrade to `UNKNOWN` — absence of a signal is not a signal. Pinned: two
timeouts + log-only `NOMINAL` → `UNKNOWN`, not `PROBE-BLIND`.

- **`ENTRY-UNRESPONSIVE`** — both layers fail to answer **before the timeout** *and* the seat's
  relay is live-AUTONOMOUS: a hang measured at two independent layers, corroborated by a live
  relay. Measured live 30/10 15:21Z: TCP accepted on the published port, no HTTP answer in 15 s.
- **`PROBE-BLIND`** — the same two timeouts but a live-NOMINAL seat: the hub answers the relay's
  heartbeats, so the probe's own path is blind, not the entry. Exit 2.
- **`FACADE-UNRESPONSIVE`** — L1 alive while the façade produced **no status at all**: timeout,
  refusal, DNS or TLS error (trap T10). A REFUSED façade *did* answer (RST) — that is why the
  verdict reads "no status", not "no answer": the pre-#779 reason string ("never answered before
  the timeout") was wrong for a refusal, and the same branch returned `NOMINAL` for refused / DNS /
  TLS — a façade serving nothing read as healthy.

Exit codes: `0` NOMINAL · `1` degraded (ENTRY-DOWN, ENTRY-UNRESPONSIVE, PATH-BROKEN,
FACADE-502-ONLY, FACADE-UNRESPONSIVE, SEAT-DETACHED) · `2` inconclusive (`UNKNOWN`,
`PROBE-BLIND`) or usage error.

## Tests

`relay.test.ts` (16 — hysteresis, header build incl. ai-01 Opus passthrough, gzip, never-hang delegation). Budget-free resilience E2E: `bun run packages/cli/src/fork/server/relay-e2e.ts` (real prober + mock hub: NOMINAL → FAILOVER → RECOVERY over real HTTP, ~2-3 min).

## Fleet deployment

`scripts/install-sidecar.ps1` idempotently stands up a sidecar on a target machine (clone/pull, per-machine `.env`, `docker compose up --build`, end-to-end probe). Runbook + per-machine config table: `docs/deployment/relay-sidecar-deployment.md`. Sidecars go on every machine except the hub (po-2025 since the 05/09 cutover) and web1 (stays on `models.myia.io`); po-2023 runs the relay + WAN edge instead. The client prerequisite — the `x-proxy-key` custom header — is documented in memory `proxy-key-custom-header-auth`.

## Stable entry form & announcement convention (roo-extensions#3963)

The hub lane guarantees ONE shape for its fleet-facing entry: **the published container port
`.50:3000`** on po-2025. Everything in front of it (the ARR rule on po-203, the `:18182` host
forwarder, `models.myia.io`) is the façade owner's infrastructure, not the hub's contract.

**Engagement (2026-10-03, user-approved 2026-10-19): any change to the fleet-facing entry
point — ARR rewrite target, forwarder port, socket owner, published port — is announced on the
`global` dashboard BEFORE it is applied**, same channel discipline as side-effect announcements.
Founding incidents: the 07/09 silent ARR revert (2 779 req / 263.6 M tokens served invisibly by
the po-203 local cascade, 4 days undetected) and the 30/09 orphan `:3000` socket (502/reset for
~80 min, fleet cut mid-afternoon). Both were shape changes nobody announced; the convention
exists so the next one is at least visible before it bites.

## 2026-10-30 — the entry form was down ~55 min, and no lane said so

Measured from a seat (po-2024), not from the hub: **the fleet-facing entry form
(`192.168.0.50:3000`) did not answer between 09:36:59Z and 10:32:23Z**, the WAN
façade `models.myia.io` answered **502** throughout, and the hub container that
serves now (instance `ca6c14b5…`) started at **10:32:01Z**. The outage was
visible only in the seat's own relay log — no dashboard, no incident, no
announcement, while the convention above was in force.

**The evidence, by source (each line carries its provenance):**

| Fact | Value | Source |
|---|---|---|
| Relay leaves NOMINAL → AUTONOMOUS | 09:26:48Z (`DOWN after 2 failure(s) (heartbeat)`), brief NOMINAL blip 09:36:42Z (deep probe OK after 28 304 ms), AUTONOMOUS again **09:36:59Z**, NOMINAL again **10:32:23Z** | this seat's sidecar container log, `[Relay]` lines |
| Published port unreachable | TCP refused at 10:26Z and 10:31Z (3 probes × 10 s) | measured from po-2024 |
| WAN façade | HTTP **502** on `https://models.myia.io` at ~10:26–10:29Z | measured from po-2024 |
| Hub process start | **10:32:01Z** — `uptimeSec` 76 / 728 / 1019 at 10:33:18Z / 10:44:10Z / 10:49:00Z (three samples, exact 1× rate) | hub `/health`, read from po-2024 |
| Hub upstream degrading before the entry died | `[Failover] STEP-ADVANCE haiku — HTTP 502 (non-quota) from step 0` at 09:19Z, 09:24Z, 09:43Z, 09:57Z, 09:58Z; `step haiku[0] (Swift 1.5 local) failed (non-quota) — count=38` | `~/.claudish/failover-events.log` on po-2025 |
| Silence on the hub side | **no** failover event between **09:58:07Z** and **10:32:23Z** | same ledger |
| The hub seat's own surveillance was blind | `watchdog.log`: last tick before the gap 09:17:09Z, first after **10:32:18Z** — **75 min / 5 ticks missing**, the entry after the gap reading `DEGRADED (uptime=0h)` | `~/.claudish/watchdog.log` on po-2025 (timestamps are host-local, UTC+1) |

The hub container's own lifecycle that morning is **not** told here: a
seat-side reading of `docker-events.log` once saw a "restart storm" in it,
and the hub lane's post-mortem refuted that reading with the same journal
(zero lifecycle events on `claudish-proxy` that window, an empty `drain.log`,
119 requests served inside the alleged "stopped" window). The hub-side
chronology lives in **`docs/reference/hub-outage-2026-10-30.md`** (#785);
this section keeps only what a seat measured.

**The hub's durable ledger cannot certify its own outage window.** In
`failover-events.log` the `ts` is the *line's* docker timestamp but the
`instanceId` is the one the proxy reported **when the collection tick ran**
(`scripts/failover-events-collect.ps1`). After a restart, lines written before
it but collected after it carry the **new** instance id: the ledger shows lines
stamped 09:18–09:58Z attributed to `ca6c14b5…`, the instance that only started
at 10:32:01Z. The instance id is a `randomUUID()` at module load
(`packages/cli/src/instance-id.ts`), so it cannot survive a restart — the
attribution is the collector's, and it is misleading. Read the ledger's
`ts`, not its `instanceId`, to date an event.

**What was missing is the PATH, not the traffic.** No instrument asked "is the
entry form up?": the traffic instruments count requests (and the MCP
`claudish_traffic` renders a **false GAP** on a healthy relay sidecar — memory
`traffic-mcp-false-gap`), `fleet-matrix.ps1` describes the local seat,
`seat-readiness-audit.ps1` answers "would this seat survive the hub dying",
`claudish-mode-watch.ps1` persists the local role. `scripts/hub-entry-probe.py`
(new) probes the entry form in layers and says **which** layer is down:
`NOMINAL` · `ENTRY-DOWN` · `PATH-BROKEN` · `FACADE-502-ONLY` · `SEAT-DETACHED`
· `UNKNOWN` (exit 0 / 1 / 2). One probe cannot tell "hub dead" from "path
dead" — that distinction decides who gets paged. Pins:
`scripts/tests/test_hub_entry_probe.py`.

**Two rules, restated because both were broken on the day:**

1. **An outage detected is an outage escalated — in the SAME cycle** (the
   repo-level rule). This one was detected at 09:26:48Z and was still
   unannounced at 11:00Z, four cycles later. A seat that observes the fleet
   entry form down escalates it: `global` dashboard + DM to the coordinator,
   with the measured window, the sources, and what the seat could not
   determine.
2. **A change to the fleet-facing entry point is announced BEFORE it is
   applied** (roo-extensions#3963, above). The rule needs no restart storm to
   stand: the door was dead from ~09:30Z and nobody announced it, whatever
   the mechanism turned out to be (a host reboot — below). The announcement
   is what tells the other seats; the mechanism arrives later, in the
   post-mortem.

**The hub lane's post-mortem answered what this seat could not determine**
(full hub-side chronology: **`docs/reference/hub-outage-2026-10-30.md`**,
#785): the container **never crashed** (`started=10:32:02Z`,
exit 0, no OOM, no drain entry that day) — the **host rebooted** at
**10:29:08Z** (Event 1074, `Explorer.EXE`, "Autre (non planifié)", clean
shutdown 6006/6005, no 41/6008) and the container came back three minutes
later. So the 75-minute watchdog gap is the **host being down**, not a dead
scheduler. Corroborated on that seat by bursts of `event streamer: error: EOF`
and a vhdx compaction skipped twelve days running.

**The mechanism is recurrent, and it is the hub's own event loop.** The hub
publishes `eventLoopBlockedMs5m`: 5 295 ms at 13:01Z, then 38 623 → 40 641 →
42 272 → 45 153 → **59 833 ms** at 14:52Z — **20 % of five minutes** with only
2 active streams, so not load (po-2023, RAPPORTÉ). It ran out at **15:19:57Z**:
the seat's forward died on a closed socket, AUTONOMOUS at **15:20:11Z**,
`/health` **3/3 timing out at 15 s**, the façade likewise, while `.50:80`,
`.50:135` and the WAN stayed open and the published port **accepted the TCP
connection** — the process was hung, not the path (measured from po-2024,
15:21–15:23Z). That live episode is why the probe grew **`ENTRY-UNRESPONSIVE`**
and **`PROBE-BLIND`**: its first version rendered the hang `UNKNOWN`, i.e. it
called a measurement an absence of signal. The per-minute event-loop series
(#760, `08d25348c`) is the instrument that dates these stalls on the hub seat.

**Still open on the hub lane:** the ledger's `instanceId` attribution (§3
above) is a documented defect, not a fixed one — now **#782**, with the
suggested route (`State.StartedAt`, a per-restart anchor).

## 2026-10-31 — the WAN façade's IIS logs are UTC, not local

`u_ex*.log` under `W3SVC49` (the `models.myia.io` site on po-2023) timestamps
in **UTC**, per the W3C default. Measured on the 31/10 05:13→05:36Z outage:
the 502 storm reads `05:13:16→05:36:47` in-log and matches the relay's UTC
window to the second, while a naive local-time (UTC+1) filter lands one hour
after the outage and reads it as calm — 393× 200, exactly the post-recovery
traffic. Reading rule: before joining an IIS window to a relay/docker window,
anchor on a shared event (a restart's 502 burst), never on an assumed
timezone.

That same window, counted at the façade (impact of the hub outage): **220×
502** on `:443` — 49 workload POSTs (`/v1/messages`, bodies 311–707 KB, client
retry loops) from two remote seats (`IP-A [redacted]`, `IP-B [redacted]`), 164
canary `/health` 502s, 3 localhost probes, 4 scanner hits. The outage read
from outside was **not binary**: 200s flowed until **05:21Z** interleaved
with the first 502s (flapping phase), zero 200s **05:22→05:36Z** (hard-down,
even `/health` degraded to 400), recovery **05:36:15Z+**. The separate
04:52:55–04:53:28Z burst (18× 502) is the hub-seat watchdog's proactive
restart, not the outage.

## 2026-11-01 — two missed heartbeats, neither corroborated hub-side

ai-01's sidecar went AUTONOMOUS twice outside any announced window —
02:53:21→02:54:41Z (80 s) and 10:57:21→10:58:28Z (67 s, one request served
locally) — with no hub restart (uptime continuous, `ffc2b819`). The hub
journal read over both instants **discards a hub-side stall for both**, and
with it the first reading of "the hub missed heartbeats":

- **Episode 1 (02:53Z) is observer-side.** Hub log density shows no dip
  (156→231 lines/min through the window), GLM ttfts sit at 1.2–6.0 s, and
  requests from po-2023/24/27/28 were accepted continuously — but **not one
  `machine=myia-ai-01` request** lands from 02:52:30 until 02:54:37.78, three
  seconds before the sidecar recovered. The hub served everyone else while the
  observing machine's own traffic was absent; the window overlaps the tail of
  ai-01's `Backup-Ubuntu-WSL`.
- **Episode 2 (10:57Z) has the hub demonstrably serving.** `[Request]` lines
  land at 10:57:40/48/52/56 — four of them from ai-01's own host (three
  Hermes + one sdk-cli), in the middle of the window in which its sidecar's
  heartbeats were failing. Host→hub worked while container→hub did not. The
  hub was under real pressure (9 active streams, deepseek-flash headers
  4.7–51.9 s, swift streams closing at 120 s and 369 s) — but the highest
  `eventLoopBlockedMs5m` anyone read is **859.6 ms** (12:07Z), and a 60+ s
  loop block leaves fingerprints (a log-density gap, a ttft explosion) that
  neither window shows. The sidecar's relayed `[ttft]` of 4.6–10.2 s at midday
  are real upstream waits passed through — hub-side avg 8.1 s headers over
  n=392 (12:00–12:15Z), the sonnet role on DeepSeek PAYG after GLM re-walled
  at 10:31:59 — not queueing at the hub. And the hub's own `[EventLoop]
  lag=` threshold marker fired **exactly once all day — 267 ms at 06:13:24Z,
  between the two episodes** — and not once inside either window: the loop
  never crossed the marker's floor while a heartbeat was being missed.

Reading rule: **a missed heartbeat is an observer event until the hub journal
corroborates it.** Before calling a heartbeat miss a hub outage, read (1)
per-minute log density over the window, (2) whether `[Request]` lines —
including from the observing machine's host — kept landing, (3) upstream
ttfts and the loop gauges. Three consecutive `/health` failures → AUTONOMOUS
(two when this was measured) is the designed hysteresis doing its job;
episode 2's total cost was one request served locally.

The instrument gap that kept the residual question open on 01/11: **`/health`
arrivals were not logged hub-side** — a case-insensitive grep for "health"
over 214 640 log lines returned 24 hits, all prompt text. "Heartbeat never
arrived" (container NAT, path) therefore could not be distinguished from
"answered slowly" (loop pressure) from the hub journal alone; the
discriminator called for was a heartbeat-arrival marker hub-side, or the
sidecar's own failure shape (connect timeout vs slow response). **That marker
shipped in #812** (`[Health] hit peer=… machine=… status=…`), so the gap is
closed — but read it for what it is:

- **It is an arrival marker, emitted by the machine that RECEIVES the probe**
  (`proxy-server.ts`, the `/health` route, before the gauges are read: a
  stalled instance still proves it was reached). It measures "this instance
  was reached, by that peer" — never the caller's own continuity, and never
  the hub's ability to serve (`status=ok` is that one reply's verdict).
- **`machine=-` means the prober is not a relay heartbeat *from a current
  build with `CLAUDISH_MACHINE` set*.** A v27 relay heartbeat always sends `X-Claudish-Machine` — but only
  when `machineName()` is non-empty (`CLAUDISH_MACHINE`), and an image that
  predates #812 (`210de4bc`, 02/11 — the commit that gave the heartbeat its
  header, as a #587 instrument) sends no header at all: an OLD sidecar is a
  relay heartbeat that arrives anonymous. Its deep recovery probe, by contrast,
  has named itself since 06/10 (`fb16ef2d`), so named probes next to anonymous
  heartbeats from one seat point at its image date, not at its network. The
  rest of the `machine=-` lines are local watchdogs (typically 30 s via the
  Docker port-forward, appearing as `127.0.0.1`), routers or browsers. Their
  cadence says nothing about the prober's 10 s interval
  (`HEARTBEAT_INTERVAL_MS`, `relay.ts`).
- **A relay's outbound heartbeat is silent when it succeeds** — `relay.ts`
  logs failure episodes only. A seat's continuity toward the hub therefore
  reads in the HUB's journal (`[Health] hit … machine=<that seat>`), never in
  its own local `[Health]` lines. Reading 740 local lines as "my heartbeat
  works" was exactly the trap, caught and corrected on 03/11.
- **A named-arrival gap is an image question before it is a network question**
  (measured 04/11 on po-2025's 26 h hub corpus, 50 301 arrivals): po-2027
  shows the full 10 s cadence — 4 127 named arrivals, no gap — but ONLY from
  its 03/11 18:02Z rebuild on; the same seat, same network, same WAN edge
  produced ZERO named arrivals in the 10 h before it. The "~×130 undercount"
  first read as WAN edge stripping, then as ARR answering before the hub, was
  the seat's own pre-rebuild image (both hypotheses dead: 3 named probes
  transited the WAN edge named). Before reading a named gap as a network
  hole, check the seat's image date — in the same corpus po-2024 and po-2028
  are absent from the named arrivals altogether.

With the marker in place, #587's thesis — event-loop blocking under load
driving NOMINAL→AUTONOMOUS transitions — stays **refuted for these two
transitions** (loop sub-second, hub serving) while the midday upstream
pressure itself was real and measured.

### A third transition, and it sits exactly at the recovery floor

po-2023's relay (same hub, different machine and path) tripped a third time
at **16:35:12.54Z → 16:36:21.90Z** — **69 s**, against **69 s** for its own
10:57:13.90Z → 10:58:23.09Z episode. Two different transitions, same duration
to the tenth of a second is not a coincidence of outages: **the number
measures the recovery protocol, not the outage.** Recovery needs 3 OK
heartbeats + a 60 s cooldown + a deep tool-call probe, so any condition that
clears inside that window reports the floor — reading "69 s" as "69 s of
downtime" over-states every episode.

The reading rule above holds on this seat too, and it has one datum the
ai-01 episodes lack: the **same pipe carried real traffic healthy 10 minutes
before and 4 minutes after** (canari `[ttft]` 283 ms at 16:25:06, 272 ms at
16:40:09). The heartbeat failed inside a window whose path was demonstrably
working on either side. Combined with the hub journal finding — `[Request]`
lines from the observing host landing DURING the 10:57 window, `/health`
arrivals not logged at all — the shape that survives every measurement is:
**the heartbeat probe is its own client, and it can fail while the data path
is fine.** That is a probe-design property (#587's mechanism remains
unrefuted as a *cause class*, but it is not demonstrated by these
transitions), and it does not call for a hub restart, a config-arm, or an
investigation thread of its own.

**v27 closes the gap, in code — with the reading rule that goes with it.** Two
markers now ship together. The hub logs one
`[Health] hit peer=<addr> machine=<id> status=<ok|stalled>` line per
**arrival** (`proxy-server.ts`, kill switch `CLAUDISH_HEALTH_ARRIVAL_LOG=0`,
read per call), emitted *before* the gauges are read so even a stalled instance
proves it was reached. The prober logs the **failure shape** of an episode
(`relay.ts`): `[Relay] heartbeat FAILED after <ms> — <shape>` on the first
failure, `[Relay] heartbeat RECOVERED after N failure(s) over <s> — first:
<shape>` on the first success — episode-latched on purpose, so a multi-hour
outage is two lines and not a flood. The probe also carries
`X-Claudish-Machine`, so an arrival is attributed to a machine instead of
staying an anonymous peer.

Read the pair, never one alone:

| Hub-side arrivals for the observer | Sidecar-side shape | Reading |
| --- | --- | --- |
| **No `[Health] hit` line at all** across the gap | `timeout after <budget>ms` | **Never arrived** — container path, NAT, or the observer's own host down. The hub never saw the packet: look at the tube and at the observer's host, not at the loop. |
| Arrivals present, roughly one per tick | `timeout after <budget>ms` | **Arrived, answered slowly** — the hub received the probe and its reply did not come back inside the budget (loop pressure, or the socket starving behind a large response). |
| Arrivals present with `status=stalled` | `HTTP 503` | The hub **answered with its own stall verdict** — a hub-side condition by construction, no inference needed. |
| A burst of arrivals at one instant after a silent gap | `timeout`, then OK | **Backlog drained** — replies queued behind a block; the two timestamps bracket it. |

⚠ **Deployment honesty (Fleet-Rollout Verification).** Both markers ship in
code; neither is live on any seat until **that seat's container is recreated**
(compose injects `CLAUDISH_HEALTH_ARRIVAL_LOG` at create time only, #310, and a
sidecar needs the new image). Until then, a `[Health]` grep returning nothing is
**not** evidence that no heartbeat arrived.

## 2026-12-03 — po-2028's seven flips: the hub's loop was never blocked, and the journal's silence was the absence of arrivals

The table above now has a measured first row for a whole evening. Over
`docker logs -t --since 18:50Z` on the hub (5 h 01, 154 030 lines, `54cbd9cc`,
`RestartCount=0`) and po-2028's seven flips (20:32:55 … 22:31:05Z):

- **The hub's own loop never crossed 1.93 s.** 24 `[EventLoop] lag=` lines ≥ 250 ms,
  the largest **1930 ms at 20:34:44.081Z**, and it lands right after a
  `[Request] … msgs=38` dump. The `/health` series agrees: hourly `max60sMs`
  189–1567 ms, `blocked5mMs` ≤ 3.3 s, so a frozen loop — which would leave one
  sample equal to the whole freeze — is **refuted by measurement**, not by
  absence of evidence.
- **The silences are real and longer than any block**: 63 gaps ≥ 4 s (15 ≥ 8 s,
  max 16.67 s at 19:31:14Z). **Most of them sit at no flip at all** (19:14, 19:31,
  19:35, 20:33–20:36, 20:51, 22:23, 22:27, 23:09…), and the 21:29:35Z flip has no
  gap ≥ 4 s in the 15 min before it. A gap is necessary-but-not-sufficient for a
  flip, never its cause.
- **Nothing arrives during a gap, and arrivals burst at its end**: no
  `[Health] hit` line and no `[Request]` line in the gap, then three arrivals
  within 11 ms (e.g. 20:35:32.442/.451/.453). That is row 1 of the table —
  *never arrived* — not row 4 (a drained backlog would show the probes that
  never landed).
- **A concurrent outbound stream kept running through the longest gap**: the
  19:31:14→19:31:31Z silence ends on `[ResponsesSSE] EOF-WITHOUT-COMPLETION
  model=gpt-6-luna … 46716ms` and `[ClientGone] … after 47555ms`, i.e. that
  stream's own 46.7 s of provider-side events were being consumed by a live loop
  while the hub logged nothing. Outbound provider traffic is not what stalls.

Reading rule, now one instrument wide: **a silence of the hub's journal is not
evidence of a hub stall — it is evidence that nothing reached the hub.** Before
attributing a flip to the loop, read the hub's own gauges (`/health`
`eventLoopMax60sMs` / `eventLoopBlockedMs5m`, `~/.claudish/eventloop-blocked.log`,
`grep "\[EventLoop\] lag="` on the same window); if the loop is flat, the
mechanism is on the path between the prober and the hub (host port forward,
observer's own scheduling), never in the proxy. ⚠ And do not read the gap as an
outage duration either — recovery's floor is 3 heartbeats + 60 s + a deep probe
(§"A third transition…").

## 2026-11-26 — a provider 502 relayed by a LIVE hub was read as a hub death (#1213)

**What happened.** On `myia-po-2028` (a relaying seat, container `claudish-proxy`),
one model's provider front answered 502 while the hub served every other role.
For each request on that model the relay wrote
`[Relay] forward failed (hub HTTP 502) → this request served LOCALLY`, replayed the
request through its own pipeline against the **same** dead provider, and two in a
row flipped the whole seat `AUTONOMOUS`.

Measured, window `18:35:58Z → 19:20:45Z` (`docker logs -t`):

| Line | Count |
| --- | --- |
| `[Relay] forward failed (hub HTTP 502) → this request served LOCALLY` | 32, all on `qwen3.6-35b-a3b` |
| `… DOWN after 2 failure(s) (forward-http-502) → AUTONOMOUS` | 1, at `18:35:58.933Z` |
| `… healthy again → NOMINAL (relay resumed)` | 1, at `18:37:05.672Z` — a 66.7 s window |
| `[claudish] Error [Vllm-myia]: HTTP 502 reqN=…` (the local replay) | 35 |

One client attempt (a probe at `19:19:41Z`, `stream:false`, 8 tokens) cost **42.28 s**:
about 22 s at the hub, then about 21 s on the local replay — two calls to the dead
provider for one answer. The hub's `/health` was 200 throughout. The consumer
(`myia-po-2028:CoursIA-3`) saw `API Error: 502` and posted a `[DEGRADED]`.

**Why.** The hub returns the provider's status as its own HTTP status
(`composed-handler.ts`, the non-OK envelope), and nothing on the response said
the 5xx was the upstream's. The relay treated every 5xx but two as the hub's own
death: a 529 (#299 A) and a 503 carrying `x-claudish-drain-freeze: 1` (#318)
already passed through, on the principle *the hub spoke, so it is liveness
evidence*. A relayed 500/502/504 did not.

**The fix — #318's pattern: an explicit header, never body sniffing.**

1. **Hub.** The two sites in `ComposedHandler.handle()` that relay an upstream
   status — the main non-OK envelope and the 401 auth-retry return — set
   `x-claudish-upstream-error: 1` when that status is `>= 500`
   (`handlers/shared/upstream-error-marker.ts`, a leaf module with no env var).
   A provider 503 never reaches them: it is converted to the hub's own 529.
2. **Relay.** A `>= 500` carrying the exact marker passes through: no `markFail`,
   no local replay, streak reset, one countable console line —
   `[Relay] hub HTTP <status> (upstream error relayed by a live hub, marked) — passed through to client, no local replay (#1213)`.
   It is excluded from the `upstream-nonok` line (#763 — one event, one line),
   and the marker survives the non-streaming rebuild, so an A→B→hub chain
   composes.
3. **OpenAI ingress.** `/v1/chat/completions` rebuilds an error from scratch;
   the marker is carried across (`carryUpstreamErrorMarker`, the #229 pattern).
   The relay is path-aware, and nb_coder / sk-agent ride this ingress.

The predicate needs **both** conjuncts: a 4xx carrying the header keeps its
ordinary 4xx path, and a foreign value is inert — never relayed as if it were
ours.

**What still flips a relay.** Everything that is the hub's own: an unmarked 500,
the route's catch-path 500, a connect failure, a header deadline, a failing or
stalled `/health`. An **old hub never sets the marker**, so a new relay behaves
exactly as before against one; an old relay ignores one extra response header.

**Residual scenario — option A, pure passthrough, is what the fix implements.** A
hub that is alive but failing every provider with a 5xx no longer flips its
relays: they stay NOMINAL and relay the errors. A hub answering 4xx for
everything already behaved this way. Option B (a second streak that still flips
after N consecutive marked 5xx) is described in #1213 for the coordinator.

**Out of scope.** `NativeHandler`'s non-OK path returns Anthropic's status
unmarked — same shape, not measured here; a follow-up grain.

**Reading a seat's log.** Count pass-throughs with the `(#1213)` line, replays
with `forward failed (hub HTTP`. With both ends on the new image a dead model
produces the former only, and never `forward-http-502`.

**#1239 (2026-12-06) — the liveness probe's fast answer rides the same line.**
A seat's watchdog now names its probe (`x-claudish-probe: 1`); the relay copies
the inbound headers to the hub, so the header crosses with no relay change, and
the hub answers a probe at once with a 529 MARKED `x-claudish-upstream-error: 1`
(the provider answered busy — the same fact #1213 names, sooner). A marked 529
is passed through on the `(#1213)` line alone, marker intact: the `(#299)` line
is now the UNMARKED 529's — a patience that ran to its end. Before this a
marked 529 would have written both, one line per probe under every sustained
overload. Pins: `relay.test.ts`, "#1239".

**#1535 (2026-12-08) — the relay's own deep probe names itself, and reads the
marked 529 as alive.** `probeAttempt` now sends `x-claudish-probe: 1` on both
attempts, so the hub serves it uncapped and without the recovery walk. The same
name buys the fast answer above: a busy nominal answers at once with the 529
marked `x-claudish-upstream-error: 1`, and the probe reads that as **liveness**
— the hub routed the request and its provider answered busy — on the reasoning
the quota wall already rides. Its line is the evidence:
`deep probe: upstream answered 529 marked x-claudish-upstream-error: 1 — that IS
liveness (…), returning to NOMINAL (model=<m>, attempt <n>/2)`; the recovery
line then shows that attempt as `ok`. Both conjuncts are load-bearing: a **bare**
529 (the hub's own conversion, or an old hub) and a marked 5xx that is not a 529
(a provider that answered *down*, the #1213 shape) still fail the probe, which
then spends its fallback attempt. Pins: `relay.test.ts`, "#1535" — three, one
per mutant (marker dropped, branch dropped, status dropped).

**#1636 (2026-12-11) — a probe does not wait in a concurrency queue either.**
The change of #1239 took two waits off a probe's path (the transport's 429
ladder, the overload patience) and left a third standing: the FIFO in front of
a capped endpoint (`customEndpoints.<name>.maxConcurrency`). Measured 10/12:
the deep probe's second attempt (`glm-5.3`, 30 s) sat in a FIFO whose median
wait had reached 5 min (#1635) and died of its own deadline there — for hours,
on two seats, against a healthy hub. The limiter now refuses a probe at once
when no slot is free (`ProbeNoSlotError`: no waiter, no upstream call), and
the hub answers with the 529 marked `x-claudish-upstream-error: 1` — the
answer #1535 already reads as liveness — with one hub line, `[ProbeNoSlot] …
(#1636)`. A free slot serves the probe as before, and a normal request keeps
its place in the queue. Nothing is billed either way: the refusal makes no
upstream call. The line to look for on a seat, once its hub carries it:
`deep probe: upstream answered 529 marked x-claudish-upstream-error: 1 — that IS
liveness (…), returning to NOMINAL` where the seat used to stay AUTONOMOUS for
as long as the GLM queue was long. Pins:
`liveness-probe-queue-bypass.test.ts` (both wires, both stream shapes, the
queue measured before and after) and `handlers/shared/concurrency-limiter.test.ts`.

**Rollout.** A seat needs its container recreated to produce the marker (hub) or
to honour it (sidecar). A hub recreated first changes nothing for old relays
(they ignore the header); a relay recreated first changes nothing against an old
hub (it never sends the marker). Prove each end at the seat, never from the
deploy's intent: a `[Relay] … (#1213)` line proves that seat's relay is new; a
`forward failed (hub HTTP 502)` line after a hub recreate proves the hub is not.

**Tests.** `fork/server/relay.test.ts` (13 pins, in the hysteresis and #763
blocks), `handlers/composed-handler-error.test.ts` (8),
`handlers/shared/upstream-error-marker.test.ts` (10: the wire name and value,
the truth table, the carry), and the route-level
`proxy-server-upstream-error-marker.test.ts` (15: both ingresses through the real
`createProxyServer`). Mutation pass on the PR: 14 mutants, 14 killed.

## 2026-12-31 — the server closed idle connections before the front did (#1673)

**What was measured.** The proxy inherited the runtime's default: it announces
`Keep-Alive: timeout=5` and closes an idle connection **5.99 s** after its last answer (six
connections out of six, both local paths). WinHTTP, the library behind IIS/ARR, keeps an idle
pooled connection **110 s**. So the hub was always the side that closed, and a request sent at
that moment left on a dead connection.

**What it looks like.** WinHTTP answers **12152** when a reused connection closes without a
byte of answer (reproduced with a local stub, POST and GET alike). IIS logged that code for four
502 seen by po-2027 on 30 and 31/12 (63, 153 and 467 ms as 502.3, 14 ms as 502.6), and the hub's
ledger holds nothing for requests of this kind: the 502 is written by the front, before the hub.
On the live hub, aiming at the instant, 7 connections out of 100 reused between 5.97 and 6.01 s
got no answer; the window is about 4 ms wide on the direct path.

**What is not established.** That the 502 of the #1673 readings all come from here. The code and
the short durations fit; a request that waited seconds before its 502 does not fit by itself, and
a hub stop or a Docker blip produces 12152 too. The count of 12152 per day in the site 49 log,
before and after the change, is what decides.

**The change.** `fork/server/keep-alive.ts` sets the server's idle timeout to **130 s**, above
WinHTTP's 110 s: the front is then the one that closes. `CLAUDISH_KEEPALIVE_TIMEOUT_MS` (read at
server start, `5000` = the previous behaviour, anything outside 1 000–3 600 000 = the default).
A stop is not slower: `shutdown()` closes idle connections at once. bun 1.3 ignores the field;
the image runs 1.4, which obeys it.

## The `:18182` pipe's launcher — logon-only, and the guard that replaces it (Q65)

The façade's forwarder (`D:\Production\claudish-relay-po2025\relay.js`, a raw TCP
pipe `:18182 → hub .50:3000`, born of the docker-bridge ARP limitation) was started
**only by an `HKCU\…\Run` value** — at LOGON, in an interactive session, with no
service, no scheduled task, no watchdog. Measured consequence (27/10): a reboot
without an opened session leaves the fleet-facing entry **dead with no automatic
recovery**, and po-2027/web1/web2 have no other path to the hub.

User arbitration 2026-11-01 (Q65, option b): convert it to a **startup task with a
guard**. The organ is `scripts/install-relay-autostart.ps1` (registers) +
`scripts/relay-guard.ps1` (what the task runs), pinned by
`scripts/tests/relay-autostart.Tests.ps1`.

- **Trigger 1 at startup** — fires before any logon, which is the hole being closed.
- **Trigger 2, once + repetition every 10 min** — the guard. It probes the port and
  starts the pipe ONLY when nothing listens: **it never kills or restarts a live
  pipe** (hub liveness behind the pipe is the relay container's hysteresis, not the
  guard's), so it coexists with the legacy `HKCU` launcher — whichever starts first
  wins, the other is a no-op.
- **It does not delete the `HKCU` value.** That removal is a separate, reversible
  step to be taken only after the guard has proven it restarts a dead pipe.
- The guard logs one UTC line per **action** (not per tick, or a 10-minute cadence
  would bury the signal), never on the happy path.

**Three Windows PowerShell 5.1 findings, each measured while building it** (the
interpreter scheduled tasks actually use — not pwsh 7):

| Finding | Shape |
|---|---|
| `$PSScriptRoot` is **empty inside a `param()` default** under `-File` | `Join-Path $PSScriptRoot …` threw `ParameterArgumentValidationError` before any side effect; resolve it at body scope |
| `-RepetitionDuration ([TimeSpan]::MaxValue)` is **rejected** | serialises to `Duration P99999999DT23H59M59S` → `0x80041318`, "incorrectly formatted or out of bounds". An **empty** Duration is the "repeat indefinitely" shape |
| A `-Daily` trigger cannot take `-RepetitionInterval` + `-RepetitionDuration` | parameter set does not resolve; use `-Once -At <now+1m> -RepetitionInterval <n>` |

**The discovery worth keeping: XML validation happens BEFORE the privilege check.**
A non-elevated `Register-ScheduledTask` therefore validates the task XML — which is
what makes the UAC discipline's "run the whole chain non-elevated first" a real
validator rather than a formality. The `TimeSpan.MaxValue` defect above was caught
by exactly that run (an object-graph dry-run had passed it), and the final
non-elevated shape failed on `Accès refusé` / `0x80070005` **and nothing else** —
the only acceptable failure.

State at 2026-11-01 21:0xZ: installer committed and dry-run/non-elevated-verified;
registration awaiting its single elevation window.

**Executed 2026-11-07 (Q65b), in a simpler shape than the design above**: a
**logon** scheduled task `ClaudishRelayPo2025` now runs `start-guarded.ps1`
(PS 5.1, lives beside `relay.js` in `D:\Production\claudish-relay-po2025\`, not
in-repo) — probe `:18182`, start the pipe only when nothing holds it, one UTC log
line per action. The `HKCU` Run value is **removed** (its data archived in the Q65b
proposal). Live proof at registration: task `Ready`, guard test `LastTaskResult 0`,
the live pipe's pid untouched.

Honest residue, same as the finding that opened Q65: a logon task is still
**session-scoped** — a reboot without an opened session still leaves the edge dead.
What the gesture buys is visibility (Task Scheduler + history) and an idempotent
relauncher, not boot survival. The boot-trigger organ above
(`install-relay-autostart.ps1` + `relay-guard.ps1`) stays committed and undeployed;
it remains the shape that actually closes the hole. `fleet-state.md` row 97 tracks
which launcher is live.

## Compose environment surface

`docker-compose.yml` carries a default for every relay variable, so the hub runs with **no `.env` at
all**: `CLAUDISH_RELAY_UPSTREAM`, `CLAUDISH_RELAY_COMPRESS`, `CLAUDISH_NO_ANTHROPIC`,
`CLAUDISH_HOST_PORT`, `CLAUDISH_CONTAINER_NAME`, `CLAUDISH_CAPTURE_HOST_DIR`,
`CLAUDISH_CAPTURE_DIR`, plus the `CLAUDISH_FAILOVER_*` family.

`CLAUDISH_CONTAINER_NAME` is what lets one host run hub and sidecar side by side (`claudish-proxy`
vs `claudish-sidecar`); `scripts/install-sidecar.ps1` sets it per machine. Pass-through is
**per-variable** in compose — a variable absent from the list silently never reaches the container,
which is how `CLAUDISH_FAILOVER_*_RESET` was inert until `ffb7f39`.

## A hub-only model refused by a seat that answered locally (#1405)

A relay seat holds no credential for a model only the hub serves. That is by design, and it stays
invisible while the forward succeeds. When the seat answers locally instead (AUTONOMOUS after
`FAIL_THRESHOLD` heartbeat failures (2 when this was measured, 3 since #1526) or a forward that
fell through), the local router used to throw the plain-seat `RoutingError`, and the client got a
**terminal 400** `No credentialed providers in chain for "…"` with a `claudish login …` hint meant
for a machine that owns the routing. No SDK retries a 400.
Measured on po-2028, 03/12: three flips, each followed 20 to 32 s later by a 400 on `gpt-6.1-terra`,
and a 4 s probe timeout was enough to buy about 110 s of AUTONOMOUS.

Since #1405, on a seat where `options.relay?.upstream` is set and **only** for that
missing-credential class, both ingresses answer **503 `overloaded_error` + `retry-after: 30`**, naming
the model and why the seat answered locally (`autonomous` or `forward-fell-through`), with one
`[Route] relay local refusal -> 503 for "<model>" (<mode>)` line. The 400 stays on the hub, on a
plain seat, and on a relay seat for every other no-route reason. `count_tokens` keeps the 400.

- **Kill switch** `CLAUDISH_RELAY_LOCAL_REFUSAL_503`: unset or empty = the 503, `0` = the old 400.
  Read per request, but it is in the compose list for the #310 reason above. It governs both
  classes below.
- **The budget cascade never walks this refusal.** The walk (#299-B) needs a handler that answered
  with an overload. A `RoutingError` is thrown before any handler exists, and the cascade's catch
  rethrows it on the nominal attempt (`stepIndex < 0`). The issue's "to arbitrate" section assumed
  the opposite. `CLAUDISH_FAILOVER_OVERLOAD_WALK=0` governs the walk where it does apply.
- **It becomes live at each seat's next recreate**, with the image that carries it. A seat on the
  previous image still answers the 400.
- **Not covered:** the flip aborts the forwards still waiting for headers (`aborted-on-autonomous`),
  which discards generations the hub may already have paid for. That is a probe-budget question, not
  a status question.

### The explicit `provider@model` variant joins the class (#1634)

The #1405 change kept an EXPLICIT spec terminal everywhere ("an operator named a provider this seat
was asked to serve"). On this fleet the premise does not hold: `cx@…` is the documented way for a client seat to
reach the codex-lane models (the `terra` / `sol` / `luna` agent definitions pin it), and every relay
seat lacks that credential by construction — only the hub holds it. On a seat answering locally the
400 said "the request is invalid" where it meant "the hub did not take this one", and one per-request
fall-through (`[Relay] forward failed (…) → this request served LOCALLY`) turned a transient forward
failure into a failed sub-agent turn. No SDK retries a 400.

Since #1634 two classes earn the 503 on a relay seat:

- the chain miss (#1405), matched on the router's own words;
- an explicit spec whose provider the router **knows** and this seat holds no credential for
  (`Explicit model "…" could not be routed — its provider has no credential.`): same 503, same
  `retry-after`, same message shape. The router's reason stays, without its env-var advice —
  `Set … (env, config, or 1Password import)` is for the hub.

**The discriminator is typed, never prose-matched.** `RoutingError.kind` is set at each throw site
(`explicit-no-credential`, `explicit-unknown-provider`, `url-model`; the default is `chain-miss`).
A substring match on the wording can be forged from a request body: a model NAME that carries the
sentence would buy the 503 for an unknown provider (pinned, for both classes).

Still a terminal 400 on a relay seat:

- an **unknown** provider (#1534): a typo or a reversed spec is a wiring fact, and a `retry-after`
  would send the client back into a request no hub can serve either;
- a **URL model**: `custom-url` is not a provider name — it names an endpoint no hub serves on this
  seat's behalf.

A plain seat keeps both 400s with their advice, and `count_tokens` keeps the 400 for both classes.

- **No cascade interaction** — the same path as #1405: the error is thrown before any handler exists
  and the cascade's catch rethrows it on the nominal attempt (`stepIndex < 0`), so the 503 is built
  downstream of the walk. Pinned: no `[Failover]` or `[Nominal]` line on the journal,
  `getActiveFailovers()` empty, and `isQuotaExhaustion(429, <message>)` false.
- **Live at each seat's next recreate**, like #1405. The post-deploy read on a relay seat: the next
  fall-through of a `cx@` request answers 503 in the client transcript, with one
  `[Route] relay local refusal -> 503 for "cx@…" (forward-fell-through)` line in the sidecar log.

### The hop that refuses the seat's OWN credential joins the class (#1963)

The #1405/#1634 gate fires only while the seat has **no** credential for the route. A credential
that is present but **dead** keeps the route open and fails one request later, one wire further out.
Measured on ai-01, 23/12 21:30Z: during a 64.8 s AUTONOMOUS episode (`forward-connect`), a bare
`gpt-6-luna` resolved through the `gpt-*` chain to its only credentialed hop (OpenRouter — the
`~/.claudish/config.json` stored key, loaded by `loadStoredApiKeys()` since #1525, refused by its
issuer), and the usage ledger recorded **58 rows `http:401 status:"upstream_error" relay:"autonomous"
provider:"openrouter"`**. The caller received the issuer's own `401 {"error":{"message":"User not
found.","code":401}}` — a sentence that reads as *the caller's* key being unknown, on a turn that
had been retried for over a minute. #1405's refusal never fired: `routeBare` saw a credentialed
provider and kept it.

Since #1963, on a seat where `options.relay?.upstream` is set, an upstream **401 marked as a refusal
of the credential this proxy presented** is answered by **the same #1405 wire** — 503
`overloaded_error` + `retry-after: 30`, `isQuotaExhaustion` false — naming the model, why the seat
answered locally, and the hop that refused. Three properties are what make it safe:

- **The discriminator is TYPED, never a status and never prose.** A bare status cannot separate the
  three 401s a proxy can hold: an upstream hop's refusal (this class), the seat's OWN 401 to a keyless
  client (#412 — terminal, must reach that client unchanged), and the **hub's** 401 passed through on
  a NOMINAL forward (a fact about the hub's credential; the hub owns it, and a `retry-after` would
  send the client back to the same hub). Only the first is marked, at the single site that builds the
  upstream error envelope in `ComposedHandler`:
  **`x-claudish-upstream-auth: refused`** (exact value, the #1213 convention), plus the hop name held
  in-process per request (a WeakMap on the Context — a custom endpoint's provider name is a raw
  config key and may not fit a header value). The conversion gate reads **both** the typed marker and
  the local-answer mark below, so a plain seat keeps its 401 verbatim — it merely *gains* the header,
  which is how a caller can now tell "my key was refused" from "the proxy's key was refused".
  Rebuilt responses carry the marker across explicitly (`carryUpstreamAuthRefusal`), because a
  rebuild loses response identity while keeping headers (#1142's `withBudgetRelease` rebuilds).
- **The wording carries no issuer sentence and no quota vocabulary.** `relayLocalAuthRefusalMessage`
  shares #1405's mode sentences verbatim, adds the hop in the seat's own routing spelling (the
  ledger's `provider` field, so an operator joins the two), and never repeats "User not found." — the
  issuer's sentence stays in `upstream-errors.log` and in the route's journal line
  `[Route] relay local auth refusal -> 503 for "<model>" (<mode>): local hop <hop> answered HTTP 401
  to this seat's credential`. No "quota"/"limit"/"credit": #1405's rule holds, a relayed 5xx that
  spoke budget would read as a wall up the chain.
- **The kill switch is #1405's own** — `CLAUDISH_RELAY_LOCAL_REFUSAL_503` governs both classes; with
  `0` the 401 passes through, still typed by the marker. A non-401 upstream error (403, 429…) is
  never converted: a 403 about scope is not a credential the hub could replace.

The usage ledger (#1697) now tells the truth about who answered: the hop's 401 is the non-final
`upstream_error` attempt line, and the seat's 503 is the single `final:true` line
(`status:"refused_local"`). Before, the 401 attempt *was* the final line, and a reader concluded the
caller got it.

**An error answer of the local serving pipeline names its route (#1963 B).** An answer the seat
produced itself after the routing decision carries **`x-claudish-relay-local: autonomous |
forward-fell-through | loop-back`** — one vocabulary shared with the #1405 message, so a header and
a sentence never disagree. Only answers with status ≥ 400: a healthy locally-served 200 is NOT
labelled, deliberately — that label would mean rebuilding a live SSE stream on the path that runs
while the hub is down, and a missing label on a success is a smaller lie than a stalled stream. The
mark is set right after the relay branch decides not to forward, and the label is applied by a route
middleware (Hono: a middleware must assign `c.res`, not return a response, when the route has already
finalised). A forward that the hub answered — including the hub's own 401 — carries no label: the hub
is the route, and it is not local.

Stated coverage (review 25/12): the answers returned **before** the routing decision carry no label
— the bad-JSON 400, the drain-freeze 503 and the lane-stop refusal return above the relay branch,
and no route was skipped for them. The one guard above the branch that DOES label is the
`missing required field: model` 400 of `/v1/messages`: it is labelled only when a loop-back or a
dead relay really skipped the forward (`loop-back` / `autonomous`), and a NOMINAL seat's 400 carries
no label — nothing was forwarded, and `forward-fell-through` would name a route the request never
took.

Two more pins, added with #1977's follow-ups (review 25/12): on `/v1/chat/completions` a **hub error
answer carries no label** — the forward that ANSWERED returns above the mark, so a refactor that
marked the request BEFORE the forward would label the hub's own error as a local answer — and **the
usage ledger writes the OpenAI ingress's answer**: the OpenAI translation rebuilds the response from
scratch (#1213), so the ledger must learn which response answered BEFORE the rebuild (it joins by
response identity, and a rebuilt response is an object the ledger never saw); without that call the
request writes no line at all.

**The mode is the one DECIDED AT ROUTING, not the relay state at the answer (review 24/12).** The
route reads `relay.alive` once, before its relay branch, and stores the resulting mode with the mark
(`markRelayLocalAnswer(c, mode)`); the label, the #1405 sentence and the #1963 (A) conversion all
read that stored mode. Reading the liveness later — when the answer is built — names a route the
request did not take: a request routed while AUTONOMOUS whose local serve outlasts the hub's recovery
was labelled `forward-fell-through`, i.e. a forward that never happened, which is the misreading
#1963 exists to close. The mirror case is the forward that fails and *is* the failure that flips the
seat: the route was a fall-through, and the seat's liveness is already false when the answer is built.

Two consequences, both pinned: the local 400 `missing required field: model` of `/v1/messages`
returns BEFORE the relay branch (it must — a NOMINAL forward of `{}` made the hub pay a 500, #1422),
so it carries no routing mark and is labelled **in the guard**, and only when the seat really
skipped a forward: a loop-back (`requestLoopedBack(c)`, the own id in the hop list) or a dead relay
(`!relay.alive`) — `loop-back` / `autonomous`. On a NOMINAL seat the same 400 carries **no** label:
the guard ran before any forward, no route was skipped, and `forward-fell-through` would name a
route the request never took (review 25/12). On `/v1/chat/completions` the same guard sits after the
branch and the mark, so the middleware labels it with the stored mode. And the #1405
missing-credential refusal is raised by a routing read (`requestBucketOf`) that this fix leaves
untouched — the mark is set before that read, so the refusal's sentence is built from the stored
mode and from nothing else: no stored mode, no refusal.

Not covered, stated: the native lane's own 401s (#296 is a 403) are not marked, so they are not
converted; the marker is per-process, so it does not survive a hub hop — which is exactly what the
NOMINAL-forward rule needs. The OAuth-refresh 401 (the auth-retry path of `composed-handler.ts`) is
not marked either — and NOT because no hop answered: the provider answered twice and refused the
refreshed credential too. The reason is the SITE: the marker is written at one place (the main
non-ok answer) and that path builds its own response object, so that 401 is neither typed nor
converted — named here rather than hidden. And when a multi-hop chain fails entirely — two
credentialed hops both answering 401, or any chain whose candidates all refuse — what the caller
receives is the fallback handler's OWN answer (502 `all_providers_failed`, or a 400 it builds
itself), built without the upstream-auth marker, so (A) does not apply there: no conversion, no
`retry-after`.

### The stored-key startup probe (C) — opt-in, an observation, never an actuator

(A) and (B) make a dead stored key *survivable*; they do not say it is dead. The third measure is
the one that would have surfaced the root cause before a caller hit it: a **bounded probe of the
stored keys against their issuer's own free read-only auth endpoint**, run once at startup.

- **Off unless asked.** `CLAUDISH_STORED_KEY_PROBE=1` (or `true`/`yes`) arms it; unset, empty, `0`
  or anything else = no fetch, no line beyond #1525's, and `/health` carries **no** `storedKeyProbe`
  field at all — "not measured" must never read as "all keys fine". Both names are in the compose
  pass-through list (`${VAR:-}` makes *empty* the fleet default, which is off).
- **Bounded, after the server listens, fire-and-forget.** `standalone-proxy.ts` calls
  `startStoredKeyProbe()` after `createProxyServer` resolves; a start never waits on an issuer. One
  pass at a time, sequential (a start is the wrong moment for a burst of egress), each key bounded
  by `CLAUDISH_STORED_KEY_PROBE_TIMEOUT_MS` (default 5 000 ms, floor 500, ceiling 30 000; empty,
  garbage, `0` or out-of-range fall back to the default — a bound must never be unbounded).
- **Only providers that publish a free read-only auth endpoint are probed** (today:
  `OPENROUTER_API_KEY` → `GET https://openrouter.ai/api/v1/auth/key`, Bearer). A provider without
  one is not approximated by a paid call. Adding one is one row in `KEY_PROBE_SPECS` plus a test.
- **Never a credential in a line or on /health.** The verdict names the VARIABLE and the issuer's
  HTTP status, and carries a **12-hex SHA-256 prefix of the key** — the same fingerprint the
  coordinator and ai-01 compared by hand on 24/12 to establish that both seats hold the same refused
  key. The issuer's *body* is never read into a line: it can quote what was sent, and its
  "User not found." is the exact sentence that read as the caller's own key being unknown.
- **The vocabulary separates a verdict ON THE KEY from everything else** (review 24/12): `ok` — the
  issuer answered **2xx**, nothing else; `refused` — 401/403; `inconclusive` — the issuer (or
  something in front of it) answered *without saying anything about the key*: a 429, a 5xx, a 4xx
  that is not 401/403, a 3xx — carrying the status; `unreachable` · `timeout` — nobody answered. A
  probe built to stop a dead key from passing for a live one must not vouch for a key it did not look
  at: a 503 reads `[KeyProbe] <VAR>: inconclusive HTTP 503 (key sha256:<fp>) — no verdict on this
  key: the issuer answered, but not about it`, never `ok`. A **403 can come from an intermediary**
  (a WAF, a geo block) rather than from the key: the status is on the line, so it reads as "refused
  by something on the way" until confirmed against the issuer's own console. The probe never follows
  a redirect (`redirect: "manual"`): on a followed one `Authorization` is dropped across origins,
  while an `x-api-key` header is not guaranteed to be — the 3xx comes back as the answer and is
  `inconclusive`. A refusal adds one `[KeyProbe] <VAR>: refused HTTP 401 (key sha256:<fp>) — the
  issuer refuses this stored key; it stays in the chain until removed` line.
- **It decides nothing.** No key is removed, no route changed, no failover armed: whether a refused
  key is replaced or removed is the registry question `Q-OR-CLE-AI01`, and (A) already gives the
  caller a retryable answer while it stands. On `/health` an armed probe reports where the pass
  stands — `storedKeyProbe: { enabled: true, phase, keys }`: `phase: "probing"` (a pass is in
  flight; before the first call the whole field is absent, it is never read as `probing`),
  `"done"` (`keys` holds the rows), `"nothing-to-probe"` (armed, but
  no probeable stored key is present: `keys` stays empty for good). An empty `keys` alone read
  "still in flight" forever on such a seat (review 25/12).

Pins: `fork/server/stored-key-probe.test.ts` (26: opt-in grammar, bound grammar, target selection,
fingerprint shape, the five verdicts and their edges (2xx only is `ok`, 401/403 `refused`, every
other status `inconclusive` with its status), the redirect never followed, the never-leak assertions
on both the line and the serialized /health field, the phase vocabulary (probing → done with a
probeable key; nothing-to-probe with none; the whole field absent before the first call, switch
and key present in the environment), no-double-egress, three route pins on the real proxy —
field absent with the switch off, verdict published with it on, and an issuer's 503 published as
`inconclusive`, never `ok` — and the structural wiring pin on `standalone-proxy.ts`: the import and
exactly one top-level `startStoredKeyProbe();` call, AFTER `createProxyServer` resolves. Removing
the call left every behavioural pin green with the feature silently off (review 25/12)). The bound
pin is awaited through `settleWithin` with a keep-alive interval: on bun 1.3.13 an abort-only wait
neither aborts nor times the test out (#1487's trap, met here — the first version of this pin
wedged the run with no `(fail)` line).

---

# Migrated verbatim from the repo-level `CLAUDE.md` (#445 A1, 2026-10-12)

## Relay / Sidecar Mode (v7.2+)

One binary, three modes, selected by `CLAUDISH_RELAY_UPSTREAM`. Each machine runs its own container so the hub stops being a single point of failure.

| `CLAUDISH_RELAY_UPSTREAM` | Mode | Behavior |
| --- | --- | --- |
| **unset** | **HUB** (po-2025 since the 05/09 cutover — was po-2023) | Always local. Zero change vs. before. |
| set + hub **alive** | **NOMINAL relay** | Forwards the raw request to the hub; response repiped through the never-hang passthrough. **No local capture** (hub captures centrally). |
| set + hub **dead** (hysteresis) | **AUTONOMOUS** | Falls through to the normal local pipeline + local capture. |

Gotchas:

- **The cluster key is injected as `x-proxy-key`, NOT `x-api-key`**, and the client `authorization` is kept. `x-api-key` arms `NativeHandler`'s proxyKey→Anthropic swap, which strips auth → **401**. `X-Claudish-Machine` must survive the hop or central attribution is lost. Since #282 the native lane **strips `x-proxy-key` and every `x-claudish-*` header before api.anthropic.com** (`stripProxyOwnHeaders`, shared by `NativeHandler.handle` and the native `count_tokens` path) — the key swap READ `x-proxy-key` without removing it, and the passthrough sent the cluster credential to the Anthropic upstream on every native request (measured 2026-09-29; ignoring is not stripping). Since #289 the **vision fallback** (image descriptions `ComposedHandler` asks of `services/vision-proxy.ts` on non-vision models) is the third site: `sanitizeVisionAuthHeaders` runs the same strip AND the same proxy-key→stored-key swap (oat → `authorization: Bearer`, else `x-api-key`; policy injected by proxy-server via `setVisionAuthPolicy`) — the path used to forward the inbound `x-api-key` verbatim to `api.anthropic.com/v1/messages`. Since #315 a non-matching key ALSO crosses the shape gate before that call: only an `sk-ant-` key leaves (`stripForeignVisionApiKey` on the extracted `isAnthropicShapedCredential` — one predicate shared by the native refusal #296 B, the mixed strip #305 and the vision drop, so the sites cannot drift); a foreign key is dropped and the description call degrades like the pre-existing missing-credential case (401 → null → images stripped, turn continues), under the SAME kill switch as the native guard (`CLAUDISH_NATIVE_FOREIGN_TOKEN_GUARD=0`, one switch one policy).
- **Loop topology is detected by identity, on two planes (#156/#279).** `/health` publishes a per-process `instanceId` (random, derived from nothing); `heartbeat()` comparing the upstream's id to its own catches a node forwarding to ITSELF whatever the URL (the 2026-09-19 ARR-loop shape — one forceConsole marker, heartbeat counts failed, hysteresis settles AUTONOMOUS stable instead of flapping). What the heartbeat CANNOT see — the optimistic boot window before the first tick, and A→B→A cycles (each node's /health is answered by the other) — the request itself witnesses: every forward appends the sender's id to the `x-claudish-hops` header, and a node finding its own id in the list it received serves locally with one marker, never a refusal. The hop append must never touch `authorization` / `x-proxy-key` / `X-Claudish-Machine`.
- **The heartbeat bound is a knob, and on a WAN upstream the 4 s default is a false-positive generator (#711).** `CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS` (default `4_000`, range `2_000..9_000` — the max stays **under** the 10 s tick, or each tick launches another stalled heartbeat and the waits stack instead of measuring; empty/garbage fall back to the default per the same `Number("") === 0` trap as the header budget) is resolved **per tick** via `resolveHeartbeatTimeoutMs()`. Measured 2026-10-27 on the first WAN-upstream sidecar (po-2027 → `models.myia.io`): **20 AUTONOMOUS windows in 2 h 36** (07:00:37Z-09:36:37Z, one every ~5-8 min) while the deep probe answered `message_stop` in **1.0-1.4 s on every tick sampled** and header latency samples reached **3 897 ms / 18 118 ms**. Those 20 are a **floor, not a total**: local captures show off-hub service still happening at 09:42-09:53Z and again at 14:39-14:40Z, i.e. after the counted interval had closed. In all, **121 `glm-5.3-flash` responses were served locally, off-hub** (08:14:53Z → 14:40:59Z, first-to-last capture), totalling **1 309 795 input + 210 830 output tokens**, read from each capture's terminal `message_delta`. ⚠ That number counts **off-hub service, not AUTONOMOUS-mode responses**: a NOMINAL relay whose forward hits the header deadline also falls through to the local pipeline and captures (see the capture-vs-mode-switch bullet below). What is measured directly is the account's Z.AI 5-hour reset moving from `16:00:59` to `21:14:52`; attributing that shift to these tokens alone is an **inference** (no other consumer of the key is known), and the token total is the figure that makes it arbitrable. A liveness bound tighter than the link it measures does not detect an outage — it manufactures one. A LAN hub keeps the default; a WAN seat sets `9000`.
- **The liveness harness is asymmetric too: the probe that could refute a verdict runs only when the verdict is already bad (#711 follow-up).** `proberTick` (`relay.ts:1105`) does exactly one thing while NOMINAL — a `/health` GET — and `markFail`s on its result. `deepProbe` — a real tool-call stream that must reach `message_stop` — runs **only** in the AUTONOMOUS branch, behind 3 OK heartbeats + the 60 s cooldown. Two consequences, both measured on the WAN seat on 2026-10-27:
  - The state that decides whether traffic reaches the hub is held by the **cheapest instrument in the box**, so a false positive is cheap to enter and expensive to leave: 20 windows over 07:00-09:36Z, 121 responses served off-hub, with the probe answering in 1.0-1.4 s every time it was finally consulted.
  - Once AUTONOMOUS the relay sends **nothing** upstream, so no client request can refute the verdict — the only counter-evidence is the recovery probe itself. Nothing in the log ever says *"I declared the hub dead and the next real request would have worked"*; that reading had to be reconstructed afterwards from captures and header-latency samples. **The absence of a failure line during AUTONOMOUS is not evidence the hub was down.**
  - And a passing probe is still not the client's question: it resolves through `modelMap.haiku`, the `CLAUDISH_NO_ANTHROPIC` reroute or a cascade step (#613, #636), so `deep probe OK` means *the hub can answer on its haiku lane* — never *the model this client asked for is servable*.

  These are the bounds of what `/health` + the deep probe can witness. A harness that cannot see what it claims to see must say where its sight ends.
- **Hysteresis is asymmetric on purpose**: `FAIL_THRESHOLD` consecutive `/health` failures → AUTONOMOUS (3 since #1526, 2 before — fast failover); recovery needs 3 OK heartbeats **+ 60s cooldown + a deep tool-call probe** (`claude-haiku-4-5-20251001` by default — `CLAUDISH_RELAY_PROBE_MODEL` overrides it per seat, `=glm-5.3` restores the pre-#613 behavior — and the probe must reach `message_stop`). Anti-flap. ⚠ The model choice is load-bearing (#613): the old hardcoded `glm-5.3` resolves on the SONNET role, so a z.ai-only outage with a healthy hub kept every sidecar AUTONOMOUS indefinitely. A role-shaped id makes the probe **measure the hub's servability on its haiku lane** — `modelMap.haiku` when that mapping is non-native, otherwise `modelMap.sonnet` via the `CLAUDISH_NO_ANTHROPIC` reroute, and that precondition is pinned in `proxy-server-role-map.test.ts` so a hub-side haiku remap goes red instead of silently bringing the probe back to z.ai. It **moves** the dependency off z.ai, it does not remove it: a non-walk-class 5xx from the haiku nominal fails the probe exactly as z.ai used to. The haiku lane walks its cascade only when its quota bucket is walled, when a config arm covers it (`haiku@<machine>` arms key on the probe's `X-Claudish-Machine`, so recovery behavior becomes per-seat), or on a transient overload/connect (#299-B / #598) one-shot. Hub measurement, 2026-10-24 (reported on #636): no `modelMap` at all, and a real sidecar haiku turn resolved to the `swift-1.5-27b` concrete through the `haiku@myia-po-2027` arm with **zero** `NO_ANTHROPIC: rerouting` markers over 24 h. **A fourth outcome, and the one that traps a seat (#636 review round 2)**: a bare `claude-*` with no `haiku@<that seat>` arm and no wall takes its per-model native bucket — hub `CLAUDISH_NO_ANTHROPIC` set → `anthropicRefusalHandler` (**503**), unset → a native call with **no credential**, which the native lane refuses locally (**403**, #296 shape A, zero upstream fetch — read from the code, not replayed on a seat; an upstream **401** only with the guard disarmed). The probe carries no `authorization` by design, so either answer repeats on every attempt and that seat would never return to NOMINAL. Hence **one second attempt in the same tick** on `CLAUDISH_RELAY_PROBE_FALLBACK_MODEL` (default `glm-5.3` — the pre-#613 model; empty/whitespace = unset per #310): the probe is true if **either** attempt passes, each line names the model that decided, a quota wall still passes on attempt 1 without spending the fallback, and the bound is **two fetches per tick, never three**. ⚠ The retry fires on **any** failure of attempt 1 (non-OK, bodyless, truncated stream, timeout) — a declared superset of the refusal shape that motivated it: two 30 s timeouts now cost 60 s inside one tick, still overlapped-guarded by `probingStates`. **Since #867 the first attempt no longer carries the full budget**: `resolveProbeFirstAttemptTimeoutMs()` caps it at **10 s** — `CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS` (range `1_000..30_000`, `0` = the kill switch restoring the full 30 s; empty/garbage/out-of-range → the 10 s default, same `Number("") === 0` trap as the other relay knobs). Measured on po-2027 over 50 WAN flips (2026-11-03→05): **27 of 39 completed first attempts expired at the full 30 s** while the glm fallback answered in 1 012–1 606 ms, and the first attempts that succeeded took 11.0–29.4 s — on ~69 % of flips the recovery queue paid the whole expired budget on top of the cooldown floor (`window − probe ≈ 70 − t`, the formula verified in #867). Coverage is unchanged (true if either passes, still two fetches, AC4); only the worst case moves: ~34 s of probe → ~14 s. A timed-out attempt now logs `timed out after <budget>ms` so the two budgets stay distinguishable in the logs — the AC3 before/after measurement greps that number. **The fallback keeps the FULL 30 s**: it is the attempt that carries the verdict when the first expires, so it is never the one cut short.
- **`CLAUDISH_NO_ANTHROPIC=1` was set on every machine except ai-01, and is being withdrawn** — it reroutes bare native targets to the budget `modelMap.sonnet` instead of `api.anthropic.com`. Defense in depth, not the primary policy. The user decided its withdrawal on 01/11 (registry Q56: during a hub outage, may a seat other than ai-01 reach Anthropic with its own account? Answer (b), yes, verbatim « b), a priori on n'a que po-2024:CoursIA-3 qui est concernée en ce moment »), applied at each relay's next normal restart, never by a recreate made for that alone. The 13/11 mandate (every sidecar wired for native Fable 5.2) is such an occasion: with the variable set, an AUTONOMOUS seat answers a Fable request with its sonnet mapping (or with a 503 from `anthropicRefusalHandler` if its profile maps no sonnet). The withdrawal goes with the role entries of the seat's profile, in the same drained recreate (`docs/reference/model-routing.md`, client settings carry the role). ⚠ **Precondition, read from the code and not exercised on a seat**: once the variable is gone, a native request in AUTONOMOUS goes to Anthropic with the client's own credential, and the native lane refuses locally when there is none and the node stores no key of its own to substitute (#296, labeled 403, which never arms a failover; the compose deployment passes no stored key). On a seat whose clients carry no Anthropic login the withdrawal would turn "served by the sonnet mapping" into a refusal. So a seat withdraws it only after its served native responses have been read in the hub corpus (`docs/deployment/fleet-state.md` §Fable role). Not changed yet, and a grain of its own: the installer's `-NoAnthropic` switch, the `CLAUDISH_NO_ANTHROPIC=1` line of `.env.sidecar.example`, the compose comment and the refusal text of `anthropicRefusalHandler` in `proxy-server.ts` ("Anthropic models are ai-01 only") still describe the old rule.
- **`CLAUDISH_HOST_PORT` is load-bearing, not cosmetic**: port 3000 is already taken on some hosts (ai-01), so a hardcoded binding makes `docker compose up` fail outright. The container side always stays 3000.
- **Two capture variables, one letter apart in meaning and deliberately not in spelling**: `CLAUDISH_CAPTURE_HOST_DIR` (host bind path) vs `CLAUDISH_CAPTURE_DIR` (in-container path, **empty = write nothing**). Keep capture **on** for sidecars: a forwarded request writes nothing, so any file that appears IS a forward-path outage capture — the trail `reconcile-outage-captures.ps1` needs. But **capture files are not a count of mode switches**: capture follows *local serving*, and a request served locally because its own forward failed (`header-timeout after <budget>ms` — see `CLAUDISH_RELAY_HEADER_TIMEOUT_MS`, default 360s since #320, relay still NOMINAL) captures just as an AUTONOMOUS one does — a **streamed** request, since #1209 a buffered one at its deadline is answered by the relay instead and captures nothing. Measured on po-203, 2026-09-13: **68 loose files over 2h20 against a single 71s AUTONOMOUS episode in the surrounding 28h** — reading files as mode switches over-counts by ~30×. The `-direct` / `-openai` field in the filename is the handler label, not the mode. Disabling capture is a disk-starvation escape hatch that silently destroys that trail.
- **An armed cascade is always hand-added, so it can live only in the container record (#141, fixed).** `install-sidecar.ps1` generates the per-machine `.env` with exactly `CLAUDISH_PROXY_KEY` / `CLAUDISH_RELAY_UPSTREAM` / `CLAUDISH_MACHINE` (#345, from `-Machine`) / `CLAUDISH_CONFIG_DIR` / `CLAUDISH_CAPTURE_HOST_DIR` / `CLAUDISH_HOST_PORT` / `CLAUDISH_CONTAINER_NAME` (+ optional `COMPRESS`/`NO_ANTHROPIC`/`CAPTURE_DIR=`) and **never a single `CLAUDISH_FAILOVER_*`** — arming is a provisioning act, not an install one. Until #141 the rewrite also **dropped** any that were there, so an armed state survived on `unless-stopped` luck alone; since #141 the installer carries runtime-policy lines over verbatim, **exits non-zero before writing** an `.env` that would gut a live armed cascade (`claudish-drain.ps1 -Recreate` refuses the same condition), and `-RebuildEnvFromContainer` recovers a state that exists only in the container. The 07/09 hub wipe was therefore not an operator slip but the tool's default outcome — the hub only survives because po-2025 maintains `D:\claudish-shadow\.env` by hand, and that file carries **17 armed** of the 23. **Before any sidecar recreate: diff the target env file against `docker inspect`'s `.Config.Env` on NON-EMPTY assignments, and reconstruct the file first** (its output carries `CLAUDISH_PROXY_KEY` — local file only, never committed, never printed). ⚠ **Diff by value, not by name**: every container shows all 23 names whatever its state, so a name diff answers a different question than the one asked — it was wrong about ai-01 (reported armed, actually **0 non-empty**, 2026-09-19), and it is what makes a partially-filled file deceptive (po-203: 16 lines in the file look recreatable, and whether the 7 absent names matter depends entirely on whether they hold values). `install-sidecar.ps1 -RebuildEnvFromContainer` does this correctly and is the tool to use rather than a hand-rolled grep.
- **The relay branch must stay before `interceptWebTools` / `getHandlerForRequest` / `logRequest`** in the `/v1/messages` route — that ordering is what makes capture mode-aware for free.
- **A forward connect failure gets exactly one retry (+250 ms) before falling through (#80 part 2)** — the container → `host.docker.internal` tunnel resets chronically (~1 per 8 min measured over 12 h, 87 failures). A connect failure fails in milliseconds, so the retry absorbs the blip at no perceptible cost, and an **absorbed retry does not `markFail`** — the chronic blips no longer feed the AUTONOMOUS hysteresis nor divert requests to the local cascades (invisible to the central capture, and potentially PAYG where the hub's subscriptions would have served). A header deadline is never retried (that would double the budgeted stall), nor is an HTTP 5xx (the hub answered; hysteresis owns it). `[Relay] forward connect failed (…) — retrying 1/1` is the countable marker.
- **A forward's header wait is bounded by the relay alone since #1590** — both forward legs (`forwardToUpstream` and the #170 re-forward) pass Bun's `timeout: false`. Measured on bun 1.4.5: the runtime's own fetch timeout is a **≈300 s wait-for-headers bound enforced by a sweep about every 60 s** that kills every expired fetch at the same millisecond, so it fired *before* the 360 s `FORWARD_HEADERS_TIMEOUT_MS`; its `TimeoutError` was caught as a connect failure, the request was POSTed to the hub a second time, and the fallthrough arrived at the 360 s deadline instead of ~300 s (38 retries in 8 one-instant batches on the ai-01 sidecar, 08/12 — 37 duplicate forwards, none of them liveness evidence). A `TimeoutError` is now a header deadline exactly like an `AbortError`: **no retry, no `markFail`**, labelled `header-timeout after <elapsed>ms (runtime fetch timeout)` — the wait the request actually spent, never the configured 360 000. `bun-types` 1.3.x does not know `timeout`, hence the `RequestInit & { timeout?: number | false }` annotation. ⚠ A lone probe that idles < 300 s cannot see the bound — a lone fetch dies at 360.3 s (the first sweep finds it a few ms short), and staggering is what exposes the sweep. The bound is on the **headers** only: a body that streams for 420 s after a 5 s header wait is not cut. Pins: `relay.test.ts` "a runtime fetch timeout is a header deadline (#1590)" — 4 tests, one mutant per guard (break, `markFail`, each leg's `timeout: false`).
- **A client that leaves during the hub's header wait cancels the forward (#1649)** — both header legs (`forwardToUpstream`'s attempts and the #170 re-forward) listen to the inbound `c.req.raw.signal`, the abort `@hono/node-server` raises when the client's socket closes before anything was written. Before, only the relay's own deadline and the prober's flip could release that wait: the hub saw a live client, #1635 could not splice the waiter out of its FIFO, the waiter took a plan slot, and the answer went into a closed socket once its headers came back (hub `[resp] … client-cancel` under 1 s on 54-64 % of glm-5.4 answers per 10-min bucket, 11/12 02:00Z-02:20Z). A departure is the **fourth nature** in the catch and outranks the other three: **no retry, no `markFail`, and no fallthrough** (the local pipeline would pay an upstream for nobody). The relay returns a `499` (`RELAY_CLIENT_GONE_STATUS`, error body naming no quota) so the route does not fall through; a client gone on arrival or during the #80 retry pause costs no POST at all. Countable marker: `[Relay] forward cancelled — client gone during the hub's header wait after <n>ms … (#1649)`. The link lives for the **header phase only**: the listener is removed with the controller's registration, so a body already streaming is the passthrough's business. On a runtime that never surfaces a departure (bun < 1.4, `/health` `clientGoneDetect`) the signal never fires and every leg behaves as before. Pins: `relay.test.ts` "client gone during the header wait (#1649)" — 5 tests, one mutant per guard (link, unlink, non-null answer, re-forward link).
- **A BUFFERED request gets its own header deadline, and its expiry is answered — never replayed (#1209)** — a `stream`-less answer is buffered on the hub (`collectAnthropicSseToMessage`), so its headers arrive at the END of the generation: the 360 s streamed bound therefore measured the whole generation, and at its expiry the relay replayed the prompt on the local pipeline — a second paid generation against a hub still generating the first (ai-01 sidecar, 08/12: six `gc@glm-5.4` `stream:false` `max_tokens=65536` turns in 71 min, the first replay landing in the GLM Coding overload wall; the 03:00Z case was a ~645 s generation cut at 360 s and paid again). `isBufferedForward(body)` (`stream !== true` — absent is the API's `false`) now selects `FORWARD_HEADERS_TIMEOUT_SYNC_MS` = **900 000 ms** through the parameter default of `forwardToUpstream`; the streamed bound and its knob are untouched, and the streamed knob's 600 s ceiling deliberately does not apply (900 s sits above the measured generation and under the 1 200 s nb_coder / 1 800 s g5 caller budgets). At expiry — the relay's own deadline or a runtime `TimeoutError` (#1590) — a buffered forward returns a **200 recoverable turn** (the #79 shape: factual text, `input_tokens: 0`, no `x-claudish-served-model`) on the client's own wire (`/v1/messages`, or a `chat.completion` on `/v1/chat/completions`), carrying `x-claudish-relay-sync-timeout: <ms waited>`; 200 and not a 5xx because an SDK replays 5xx/429/408 on its own (openai-python twice by default), which would buy the third generation. **No local replay, no `markFail`**; a connect failure, a flip-abort and a departed client keep their previous natures (#80, #323, #1649). Trade-off, stated: a hub that accepts POSTs without ever answering while `/health` stays OK is no longer "rescued" for a buffered request — the client gets the notice at 900 s instead of a local answer, so the issue's per-route breaker remains open (#1209 candidate 1). Countable marker: `[Relay] header-timeout on a non-stream request — recoverable turn returned … (#1209)`. No knob yet, deliberately (a knob = a compose name + coverage test + empty-safe resolver; added when a seat needs it). Pins: `relay.test.ts` "#1209 — …" — 12 tests, 12 mutants (class swap, pre-#1209 signature, replay restored, class dropped, markFail added on either path, wire swapped, budget lie, explicit ignored, `stream === false`, served-model set on either wire).
- **That bound sits on every bare `fetch` in the process — the hub's provider calls included — but on the hub no provider call has been seen to die of it.** The mechanism is **measured in the image against a loopback sink** (08/12, bun 1.4.5, no provider reached): a fetch that withholds its headers past ~300 s dies on `TimeoutError` (`code=23`), and `classifyConnectionError` does not recognise it. **Read in code, not observed:** that death is rethrown — the route's 500 on a solo handler, `[Fallback] … error: The operation timed out., trying next provider...` in a chain — and no transport under `providers/` sets `timeout`, so nothing shields a provider call from it. **On the hub, its own journal for 08/12 03:45→23:40Z shows no provider call ending this way**: 0 `[Proxy] ERROR 500 on POST`, 0 `operation timed out` on a provider call, and the 7 `TimeoutError` lines are all `[ClientGone] … (OpenAITimeoutError)` — `stream:false` clients leaving, 16:01–16:09Z. **The client's departure is wired into that fetch for `stream:false` only** (`syncClientAbortSignal` returns `undefined` for `stream:true`, the #1209 scoping): in-image, a `stream:false` client leaving at +3.243 s had its provider call cancelled 17 ms later, while a `stream:true` client leaving at +9.025 s — its request signal aborted 1 ms later by the runtime — left its provider call alive 357.4 s more, until the runtime killed it. The 37 replays of the 08/12 incident were all `stream:true`, so each re-POSTed forward left one such call on the hub — **and the hub then served them late; the runtime is not what killed them**: 95 `[ttft]` lines for glm-5.4 between 16:06:41Z and 16:26:44Z, `headers=` from 204 s to 623 s. `headers=` counts from `handle()` entry, so it includes the `enqueueRequest` queue and any in-handler retry — it is not the age of one fetch, and 623 s does not contradict the ~300 s bound. **The local transport now passes `timeout: false`** (`LocalTransport.getRequestInit()`): Bun does not honour the undici agent's 10-minute `headersTimeout` (that init verbatim died at 360 458 ms; with `timeout: false` the headers arrived at 420 006 ms), so the 10-minute signal is the only bound left — and it stays in force: on a 5 s stand-in, a withheld-header call was cut at 5 011 ms, a trickled body at 5 001 ms (the 10 minutes are a **total** for the call), and a client-gone signal combined by `combineAbortSignals` at 2 008 ms. Signal and runtime bound die with the same shape (`TimeoutError`, `code=23`, `The operation timed out.`), so the elapsed time, not the name, tells which one fired. **Scope:** `LocalTransport` serves only the prefix-resolved local providers (`ollama`/`lmstudio`/`vllm`/`mlx`) and URL models (`proxy-server.ts:877`, `:899`); the hub's own self-hosted models (`vllm-myia`, `frognano`, `mellum`, `voltron-harness`) are `customEndpoints` with `format`, riding `OpenAIProviderTransport` (`custom-endpoints-loader.ts:176`), a bare fetch — **this change does not reach them**, and the day's journal shows no `Created local provider handler` line. **Trade-off, stated:** a local `stream:true` call whose client has left can now hold its slot or KV cache up to 600 s instead of ~360 s — accepted, the undici ten minutes were the intent for a slow prefill; neither the benefit nor the risk shows on today's traffic (largest `headers=` among the self-hosted models on 08/12: 9.5 s swift, n=3 683; 5.1 s frognano, n=1 238; 0.5 s mellum, n=773). The cloud transports are unchanged on purpose — lifting their bound without wiring the streaming departure would make the orphaned calls live longer; the hub owner keeps it until #1209 is wired (08/12). Pins: `providers/transport/local.test.ts`.
- **A relayed non-OK response left NO local trace before #763, so the emitting seat could not answer "did it pass through me?" from its own logs.** By construction: `[ttft]` is written on the first USEFUL event (a 4xx has none), `[Request]` comes from `logRequest` — never reached on the relay branch — and a nominal relay writes no capture on purpose (the hub captures centrally). A burst of rejected requests therefore looked exactly like a burst that bypassed the sidecar; measured 29/10 on po-2024, 26 `POST /v1/chat/completions` rejected 400 before inference (bodies 890 524 → 1 002 085 bytes) left **zero** lines naming the route in 112 log lines. Since #763 every non-OK that is passed through emits **one bounded line**, `[relay] upstream-nonok status=… route=… bytes_in=… bytes_out=…` — never a body, never a header value (the docker log is readable by the whole hub, the same discipline as #761's STEP-ADVANCE marker), and `bytes_in` is the **pre-gzip** request size so a compressing WAN external and a LAN sidecar stay comparable. A 529 and a marked drain-freeze 503 keep their own single line (a different fact: "no local replay") and emit no marker — one event, one line. Instrumentation only: no new retry, no capture, no behavior change on any path.
- **Since the #1673 instrument, the per-request 5xx fall-through line ends with the forward's own wait**: `[Relay] forward failed (hub HTTP 502) → this request served LOCALLY [1/3 before AUTONOMOUS] — headers after <n>ms`. **That line is the request's FIRST one** — the relay branch returns before `logRequest`, and `reqN` is taken after it (`assignRequestNumber`, in `forwardToUpstream`) — so before this it carried the instant the 5xx came back and nothing about when the forward began, and the seat could not state the start of its own request: on po-2027, 39 such lines in 42 h had their starts rebuilt from the client's transcripts (reading 9 on #1673). `n` is the LAST attempt's wait, the `headers` a `[ttft]` line reports — a connect retry's pause is not part of it; the request's start is the line's own time minus `n`. The prefix is unchanged byte for byte (every reader keys on `served LOCALLY`), and the suffix is omitted rather than guessed when no wait was measured. The connect and header-timeout fall-throughs carry their wait inside the parentheses, the heartbeat's on its own line (`[Relay] heartbeat FAILED after <ms>ms`).
- ⚠ **Two upstream failure signatures — only one is a client-side transport artifact.** A **connect** failure (fails in ms, absorbed by the +250 ms retry above) is client-side transport **only under #80's precondition — the hub independently reachable at the same moment**; a refusal with the hub down is the hub, not the transport. **TCP accepted with an invalid response** is *hub-end unavailability on that window*, and it **is client-visible on the WAN entry** — generalising the #80 sentence to every relay flap is how the fleet ledger kept writing *"impact client nul"* beside episodes that cost real client requests. A flap reads hub *reachability from the relay*, never cause location. Count WAN client impact from the **ingress IIS log** (`W3SVC49`, status/substatus/win32 columns — its own ingress only), **never from the relay's own tally** — its 2-consecutive-failure heartbeat is blind to single-minute blips. Evidence and day-scale correlation — the 08:50:56Z replacement is **corroborated hub-side and attributed to a Docker Desktop engine recovery** (same container id restarted, no `create` in the window; the earlier `com.docker.compose.replace` hypothesis is refuted; #419 reconciled 10/10): `docs/reference/relay-internals.md` § *The two upstream failure signatures*.
- **`hub HTTP 500` is the *relay's* reading, and until #212 the hub could not corroborate it — read the hub's own stall signature before hunting a provider.** `relay.ts` maps `res.status >= 500` to `markFail(forward-http-${status})` and so arms the AUTONOMOUS hysteresis on the status alone, whatever produced it — with **two carve-outs, both pass-throughs because in both the hub answered and is alive**: a relayed **529** (a provider's overload, #299 A) and a **503 marked `x-claudish-drain-freeze: 1`** (the hub's own drain window, #318) reach the client with no `markFail` and no local replay; every other 5xx, and an unmarked 503, keeps the fallthrough. The same rebuild now also relays `retry-after` on **every** non-streaming error (a hub-relayed 429 reaches the client with its `Retry-After`, which Claude Code honors) and re-emits the drain-freeze marker so the pass-through composes across A→B→hub chains. Measured 2026-09-22 `03:18:02→03:19:48Z` (hub po-2025, 106 s): **18 requests across 6 machines (po-2023…po-2027, ai-01) and 4 models** got no response at all, the hub logged **nothing** for any of them — no `[ttft]`, so no upstream was ever reached — while its per-minute throughput collapsed `32 → 4 → 1 → 24`. Two exclusions to reuse rather than re-derive: the compaction (its `compaction.log` is **UTC**: `01:50:15Z→02:43:22Z`, ended **35 min before**) and the drained restart (`02:03:01Z`, **1h15 before**, 0 streams cut). The decisive evidence was the **host's** log, not the proxy's: `Tcpip` **4231 ephemeral-port exhaustion** (1×/day on 4 of the last 7 days, dynamic range at the Windows default 16384, `TcpTimedWaitDelay` unset) and `DNS-Client` **1014**. The general instrument rule this leaves behind: the hub's `/v1/messages` and `/count_tokens` 500 branches logged through `log()` — **file-only, a no-op with debug off, which is how a hub runs** — so *an empty hub log was never evidence of a healthy hub*; since #212 both branches emit `[Proxy] ERROR 500 on POST <path>` via `logStderr`.

Tests: `relay.test.ts` (**45 as of 2026-09-20** — hysteresis, header build incl. ai-01 Opus passthrough, gzip, never-hang delegation, pre-visible re-forward; the "16" written here previously had drifted to 40 before #170 added 5, so treat a bare count as dated or don't write one). Budget-free E2E: `bun run packages/cli/src/fork/server/relay-e2e.ts` (~2-3 min). Internals: `docs/reference/relay-internals.md`. Fleet install: `scripts/install-sidecar.ps1` + `docs/deployment/relay-sidecar-deployment.md`.
