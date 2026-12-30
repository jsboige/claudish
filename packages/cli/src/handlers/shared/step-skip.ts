/**
 * Step-skip signal — #431: how a cascade step says "I cannot take THIS request".
 *
 * The signal is a response header, `x-claudish-step-skip`, read by exactly one
 * consumer (`handleWithCascade`) and acted on only for a NON-LAST cascade step
 * that has a successor: advance (skip), no failure mark, no wall, no arm, no
 * dwell pin on the skipped step. Everywhere else — nominal, last step,
 * non-cascade path — the response surfaces unchanged, header and all (same
 * doctrine as `x-claudish-failover-notice`, #229: a namespaced diagnostic
 * header is harmless to a client that ignores it, and greppable for one that
 * looks).
 *
 * Why a skip is not a failure: the step is HEALTHY and will take the next
 * request. Marking it would bench it for `[10m…24h]` on evidence that says
 * nothing about its health — a conversation that outgrew a 128k engine exiles
 * that engine for everyone else, and the very next turn of the same session
 * (after compaction) would still be paying the deeper step.
 *
 * ── What this module carries on this base (#641 R1 sync) ──────────────────────
 *
 * `main` EMITS the header from three handler sites (`context` overflow recovery
 * turn, `busy` bounded concurrency, `media` per-prompt image cap #575). This
 * base carries the handler-side `media` emitter (#575, `media-cap.ts`, row 7a)
 * and the `busy` concurrency-refusal emitter (#679/#684, row 7b): z.ai's GLM
 * Coding plan answers request-concurrency overuse with HTTP 429 + `error.code
 * 1302` — a busy slot the plan frees on its own, not a step failure. The
 * classifier below is byte-faithful to main's; its readers on this tree are
 * the handler emitter and the two transport 429 ladders, all on text they have
 * ALREADY read. `isConcurrencyRefusalWalk` (#781) is read by the proxy-server
 * walk, next to `isOverloadWalkClass`.
 *
 * v14's producers today: the loop itself (`handleWithCascade` classifies a
 * step's own error body with `isContextOverflowError` (`request-shape.ts`) and
 * writes a `context` skip directly — it would be its own reader otherwise),
 * the loop-construction sites (`unroutable` #769, `busy` #654), and the
 * handler-side emitters — `media` (#575, row 7a), `busy` (#684) and `content`
 * (#1828, see below) — which reach the loop through the header path below, the
 * seam this wire contract was pinned for.
 *
 * `content` (#1828) is the labeled turn a provider's content-moderation
 * refusal answers (measured: HTTP 400, `DataInspectionFailed`, an SSE error
 * frame), with a `code=` detail. It rides HTTP 200 like main's `context` turn,
 * for the same reason: nothing served, so the success bookkeeping must not
 * run. A `content` skip is the exception on the dwell pin: the refusal is
 * about the REQUEST's text, not the step and not the session, so the session's
 * pin is left exactly as it was, and its labeled turn never runs the success
 * bookkeeping on ANY rung.
 *
 * Arrived with main's body; wired on this base today: the request-scoped busy
 * budget (marked by the loop at `markCascadeStepAttempt`, proxy-server.ts, and
 * read by the handler at `enqueueRequest`, #1470); the eligibility sets
 * (`markStepSkipEligible`, `markCascadeWalkEligible`), whose reader is
 * composed-handler's 1302 patience — the v15 port of #1478, #1481, #1486,
 * #1549 and #1648 (#641); and, since the port of #1652 and #1817, the role
 * NOMINAL's own bounded slot wait — `readNominalQueueWaitMs` (#1651) with its
 * request-scoped mark (`markNominalQueueAttempt` / `nominalQueueWaitMs`), the
 * overflow bound `readNominalOverflowMs` (#1808 b) and the token
 * `isNominalQueueExpiry` reads (`busy; …; nominal=1`). Still without a caller
 * here: the Response-shaped `isConcurrencyRefusalResponse` — this tree's
 * transport 429 ladders call `classifyConcurrencyRefusal` on text already
 * read.
 */

import { readBodyWithDeadline } from "../../providers/transport/quota-wall.js";

export const STEP_SKIP_HEADER = "x-claudish-step-skip";

export type StepSkipReason = "context" | "busy" | "media" | "unroutable" | "content";

/** Every reason the loop will act on. A producer adding one must extend this
 *  AND `readStepSkip` together — a header the reader drops is a silent no-op.
 *  `unroutable` (#769) is produced on the loop's OWN refusal only — no upstream
 *  ever carries it, so no response-shape skip fires on it. Produced on v14
 *  today: `context` (loop, #815), `unroutable` (loop construction, #769),
 *  `busy` (budget gate, #654), `media` (handler emitter, #575). `content`
 *  (#1828) is produced by ComposedHandler's content-refusal turn, and only
 *  while `CLAUDISH_FAILOVER_CONTENT_SKIP` is not "0": that switch decides
 *  whether the header exists at all, so `stepSkipDisabled` (#431) does not
 *  gate it. */
const STEP_SKIP_REASONS: readonly StepSkipReason[] = [
  "context",
  "busy",
  "media",
  "unroutable",
  "content",
];

export interface StepSkipInfo {
  reason: StepSkipReason;
  /** Free-form `key=value` tokens for the marker, e.g. `status=400`. */
  detail?: string;
}

export function encodeStepSkipHeader(reason: StepSkipReason, detail?: string): string {
  return detail ? `${reason}; ${detail}` : reason;
}

/**
 * Parse-tolerant reader. Unknown reasons read as null (the loop never acts on
 * a value it does not understand — a future producer adding a reason must
 * extend the reason union AND the loop's handling together).
 */
export function readStepSkip(response: Response): StepSkipInfo | null {
  let raw: string | null = null;
  try {
    raw = response.headers.get(STEP_SKIP_HEADER);
  } catch {
    return null; // exotic Response — never act on what cannot be read
  }
  if (!raw) return null;
  const semi = raw.indexOf(";");
  const reason = (semi === -1 ? raw : raw.slice(0, semi)).trim();
  // Membership in ONE list: a reason added to the union but not here reads as
  // null and the loop silently ignores its header — the failure mode this
  // constant exists to make impossible to write twice, in two spellings.
  if (!STEP_SKIP_REASONS.includes(reason as StepSkipReason)) return null;
  const detail = semi === -1 ? undefined : raw.slice(semi + 1).trim() || undefined;
  return { reason: reason as StepSkipReason, detail };
}

// ── Concurrency refusal, `busy` (#679/#684, port-map row 7b) ──────────────────

/** z.ai's GLM Coding plan refuses REQUEST-concurrency overuse with HTTP 429 and
 *  `error.code 1302` — two measured wordings, one stable code. The code is the
 *  contract; the status gate keeps every other 429 on its ordinary route. The
 *  USAGE wall is `1308` (isQuotaExhaustion's) and must NEVER match here: that
 *  one is a real quota signal, not a slot that frees itself. */
export const CONCURRENCY_REFUSAL_SKIP_DETAIL = "code=1302";

/** Byte-faithful to main's #684 classifier. `bodyText` is text the caller has
 *  ALREADY read (the transport 429 ladders clone-read the body; the handler
 *  reads `errorText`). The Response-shaped wrapper below
 *  (`isConcurrencyRefusalResponse`) is main's unread-Response form; it has no
 *  caller on this tree (see the module header). */
export function classifyConcurrencyRefusal(status: number, bodyText: string): boolean {
  if (status !== 429) return false;
  try {
    const code = JSON.parse(bodyText)?.error?.code;
    return code === "1302" || code === 1302;
  } catch {
    return false;
  }
}

// ── #781 — a NOMINAL 1302 joins the #299-B one-shot walk ──────────────────────

/**
 * `CLAUDISH_FAILOVER_1302_WALK=0` restores the pre-#781 behavior: a 1302 on
 * the nominal surfaces as the bare 429 again. Read per request, same "only an
 * explicit 0 disarms" convention as every house kill switch. Independent of
 * `CLAUDISH_FAILOVER_OVERLOAD_WALK`, which still gates the whole walk.
 */
export function concurrencyWalkDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_1302_WALK || "").trim() === "0";
}

/**
 * #781 (user answer to Q68, 01/11: status quo only while the client's own
 * retries outlast the burst, otherwise option b — walk). Measured 17/11: the
 * bursts outlast them, and clients stop their turn on the bare 429.
 * #1477 (user arbitration 05/12, option b there) supersedes the LAST-RUNG
 * part: when the only servable rung is the last one, the nominal waits
 * (patience, then the annotated refusal) and the walk site withholds that
 * rung. Q68 still governs a walk onto a non-last rung.
 *
 * Read from the #679 annotation, never from the body: by the time the cascade
 * loop sees the nominal's response, ComposedHandler has re-enveloped the body
 * into the Anthropic error shape, which no longer carries `error.code`. The
 * header is the one place the code survives. Status 429 only: the
 * concurrency-WORDED variant is already a 529 and already walk-class.
 */
export function isConcurrencyRefusalWalk(
  response: Response,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (concurrencyWalkDisabled(env)) return false;
  if (response.status !== 429) return false;
  const skip = readStepSkip(response);
  if (skip?.reason !== "busy" || !skip.detail) return false;
  return skip.detail
    .split(";")
    .map((t) => t.trim())
    .includes(CONCURRENCY_REFUSAL_SKIP_DETAIL);
}

/** How long the 1302 check may spend reading a 429 body (see the call site). */
const CONCURRENCY_BODY_READ_MS = 300;

/**
 * Response-shaped wrapper for the transports' 429 ladders: a 1302 must give
 * up on the ladder IMMEDIATELY, exactly like `isQuotaWall` — but for the
 * opposite reason. A wall stays a wall however long you sleep; a concurrency
 * slot frees in seconds, and the ladder's `2s..30s` sleeps burn the client's
 * deadline against a SHARED plan that is simply busy right now (measured:
 * attempt 3 dies to the 30 s fetch abort and surfaces as a synthesized
 * connection 400, at which point the refusal's own body — the thing the
 * cascade needs to skip on — no longer exists). Clone-and-read, like
 * isQuotaWall: the caller still returns this Response, its body must stay
 * unconsumed.
 */
export async function isConcurrencyRefusalResponse(response: Response): Promise<boolean> {
  try {
    // Bounded read, same discipline as isQuotaWall: nothing else bounds this on
    // the OpenAI transport path (no AbortSignal there), and a body that simply
    // never arrives must degrade to the ladder — measured: an unbounded
    // clone().text() hung the transport suite's "body that never ARRIVES" pin.
    // Shorter than the wall check's 2s because that check has already spent its
    // budget on the same response; a 1302 body is a tiny JSON that rides the
    // headers, so 300ms is ample and the worst case stays under any client deadline.
    const body = await readBodyWithDeadline(response.clone(), CONCURRENCY_BODY_READ_MS);
    if (body === null) return false; // body did not arrive — retry as before, never guess
    return classifyConcurrencyRefusal(response.status, body);
  } catch {
    return false; // unreadable body — never guess, let the ladder retry as before
  }
}

// ── Kill switch + busy-wait knob (both re-read per request) ────────────────────

/** `CLAUDISH_FAILOVER_STEP_SKIP=0` restores today's behavior for the whole
 * feature: no skip-advance, no bounded busy wait (the loop stops marking step
 * attempts, so the limiter keeps its unbounded FIFO). Only an explicit "0"
 * disarms — the same convention as every house kill switch. */
export function stepSkipDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_STEP_SKIP || "").trim() === "0";
}

export const STEP_BUSY_WAIT_DEFAULT_MS = 2_000;

/**
 * `CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS` — how long a CASCADE STEP attempt
 * waits for a concurrency slot before skipping forward (#431 AC3: "a few
 * seconds at most"). `0` disables the bound (unbounded FIFO, today's
 * behavior). Applies only to attempts the loop marked as cascade steps; the
 * nominal path never reads it.
 */
export function readStepBusyWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  // CR minor: STRICT integer parse. `Number.parseInt("2s")` is 2 — two
  // MILLISECONDS, not two seconds — so a unit-suffixed value silently armed a
  // bound tighter than any real queue wait, and every marked attempt skipped.
  // Reject anything that is not all digits, then clamp: an operator typing
  // 300000 (minutes-as-milliseconds) should not get a five-minute client stall.
  const raw = (env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS || "").trim();
  if (!/^\d+$/.test(raw)) return STEP_BUSY_WAIT_DEFAULT_MS;
  return Math.min(Number.parseInt(raw, 10), 60_000);
}

// ── Per-attempt busy budget, request-scoped ────────────────────────────────────

/**
 * The busy bound is REQUEST-scoped, not transport-scoped: the same cached
 * handler serves nominal and step attempts, and AC3 pins "the nominal path
 * keeps its current behavior" — an unbounded FIFO wait. So the cascade loop
 * marks the Hono Context of a step attempt with the budget it wants, and
 * ComposedHandler reads it at its `enqueueRequest` call. A WeakMap keyed by
 * the context object: no leak across requests, no Hono Env typing, and an
 * unmarked context (nominal, walk, non-cascade, tests) reads undefined —
 * which the transports treat as "no bound".
 */
const busyBudgets = new WeakMap<object, number>();

export function markCascadeStepAttempt(c: object, busyWaitMs: number): void {
  if (busyWaitMs > 0) busyBudgets.set(c, busyWaitMs);
  else busyBudgets.delete(c); // 0 = off — make the absence explicit
}

export function cascadeStepBusyWaitMs(c: object): number | undefined {
  return busyBudgets.get(c);
}

// ── #1651 — a bounded slot wait for the role NOMINAL ──────────────────────────

/**
 * `CLAUDISH_NOMINAL_QUEUE_WAIT_MS` — how long a role NOMINAL attempt may wait
 * for a concurrency slot (the limiter's FIFO) before the handler answers the
 * busy 529, marked as a relayed upstream status so a sidecar passes it through
 * (#1213) and the client's own retry ladder takes over. Read per request.
 *
 * Returns 0 — "no bound", the unbounded FIFO exactly as before #1651 — for
 * unset, empty (compose injects the name as `""`), anything that is not all
 * digits, and `0`. STRICT integer parse, the `readStepBusyWaitMs` lesson:
 * `Number.parseInt("330s")` is 330 MILLISECONDS. No clamp on purpose — the
 * useful value sits between the walk budget (300 s default) and the relay's
 * header deadline (360 s), far above the #431 step clamp; documented, not
 * enforced (`docs/reference/budget-failover.md` §"Port to replatform/v15 — a
 * role nominal's bounded slot wait and its overflow").
 *
 * Cascade steps never read it: their bound is #431's, set by the loop.
 */
export function readNominalQueueWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS || "").trim();
  if (!/^\d+$/.test(raw)) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Request-scoped, like the #431 budget and for the same reason: the cached
 * handler serves nominal and step attempts alike, so only the CALLER knows an
 * attempt is the role nominal. The cascade loop sets the mark immediately
 * before the nominal `handler.handle(c, body)` and clears it in a `finally` —
 * the #299-B walk reuses the SAME context for its step, and a mark left behind
 * would bound the step with the nominal's value. Kept apart from `busyBudgets`
 * so the handler can tell which bound expired (the nominal's 529 carries the
 * relayed-upstream marker; a step's never does — the loop acts on it).
 */
const nominalQueueBudgets = new WeakMap<object, number>();

export function markNominalQueueAttempt(c: object, waitMs: number): void {
  if (waitMs > 0) nominalQueueBudgets.set(c, waitMs);
  else nominalQueueBudgets.delete(c); // 0 = off — make the absence explicit
}

export function nominalQueueWaitMs(c: object): number | undefined {
  return nominalQueueBudgets.get(c);
}

// ── #1808 (b) — a bounded nominal slot wait that overflows into the cascade ──

/**
 * `CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS` — how long a role NOMINAL attempt
 * may wait for a concurrency slot before the request OVERFLOWS into the role's
 * cascade: the #431 busy wire, answered by the nominal this time (#1651's
 * mark carries the bound), and the #299-B one-shot walk serves the turn from
 * the first servable NON-LAST step — never the PAYG last rung — with no
 * failure state. Read per request.
 *
 * Returns 0 — OFF, the behavior exactly as before #1808 — for unset, empty
 * (compose injects the name as `""`), anything that is not all digits, and
 * `0`. STRICT integer parse, the `readStepBusyWaitMs` lesson:
 * `Number.parseInt("30s")` is 30 MILLISECONDS. No clamp on purpose.
 *
 * Unlike #1651's bound this one belongs BELOW the walk budget
 * (`CLAUDISH_FAILOVER_WALK_BUDGET_MS`, 300 s by default): the budget is
 * measured from the request's entry into the cascade and gates the very walk
 * the overflow rides, so a bound above it overflows into a 529, not a step.
 *
 * Setting it changes WHO serves the role — a decision for the operator (and,
 * on this fleet, the user: #1808), never this reader's.
 */
export function readNominalOverflowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS || "").trim();
  if (!/^\d+$/.test(raw)) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The detail token ONLY the role NOMINAL's own queue expiry carries: the #1651
 * handler branch appends it to the header `buildBusySkipResponse` writes — the
 * one place that knows the bound which expired was the nominal's mark — so
 * the wire reads `busy; wait=<n>ms label=<label>; nominal=1`.
 */
export const NOMINAL_QUEUE_SKIP_DETAIL = "nominal=1";

/**
 * Is THIS response the role nominal's own queue expiry — the bounded 529 the
 * handler answered when a nominal-marked slot wait ran out (#1651's wire)? It
 * is what tells "OUR queue timed out" apart from "the upstream overloaded",
 * and the token is the only thing that can: a 529 with reason `busy` is also
 * what a concurrency refusal takes once its patience ran (#679, #1111 —
 * `code=1302`) and what the #654 endpoint-budget synth is, and the
 * relayed-upstream marker (#1213) rides the nominal's own 529 AND every
 * provider 5xx passed through. Status, reason and marker are each shared;
 * only this token is not. Read from the header, never from the body (the
 * handler has already re-enveloped it).
 */
export function isNominalQueueExpiry(response: Response): boolean {
  if (response.status !== 529) return false;
  const skip = readStepSkip(response);
  if (skip?.reason !== "busy" || !skip.detail) return false;
  return skip.detail
    .split(";")
    .map((t) => t.trim())
    .includes(NOMINAL_QUEUE_SKIP_DETAIL);
}

// ── Step-eligibility marker, request-scoped (#679) ────────────────────────────

/**
 * "This attempt is a NON-LAST cascade step under live skip machinery" — set by
 * the loop at the same site as the busy budget, but as its own predicate: the
 * budget is cleared by `CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS=0` (an operator
 * tuning the LIMITER wait), and that must not silently restore the ~5-minute
 * patient backoff for a concurrency-refused step (#679 — the step's whole job
 * is to yield in seconds so the successor serves).
 *
 * Distinct from the budget on purpose: `cascadeStepBusyWaitMs` answers "how
 * long may the limiter hold this attempt", this answers "may the skip wires
 * treat this attempt as a step". Nominal, last-step, keyless and non-cascade
 * attempts are never eligible — their overload patience is the designed
 * behavior and stays exactly as it is.
 */
const stepSkipEligibleContexts = new WeakSet<object>();

export function markStepSkipEligible(c: object, on: boolean): void {
  if (on) stepSkipEligibleContexts.add(c);
  else stepSkipEligibleContexts.delete(c);
}

export function isStepSkipEligible(c: object): boolean {
  return stepSkipEligibleContexts.has(c);
}

// ── #1111 × #1109 — the patience gate yields to the #781 walk ─────────────────

/**
 * Structural eligibility marks a nominal attempt with a cascade, excluding
 * native and keyless lanes. The lazy probe selects patience when the only
 * servable target is the last rung, or none is servable (#1477).
 *
 * The mark is STRUCTURAL (nominal attempt, steps exist, not the excluded
 * native/keyless lanes) and deliberately reads no kill switch: with the walk
 * switches off, K1302g's contract is the bare 429 again, so patience must
 * stay out of the way there too. The paths the walk cannot take (no cascade,
 * last rung, keyless, native) keep the patience.
 *
 * v15 port note (#641) — main reads two facts off the response status that
 * this base does not carry: main converts an exhausted patience to the
 * annotated 529 (so a 529 marks "the patience ran" and a 429 "it did not"),
 * where this base keeps the upstream 429 (composed-handler's "WHY 503 AND NOT
 * 529"). The two facts travel in the request-scoped marks below instead:
 * `patienceRanOn1302` (the ladder ran to exhaustion on this request's 1302)
 * and `boundedPatienceExhaustedMs` (the operator's bound cut it, so the last
 * rung is no longer withheld). The overload class gets no patience here: this
 * base walks an overload at once (#299-B), unchanged.
 */
const cascadeWalkEligibleContexts = new WeakMap<object, () => Promise<boolean>>();

export function markCascadeWalkEligible(
  c: object,
  on: boolean,
  probe: () => Promise<boolean> = async () => false
): void {
  if (on) cascadeWalkEligibleContexts.set(c, probe);
  else cascadeWalkEligibleContexts.delete(c);
}

export function isCascadeWalkEligible(c: object): boolean {
  return cascadeWalkEligibleContexts.has(c);
}

/** `CLAUDISH_FAILOVER_1302_PATIENCE=0` restores the pre-#1477 behaviour for a
 *  nominal 1302: the walk takes it at once, last rung included, no wait. Only
 *  an explicit "0" disarms, like every house kill switch. Read per request. */
export function concurrencyPatienceDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_1302_PATIENCE || "").trim() === "0";
}

/** Whether a NON-LAST walk target is servable right now (#1477). The probe is
 *  the loop's own `resolveTransientStep` resolution, registered with the mark;
 *  an unmarked context, a probe that throws or a resolution that finds nothing
 *  reads false. */
export async function hasNonLastWalkTarget(c: object): Promise<boolean> {
  try {
    return (await cascadeWalkEligibleContexts.get(c)?.()) ?? false;
  } catch {
    return false;
  }
}

/** True when the response carries the busy skip wire (`#679` annotation) with
 *  the 1302 token in its detail — the response-side echo of a concurrency
 *  refusal, whatever status carried it (main: 429 or 529; here: 429). */
export function isAnnotatedConcurrencyRefusal(response: Response): boolean {
  if (response.status !== 429 && response.status !== 529) return false;
  const skip = readStepSkip(response);
  return (
    skip?.reason === "busy" &&
    !!skip.detail
      ?.split(";")
      .map((t) => t.trim())
      .includes(CONCURRENCY_REFUSAL_SKIP_DETAIL)
  );
}

// ── #1545 — a bounded #1477 patience releases the last rung ──────────────────

/**
 * `CLAUDISH_FAILOVER_1302_PATIENCE_MS` — the cumulative backoff, in ms, at
 * which the patience ladder stops. Read per request, like the switches around
 * it. Returns 0 — "no bound", the whole ladder — for unset, empty (compose
 * injects the name as `""`), invalid and `<= 0`. `CLAUDISH_FAILOVER_1302_PATIENCE=0`
 * still outranks any value read here: it switches the patience off before a
 * ladder exists to bound.
 */
export function read1302PatienceBoundMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_FAILOVER_1302_PATIENCE_MS || "").trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Request-scoped: THIS request's patience was cut short by the bound and the
 * contention persisted. The handler sets it with the bound that was in force,
 * the walk site reads it and does not withhold the last rung — the request
 * has waited as long as the operator allowed. A WeakMap, so the mark dies
 * with the context; set only when the bound actually removed a rung (a bound
 * the whole ladder fits under is not a bounded exhaustion, and keeps today's
 * outcome). The walk site prints the value carried here, never a re-read of
 * the environment.
 */
const boundedPatienceExhaustedContexts = new WeakMap<object, number>();

export function markBoundedPatienceExhausted(c: object, boundMs: number): void {
  boundedPatienceExhaustedContexts.set(c, boundMs);
}

/** The bound (ms) that cut this request's patience, or 0 when none did. */
export function boundedPatienceExhaustedMs(c: object): number {
  return boundedPatienceExhaustedContexts.get(c) ?? 0;
}

/**
 * Request-scoped, this base's own carrier (see the block comment above): the
 * 1302 patience ladder ran to exhaustion on this request and the refusal that
 * surfaces is its answer. Main encodes the same fact in the status (529 =
 * waited, 429 = not); with the upstream 429 kept here, the walk site would
 * otherwise have to CLAIM a wait it cannot see. Never set when the patience
 * did not run (walk owned the refusal, cascade step, probe, kill switch).
 */
const patienceRanContexts = new WeakSet<object>();

export function mark1302PatienceRan(c: object): void {
  patienceRanContexts.add(c);
}

export function patienceRanOn1302(c: object): boolean {
  return patienceRanContexts.has(c);
}
