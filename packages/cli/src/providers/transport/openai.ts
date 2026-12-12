/**
 * OpenAI ProviderTransport
 *
 * Handles communication with OpenAI's API (and OpenAI-compatible providers
 * like GLM, Zen). Supports both Chat Completions and Codex Responses API.
 * Includes 30-second timeout with detailed error reporting.
 */

import type { ExactPromptCount, ProviderTransport, StreamFormat } from "./types.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { LocalModelQueue } from "../../handlers/shared/local-queue.js";
import {
  ConcurrencyLimiter,
  describeConcurrencyCap,
  holdSlotForResponseBody,
  isClientGoneError,
  ProbeBusyError,
  releaseHeldSlot,
  slotHoldDisabled,
} from "../../handlers/shared/concurrency-limiter.js";
import { log } from "../../logger.js";
import { isQuotaWall } from "./quota-wall.js";
import { isConcurrencyRefusalResponse } from "../../handlers/shared/step-skip.js";

/**
 * #674 — how long the exact-count probe may take. The tokenizer answers in
 * milliseconds (measured against the shipping vLLM); this bound exists so a
 * black-holed endpoint degrades to the estimate instead of holding the turn.
 */
const EXACT_COUNT_TIMEOUT_MS = 3000;

/**
 * #674 — tokenizer URLs already known to have no route. Module-level, not
 * per-instance: the proxy rebuilds transports (handler cache, cascade steps),
 * and a process-wide memo is what makes "one 404, then never again" true. Keyed
 * by URL so two endpoints on the same host are judged separately.
 */
const tokenizeUnsupportedUrls = new Set<string>();

/** Test seam: forget the memo (no production caller). */
export function resetTokenizerMemoForTests(): void {
  tokenizeUnsupportedUrls.clear();
}

export class OpenAIProviderTransport implements ProviderTransport {
  readonly name: string;
  readonly displayName: string;
  readonly streamFormat: StreamFormat;
  /** #686 — endpoint opted into client attribution (see remote-provider-types). */
  readonly clientAttribution: boolean;

  protected provider: RemoteProvider;
  private apiKey: string;
  private modelName: string;
  private maxConcurrency?: number;
  private limiter?: ConcurrencyLimiter;
  /** #1487 — false under `CLAUDISH_CONCURRENCY_HOLD=0`: the slot goes back at the headers. */
  private holdForBody: boolean;

  constructor(
    provider: RemoteProvider,
    modelName: string,
    apiKey: string,
    maxConcurrency?: number
  ) {
    this.provider = provider;
    this.modelName = modelName;
    this.apiKey = apiKey;
    this.name = provider.name;
    this.maxConcurrency = maxConcurrency;
    this.displayName = OpenAIProviderTransport.formatDisplayName(provider.name);
    this.clientAttribution = provider.clientAttribution === true;

    // Codex models use the Responses API which has a different streaming format
    this.streamFormat = modelName.toLowerCase().includes("codex")
      ? "openai-responses-sse"
      : "openai-sse";

    // Per-instance cap (independent per provider — see ConcurrencyLimiter docs).
    // 0 = unlimited (no limiter). Gated by CLAUDISH_LOCAL_QUEUE_ENABLED so that env
    // var also disables remote caps. #1487 (2): the cap is announced only as
    // applied — the banner is derived from whether a limiter was BUILT, never
    // from the declared value alone.
    const gateOpen = LocalModelQueue.isEnabled();
    this.holdForBody = !slotHoldDisabled();
    if (this.maxConcurrency !== undefined && this.maxConcurrency > 0 && gateOpen) {
      this.limiter = new ConcurrencyLimiter(this.maxConcurrency, this.displayName);
    }
    const banner = describeConcurrencyCap(this.maxConcurrency, gateOpen, this.displayName);
    if (banner) log(banner.line, banner.forceConsole);
  }

  getEndpoint(): string {
    if (this.modelName.toLowerCase().includes("codex")) {
      return `${this.provider.baseUrl}/v1/responses`;
    }
    return `${this.provider.baseUrl}${this.provider.apiPath}`;
  }

  /**
   * Honor the optional streamFormatOverride declared on the RemoteProvider.
   * Lets a custom endpoint (e.g. an aggregator whose openai transport actually
   * speaks anthropic-sse) win over the dialect's default choice of openai-sse.
   */
  overrideStreamFormat(): StreamFormat | undefined {
    return this.provider.streamFormatOverride;
  }

  async getHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  /**
   * #674 — exact prompt count from the engine's own tokenizer.
   *
   * Measured 2026-10-25 from inside the hub container against the shipping
   * vLLM (`swift-1.5-27b`): `POST {root}/tokenize` → 200
   * `{"count":…, "max_model_len": 262144}`. Two shapes were tried and the
   * `messages` one is the only usable: `{model, messages}` counts **12** tokens
   * for `hello world` where `{model, prompt}` counts **2** — the chat template
   * is applied server-side, so the prompt shape would under-count every real
   * request. `/v1/tokenize` is a 404 on the same engine, hence the root URL
   * built by `tokenizeUrl()`.
   *
   * `tools` rides the body whenever the wire payload has any (#1346): the
   * template renders every schema into the prompt, and a messages-only count
   * missed 48 815 tokens on a 105-tool Claude Code request (measured 01/12) —
   * enough to answer "fits" for 28 prompts swift then refused as too large.
   * An absent or empty array keeps the body byte-identical to before.
   *
   * Deliberately NOT routed through `enqueueRequest`: this probe never enters
   * the generation queue and must not hold a concurrency slot that real traffic
   * needs — it is a read of the tokenizer, not a completion.
   *
   * Contract (types.ts): never throws, never hangs. A route that does not
   * exist is remembered for the process lifetime (`tokenizeUnsupportedUrls`),
   * so a non-vLLM endpoint pays exactly one 404 and then behaves as if this
   * method were absent.
   */
  async countPromptTokens(messages: any[], tools?: any[]): Promise<ExactPromptCount | null> {
    const url = this.tokenizeUrl();
    if (tokenizeUnsupportedUrls.has(url)) return null;
    if (!Array.isArray(messages) || messages.length === 0) return null;
    try {
      const headers = await this.getHeaders();
      headers["Content-Type"] = "application/json";
      const probeBody =
        Array.isArray(tools) && tools.length > 0
          ? { model: this.modelName, messages, tools }
          : { model: this.modelName, messages };
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(probeBody),
        signal: AbortSignal.timeout(EXACT_COUNT_TIMEOUT_MS),
      });
      if (response.status === 404 || response.status === 405) {
        tokenizeUnsupportedUrls.add(url);
        log(
          `[${this.displayName}] no tokenizer route at ${url} (${response.status}) — ` +
            `exact counting off for this endpoint; the estimate keeps its old behavior`
        );
        return null;
      }
      if (!response.ok) return null;
      const body: any = await response.json();
      const exact = Number(body?.count);
      if (!Number.isFinite(exact) || exact < 0) return null; // unreadable count — never guess
      const declared = Number(body?.max_model_len);
      return {
        exact: Math.round(exact),
        maxModelLen:
          Number.isFinite(declared) && declared > 0 ? Math.round(declared) : undefined,
      };
    } catch {
      // Timeout, DNS, TLS, malformed JSON: the band falls back to the estimate's
      // old behavior. A probe failure must be indistinguishable from its absence.
      return null;
    }
  }

  /**
   * vLLM serves `/tokenize` at the server ROOT, not under `/v1` (measured: a
   * 404 there, a 200 at the root). Derive it from the completions endpoint by
   * stripping the known suffixes, then a trailing `/v1`.
   */
  private tokenizeUrl(): string {
    const root = this.getEndpoint()
      .replace(/\/+$/, "")
      .replace(/\/v1\/responses$/, "")
      .replace(/\/responses$/, "")
      .replace(/\/v1\/chat\/completions$/, "")
      .replace(/\/chat\/completions$/, "")
      .replace(/\/v1$/, "");
    return `${root}/tokenize`;
  }

  /**
   * #1568 — the concurrency slot alone, with the #1487 body lease.
   *
   * `enqueueRequest` wraps this in its 429 ladder; `gateRequest` gives a
   * mid-turn re-issue the slot WITHOUT the ladder (see ProviderTransport).
   * #1487: the slot is held for the response BODY, not for the headers —
   * `fetch` settles at the headers, which is when `limiter.run(fn)` used to
   * give the slot back while the SSE body was still streaming.
   * `budgetMs` is the #431 bound on the slot WAIT — undefined = unbounded FIFO,
   * which is what every retry after the first admission uses (CR S1).
   */
  private async admit(
    fetchFn: () => Promise<Response>,
    budgetMs?: number,
    signal?: AbortSignal,
    probe?: boolean
  ): Promise<Response> {
    if (!this.limiter) return fetchFn();
    // #1636 — a liveness probe takes a slot only if one is FREE; it never joins
    // the FIFO. `null` = every slot in flight → ProbeBusyError: no upstream
    // call, and the queue (with every real request's place in it) untouched.
    const release = probe
      ? this.limiter.tryAcquire(signal)
      : // #1635 — the client's signal rides the slot WAIT, not only the fetch: a
        // waiter whose client left is spliced out of the FIFO instead of being
        // served a corpse slot when its turn comes.
        await this.limiter.acquire(budgetMs, signal);
    if (!release) throw new ProbeBusyError(this.displayName);
    let response: Response;
    try {
      response = await fetchFn();
    } catch (err) {
      release();
      throw err;
    }
    if (!this.holdForBody) {
      release();
      return response;
    }
    return holdSlotForResponseBody(response, release, this.displayName);
  }

  /** #1568 — gate-only admission for a mid-turn re-issue (no 429 ladder). */
  async gateRequest(fetchFn: () => Promise<Response>): Promise<Response> {
    return this.admit(fetchFn);
  }

  /**
   * Override fetch with 30-second timeout, 429 retry with exponential backoff,
   * and detailed error handling.
   *
   * If `maxConcurrency` is set (capacity-limited backends, e.g. a single-GPU
   * vLLM server, or a remote provider that must not pile up unbounded slow
   * streams), each ATTEMPT is run through a per-instance ConcurrencyLimiter so
   * at most N requests are in flight to THIS backend at once — independent of
   * other providers' caps. Unset / 0 = unbounded (the default, unchanged
   * behavior for every standard remote provider).
   *
   * The cap gates the fetch, NOT the backoff sleep. During a 429 backoff no
   * request is in flight, so holding a slot there contradicts what the cap is
   * documented to do, and converts one throttled request into a full ladder
   * (2+4+8+16+30s ≈ 62.5s) of head-of-line blocking for every other caller of
   * the same provider: with a cap of 6, six throttled requests stall the whole
   * lane while the backend sits idle. Diagnosed 2026-08-24 on the GLM lane,
   * where a burst 429 amplified into fleet-wide `Connection lost mid-response`.
   * GeminiCodeAssistTransport already gates per attempt; this aligns with it.
   *
   * Re-acquiring puts a retry at the BACK of the FIFO queue, which is wanted: a
   * request the backend just throttled should not cut ahead of traffic it has
   * not. Patience is unchanged — same maxRetries, same delays, same responses.
   *
   * #1487 — "in flight" means to the END of the response body. A stream keeps
   * its slot while its body is read and gives it back on the last read, on a
   * read error or on a cancel (`holdSlotForResponseBody`); a response this
   * ladder decides not to read is released by name. Kill switch
   * `CLAUDISH_CONCURRENCY_HOLD=0` restores the release at the headers.
   */
  async enqueueRequest(
    fetchFn: () => Promise<Response>,
    opts?: { busyWaitMs?: number; livenessProbe?: boolean; signal?: AbortSignal }
  ): Promise<Response> {
    // opts.busyWaitMs (#431): bounded queue wait for a cascade step attempt —
    // StepBusyError propagates to ComposedHandler's skip response; undefined =
    // today's unbounded FIFO.
    //
    // CR S1: the bound applies to the FIRST admission only. `gate` runs at
    // every iteration of the 429-retry ladder below, and a StepBusyError on a
    // retry surfaced as a skip for a request the backend had ALREADY served a
    // 429 on — worse, the second `limiter.run` re-queued behind fresh traffic,
    // so a bounded step could spend its whole budget twice. First-admission
    // gating matches the knob's meaning ("waited for a slot before the FIRST
    // attempt"); retries admit unbounded, like every pre-#431 caller.
    let firstAdmission = true;
    const gate = async (fn: () => Promise<Response>): Promise<Response> => {
      const budget = firstAdmission ? opts?.busyWaitMs : undefined;
      firstAdmission = false;
      // Unlike the budget (CR S1, first admission only) the CLIENT SIGNAL
      // applies at every admission: a client that left during a 429 backoff
      // must not be served by the retry either (#1635). #1636 — a probe keeps
      // its no-wait admission at every attempt too; it never climbs the 429
      // ladder above, so there is no retry to exempt.
      return this.admit(fn, budget, opts?.signal, opts?.livenessProbe === true);
    };

    const runWith429Retry = async (): Promise<Response> => {
      const maxRetries = 5;
      let lastResponse: Response | null = null;
      let sleptMs = 0;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const response = await gate(fetchFn);

          // #1239: a liveness probe does not climb this ladder. It is a wait
          // for a busy provider like the handler's overload patience, and the
          // probe's caller carries a shorter bound of its own; the first 429
          // goes back at once and the handler answers it. (A transport that
          // honours `opts.livenessProbe` must skip its 429 ladder only — never
          // the concurrency-slot wait, which `busyWaitMs` bounds.)
          if (response.status === 429 && attempt < maxRetries && !opts?.livenessProbe) {
            lastResponse = response;
            // A wall will still be a wall after the ladder — give up now so the
            // caller's deadline is not spent asleep. Bursts still retry (narrow predicate).
            if (await isQuotaWall(response, this.displayName)) return response;
            // #679 — a plan-concurrency refusal (z.ai 1302) also gives up now,
            // for the mirror reason: the slot frees in seconds, sleeping 2s..30s
            // against a busy SHARED plan burns the caller's deadline and ends at
            // the fetch abort, which destroys the body the cascade needs to skip
            // on. The 429 surfaces intact; ComposedHandler annotates it busy.
            if (await isConcurrencyRefusalResponse(response)) return response;
            // #1487 — discarded unread: the sleep below holds nothing in flight
            // (see the cap rationale above), and nothing will ever read this
            // body, so its slot goes back now rather than at the hold ceiling.
            // The wall check reads a CLONE, which frees the slot only if that
            // body arrives whole; a body that never does must not wait it out.
            releaseHeldSlot(response);
            // #1519 — giving the slot back is not closing the answer. The body
            // of this discarded 429 would stay open on the provider's socket
            // until the provider ended it, while nothing will ever read it.
            // Cancel it: both clone-readers above cancelled their own branch at
            // their deadline, so this one closes the tee and the cancel reaches
            // the upstream source. `void` + `catch`: the ladder is about to
            // sleep, and a cancel rejection must never escape into the retry
            // path. A response RETURNED to the caller (the two short-circuits
            // above) is never touched.
            void response.body?.cancel().catch(() => {});
            // Parse Retry-After header if present
            const retryAfter = response.headers.get("Retry-After");
            let delayMs: number;
            if (retryAfter && !Number.isNaN(Number(retryAfter))) {
              delayMs = Math.min(Number(retryAfter) * 1000, 30000);
            } else {
              // Exponential backoff: 2s, 4s, 8s, 16s, 30s
              delayMs = Math.min(2000 * Math.pow(2, attempt), 30000);
            }
            log(
              `[${this.displayName}] 429 rate limited, retry ${attempt + 1}/${maxRetries} in ${(delayMs / 1000).toFixed(1)}s`
            );
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            sleptMs += delayMs;
            continue;
          }

          // Out of retries. `attempt < maxRetries` above is what sends a 429 back
          // round, so a 429 arriving HERE can only mean the ladder is spent — and
          // this exit was completely silent. The per-retry lines are debug-level
          // and never reach stdout, so `sleptMs` of sleeping against something
          // that never moved left no trace anywhere in the log; diagnosing one
          // cost a timing-correlation study across 28.5h of traffic (2026-08-25).
          //
          // At most one forced line per affected request, mutually exclusive with
          // the quota-wall short-circuit above — so WHICH line appears is how you
          // tell from outside whether that short-circuit fired.
          // #1239: not for a probe either — nothing was slept, the ladder was
          // skipped, and the handler's own line says so.
          if (response.status === 429 && !opts?.livenessProbe) {
            log(
              `[${this.displayName}] 429 ladder exhausted after ${maxRetries} retries / ` +
                `${(sleptMs / 1000).toFixed(1)}s asleep — returning the last 429`,
              true
            );
          }

          return response;
        } catch (fetchError: any) {
          // #1635 — a splice is not a fetch failure. A waiter whose client
          // left is rejected by the limiter with a marked AbortError, no
          // upstream call made; re-labelling it as a 30 s timeout would write
          // a false `Request timed out after 30s` line per departed client.
          // The marker is exact — a fetch the client's own signal cancelled
          // still takes the re-label below, which #1209 pins by name.
          if (isClientGoneError(fetchError)) throw fetchError;
          if (fetchError.name === "AbortError") {
            log(`[${this.displayName}] Request timed out after 30s`);
            throw new OpenAITimeoutError(this.provider.baseUrl);
          }
          if (fetchError.cause?.code === "UND_ERR_CONNECT_TIMEOUT") {
            log(`[${this.displayName}] Connection timeout: ${fetchError.message}`);
            throw new OpenAIConnectionError(this.provider.baseUrl, fetchError.cause?.code);
          }
          throw fetchError;
        }
      }

      // UNREACHABLE, and kept only to satisfy the return type. The loop's last
      // iteration has `attempt === maxRetries`, so its 429 fails the retry guard
      // and leaves through `return response` above — the loop never falls out of
      // its own bottom. The old comment here said "All retries exhausted", which
      // described a path that cannot execute; a log line placed here (the first
      // attempt at this fix) never fired, and the exhaustion test below is what
      // caught it.
      return lastResponse!;
    };

    // Capacity-limited backend (e.g. single-GPU vLLM, or a slow remote provider
    // that must not be allowed to pile up unbounded streams and starve the event
    // loop). Gating happens per attempt inside the loop above (see `gate`), so a
    // backoff sleep never occupies a slot the backend could be serving with.
    return runWith429Retry();
  }

  static formatDisplayName(name: string): string {
    if (name === "opencode-zen") return "Zen";
    if (name === "opencode-zen-go") return "Zen Go";
    if (name === "glm") return "GLM";
    if (name === "glm-coding") return "GLM Coding";
    if (name === "openai") return "OpenAI";
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
}

export class OpenAITimeoutError extends Error {
  constructor(baseUrl: string) {
    super(`Request to OpenAI API timed out. Check your network connection to ${baseUrl}`);
    this.name = "OpenAITimeoutError";
  }
}

export class OpenAIConnectionError extends Error {
  constructor(baseUrl: string, code: string) {
    super(
      `Cannot connect to OpenAI API (${baseUrl}). This may be due to: network/firewall blocking, VPN interference, or regional restrictions. Error: ${code}`
    );
    this.name = "OpenAIConnectionError";
  }
}

// Backward-compatible alias
/** @deprecated Use OpenAIProviderTransport */
export { OpenAIProviderTransport as OpenAIProvider };
