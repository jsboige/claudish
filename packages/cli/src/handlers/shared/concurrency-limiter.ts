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
  async run<T>(task: () => Promise<T>, waitBudgetMs?: number): Promise<T> {
    const release = await this.acquire(waitBudgetMs);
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
   */
  async acquire(waitBudgetMs?: number): Promise<() => void> {
    if (this.active >= this.max) {
      let slot!: () => void;
      const queued = new Promise<void>((resolve) => {
        slot = resolve;
        this.waiting.push(resolve);
      });
      if (waitBudgetMs !== undefined && waitBudgetMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
          queued.then(() => "slot" as const),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), waitBudgetMs);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (raced === "timeout") {
          const i = this.waiting.indexOf(slot);
          if (i >= 0) {
            this.waiting.splice(i, 1);
            throw new StepBusyError(this.label, waitBudgetMs);
          }
          // CR minor (race): a release fired between the race settling on
          // "timeout" and this lookup — `indexOf === -1` means OUR resolver
          // was already shifted out and called, and that release also
          // decremented `active` for the waiter it woke. Throwing here would
          // abandon a GRANTED slot: nobody re-transmits it, every later waiter
          // stays stranded and `active` undercounts by one. Fall through and
          // run the task on the slot we hold.
        }
      } else {
        await queued;
      }
    }
    this.active++;
    return this.grant();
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
