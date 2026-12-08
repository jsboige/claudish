# v14 — main's `proxy-server-step-skip-route.test.ts` played on the branch (pin audit)

**Measured 2026-12-05, lane `myia-po-2023:claudish`, for #641 R1.** This file records what
happens when main's step-skip-route pin file is executed against v14. It is an audit, not a
port: nothing in `packages/` is changed by it. The rows it informs live in
[`v14-landing-plan.md`](v14-landing-plan.md) and [`v14-landing-dep-431.md`](v14-landing-dep-431.md)
— the owner of those rows decides what lands and in which order.

**Re-read on 2026-12-08 (#641 R3c)** for the rows that grain touches: §9. Everything between
this line and §9 reads as measured on 12/05.

## 1. Method

- **Played, not read.** Main's file (2 034 lines, 55 tests, 8 describes) was copied into a
  worktree of v14 and run as is. The two imports with no substrate on v14
  (`resetTokenizerMemoForTests`, `setPatientBackoffTimingsForTests`) were replaced by local
  no-op stubs **so the rest of the file could load**. That is an experiment, never a commit:
  a stub makes a pin compile, it does not give v14 the behaviour.
- **Base.** `410f80f6` = v14 `656e01db` + #1456 (the event-loop lag probe, in review). The four
  H pins therefore ran with the probe present.
- **Instrument.** `bun 1.3.13` on Windows, `bun --no-env-file test --isolate <file>`, a
  throwaway `USERPROFILE`/`HOME` and `CLAUDISH_CAPTURE_DIR`. Positive control: sha256 of the
  real `~/.claudish/config.json` identical before and after every run.
- **Verdict.** By junit name, cross-checked with bun's last summary lines. One full run
  (18 pass / 37 fail, 96.7 s), then six `-t` filtered passes, one bun process each.
- **Why the filtered passes.** The full run's first budget pin (B1) left port 20115 held, so
  the 18 pins after it failed with `Failed to start server. Is port 20115 in use?` — victims,
  not verdicts. They were replayed alone; the counts below use the replay.

## 2. Verdict — 55 pins

| Group | Count | Pins |
| --- | --- | --- |
| **A. Pass, and the behaviour they pin is on v14** | **25** | #565 admission census: K20, K20b, K20c, K22, K23, K24, K25 (hub 22/10), K26, K26b, K26 (#575) · #654 endpoint token budget: B2–B7 · 1302 walk family: K1302b, K1302c, K1302f, K1302g, K1302i · event-loop lag probe: H1–H4 (**only with #1456**) |
| **B. Pass, but for the wrong reason** | **4** | K3b, K16, K17, A2 — see §4 |
| **C. Fail** | **26** | by cause, §3 |

## 3. The 26 failures, by cause

| # | Cause | Pins | What v14 does (measured) |
| --- | --- | --- | --- |
| 1 | **Marker wording only** | K1, K2, K25 (#575) | The skip happens — successor serves, dwell yields, step stays unmarked — but v14 prints `[Failover] STEP-SKIP sonnet[0] — context (status=400); step stays healthy, trying next step` (and `— media (images=5 cap=4 param=image)` for the image cap), where the pin looks for `[Failover] SKIP sonnet[0] reason=…`. K25 stops at its first assertion; the rest was not reached. |
| 2 | **Derived-window short-circuit absent** (recorded v14 decision, #651 consumer) | K3, K3c, K30 | The request goes upstream once more where main refuses locally (`calls.s0` 2 vs 1; the `x-claudish-step-skip` header is empty). `proxy-server-context-admission-route.test.ts:407-410` says so: "v14 has NO such short-circuit yet". |
| 3 | **Upstream overflow answered as the raw 400** | K4, K5, K13 | `expect(r1.status).toBe(200)` → `Received: 400`. Main answers the #79 recoverable turn. v14 `proxy-server.ts:1407-1414`: "the #565 recovery-turn constructors landed … but nothing emits them as a step answer here yet". |
| 4 | **Output-token clamps absent** | K7, K15 | `max_tokens` 32000 on the wire where the endpoint declares `maxOutputTokens: 8192`; 16384 where the declared window leaves less. v14's `composed-handler.ts` has 0 occurrences of `outputCap` / `capSource` / `contextLimit`. Same signature as main's mutants m3 and m10. |
| 5 | **Kill-switch consequence** | K11 | With `CLAUDISH_FAILOVER_STEP_SKIP=0` an oversized request takes the generic non-quota path: `STEP-ADVANCE sonnet — HTTP 400 (non-quota) from step 0; trying next step`, then `step sonnet[0] (s0-ep@fake-s0) failed (non-quota) — count=1 ttl=10min`. A healthy step is benched 10 minutes by one oversized request. |
| 6 | **No per-endpoint concurrency limiter** | K8, K9, K12 | With `maxConcurrency: 1` on the endpoint, the second request reaches the upstream at once (`[ttft] … reqN=2 … total=3ms`) instead of queueing. See §5 — this one is not only about tests. |
| 7 | **`/health` arrival marker absent** (v27) | A1, A3 | 0 lines where main writes one per arrival. |
| 8 | **#654 budget, second half** | B1 | First half holds: `[Failover] SKIP sonnet[0] reason=busy … (endpoint token budget #654) — advancing to next step, no failure mark`, the successor serves. Then, with the budget removed, a fresh session receives an **empty body** (`Received: ""`) while the log reads `ARM-GRACE sonnet (*) — qualifying refusal 1/2 … not arming yet`. **Cause not established** — worth a look: an empty answer is a silent failure for an agent. |
| 9 | **1302 skip and conversion** | K1302a, K1302e, K1302d, K1302h | Not root-caused one by one. Consistent with v14's own records: no handler-side emitter for the concurrency refusal (`proxy-server.ts:1407-1414`), and "this base has no #1112 patient backoff and no 529 conversion" (`composed-handler-error.test.ts:676-680`). |
| 10 | **#674 exact count, transport half** | K31a–K31d | `countPromptTokens` has no transport on v14 (`exact-count.ts:29-30`: "inert without a transport that exposes a tokenizer"; `context-overflow.ts:120-121`: "main's #674 exact-counting case (not ported here)"). |

## 4. Four green pins that measure nothing on v14

These pass because the code they constrain is **absent**, so the assertion is trivially true.
Porting them as they stand would put four green pins on the branch that cannot go red.

| Pin | Why it is vacuous on v14 | Established by |
| --- | --- | --- |
| K3b | "goes upstream — never refused on the estimate alone": nothing short-circuits, so everything goes upstream (its twin K3c fails) | source absence + K3c's failure |
| K16 | "the ask ships verbatim (no clamp)": no clamp exists | 0 occurrences of `outputCap` in v14's `composed-handler.ts` |
| K17 | "`max_tokens` 16 384 verbatim": same | same |
| A2 | "the kill switch silences the line": no line is ever emitted (A1 and A3 fail) | A1/A3 failures |

Not established: no mutant was run against these four. The vacuity is read from the source,
which is enough to keep them out of a port and not enough to call them harmless.

## 5. The finding that is not about tests: `customEndpoints.*.maxConcurrency`

**On v14, `maxConcurrency` on a custom endpoint is silently ignored.**

| Evidence | Where |
| --- | --- |
| The key is not in the schema | v14 `packages/cli/src/config-schema.ts:142-201` — `CustomEndpointSimpleSchema` is a plain `z.object` (unknown keys are stripped, not refused, so no warning is printed) and declares neither `maxConcurrency` nor `maxOutputTokens` |
| The transports are built without it | v14 `providers/custom-endpoints-loader.ts:499, 519, 571, 591` — `new OpenAIProviderTransport(remoteProvider, finalModel, apiKey)`, three arguments (main passes a fourth) |
| The transport has no limiter | v14 `providers/transport/openai.ts` — 0 occurrences of `maxConcurrency` or `ConcurrencyLimiter` |
| The limiter class is dead code | `handlers/shared/concurrency-limiter.ts:36` is on v14; `new ConcurrencyLimiter(` appears in no production source of the branch (its own test only) |
| `providerConcurrency` is main-only | 0 occurrences on v14; main `providers/provider-profiles.ts:166` |
| v14's own reference documents the key | v14 `docs/settings-reference.md:619` |
| v14's own fleet record carries live values | v14 `docs/deployment/fleet-state.md:43` — "vllm-myia maxConcurrency=10 · frognano maxConcurrency=16"; `docs/reference/haiku-swift-debrayage.md:15` names it the "busy guard" |
| Measured by execution | K8, K9, K12 (§3 row 6) |
| This seat, read from the live config | `~/.claudish/config.json` `/customEndpoints/vllm-myia/maxConcurrency = 8` (`config-view.py`, leaf only); container `claudish-proxy` binds that directory read-only at `/root/.claudish` |

**Why it matters at landing.** Main's schema comment states the purpose: "Only meaningful for
capacity-limited backends (e.g. a single GPU vLLM server) where parallel large prefills cause
engine wedging". A v14 process reading a config that carries the key loses that guard with no
signal — the entry validates, the routing table keeps it, the cap is gone.

**A stale line to correct.** `v14-landing-dep-431.md` row 19 says "`concurrency-limiter.ts`
is main-only". The file is on v14 (`replatform-v14-layer-manifest.md:137`, commit `b1424ba2`);
what is main-only is its **construction**.

**What is not claimed.** That the drop is unintended (no v14 source comment records it either
way); that any v14 process has run against such a config (none has, to this lane's knowledge);
the po-2025 values, which are read from the fleet record and not from the machine.

## 6. What this audit does not establish

- One bun (`1.3.13`), one OS (Windows). CI installs `bun-version: latest`.
- 18 pins were measured in filtered single passes, not in the full-file run.
- Cause of B1's empty body (§3 row 8) and of each 1302 pin (§3 row 9).
- The four vacuous pins (§4) were not probed with mutants.
- `maxConcurrency` was searched under `packages/cli/src` only.

## 7. For the owner of the landing rows (nothing applied here)

1. **Before a v14 process reads a config that carries `customEndpoints.*.maxConcurrency`:**
   either port the key **together with** the limiter's construction and the #431 busy-skip (a
   limiter without the bounded wait is the unbounded FIFO the never-hang rules forbid; a
   busy-skip without a limiter is inert), or write the drop into the landing body and remove
   the key from the configs knowingly. Refusing an unknown key at parse time instead of
   stripping it would turn this class of drift into a loud line — a design choice, not a
   finding.
2. **The step-skip-route row:** 25 pins port as they stand (H1–H4 once #1456 lands), 3 are
   rewritable on v14's marker wording, 4 must not port while their behaviour is absent (§4),
   24 land with their behaviour.
3. **Two client-visible shapes to weigh at landing:** an upstream overflow reaching the client
   as a raw 400 (§3 row 3), and a healthy step benched 10 minutes by one oversized request
   under `CLAUDISH_FAILOVER_STEP_SKIP=0` (§3 row 5).

## 8. A correction to two earlier statements on #641

This lane recommended twice on #641 (04:44:34Z and 05:19:22Z) to "export the three missing
seams" so the file could load. That was wrong in kind: a test seam is the handle of a
production behaviour, and of the three, only the lag probe had a behaviour to re-attach
(#1456). The other two have no substrate on v14 — v14's source says so itself
(`composed-handler.ts:4373-4376`, `composed-handler-error.test.ts:676-680`,
`exact-count.ts:29-30`). Exporting them would have produced names that resolve and pins that
fail, or worse, pass for the wrong reason (§4).

## 9. Re-read on 2026-12-08 — the rows #641 R3c touches

Same instrument as §1 (main's file transplanted into a v14 worktree, each pin alone in its own
`-t` process, the pattern checked to select exactly one test), on `bc1023ba` + #641 R3c. Only
the rows this grain touches were replayed; rows 2–5, 7, 8 and 10 were not, and still read as
measured on 12/05.

| Row | Pins | 08/12 |
| --- | --- | --- |
| 1 — marker wording | K1, K2, K25 (#575) | **K2 and K25 green**: the #431 site speaks main's `[Failover] SKIP … reason=…` label again. **K1 stays red, for another reason** — its line reads `reason=context status=400` where the pin wants `est=`: the row-2 cause (no derived-window census on this base), not the label. |
| 6 — no per-endpoint limiter | K8, K9, K12 | **green** — the limiter and the #431 busy-skip landed with #1470 and #1510 |
| 9 — 1302 skip and conversion | K1302a, K1302e, K1302d, K1302h | **K1302a and K1302e green** (they had stopped on the label). **K1302d red** (`529` expected, `429` received — no 529 conversion on this base, a recorded decision: port map row 7b) and **K1302h red** (`200` expected, `429` received — no patient backoff on this base; the transplant also stubs main's timing seam). Both are #1111. |
| §5 — "`providerConcurrency` is main-only" | — | **No longer**: #641 R3c ports the key for `glm` and `glm-coding` at both sites that build their transport (`providers/provider-concurrency.ts`). The other half of §5, `customEndpoints.*.maxConcurrency`, landed with #1470 / #1510. |

Lane: myia-po-2023:claudish
