# Usage ledger (#1697) — one `usage-ledger/1` line per finished upstream attempt

Status: **implemented (grain A) · deployment to the hub is grain D (coordinator) · readers/aggregates are grain C**. Schema agreed on #116; the mandate is the user's of 06/12 — « une vraie démarche de datascience avec un pipeline et des agrégats bétons ».

## 1. Why

Every usage question (what did this lane pay, on which concrete, with which cache split) used to be answered by re-reading the capture corpus: one scan per question, one reader script per table (`scripts/lane-out-trend.py`, `scripts/native-consumption.py`, `scripts/billed-attrib.py`). The ledger gives those readers a pre-joined NDJSON stream instead: identity is retained at ingestion, routing is announced by the cascade loop, usage is read from the parser's terminal state — one line per finished attempt, appended as the attempt finishes.

Two properties make it reconcilable with the existing readers **by construction**:

- the usage rule is the readers' own coherent-triple rule (§4), applied to the frames the proxy *emits*, not to a re-parse of the SSE text;
- `cwd_tail`, `subagent`, `entrypoint`, `workload`, `session8` mirror `scripts/lib/cwd_lane.py`, `scripts/lib/subagent_flag.py` and the existing attribution fields step for step (§3), so a ledger table and a capture table agree without a mapping table.

## 2. The line

One JSON object per line, one file per UTC day (§7), 35 keys **always present** in a closed order (`LEDGER_KEYS`), `null` when unknown — never a guessed value, never a sentinel.

| Key | Class | Source |
|---|---|---|
| `v` | version | `1` |
| `ts` | time | write time (ISO 8601) |
| `ts_req` | time | ingestion time, retained with the identity (`logRequest`) |
| `instance` | provenance | the process's `/health` `instanceId` (`instance-id.ts`) |
| `req_n` | join | request number keyed to the request object at ingestion — see §6 |
| `attempt` | join | 0-based ordinal of the request's finished attempts; `null` on an orphan line |
| `final` | verdict | exactly one `true` per answered request — see §5 |
| `machine` | identity | `x-claudish-machine` header, sanitized (`[A-Za-z0-9._-]`, 64) |
| `workspace` | identity | `x-claudish-workspace` header, same sanitizer |
| `cwd_tail` | identity | last `Primary working directory:` in the system text — basename only, lowercased, mirrors `scripts/lib/cwd_lane.py`; POSIX root publishes `(root)`; `<`/`>` refused |
| `session8` | identity | first 8 hex chars of `session_id` in `metadata.user_id` |
| `device8` | identity | first 8 hex chars of `device_id` in the same text |
| `entrypoint` | identity | `cc_entrypoint=` token from the billing header (≤128) |
| `workload` | identity | `cc_workload=` token from the billing header (≤128) |
| `lane` | identity | `x-claudish-lane` header, harness-lane sanitizer; null when absent |
| `inbound_key` | identity | **name** of the inbound key that authenticated (`inboundKeyFor`) — never a value |
| `subagent` | identity | the `cc_is_subagent` predicate, mirrors `scripts/lib/subagent_flag.py`; `null` = no proof (never guessed) |
| `model_req` | routing | the client's requested model id (`body.model`) |
| `role` | routing | the role being served (a cascade walk publishes the walk's role) |
| `provider` | routing | the provider profile's name (`provider.name`; native lane: `Anthropic (native)`); `null` on the gemini and ollama lanes, whose parsers are handed no provider name |
| `model_served` | routing | the concrete that served: the bare model name the `resp-*` capture records (native: post-pin `payload.model`); `null` when the proxy built the answer itself |
| `parser` | routing | `openai` · `anthropic` · `responses` · `gemini` · `ollama` · `native` |
| `step` | routing | cascade rung as configured: `0` = nominal, `1..n` = the cascade's steps |
| `direction` | routing | the step's declared `_DIRECTION` (`degraded` · `improved` · `lateral`); `null` on the nominal and when the step declares none — the notice layer's "unset means degraded" default is NOT copied onto the line (no invented value) |
| `status` | outcome | §5 taxonomy |
| `http` | outcome | upstream HTTP status; on a proxy-built answer, the status the client received |
| `stop_reason` | outcome | the SSE stop reason as the parser saw it |
| `closed` | outcome | whether the upstream stream closed normally (lane-dependent; `null` when not applicable) |
| `in` | usage | input tokens of the winning usage block — §4 |
| `cache_read` | usage | `cache_read_input_tokens` / `cached_tokens` of the winning block |
| `cache_create` | usage | `cache_creation_input_tokens` of the winning block |
| `out` | usage | last `output_tokens` seen |
| `ttft_ms` | timing | header latency + time to first chunk; `null` when header latency is unknown (gemini, ollama, native JSON) |
| `elapsed_ms` | timing | capture creation → end point; `null` on an upstream-refusal line (`appendUpstreamError` does not thread the capture's creation time); on a transport-death line, the connection attempt's own elapsed time |
| `relay` | plane | `hub` · `autonomous` · `local` — §8 |

## 3. Identity, retained at ingestion

`logRequest` builds the identity **once**, at ingestion, and retains it in a bounded table keyed by `req_n` (`retainIdentity`, `MAX_STATES` 8192, oldest evicted). The end point joins it later — there is **no second body scan at response time**, which is what keeps the hot path free of extra parsing. Retention is skipped entirely when the ledger is not configured or kill-switched, so the second read of the system text costs nothing on a seat that does not write lines.

`cwd_tail` publishes the reader's **axis value**, character for character (règles de la réunion du 15/11 : basename only, never a path). A workspace may legitimately end in `)` — nothing beyond the Python readers' own normalization is applied.

## 4. The usage rule — the readers' coherent triple, on emitted frames

Each usage block is one **snapshot**: `.usage` on a terminal `message_delta`, `.message.usage` on `message_start`. The **last block whose `in + cache_read + cache_create` is greater than zero wins whole** — a counter absent from the winning block reads 0 (the Python reader's `i or 0`) — and `out` is the last `output_tokens` seen. A zero-only block stands in only when no other block exists. No block at all → the four usage keys are `null` (not 0).

This is `scan_usage`/`select_usage` of `scripts/lane-out-trend.py` (#414/#600/#603/#607) applied to what the proxy EMITS. The accumulator is fed at each parser's emit chokepoint with the frame object in hand; the SSE text is never re-parsed.

**Known limit — native lane.** On the Anthropic wire the terminal `message_delta` omits zero-valued cache counters, so a native line publishes `in` = the full input and `cache_read`/`cache_create` = 0. That is exactly what the canonical reader publishes for the same stream — the cache split is lost **upstream**, not by the ledger. Flagged on #116 for grain C.

**Known limit — the seed block.** The translated parsers seed `message_start` with `messageStartUsage(priorInputTokens)`: `{input_tokens: prior>0 ? prior : 100, output_tokens: 1, cache_read 0, cache_create 0}`. When the upstream reports no usage at all (a truncated or error end), the terminal delta carries zeros and the rule above keeps the seed — the line then publishes `in 100` (or the previous turn's input, #444) and `out 1`. Those are the values the client was served and the values the capture reader publishes for the same stream (reconciliation by construction), but they are **not a measurement**. On a line whose `priorInputTokens` was carried they are not distinguishable from a real block; flagged for grain C.

## 5. `final`, `attempt`, and the held lines

The attempt that ends is not always the attempt the client received (a failing cascade walk surfaces the nominal's own refusal). So a request's ended lines are **held** until the route answers (`answeredRequest`), then written with `final:true` on the attempt whose response the client received and `final:false` on the others.

- a **handed stream** writes its line `final:true` at its own end point (the client holds the stream; there is nothing to wait for);
- an answer the proxy built itself writes one `refused_local` line (`final:true`, `attempt` = the number of attempts already ended — the ledger's own ordinal, not a fabricated attempt);
- a client that left (`x-claudish-client-gone: 1`) writes `client_cancel`.

`attempt` counts end points within the request (0-based). Held lines per request are capped at 64 (`held-lines-overflow` counted as dropped) — far above any real cascade.

### 5.1 The `status` word

Five words, a closed vocabulary. The word is **read off the capture's own `done()` extras** (`deriveEndStatus`) — never a threshold of the writer's, and a rule fires on the first match:

| word | rule |
|---|---|
| `refused_local` | the proxy surfaces the refusal itself: `reason: "policy-refusal"` (the openai lane's in-stream policy refusal, #65), and — on its own line — a proxy-built answer (§5) |
| `client_cancel` | `closed === false` — the client left |
| `upstream_error` | a non-ok upstream response: the `appendUpstreamError` path, with its `http` |
| `broken` | the attempt did not end the way the provider meant it to: `stop_reason` `exception` or `error-graceful`, `reason` `error` or `unexpected` (the openai reader ended with neither `[DONE]` nor a `finish_reason`), path `interrupted` (the Responses connection died mid-stream) or `api-error` (an API error surfaced as a notice inside a 200). A `catch*` path is NOT a clause of its own: every one of them carries `stop_reason: "exception"` (measured — the mutation pass removed the separate clause and no pin moved) |
| `ok` | every other closed end |

One row per **real** close path is pinned as a table in `usage-ledger.test.ts` (21 rows, each naming the parser call site it copies); a rule removed from the derivation turns its own row red.

**Limits of the word.** `ok` covers two ends the capture repairs rather than observes: an anthropic end without `message_stop` (the parser appends a synthetic tail) and an unterminated gemini/ollama end (its `finalize("done")` covers it). And a policy refusal surfaced on the **anthropic-sse** or **Responses** lane carries no refusal word in its extras, so it is published `broken` (`stop_reason: "error-graceful"` on the anthropic lane) — distinguishing it would add a key to a `resp-*` capture header, which #1697 puts out of scope; named as a follow-up.

## 6. The join key

The ledger joins on the request number **keyed to the request object** at ingestion (`keyedRequestNumberFor` → the `reqNumberMap` WeakMap). It deliberately never uses `requestNumberFor`, whose global-counter fallback would hand an unkeyed caller the latest request's number and attribute its attempt to a stranger. An unkeyed caller (a mock context, a non-HTTP entry point) writes an **orphan line**: `req_n`, `attempt`, `final` and every identity field `null`. Never a borrowed number. Pinned twice (`usage-ledger.test.ts`, `usage-ledger-parsers.test.ts`).

## 7. Location, rotation, kill switch, health

| | |
|---|---|
| directory | `CLAUDISH_USAGE_LEDGER_DIR` if set, else `${CLAUDISH_CAPTURE_DIR}/usage-ledger/`, else **no-op** |
| file | `usage-YYYY-MM-DD.ndjson`, UTC day **of the write** |
| rotation | none — daily files; `compress-captures.ps1` packs/purges `req-*`/`resp-*` loose files only (checked 13/12: it enumerates top-level files with `Get-ChildItem -File`, `-match '^(req\|resp)-…'` at :567, and the purge at :918 iterates that same list), so the ledger directory is neither packed nor purged by it |
| kill switch | `CLAUDISH_USAGE_LEDGER=0` — re-read at each write; `""` (the compose default) and unset mean ON |
| `/health` | `usageLedger: { enabled, written, dropped, lastError }` — process-lifetime counters, never reset by rotation; `lastError` is `append: <message>` or `queue-overflow` / `held-lines-overflow` / `serialize: …` |

**Deployment consequence (measured in `docker-compose.yml`).** `CLAUDISH_CAPTURE_DIR` defaults to `/captures` in compose, so on the **HUB** the ledger is ON by default at deploy and writes `/captures/usage-ledger/` (bind-mounted, survives recreates) — from the moment the image carrying #1697 is deployed, with no extra env. A **sidecar** whose capture dir is empty (the compose default) stays silent unless `CLAUDISH_USAGE_LEDGER_DIR` is set; such a seat's AUTONOMOUS episodes therefore write no line. Both env names are in compose's `environment:` list and cross-checked by `compose-env-coverage.test.ts`. Env is fixed at create (#310): a change needs a recreate.

## 8. The `relay` plane

| value | meaning |
|---|---|
| `hub` | no relay configured in this process — the hub, **and a plain local proxy** (`claudish serve` on a workstation), which the process alone cannot distinguish |
| `autonomous` | the seat serves locally because the relay flipped |
| `local` | reserved for a NOMINAL seat — **unreachable**: a nominal seat writes nothing (§9) |

## 9. What writes NO line

- a **NOMINAL** relay seat (the hub captures; `createResponseCapture(..., enabled=false)` is a NOOP and the enqueue gate refuses as a second lock);
- any process where neither directory variable resolves, or where `CLAUDISH_USAGE_LEDGER=0`;
- a lane-budget refusal and a malformed-body `400` — both answer **before** ingestion, so there is no `req_n` to join;
- `/v1/messages/count_tokens` (forwarded natively, no parser);
- transport-internal retries: one end point per handler-level outcome, so N wire calls behind one outcome are one line;
- a non-quota `429` retried with backoff by the transport is several upstream calls for one end point — not pinned at route level (see §11).

## 10. Never-hang properties, and how they are pinned

The writer is a **single serialized async queue**: one drain loop, every append awaited before the next is issued, the leading same-file run batched into one `appendFile` (`MAX_QUEUE` 10000). Nothing is written synchronously on the hot path; every failure is counted (`dropped`/`lastError`) and swallowed. An unwritable directory never stops a stream and never throws into the pipeline.

Tests (all three files green together; 70 tests):

| file | what it pins |
|---|---|
| `packages/cli/src/fork/usage-ledger.test.ts` | pins 1, 4 (line shape), 5 (nominal writes nothing), 6 (kill switch), 7 (unwritable dir, sink rejection, full queue), 9 (200 concurrent `done()` → 200 valid lines, no interleaving), the usage rule, the key order, the join key, the derivations, the location rules; plus the **status table** (21 real close paths), the **two memory bounds** (the 65th held line, the 8193rd identity), and a **drain abandoned by a test reset** (the three epoch reads: loop, counter, `finally`) |
| `packages/cli/src/handlers/shared/stream-parsers/usage-ledger-parsers.test.ts` | pin 2 on every parser lane (`openai-sse`, `anthropic-sse` cached + zero-seed + no-usage-in-delta, `openai-responses-sse`, `gemini-sse`, `ollama-jsonl`, native passthrough), each line asserted against the **emitted wire**'s own coherent-triple oracle; the orphan/join-key rule |
| `packages/cli/src/proxy-server-usage-ledger-route.test.ts` | pins 3, 4, 7 (stream half), 8 through the real route + cascade loop; the identity join through the real `logRequest`; `/health.usageLedger`; the live kill switch |

Mutations, **measured** by a driver (`python -I …`, bun 1.3.13, HEAD `55dc7da8`) that proves every replacement applied — exact anchor and expected count, `APPLIED` with the file hash, restore from a byte copy, sha256 equal before/after, `FILES ok` + `GITSTATUS ok` at the end — and prints, per mutant, the **names** of the pins that died. 40 mutants, every guard this change transports; **40 KILLED** (final pass; the passes that got there — seven driver errors repaired, one survivor reclassified — are the record below the table):

| mutant | the guard removed | pin(s) that went red, by name |
|---|---|---|
| M1 | the single awaited drain → fire-and-forget per batch | "sink calls are serialized" (27 reds: the whole module file reels) |
| M2 | the relay gate (a nominal seat writes) | pin 5, both tests |
| M3 | the accumulator reads `input_tokens` alone | both usage-rule pins ("an absent counter reads 0, a PRESENT one is kept") |
| M5 | the kill switch no longer read per write | pin 6, both tests |
| M6 | no directory resolved: the writer goes on | pin 6, "no directory at all" |
| M7 | the queue bound removed | pin 7, "a full queue is counted" |
| M8 | a failing append swallowed | pin 7, three tests (`dropped`/`lastError`, no unhandled rejection) |
| M9 | an append failure escapes the queue | pin 7, pin 9 and the bounds (27 reds; 261 s — the escape wedges the process) |
| M10–M13 | each of the three epoch reads, and the reset's bump | "a drain abandoned by a test reset…" (one test each) |
| M14 | the held-lines bound | "the 65th end point…" |
| M15 | the identity-table eviction | "the OLDEST request is evicted…" |
| M16 | `final` on the LAST ended attempt | "the answering attempt is NOT always the last one" |
| M17 | lines written at their end point, never held | the `final` family (10 reds) |
| M18 | the `client_cancel` rule | the status table (21 close paths) |
| M19 | the `refused_local` rule | the status table |
| M34 | `stop_reason: "exception"` | the status table |
| M35 | `stop_reason: "error-graceful"` | the status table |
| M36 | `reason: "error"` | the status table |
| M37 | `reason: "unexpected"` | the status table |
| M38 | `path: "interrupted"` | the status table |
| M39 | `path: "api-error"` | the status table |
| M4 | the join borrows `requestNumberFor` | the two join-key pins |
| M20 | `done()` no longer reports the end point | 11 reds (pins 1, 2 and the join) |
| M21 | an upstream refusal writes no line | pin 4 and the `final` family (6) |
| M22 | a transport death writes no line | pin 4, `appendConnectionError` |
| M23 | the route never resolves the held lines | all 7 route pins |
| M24 | ingestion no longer retains the identity | pin 3 + 4 route pins |
| M25 | the cascade loop announces no attempt | pin 8 + 2 route pins |
| M26 | the produced response is never recorded | all 7 route pins |
| M27–M32 | each lane's tap (`openai-sse`, `anthropic-sse`, `gemini-sse`, `ollama-jsonl`, `responses`, native pump) | that lane's pin 2, its own |
| M33 | the parser takes the marker-fallback number | the join-key pin |
| M41 | a second `done()` writes a second end point | "`done()` a second time is not a second end point" |

**One guard deleted on its equivalence proof.** A 41st mutant removed `(path !== null && path.startsWith("catch"))` from `deriveEndStatus` and **no pin moved**: every `catch*` path in the code base (`anthropic-sse.ts:1419` `"catch"`, `:1422` `"catch-already-closed"`) carries `stop_reason: "exception"` in the same literal, so the stop branch matched first. A redundant guard cannot be measured; the clause was **removed from production** (the review protocol's rule: an equivalent is classified as such on the record — and a clause no pin can move is not evidence). With it gone, M34 goes red, so the stop rule itself is measured.

Test hygiene: the relay mailbox (`relay-mode-snapshot.ts`) is process-wide; `relay.test.ts` used to leave `{mode:"nominal"}` behind, which silently suppressed every ledger line in the next file of a shared `bun test` process (measured: `relay.test.ts` + `usage-ledger-parsers.test.ts` ⇒ 6 fails, 0 lines). Fixed at the source (its `afterEach` now clears the mailbox) **and** the ledger test files neutralise it themselves — they do not depend on run order.

## 11. Limits — what is NOT established

- The seed block is not a measurement when the upstream reported no usage (§4); `in 100` / `out 1` can stand on a line.
- `elapsed_ms` is `null` on upstream-refusal lines; a transport-death line carries the connection attempt's elapsed time (§2).
- `provider` is `null` on the gemini and ollama lanes.
- The `status` word's limits (§5.1): two repaired ends publish `ok`, and a refusal surfaced on the anthropic/Responses lanes publishes `broken`.
- `ttft_ms` is `null` on gemini, ollama and the native JSON path (no header latency).
- `direction` publishes what the config declares; it does not re-derive the notice layer's "unset means degraded".
- The native cache split is lost to the wire itself (§4).
- A non-quota `429` is retried by the transport with backoff (several upstream calls, one end point); the ledger sees the outcome, not the retries.
- `model_served` is `null` on answers the proxy built (refusals, synthetic turns).
- The ledger covers `/v1/messages` and `/v1/chat/completions`; not `/v1/messages/count_tokens`.
- No volume or size figure is claimed here for the hub's real traffic before deployment.

## 12. Ownership of the next grains

- **grain D — deployment to the hub**: the coordinator's gesture (image + recreate). From that moment the hub writes `/captures/usage-ledger/`.
- **grain C — readers and aggregates**: read the NDJSON; reconcile with capture tables through the shared predicates; the native cache-split caveat is on #116.
