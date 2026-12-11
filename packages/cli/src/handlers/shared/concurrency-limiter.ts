/**
 * ConcurrencyLimiter — per-instance async semaphore for remote provider transports.
 *
 * WHY THIS EXISTS (not LocalModelQueue):
 * LocalModelQueue is a process-wide singleton with a SINGLE shared maxParallel that
 * a concurrency override MUTATES (local-queue.ts). Capping a second provider through
 * it would tangle the two: vllm-myia's override:1 would also clamp gc@glm-5.2 to 1
 * (collapsing the primary model's throughput). It is built for local single-GPU
 * backends (ollama/lmstudio/vllm-local).
 *
 * This limiter is owned by ONE transport instance. Because the handler (and thus its
 * transport) is cached as a singleton per provider+model (proxy-server.ts
 * remoteProviderHandlers), one limiter instance gates ALL requests to that provider —
 * independent of every other provider's cap.
 *
 * Semantics:
 *  - max > 0: at most `max` tasks run concurrently; extras QUEUE (FIFO) and resume
 *    as slots free. Never rejects — preserves the never-hang priority.
 *  - The caller decides whether to construct a limiter at all (max=0/undefined → no
 *    limiter, unbounded, unchanged default behavior).
 *  - #431: `run(task, waitBudgetMs)` bounds the QUEUE wait, not the task. A budget
 *    that expires before a slot frees rejects with StepBusyError — for a cascade
 *    step attempt only; without a budget (the default, and every pre-#431 caller)
 *    the FIFO wait stays unbounded, exactly as before.
 *  - #1487: `acquire()` takes a slot and hands back its release, so a caller
 *    whose work outlives a promise — a response BODY being streamed — can hold
 *    the slot until that work ends. `holdSlotForResponseBody()` is that caller's
 *    wrapper; `run()` is unchanged in behavior and now rests on `acquire()`.
 *  - #1635: `acquire(waitBudgetMs?, signal?)` also takes the CLIENT's abort
 *    signal. A waiter whose client left is spliced out of the FIFO and rejects
 *    without ever taking a slot, so the transport makes no upstream call for
 *    it. The wait stays unbounded otherwise — bounding the nominal's queue
 *    wait would change who pays, and that is not this knob's business.
 *  - #1636: `acquire(waitBudgetMs?, signal?, opts?)` also takes the PROBE flag.
 *    A liveness probe never queues: on a full cap it is refused AT ONCE
 *    (ProbeNoSlotError), with no upstream call and nothing billed, and the
 *    queue is left untouched. It measures whether the pipeline ANSWERS, not
 *    whether the provider lane has room — a probe that waits in a FIFO it may
 *    never leave dies of its own deadline while the hub is healthy, which is
 *    the signature #1239 removed from the overload patience. A normal request
 *    keeps its place in the FIFO.
 */
import { log } from "../../logger.js";

export class StepBusyError extends Error {
  constructor(
    readonly label: string,
    readonly waitedMs: number
  ) {
    super(`ConcurrencyLimiter("${label}"): no slot freed within the ${waitedMs}ms bounded wait`);
    this.name = "StepBusyError";
  }
}

/**
 * #1635 — the rejection a waiter gets when its client left while it was queued.
 *
 * Shaped like a `fetch` refusal on an aborted signal ("The operation was
 * aborted.", name "AbortError") and carries ONE private marker. The caller
 * recognises a splice by the marker (`isClientGoneError`) — never by the error
 * NAME (transports re-label an abort on their way out) and never by the client
 * signal (the admission signal of a streaming request is not the fetch signal
 * #1209 gates its own answer on).
 */
const CLIENT_GONE = Symbol.for("claudish.clientGone");

function clientGoneError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  // A splice is not a fetch failure: a transport that re-labels AbortError
  // (openai.ts turns it into OpenAITimeoutError and logs "timed out after
  // 30s") must be able to tell OUR rejection from the fetch's, or every
  // departed waiter writes a false timeout line — in the log the #1635
  // post-deploy measurement of the dead share will be read from. The marker
  // is precise; the #1209 pin on that class for a client-cancelled FETCH
  // stays exactly as it was.
  Object.defineProperty(err, CLIENT_GONE, { value: true });
  return err;
}

/** True for the rejection a spliced waiter gets — never for a fetch's abort. */
export function isClientGoneError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as Record<symbol, unknown>)[CLIENT_GONE] === true
  );
}

/**
 * #1636 — the refusal a PROBE gets when no slot is free right now.
 *
 * A liveness probe (`x-claudish-probe: 1`) measures whether the pipeline
 * ANSWERS, not whether the provider lane has room. It used to queue like any
 * request, so on a long queue the probe died of its own deadline IN the queue
 * while the hub process was perfectly healthy — the very signature #1239
 * removed from the overload patience, left standing in the FIFO. Measured:
 * the relay deep probe (`glm-5.3`, 30 s) oscillated for hours on two seats
 * (hub log 01:51Z → 03:41Z, ~45 probe requests from one seat alone), against a
 * queue whose median wait had reached 5 min (#1635).
 *
 * So a probe does not WAIT for a slot: on a free slot it takes it as today
 * (one tiny upstream call); on a full one it is refused AT ONCE, with no
 * upstream call and nothing billed. The refusal is a distinct error — not
 * `StepBusyError`, whose shape means "a BOUNDED wait expired" and whose
 * handler path carries a skip annotation for a cascade step.
 *
 * A NORMAL request is untouched: it keeps its place in the FIFO.
 */
export class ProbeNoSlotError extends Error {
  constructor(
    readonly label: string,
    readonly queued: number
  ) {
    super(`ConcurrencyLimiter("${label}"): no slot free now (${queued} queued) — a liveness probe does not wait`);
    this.name = "ProbeNoSlotError";
  }
}

export class ConcurrencyLimiter {
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(
    private readonly max: number,
    private readonly label: string
  ) {
    if (max <= 0) throw new Error(`ConcurrencyLimiter("${label}"): max must be > 0, got ${max}`);
  }

  /**
   * Run `task` under the cap. If at capacity, waits for a slot (FIFO order) before
   * starting. Resolves/rejects with whatever `task` produces.
   *
   * `waitBudgetMs` (#431, optional): bound on the QUEUE wait. When it expires
   * before a slot frees, rejects with StepBusyError and — critically — removes
   * our own resolver from `waiting`: a freed slot that wakes an abandoned
   * promise decrements `active` for a waiter that will never increment it,
   * permanently leaking the slot it meant to hand over.
   */
  async run<T>(
    task: () => Promise<T>,
    waitBudgetMs?: number,
    signal?: AbortSignal,
    opts?: { livenessProbe?: boolean }
  ): Promise<T> {
    const release = await this.acquire(waitBudgetMs, signal, opts);
    try {
      return await task();
    } finally {
      release();
    }
  }

  /**
   * #1487 — take a slot and resolve with its RELEASE.
   *
   * Same queue, same FIFO order, same budget semantics as `run()`: the wait is
   * bounded only when `waitBudgetMs` is given, and expiring rejects with
   * StepBusyError. What changes is who ends the lease. `run()` ends it when the
   * task's promise settles, which for a `fetch` is the response HEADERS; a
   * streaming backend has barely started generating by then, so a cap of N let
   * far more than N streams run at once. A caller that reads the body holds the
   * slot itself, and calls the release when the body ends.
   *
   * The release is idempotent: a body that is read to its end and then
   * cancelled, or released explicitly by a caller discarding it, frees the slot
   * once — a double release would wake a waiter for a slot nobody holds and
   * undercount `active` for the rest of the process.
   *
   * `signal` (#1635): the client's request signal. A waiter whose client left
   * is spliced out of the FIFO and rejects with an AbortError-shaped error —
   * no slot taken, no upstream call. Before this, a departed client kept its
   * place; when its turn came the transport called the provider anyway, got
   * headers, and the body was cancelled at once (the `stop=client-cancel`
   * corpse lines). Since #1497 holds a slot to the end of the body, those
   * corpses were also what made the queue metastable: every client that gave
   * up re-sent behind the dead copy of its own request.
   *
   * A signal that is ALREADY aborted is refused before the capacity check, so
   * on a free slot too: the 429 ladder sleeps OUTSIDE the slot, and its retry
   * for a client that left during that sleep must be refused, not run.
   */
  async acquire(
    waitBudgetMs?: number,
    signal?: AbortSignal,
    opts?: { livenessProbe?: boolean }
  ): Promise<() => void> {
    // #1635 — a client that is already gone is not admitted at all, on a FREE
    // slot as much as behind a full one. `addEventListener("abort")` does not
    // fire for a signal that aborted before the listener existed, so behind a
    // full cap this check is what prevents a wait nobody will ever wake. On a
    // free slot it is what refuses a retry whose client left while the 429
    // ladder slept: that sleep holds no slot (see `enqueueRequest`), so the
    // retry does not pass through the capacity branch (review of PR #1638 —
    // the check lived there, and the retry was run).
    if (signal?.aborted) throw clientGoneError();
    // #1636 — before anything queues: a liveness probe does not.
    this.refuseAProbeBehindAFullCap(opts);
    if (this.active >= this.max) {
      const waiter = this.enqueueWaiter();
      const bounded = waitBudgetMs !== undefined && waitBudgetMs > 0;
      // The race runs for a bounded wait and for a signalled one — the abort
      // leg only exists when a signal was given, so a caller without one keeps
      // the exact pre-#1635 structure and timing.
      if (bounded || signal) {
        const budgetMs = bounded ? waitBudgetMs : undefined;
        const raced = await this.raceTheWait(waiter.promise, budgetMs, signal);
        if (raced !== "slot" && !waiter.isGranted()) {
          this.abandonWait(raced, waiter.slot, waitBudgetMs);
        }
        // Granted: fall through and run on the slot we hold.
      } else {
        await waiter.promise;
      }
    }
    this.active++;
    return this.grant();
  }

  /**
   * #1636 — a liveness probe does not QUEUE. It measures whether the pipeline
   * ANSWERS; waiting in a FIFO it may never leave is the very signature #1239
   * removed from the overload patience. Behind a full cap it is refused at
   * once, with no upstream call and nothing billed: the caller answers a
   * marked 529, which is what the relay's deep probe already reads as
   * liveness. A refusal, never a wait — `busyWaitMs` does not apply to it.
   *
   * It runs BEFORE the capacity branch, so `enqueueWaiter` is never reached
   * for a probe and the queue is untouched: a probe takes no place in it, and
   * a normal request keeps its own.
   */
  private refuseAProbeBehindAFullCap(opts?: { livenessProbe?: boolean }): void {
    if (this.active >= this.max && opts?.livenessProbe === true) {
      throw new ProbeNoSlotError(this.label, this.waiting.length);
    }
  }

  /**
   * #431 / #1635 — order one waiter into the FIFO.
   *
   * `isGranted` is set synchronously by the release that CALLS our resolver —
   * i.e. by the release that has already shifted it out of the FIFO and
   * decremented `active` for us. Reading THIS (not only `indexOf`) makes the
   * timeout/abort race verdict independent of how many microtask hops sit
   * between the race settling and the caller's continuation: hop count is an
   * engine detail, not a contract.
   */
  private enqueueWaiter(): { promise: Promise<void>; slot: () => void; isGranted: () => boolean } {
    let granted = false;
    let slot!: () => void;
    const promise = new Promise<void>((resolve) => {
      slot = () => {
        granted = true;
        resolve();
      };
      this.waiting.push(slot);
    });
    return { promise, slot, isGranted: () => granted };
  }

  /**
   * #431 / #1635 — the wait, raced against its budget and its client's signal.
   * Same race shape #431 had, plus a third candidate for #1635.
   *
   * Deliberately NOT `async`: it returns the raced promise itself, so the
   * caller's `await` sits on the same microtask distance as the inline
   * `await Promise.race(...).finally(...)` it replaces. The #431 CR pins encode
   * that distance — an earlier refactor of this fix into an `async` helper
   * dropped one hop and turned them red.
   */
  private raceTheWait(
    queued: Promise<void>,
    budgetMs: number | undefined,
    signal: AbortSignal | undefined
  ): Promise<"slot" | "timeout" | "abort"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const candidates: Array<Promise<"slot" | "timeout" | "abort">> = [
      queued.then(() => "slot" as const),
    ];
    if (budgetMs !== undefined) {
      candidates.push(
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), budgetMs);
        })
      );
    }
    if (signal) {
      candidates.push(
        new Promise<"abort">((resolve) => {
          onAbort = () => resolve("abort");
          signal.addEventListener("abort", onAbort, { once: true });
        })
      );
    }
    return Promise.race(candidates).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined && signal) signal.removeEventListener("abort", onAbort);
    });
  }

  /**
   * #431 / #1635 — a raced wait that ended WITHOUT a grant: splice our
   * resolver out of the FIFO and reject. Never returns.
   *
   * CR minor (race, shared by #431 and #1635): the caller reaches here only
   * when its waiter was NOT granted. A release that fired between the race
   * settling and the caller's continuation has already shifted our resolver
   * out of the FIFO, called it, and decremented `active` for the waiter it
   * woke — throwing for a waiter like that would abandon a GRANTED slot:
   * nobody re-transmits it, every later waiter strands and `active`
   * undercounts by one. `isGranted` filters that case before this runs.
   */
  private abandonWait(raced: "timeout" | "abort", slot: () => void, waitBudgetMs?: number): never {
    const i = this.waiting.indexOf(slot);
    if (i >= 0) this.waiting.splice(i, 1);
    throw raced === "timeout"
      ? new StepBusyError(this.label, waitBudgetMs!)
      : // #1635 — the client left while this waiter was queued: the splice
        // keeps the next waiter's place, and the caller's own fetch closure
        // refuses for the departed client.
        clientGoneError();
  }

  /** The lease's single exit: idempotent, and it hands the slot to the next waiter. */
  private grant(): () => void {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
      const next = this.waiting.shift();
      if (next) next();
    };
  }

  /** For tests/diagnostics: current in-flight count. */
  get activeCount(): number {
    return this.active;
  }

  /** For tests/diagnostics: current queued count. */
  get queuedCount(): number {
    return this.waiting.length;
  }
}

/**
 * #1487 — how long one slot may stay held after the headers arrived.
 *
 * The hold rides the consumer reading the body. Every consumer in this proxy
 * reads a body to its end or cancels it (the handler's non-ok paths drain the
 * clone and the original; the rate-limit peek cancels both tee branches; a
 * client that leaves trips the abort signal, which errors the body). A body
 * that nobody reads and nobody cancels would nevertheless hold its slot for
 * ever, and with it every later request to the endpoint sits in the unbounded
 * FIFO — a stalled lane behind a setting nobody declared as a kill switch.
 * So the hold is CONFINED: past this ceiling the slot is released while the
 * body stays readable, at the cost of one over-admission for the tail of that
 * stream. No legitimate reader comes near it (a stream's client times out
 * long before, and that departure already releases), so a ceiling line in the
 * log names a consumer that abandoned a body — a defect to fix at its site,
 * not a condition to tune away. `0` disarms the ceiling.
 */
const DEFAULT_SLOT_HOLD_CEILING_MS = 30 * 60_000;
let slotHoldCeilingMs = DEFAULT_SLOT_HOLD_CEILING_MS;

/** Test seam: shorten or disarm (`0`) the hold ceiling. No production caller. */
export function setSlotHoldCeilingForTests(ms: number | null): void {
  slotHoldCeilingMs = ms === null ? DEFAULT_SLOT_HOLD_CEILING_MS : ms;
}

/**
 * #1487 kill switch: `CLAUDISH_CONCURRENCY_HOLD=0` gives the slot back when the
 * headers arrive — the pre-#1487 behavior. An operator facing a lane parked
 * behind the hold (the forced ceiling line names it) restores the old
 * admission-bound cap with one env value and a drained recreate, instead of a
 * revert. Only an explicit "0" disarms, like every house kill switch. Read by
 * the transports when they are built, so a flip takes effect at the next
 * recreate.
 */
export function slotHoldDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_CONCURRENCY_HOLD || "").trim() === "0";
}

/**
 * Explicit releases of the held responses, keyed by the response handed out.
 * A caller that decides NOT to read a held body — the 429 ladder discarding a
 * response it is about to retry — releases it by name here.
 */
const heldSlots = new WeakMap<Response, () => void>();

/** Release the slot a held response still occupies, without reading its body. */
export function releaseHeldSlot(response: Response): void {
  heldSlots.get(response)?.();
}

/**
 * #1487 — keep a slot occupied for as long as a response body is being read.
 *
 * `fetch` settles when the HEADERS arrive; before this wrapper the slot went
 * back to the limiter at that moment and the SSE body was read outside it. On
 * a backend that answers headers on admission (vLLM's OpenAI server does), a
 * declared cap of N therefore bounded admissions per header round-trip, not
 * the concurrent generations the cap is documented to limit.
 *
 * This returns a new `Response` over the SAME bytes: the slot is released
 * exactly once — on the last read, on a read error, or when the consumer
 * cancels — and until then the next request waits. Nothing else about the
 * stream changes: the bytes, their order and their pacing are the upstream's,
 * and a read error is passed on to the consumer unchanged (the parser's
 * finalizer owns turning it into a terminal turn — this wrapper never breaks
 * a stream itself). Backpressure is the pull-based default: nothing is read
 * ahead of the consumer, exactly as with the raw body.
 *
 * A response without a body (204, HEAD, a null-body status) has nothing to
 * wait for: its slot is released before it is returned.
 */
export function holdSlotForResponseBody(
  response: Response,
  release: () => void,
  label: string
): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = true;
  const releaseOnce = () => {
    if (!held) return;
    held = false;
    if (timer !== undefined) clearTimeout(timer);
    release();
  };
  const ceilingMs = slotHoldCeilingMs;
  if (ceilingMs > 0) {
    timer = setTimeout(() => {
      log(
        `[Concurrency] ${label}: a slot was held ${ceilingMs}ms past the headers with its body still open — released (#1487)`,
        true
      );
      releaseOnce();
    }, ceilingMs);
    // A body nobody reads must not keep the PROCESS alive for the ceiling: the
    // timer is a safety net, not work in flight. (Same class as a `bun test`
    // run whose every test passed and whose process never exits.)
    (timer as { unref?: () => void }).unref?.();
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseOnce();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        releaseOnce();
        // Never-hang (#641): no `controller.error(` in a production source.
        // This is the UPSTREAM body as the parser reads it, not the client's
        // response: an upstream read error must reach the parser as a rejected
        // read — what the raw body does when its socket dies — and the parser's
        // finalizer owns the terminal turn. A rejected `pull` errors the stream
        // with the same reason. Closing here instead (the #663 r1 wrapper can:
        // that one is client-facing) would turn every upstream death on a
        // capped endpoint into a silent end of stream.
        throw err;
      }
    },
    cancel(reason) {
      releaseOnce();
      return reader.cancel(reason);
    },
  });
  const heldResponse = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  heldSlots.set(heldResponse, releaseOnce);
  return heldResponse;
}

/**
 * #1487 (2) — the one line a transport prints about its declared cap, or
 * `null` when it has nothing to say.
 *
 * The transports used to log `[<name>] Concurrency: N` before consulting the
 * gate, so with `CLAUDISH_LOCAL_QUEUE_ENABLED=0` — no limiter built — the log
 * read as if the cap were enforced. The cap is now announced only as applied;
 * a declared cap the gate disables gets a line of its own, forced, because a
 * setting that is silently not in effect is the one thing an operator must
 * not have to dig for.
 */
export function describeConcurrencyCap(
  max: number | undefined,
  gateOpen: boolean,
  displayName: string
): { line: string; forceConsole: boolean } | null {
  if (max === undefined) return null;
  if (max === 0) {
    return { line: `[${displayName}] Concurrency: unlimited`, forceConsole: false };
  }
  if (gateOpen) {
    return { line: `[${displayName}] Concurrency: ${max}`, forceConsole: false };
  }
  return {
    line: `[${displayName}] Concurrency: ${max} declared, NOT applied — CLAUDISH_LOCAL_QUEUE_ENABLED=0 disables remote caps`,
    forceConsole: true,
  };
}
