# Claudish - Development Notes

Planned-but-unimplemented work lives in `ROADMAP.md` (upstream-shaped) and `ROADMAP-FORK.md` (this fork's parked items), each with an explicit trigger condition.

**This file is the decision layer: what an agent must know *before* acting.** Detail is deferred, not deleted — each pointer below leads to the full text. Rules that matter only under `packages/cli/src` are path-scoped: they live in `.claude/rules/proxy-internals.md` and load when Claude Code reads or edits a matching file, not on every turn.

| Topic | Full reference |
|---|---|
| Routing syntax, shortcuts, `defaultProvider`, custom endpoints, vendor prefixes, local models, scoped `inboundKeys` (allowlist-only) | `docs/settings-reference.md` (§5–§7.6, §9, §12) |
| Adapter pipeline rules (composition, parser selection, served-model header); three-layer architecture, class-name Rosetta stone | `.claude/rules/proxy-internals.md` · `docs/three-layer-architecture.md` |
| `stream:false`, inline system messages, capture, debug logging, translation debugging | `docs/reference/proxy-pipeline-notes.md` |
| Web search interception: the three lanes (rule), paths, fallback chains, components | `.claude/rules/proxy-internals.md` · `docs/reference/web-search-interception.md` |
| Relay internals (header build, prober, compression, outage reconciliation) | `docs/reference/relay-internals.md` |
| Budget failover: cascade walk, notices, backoff, Qwen/GLM thinking measurements | `docs/reference/budget-failover.md` · `.env.sidecar.example` |
| Capability vocabulary (#83 — wired, gate `CLAUDISH_CAPABILITY_VOCAB` default off) | `docs/reference/capability-vocabulary.md` |
| Signature-based role routing (#82 — design only, unarbitrated, no code) | `docs/reference/signature-routing.md` · `ROADMAP-FORK.md` |
| Haiku → swift debrayage — staged widening (02/11 : po-2028 in swift trial on user directive, revert if net PAYG rises; ai-01 + po-2024 excluded) | `docs/reference/haiku-swift-debrayage.md` · `ROADMAP-FORK.md` |
| OpenAI-compatible ingress (`/v1/chat/completions`): its rules and the translation detail | `.claude/rules/proxy-internals.md` · `docs/reference/openai-ingress.md` |
| Channel mode (MCP, `claude/channel`): wire rules and rendering gates, full contract | `.claude/rules/proxy-internals.md` · `docs/reference/channel-mode.md` |
| Delegating a grain to a cloud agent or a worker — read before writing a work order or accepting its pull request | `docs/reference/delegation-protocol.md` · `.github/ISSUE_TEMPLATE/grain.md` |
| Coordination program — objectives and the issues that carry them, consolidation, issue upkeep, what goes in a queue; read before building a queue or taking over the coordinator seat | `docs/reference/coordination-program.md` |
| Lane surveillance (coordinator on the hub since 05/12): crons, condensations, saturation, stop-for-handover, channel ladder, relay to `global` | `docs/reference/lane-surveillance.md` |
| Ops runbook — watchdog, drain/recreate, events, compaction, archive | `docs/reference/ops-scripts.md` |
| Conversation handover on an agreed window — the command (global harness), the passation file, who owns the window | `~/.claude/commands/handover.md` (global, once deployed by roo-extensions) · `docs/reference/handover.md` |
| Review / test / merge protocol — read before reviewing, merging or closing an issue | `docs/reference/review-protocol.md` |
| Measurement protocol — read before a number or a verdict leaves the session | `docs/reference/measurement-protocol.md` |
| Relay / hub diagnosis protocol — read before naming a mode, an outage or a validated change | `docs/reference/relay-diagnosis-protocol.md` |

## Fleet-Rollout Verification (hard rule, mandate 2026-09-12)

**A fleet-affecting change declared DONE requires a measured per-consumer verification artifact, produced in the same session** — where it actually lands, read from the live config/path, never from the change's intent. "The container moved" is not "the fleet migrated" (founder incident: `docs/reference/relay-internals.md`). Consequences:

- **Surveillance covers the path, not just the traffic**: a cycle checking hub health also checks the entry points that feed it (ARR backend, per-machine base URLs) — a silent revert must be catchable within one cycle, not one outage.
- **An outage detected is an outage escalated — in the SAME cycle** (DM URGENT + dashboard). "Chronic" thresholds (#80-style counts) never apply to a total outage.
- **An issue treated halfway is an issue in failure**: no next grain until the current issue's DoD is met or the rescope is explicitly recorded.
- Rollback of a fleet change goes through the same channel as the change: an unlogged revert of shared infra (IIS web.config, .env, NAT) is an incident, not a fix.
- The hub's entry form is the published container port (`.50:3000`); any change to the fleet-facing entry point (ARR rule, forwarder port, socket owner, published port) is announced on `global` BEFORE it is applied (incidents: same doc).

## Build, Release, Versioning

- `bun run build` (CLI + macOS bridge bundles) · `bun run dev`. Use **bun**, never npm or yarn.
- **Releases are handled by CI/CD — never run `npm publish` by hand.** Bump version → conventional commit → `git tag -a vX.Y.Z -m "…"` → `git push origin main --tags`.
- **Every PR that resolves an issue carries `Closes #NN` in its body.** GitHub only auto-closes on the keyword — a descriptive mention leaves the issue open with its fix merged and live (12/09, #65/#79/#80: three merged fixes, three orphaned issues).
- **A version bump touches three files, all mandatory**: root `package.json`; `packages/cli/package.json` (**this is what CI publishes — stale here and `npm publish` fails**); `packages/cli/src/version.ts` (fallback `VERSION` for compiled binaries).

## Model Routing (v4.0+)

Syntax `provider@model[:concurrency]` — `google@gemini-2.0-flash`, `or@deepseek/deepseek-r1`, `ollama@llama3.2:3`. Bare names auto-detect (`gpt-4o` → OpenAI, `gemini-*` → Google). Shortcuts (`g@ oai@ cx@ or@ openrouter@ mm@ mmax@ mmc@ kimi@ moon@ glm@ zhipu@ gc@ llama@ ll@ litellm@ ollama@ lmstudio@` + aliases) plus any custom-endpoint name: full table in `docs/settings-reference.md` §5.2.

Rules (narratives, measurements and code pointers: `docs/reference/model-routing.md`):

- **A role's `modelMap` entry picks the LANE; since #218 it also pins the VERSION, but only on the native lane and only for `claude-*` targets** — applied per attempt by `resolveNativeModelPin()` inside `handleWithCascade`, never at the route. Kill switch `CLAUDISH_NATIVE_MODEL_PIN=0`, read per request. ⚠ The guard is `startsWith("claude-")`, NOT "is bare" — conflating the two would put a bare `glm-5.3` on the Anthropic wire.
- **Client settings carry the ROLE, never a version (user 13/11)** — `ANTHROPIC_DEFAULT_FABLE_MODEL = claude-fable[1m]`; the profile's `models.<role>` on each claudish node names the version (the #218 pin; `CLAUDISH_NATIVE_PIN_AUTO=on` adopts the next one). Precondition: the seat goes through claudish and every node on its path maps the role, so the profile entry comes first, then the settings.
- **The native lane refuses a credential that is not Anthropic's (#296), strips the foreign sibling of a mixed pair (#305), and the vision fallback gates on the same shape predicate (#315)** — one predicate shared by all three sites; kill switch `CLAUDISH_NATIVE_FOREIGN_TOKEN_GUARD=0`. The refusal wording is load-bearing (`isQuotaExhaustion` must never match it).
- **`defaultProvider` is a last-resort fallback**, appended to each bare-name chain (deduped — `or` ≡ `openrouter`); explicit `provider@model` is never affected; the proxy applies it too (#468). Strict no-fallback needs `routing["*"] = []` **and** a present-empty `CLAUDISH_DEFAULT_PROVIDER` — **env form only** (a config `""` is dropped by a truthiness guard). Precedence: `--default-provider` > `CLAUDISH_DEFAULT_PROVIDER` > config > `OPENROUTER_API_KEY` > `openrouter`. LiteLLM auto-promotion was **removed** — `docs/settings-reference.md` §6.3.
- **Vendor prefix resolution is exact-match only** — find the right prefix, never guess the model. Dynamic catalogs are PRIMARY; a cold cache falls back to the disk cache (`~/.claudish/all-models.json`), then to **passthrough unchanged**. Resolution is sync (`resolveModelNameSync()`, before handler construction — do not make it async). Paged catalog (#635): one deadline; `coverage` records what was fetched.
- **Custom endpoints**: `apiKey` expands `${VAR_NAME}` from the environment (never hardcode secrets); entries failing Zod validation emit a stderr warning and are skipped — never crash the proxy. Injection via `registerRuntimeProvider()` / `registerRuntimeProfile()`; schema: `docs/settings-reference.md` §7.
- **`omitReasoningContent`** (custom endpoints, default `false`) drops `reasoning_content` from outbound assistant messages for strict-schema backends (Mistral answers `422 extra_forbidden`) — a separate `stripReasoningContent()`, because ComposedHandler's thinking-block strip is a structural no-op on the OpenAI wire.
- **The MiniMax `forced` thinking chain has TWO filters (#295 outgoing, #324 incoming)** — `shouldFilterThinking()` returns false under `forced`; the history strip consults `preserveThinkingBlock(block)` per block. **M3.1-Flash rejects `thinking.type:"disabled"` with 400/2013** — the dialect rewrites it to `adaptive`; M3 keeps disabled.
- **Local model APIs report `prompt_tokens` as the FULL conversation context each request** — `writeTokenFile` assigns (`=`) input tokens, never accumulates (`+=`).
- **The three input counters ship TOGETHER on every terminal `message_delta`, and a zero `input_tokens` is a trap (#179)**: since #444 ALL five parsers seed via `messageStartUsage(priorInputTokens)` and shape through `toAnthropicUsage` — a dialect maps at the parser call site, never in the shared shaper; the seed is keyed **per session** (#518).

Adding an aggregator resolver: implement `ModelCatalogResolver` in `providers/catalog-resolvers/`, register in `model-catalog-resolver.ts` — nothing else changes. Catalog extraction, recommendations and portal: [models-index](https://github.com/MadAppGang/models-index).

## Never-Hang Constraints (non-negotiable)

The proxy sits inside an agentic loop: whatever stalls a turn stalls the agent. Corpora, drain design, filter calibration: `docs/reference/never-hang.md`.

- **A restart is a stream killer, so the drain waits for a true zero, then picks its moment** — `scripts/claudish-drain.ps1`, never a bare `docker restart`. **No scheduled daily restart is left on the fleet** (#280): the watchdog's proactive restart is the single nightly source. A `$null` count means *no signal* → undrained restart, never an unbounded wait. Deploying needs `-Recreate -EnvFile` (refused if it would gut an armed cascade, #141); agent callers `-Detach` + poll `OUTCOME`. Runbook: `docs/reference/ops-scripts.md`.
- **The proxy itself never breaks a stream**: no `controller.error()` in production sources under `packages/cli/src` (test harnesses may call it), and every terminating path emits `message_stop` — `finalizeWithError` and the relay passthrough included. A mid-response drop is never the stream logic; the socket died underneath it.
- **`stream: false` must return a single JSON `message`, never SSE** (`/compact` is the real-world caller; SSE back to it wedges the session). `ComposedHandler.handle()` buffers via `collectAnthropicSseToMessage()`; the collector never throws — a broken stream degrades to a well-formed message with empty text.
- **A failed web search/fetch must never stop the agent** — every backend path degrades to well-formed text. No throws, no hung streams.
- **Never gzip the SSE response** — gzip buffering risks a hang. Request body only, WAN only. Request bodies themselves ARE gzipped toward probed providers (#909 — per-transport `requestCompression`, anthropic native lane first, floor + kill switch `CLAUDISH_UPSTREAM_COMPRESS=0`): `docs/reference/proxy-pipeline-notes.md`.
- **A stream admitted with 200 that never produces a first useful event is confined, not held**: `withFirstUsefulEventWatchdog` cancels the upstream after `CLAUDISH_FIRST_EVENT_TIMEOUT_MS` without a first `data:` line (default 300 s, `0`=off). A `: keep-alive` comment or an `event:` line is not one.
- **A retried stream needs its OWN watchdog — the original wrap has already disarmed.** `boundRetryUpstream()` wraps the closure once in `handleStream`. Corollary: **a guard that disarms on a signal cannot protect what that same signal triggers.**
- **An upstream death before any client-visible event is recovered, not finalized (#170)** — never past one (a replacement would duplicate what the client holds), no `markFail`. Bound `CLAUDISH_PREVISIBLE_REFORWARD_MAX` (default 2).
- **A policy refusal is retried, then surfaced labeled — never bare, never silent (#65)**: identical-body retry (max 2) only while nothing client-visible exists, then `[Upstream policy refusal — invalid_prompt: …]` + `message_stop`. The classifier never matches a transport error, a quota wall or a rate limit.
- **A request larger than every DECLARED window is refused at admission, with numbers (#565)** — ANY undeclared candidate on the path falls open. The answer is the #79 recoverable turn (200 + real `input_tokens`), never a bare 400 (it reproduces the `/compact` retry loop), worded so `isQuotaExhaustion` never matches. Kill switch `CLAUDISH_CONTEXT_ADMISSION=0`.
- **At the derived wall the engine's tokenizer decides, not the estimate (#674)**: `POST {root}/tokenize`, bounded, never throws; `exact >= window` → the #79 turn locally, zero upstream calls. Kill switch `CLAUDISH_EXACT_COUNT=0`. Detail (with #565): `docs/reference/proxy-pipeline-notes.md`.
- **A frame's `event:` line and its JSON `type` must agree (#772)** — repaired at the single `emitDataLine` chokepoint (pipeline + relay); coherent frames relay byte-for-byte; a payload is never promoted to `message_start`/`message_stop`. Kill switch `CLAUDISH_FRAME_COHERENCE=0`.
- **Strip inline `role: "system"` messages** (Claude Code v2.1.153+ injects them) and merge into the top-level `system` field — `anthropic-sse` in `composed-handler.ts` and the OpenAI path in `openai-messages.ts`. Z.AI, MiniMax and Kimi reject anything but `user`/`assistant`.
- **The container healthcheck answers LIVENESS, not "serving" (#1263)** — `/health` answers 503 `stalled` while a stream is in flight; a 200-only check turns that into `unhealthy`, and a host autoheal then restarts the sidecar without a drain. Compose + Dockerfile run `packages/cli/src/fork/server/healthcheck-liveness.ts` (any answer = alive, no answer = dead). Detail: `docs/reference/ops-scripts.md`.

## Relay / Sidecar Mode (v7.2+)

One binary, three modes, selected by `CLAUDISH_RELAY_UPSTREAM`. Each machine runs its own container — the hub is not a single point of failure.

| `CLAUDISH_RELAY_UPSTREAM` | Mode | Behavior |
| --- | --- | --- |
| **unset** | **HUB** (po-2025) | Always local. |
| set + hub **alive** | **NOMINAL relay** | Forwards the raw request to the hub; response repiped through the never-hang passthrough. **No local capture** (hub captures centrally). |
| set + hub **dead** (hysteresis) | **AUTONOMOUS** | Falls through to the normal local pipeline + local capture. |

Gotchas (internals, capture reading, incidents: `docs/reference/relay-internals.md`; install: `docs/deployment/relay-sidecar-deployment.md`):

- **The cluster key is injected as `x-proxy-key`, NOT `x-api-key`** (which arms `NativeHandler`'s swap and 401s); client `authorization` is kept; `X-Claudish-Machine` must survive the hop. The native lane strips `x-proxy-key` and every `x-claudish-*` header before api.anthropic.com (#282, third strip site #289, shared shape gate #315).
- **Loop topology is detected by identity, on two planes (#156/#279)**: `/health` publishes a per-process `instanceId`, and every forward appends the sender's id to `x-claudish-hops` — a node finding its own id serves locally, never refuses.
- **Hysteresis is asymmetric on purpose**: `FAIL_THRESHOLD` consecutive `/health` failures → AUTONOMOUS (3 since #1526, 2 before); recovery needs 3 OK heartbeats + 60s cooldown + a deep tool-call probe (`message_stop` required).
- **`CLAUDISH_NO_ANTHROPIC` is being withdrawn (user Q56 b, 01/11): a seat drops it at its next drained recreate, with the profile's role entries in the same gesture** — while set, an AUTONOMOUS seat reroutes every native request, Fable included, to `modelMap.sonnet` (503 if the profile maps none). Once dropped, a native request needs an Anthropic credential, the client's own on this fleet (#296 refuses without one): withdraw only on a seat whose served native responses have been read. Per-seat state: `docs/deployment/fleet-state.md`. **`CLAUDISH_HOST_PORT` is load-bearing** (port 3000 is taken on some hosts).
- **Two capture variables, one letter apart**: `CLAUDISH_CAPTURE_HOST_DIR` (host bind) vs `CLAUDISH_CAPTURE_DIR` (in-container, **empty = write nothing**). Keep capture on; **capture files are not a count of mode switches** (~30× over-count measured). `/health` carries `captureBindWrite` (#291) — the verdict of a real write probe into the dir: `ok` · `disabled` (off by env) · `error:<code>` (bind dead — the silent rootfs-full class).
- **An armed cascade is always hand-added and lives only in the container record (#141)** — `install-sidecar.ps1` never writes failover env, exits non-zero before gutting a live armed cascade; `-RebuildEnvFromContainer` recovers container-only state. Before any recreate: **diff by VALUE** — every container shows all 23 names.
- **The relay branch must stay before `interceptWebTools` / `getHandlerForRequest` / `logRequest`** in the `/v1/messages` route — that ordering makes capture mode-aware for free.
- **A forward connect failure gets exactly one retry (+250 ms) before falling through (#80 part 2)**; an absorbed retry does not `markFail`. A header deadline is never retried, nor is an HTTP 5xx (hysteresis owns it).
- **Two upstream failure signatures — only one is a client-side transport artifact**: a connect failure is client-side only under #80's precondition (hub independently reachable); TCP accepted + an invalid response is hub-end unavailability. Count WAN impact from the ingress IIS log, never the relay's tally.
- **`hub HTTP 500` is the relay's reading — corroborate hub-side before hunting a provider** (#299 A / #318 pass-throughs; an empty hub log was never evidence of a healthy hub).
- **A 5xx the hub RELAYS from its provider is passed through, never replayed (#1213)** — the hub marks it `x-claudish-upstream-error: 1` (its two sites that relay an upstream status; a provider 503 becomes the hub's own 529); the relay honours the exact marker on a 5xx only: no `markFail`, streak reset, one `(#1213)` console line. An UNMARKED 5xx still falls through (a hub-own failure); an old hub never sets it. Count pass-throughs with `(#1213)`, replays with `forward failed (hub HTTP`.

## Budget Failover (v7.2+)

Substitutes the *model itself* for a whole **role** (`opus`/`sonnet`/`haiku`/`fable`) when that role's metered plan is exhausted — a subscription concern, distinct from `FallbackHandler` (provider swap, a transport concern); they compose. Every substitution is **announced** (`applyFailoverNotices`); none may ever throw. **Notices state facts, never instructions** (doctrine 2026-08-23). Detail: `docs/reference/budget-failover.md`.

- **A role's failover is an ordered list of steps** (`CLAUDISH_FAILOVER_<ROLE>`, `>`-separated; the last step is typically PAYG).
- **A wall is keyed by provider BUCKET, never by role (#275)**: a qualifying refusal while serving the nominal walls `bucket(nominal)`; only a request whose resolved nominal sits in a walled bucket diverts to *its* role's cascade. A bare `claude-*` takes a per-model native bucket and never consults `route()`. Config-arms (`CLAUDISH_FAILOVER_ACTIVE`) divert the whole role; a `role@machine` piece diverts only that machine's requests.
- **A cascade step can delegate to another ROLE — `role:<r>` (#274)**: the graph is proven acyclic at load; per-step backoff binds the CONCRETE (#331); a failed delegated concrete walks the target's remaining path in-request without re-paying (#609).
- **Per-step backoff `[10m, 30m, 1h, 4h, 24h]`**, one rung per failure EPISODE (a mark on an already-benched step refreshes it without climbing, #553); overridden by a known reset; ⚠ a future `..._RESET` is a **CLOSURE (#261)** — read `_RESET` **by value** before any deploy. The bucket-wall TTL grows while the wall holds (capped); any nominal success on that bucket resets it; a sooner announced reset shortens it, never lengthens (#875).
- **A session keeps its resolved step for a minimum dwell** (`CLAUDISH_FAILOVER_SESSION_DWELL_MS`, default 10 min, sliding): yields on a pinned-step TTL failure, on VERIFIED nominal recovery (`..._RECOVERY_GRACE_MS`, default 2 min) and on a VERIFIED earlier-step recovery past that grace (#619); a NON-quota death of the pinned step forfeits the dwell (#276).
- **A nominal's transient OVERLOAD walks the cascade once, writing no failure state (#299-B)**: no arm, mark, wall or pin on the role — one exception (#1124): a walk step's QUOTA-class death marks that step only (`WALK-MARK`, kill switch `CLAUDISH_FAILOVER_WALK_MARK=0`); a failing step surfaces the ORIGINAL overload; skipped when the nominal already spent `CLAUDISH_FAILOVER_WALK_BUDGET_MS` (default 300 s); native lane excluded. A nominal 1302 joins it (#781, from the #679 header; `CLAUDISH_FAILOVER_1302_WALK=0` off), unless only the last rung is servable: it then waits and answers 529 (#1477; `CLAUDISH_FAILOVER_1302_PATIENCE=0` off; `CLAUDISH_FAILOVER_1302_PATIENCE_MS` #1545 bounds it and frees the last rung); unbounded at default timings, count `skipped — budget`, never `withheld`.
- **A cascade step that cannot take THIS request skips forward (#431)** — `x-claudish-step-skip` `context`/`busy`/`media` (image cap, #575), non-last step only: **no markStepFailed, no wall, no arm**, the dwell pin yields. Kill switch `CLAUDISH_FAILOVER_STEP_SKIP=0`.
- **A context-skip on a NON-sonnet cascade jumps the request into the sonnet cascade (#681)** — re-resolved as role sonnet end to end, one jump per request; deepseek stays sonnet's LAST rung (25/10 arbitration). Needs a sonnet rule with ≥1 step AND a mapped nominal, else the #431 local advance; `busy`/`media` never jump. Marker `ROLE-JUMP`.
- **`CLAUDISH_FAILOVER_STEP_EXCLUDE=<stepTarget>:<machine>[ <machine>…][,…]` subtracts a step for ONE machine's walks (#693)** — ONE global list (indexes never renumber), skipped like #431; an excluded LAST step refuses the PAYG fallback. Startup read: a flip needs a recreate (#310).
- **An endpoint's in-flight token budget rides the #431 busy wire (#654)** — `CLAUDISH_ENDPOINT_TOKEN_BUDGET_<NAME>` (Σ estimated) + `CLAUDISH_ENDPOINT_BIG_LIMIT_<NAME>` (concurrent >100K), checked BEFORE the upstream call (never called, never marked). Unset = inert; the registry is per process, so hub + sidecar Σ must fit the engine KV.
- **`resolveFailoverTarget(role)` is the single resolution path** (swap + `handleWithCascade` re-read state; no override passed in); **`handleWithCascade` is bounded** (nominal → steps, capped `steps.length + 1`); a handler must not mutate the Hono `Context` before returning a non-ok `Response` (c-reuse invariant).
- **Serving banners have TWO readers, split since #747** — the client-visible banner is UNCHANGED; the model gets a note in the top-level `system` instead, and banner segments are stripped from assistant history AFTER `logRequest` (models forged their own, 28/10). Kill switches: `CLAUDISH_FAILOVER_REQUEST_NOTE=0`, `CLAUDISH_FAILOVER_NOTICE_STRIP=0`.
- **`isQuotaExhaustion` is deliberately narrower than `FallbackHandler.isRetryableError`**: 402 on status; 429 only when the body names a quota wall. **401 and 404 never arm** — swapping would hide a wiring mistake behind a plausible answer.
- **With nothing set every code path is inert** — configuring a target does not activate it; arming is separate and deliberate. Unset `_DIRECTION` means degraded.
- **A failover target must resolve on the machine that calls the models** — arm sidecars too. ⚠ Count armed state **by VALUE** (`grep -cE '^CLAUDISH_FAILOVER_[A-Z0-9_]+=.+'`), never by name; `roleFromModelName()` matches only the four role keywords — set `CLAUDISH_FAILOVER_ROLE_MODELS` for bare provider ids.
- ⚠ **In a compose-deployed container the environment is fixed at create time (#310)** — a name absent from `docker-compose.yml`'s `environment:` never reaches the process (`compose-env-coverage.test.ts` cross-checks); a NEW value enters only at the next **recreate**.
- **A session's UPSTREAM output tokens can be capped (#317 B, `fork/session-budget.ts`)** — per `(X-Claudish-Machine, session_id)`, 24 h sliding. `CLAUDISH_SESSION_BUDGET_CEILING` refuses locally (labeled 429, before any upstream is paid; the wording is load-bearing, no quota-class word) and `CLAUDISH_SESSION_BUDGET_WARN` only marks; both inert without env. **The hub's WARN 5M / CEILING 20M are user-confirmed (registry Q-90 (a), 30/11)** — moving or disarming them is still the user's call; an agent never does it alone.
- **The thinking switches are re-read per request**: `CLAUDISH_QWEN_THINKING` (`disabled` default · `passthrough` · `budget:<n>`, and **unset is not neutral**: Qwen reasons by default and the Token Plan bills on output) and `CLAUDISH_GLM_THINKING` (`passthrough` default · `disabled`). Qwen's switch has a different form on each wire and each wire ignores the other's, GLM's is binary and only an explicit `disabled` touches the unprobed `zai@` wire: `docs/reference/budget-failover.md` §`CLAUDISH_QWEN_THINKING` / §`CLAUDISH_GLM_THINKING`.

## Traffic Analysis & Anthropic Policy

**Default instrument for a live trace question is the `claudish_traffic` MCP tool (#72)** — histogram rendered up to now, declarative `GAP`, cron/interactive split, `UNKNOWN` on a rotated corpus. The scripts remain for scheduled surveillance and capture-side analysis — never hand-rolled grep (the format false-positives naively). Usage, flags, ⚠ reading rules, the canonical instrument catalogue: `docs/reference/traffic-analysis.md` §Scripts + `docs/reference/ops-scripts.md`.

Reading rules that change verdicts:

- **`traffic-live.ps1 -Container` defaults to `claudish-proxy`** — pass `claudish-sidecar` on a sidecar; the MCP tool takes the same distinction.
- **On a NOMINAL sidecar, ~0 requests is the correct answer** — a relayed request writes no capture; count `[ttft]` lines instead (real volume is invisible to `[Request]` counting by ~100×). `reqN` on a relayed `[ttft]` is that request's own number since the 25/11 relay fix, per process (it restarts with the process) and only for forwards that reach a first data line; an older image shows ONE frozen value (reads as a loop). `model=` means the client's requested id pre-remap on a NOMINAL sidecar, the resolved concrete that served on the hub or in AUTONOMOUS.
- **Count AUTONOMOUS episodes with `scripts/relay-episodes.py`, never by hand** — the word stands on 1 233 lines for 502 transitions on the po-2027 corpus (×2.45, corpus-dependent; a bare grep must anchor on the word ALONE at line end), and only the script prints whether a flip carries the hub gauge it takes to class it (#1061).
- **A hub-corpus reader declares its AUTONOMOUS blind spot (#933)** — `traffic-consumption.py` / `native-consumption.py` / `billed-attrib.py` print a `BLIND` line for a `--fleet` machine with 0 nominal requests and 0 reconciled outage archives in the window (wording names the unknown, never "no traffic"); one shared helper, `scripts/lib/blind_spot.py`. Detail: `docs/reference/traffic-analysis.md` §Machine attribution.
- **Policy (user 20/10): every machine authenticates its own Anthropic use — no hard per-machine restriction.** Opus off ai-01 stays exceptional (po-2024 CoursIA-3 and the claudish coordinator seat on po-2025 since 05/12, durably); a DURABLE Opus elsewhere is flagged, a one-off never. **Fable (user 13/11): every claudish workspace and sidecar is to be wired for Fable 5.2** — a rollout, so it is closed per consumer (`docs/deployment/fleet-state.md` §Fable role), never by the hub's switch alone. A client `settings.json` carrying `ANTHROPIC_API_KEY` sends that key instead of its login and is refused by #296 shape B — fleet settings read each cycle with `scripts/settings-matrix.py`.
- **`cc_is_subagent=true` is the leak signature, and it lives in the request body, not stdout** — `docker logs` cannot see it; inspect a capture. A confirmed sub-agent leak is fixed client-side (rules pinning `model: "sonnet"`), not in the proxy.
- **A prefix figure read on a capture is the HUB plane** — the capture is always pre-strip (`logRequest` before `stripBillingHeaderFromBody`, non-native lanes only), so it carries the client's billing line, which forks on its build fields (`cc_version`/`cc_entrypoint`/`cc_workload`) across builds and machines. The provider's plane is `scripts/prefix-concurrent.py --engine-view`: the lane comes from the paired `resp-*` NAME, paired on a bounded time window and never guessed; `native` keeps the line. Detail: `docs/reference/traffic-analysis.md` §Scripts.

Capture format, archive/GDrive retention, device-id attribution, exact commands: `docs/reference/traffic-analysis.md`.

## Debugging & Tests

Failed-translation workflow: `claudish --model X --debug "say hello"` → `claudish --probe X` (verify the composition) → `/debug-logs logs/claudish_*.log` (diagnoses the mode, extracts SSE fixtures, writes a regression test) → `bun test packages/cli/src/format-translation.test.ts`. Templates: `docs/reference/proxy-pipeline-notes.md`.

**Keep debug logs verbose** — empty chunks and raw deltas included; suppress noise at registration/initialization, **never at the streaming-data level**. Under `--debug` both parsers emit greppable `[SSE:openai]` / `[SSE:anthropic]` lines. `format-translation.test.ts` replays `.sse` fixtures from `test-fixtures/sse-responses/`.

**`bun run test:strict` (#175) is how a review gets an opposable verdict from a noisy suite.** Comparison is by **reproduction, never by count**; the runner **refuses a verdict** (exit 3) when it cannot account for bun's own counters; the failing population is machine-dependent, in the gitignored `.test-strict-baseline.json`. First use: `--learn`; re-learn after any land removing a cause of load-time death. ⚠ The repo pins no bun; CI installs `bun-version: latest`. Mechanics: `docs/reference/test-strict.md`.

**Never mock HTTP with `Bun.serve` in a test file (#604).** Once any `node:http` server has lived in the `bun test` process — every `proxy-server-*.test.ts` route test is one — every `Bun.serve` created afterwards is unreachable. Use `packages/cli/src/test-support/stub-fetch.ts` (`installStubFetch` / `hangUntilAborted`): same wire semantics, no socket.

**PowerShell ops scripts have their own suite**: `bun run test:scripts` (pwsh 7) and `test:scripts:win51` — **the interpreter the scheduled tasks actually use**; run both, they do not agree, and 5.1 ships. ⚠ **A `.ps1`/`.psm1` edit is also checked by `encoding-bom.Tests.ps1`** (#519) — a BOM-less file must stay pure ASCII, and a targeted `-Path <file>` run never executes that guard. ⚠ **Dot-sourcing `claudish-drain.ps1` clobbers `$ClaudishHome`** — a sandboxed test must assert on the log path too. Runbook: `docs/reference/ops-scripts.md`.

**The loaded files have byte budgets, and a gate** — `packages/cli/src/test-support/harness-budget.test.ts` refuses `CLAUDE.md` above **32 768 B** (32 KiB) and the path-scoped `.claude/rules/proxy-internals.md` above 8 KiB, and requires that rule to keep its `paths:` frontmatter (without it the rule loads on every turn and the saving is void); the failure message names the `docs/reference/<theme>.md` file the detail belongs in.

## Learned Preferences

### Tools & Commands
<!-- learned: 2026-04-06 session: df311293 source: repeated_pattern -->
- Use Grep/grep tool for code investigation instead of mnemex — prefer built-in search tools during investigation phases

### Workflow
<!-- learned: 2026-04-06 session: df311293 source: explicit_rule -->
- Don't run claudish directly in main bash — use dedicated channel sessions or `/delegate`
