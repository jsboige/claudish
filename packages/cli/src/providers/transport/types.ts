/**
 * ProviderTransport — how to talk to a model API.
 *
 * Owns: auth, endpoint URL, HTTP headers, SSE format, rate limiting, error handling.
 * Does NOT own: message conversion, tool format, pricing (those are ModelAdapter concerns).
 */

/** The wire format used for streaming responses */
export type StreamFormat =
  | "openai-sse"
  | "openai-responses-sse"
  | "gemini-sse"
  | "anthropic-sse"
  | "ollama-jsonl";

/**
 * Exact prompt size from the provider's OWN tokenizer (#674).
 *
 * `exact` is what the engine itself will count for this prompt, chat template
 * included — the only number allowed to decide admission inside the uncertain
 * band (the `/4` estimate spans ×0.57–×3.18 of the real count across the served
 * corpus, so it may only nominate).
 */
export interface ExactPromptCount {
  exact: number;
  /**
   * The engine's own declared window, when the tokenizer endpoint reports it
   * (vLLM's `/tokenize` answers `max_model_len`). Advisory for now: it is
   * logged, never written into the learned-cap store.
   */
  maxModelLen?: number;
}

/**
 * A transport layer for a model API provider.
 *
 * Implementations are lightweight — they contain only the information
 * needed to make HTTP requests to the provider's API. All model-specific
 * transforms (messages, tools, payload shape) live in ModelAdapter.
 */
export interface ProviderTransport {
  /** Internal provider identifier (e.g., "openai", "gemini", "litellm") */
  readonly name: string;

  /** Human-readable name for display (e.g., "OpenAI", "Google Gemini") */
  readonly displayName: string;

  /** Which stream parser to use for this provider's responses */
  readonly streamFormat: StreamFormat;

  /**
   * #686 — this endpoint opted into client attribution. When true, the
   * handler merges `x-claudish-client: <machine>:<workspace>` (plus the
   * client's `x-claudish-machine` verbatim) into the outbound headers.
   * Undefined on every transport that did not opt in — nothing is sent.
   */
  readonly clientAttribution?: boolean;

  /**
   * #909 — this provider's ingress decodes gzipped REQUEST bodies. Set only
   * on profiles whose ingress was probed (matrix on #909); undefined means
   * the body always goes out plain. Governed by CLAUDISH_UPSTREAM_COMPRESS
   * (kill switch) and CLAUDISH_UPSTREAM_COMPRESS_MIN_BYTES (size floor).
   */
  readonly requestCompression?: "gzip";

  /** Get the full API endpoint URL for a request */
  getEndpoint(model?: string): string;

  /**
   * Get HTTP headers (may be async for OAuth token refresh).
   *
   * `claudeRequest` is the ORIGINAL inbound Anthropic-format body, passed so a
   * transport can derive per-conversation headers (OpenAI Codex: the
   * `session-id` cache-affinity header). Optional — the implementers that
   * ignore it are untouched, and internal callers without a request omit it.
   */
  getHeaders(claudeRequest?: any): Promise<Record<string, string>>;

  /**
   * Override the adapter's stream format selection.
   * Only needed for aggregator providers (OpenRouter, LiteLLM) that normalize
   * response formats server-side, regardless of the underlying model.
   * If undefined, the adapter's getStreamFormat() is used.
   */
  overrideStreamFormat?(): StreamFormat | undefined;

  /**
   * Extra fields to merge into the request payload.
   * Used for provider-specific keys like `extra_headers` (LiteLLM),
   * `provider` overrides (OpenRouter), etc.
   */
  getExtraPayloadFields?(): Record<string, any>;

  /**
   * Optional request queue for rate limiting / concurrency control.
   * If provided, the ComposedHandler will call this instead of raw fetch.
   *
   * `opts.busyWaitMs` (#431): bound on the concurrency-slot wait for a CASCADE
   * STEP attempt — on expiry the call rejects with StepBusyError so the
   * cascade can skip forward. #1651: a role NOMINAL attempt carries the
   * operator's `CLAUDISH_NOMINAL_QUEUE_WAIT_MS` when set (same rejection; the
   * handler answers a 529 the relay passes through). Undefined (walk,
   * non-cascade callers, a nominal with the knob unset) keeps the unbounded
   * FIFO. Either way the bound covers the FIRST admission only (CR S1).
   *
   * `opts.livenessProbe` (#1239): the request named itself a liveness probe
   * (`x-claudish-probe: 1`, handlers/shared/liveness-probe.ts). A transport
   * that retries a plain 429 on its own ladder gives the first 429 back AT
   * ONCE instead — the ladder is a wait for a busy provider, like the
   * handler's overload patience, and a probe forgoes both. #1636: it forgoes
   * the concurrency-slot WAIT too. A transport that holds a limiter threads
   * the flag to EVERY admission (`acquire(…, { livenessProbe })`): on a full
   * cap the limiter rejects at once with `ProbeNoSlotError` — no waiter, no
   * upstream call — and on a free slot the probe is admitted like any
   * request. `busyWaitMs` is another thing: the BOUND a normal request's
   * wait may carry.
   *
   * `opts.signal` (#1635): the CLIENT's abort signal at the ADMISSION — every
   * one, the first and each of the ladder's re-admissions — so a capped
   * transport's FIFO never holds a waiter whose client is gone: such a waiter
   * is spliced out and rejects with a MARKED AbortError (`isClientGoneError`)
   * without taking a slot. A signal that is ALREADY aborted at an admission is
   * refused on a FREE slot the same way: the 429 ladder sleeps outside the
   * slot, so the retry of a client that left during that sleep must be
   * refused, not run. It is bound for `stream:true` requests too: it
   * scopes the WAIT only, never the fetch (that scoping is #1209's). Transports
   * without a ConcurrencyLimiter may ignore it; their own fetch closure
   * already refuses for a departed client.
   */
  enqueueRequest?(
    fetchFn: () => Promise<Response>,
    opts?: { busyWaitMs?: number; livenessProbe?: boolean; signal?: AbortSignal }
  ): Promise<Response>;

  /**
   * Optional GATE-ONLY admission (#1568): the transport's concurrency slot,
   * and nothing else.
   *
   * `enqueueRequest` welds two things together — the concurrency gate and the
   * transport's own 429 ladder. A handler that re-issues the SAME upstream
   * request mid-turn (the patient overload backoff, the in-stream rate-limit
   * temporize, the policy-refusal retry, the post-death recovery) wants the
   * first and must not re-enter the second: the two ladders would compound
   * into an unbounded wait. Those sites called the bare fetch closure instead,
   * which took no slot at all — so after #1487 made a slot live until the end
   * of the body, a capped endpoint could carry more than its cap in concurrent
   * generations through the retry paths.
   *
   * Same lease as `enqueueRequest`: where the transport holds the slot for the
   * body, the returned Response carries that hold. A caller that decides not
   * to read a response releases it by name (`releaseHeldSlot`) — the same
   * obligation `enqueueRequest`'s callers already have. Absent on transports
   * that hold no gate, where callers fall back to their bare closure.
   */
  gateRequest?(fetchFn: () => Promise<Response>): Promise<Response>;

  /**
   * Optional exact prompt count from the provider's own tokenizer (#674).
   *
   * vLLM: `POST {root}/tokenize` with `{model, messages[, tools]}` — the chat
   * template is applied server-side, so this counts what the engine will
   * actually admit against, not a re-rendering we guessed at. `tools` MUST be
   * passed when the wire payload carries them: the template renders every
   * schema into the prompt (#1346, measured 01/12: 105 Claude Code tools =
   * 48 815 tokens the messages-only count never saw). Only implemented where a
   * tokenizer endpoint is known to exist; absent everywhere else, which is what
   * keeps #674 inert on every other wire.
   *
   * Contract: NEVER throws and NEVER hangs the turn — a missing route, a
   * timeout, an unreadable body or a non-numeric `count` all resolve to `null`,
   * and `null` must be indistinguishable from this method being absent.
   */
  countPromptTokens?(messages: any[], tools?: any[]): Promise<ExactPromptCount | null>;

  /**
   * Optional auth refresh (e.g., OAuth token rotation).
   * Called once before each request if defined.
   */
  refreshAuth?(): Promise<void>;

  /**
   * Force refresh auth credentials after a 401 response.
   * Used by OAuth providers (Vertex, CodeAssist) to handle token expiry.
   * ComposedHandler calls this automatically on 401 and retries the request.
   */
  forceRefreshAuth?(): Promise<void>;

  /**
   * Optional payload transformation before sending.
   * Used by providers that wrap the payload in an envelope (e.g., CodeAssist).
   * Called after adapter.buildPayload() + adapter.prepareRequest().
   *
   * `claudeRequest` is the ORIGINAL inbound Anthropic-format body: buildPayload
   * is lossy in exactly the direction a transport sometimes needs (the
   * Responses adapter lifts `system` into `instructions` and drops `metadata`,
   * so conversation identity is unreachable from `payload` alone). Optional and
   * second, as upstream MadAppGang #113 shaped it.
   */
  transformPayload?(payload: any, claudeRequest?: any): any;

  /**
   * Extra options to merge into the fetch RequestInit.
   * Used for custom agents (e.g., undici dispatcher with long timeouts for local models).
   * Called once per request — may return per-request values like AbortSignal.
   */
  getRequestInit?(): Record<string, any>;

  /**
   * Dynamic context window discovered at runtime (e.g., from local model API).
   * ComposedHandler calls this after refreshAuth to update TokenTracker.
   */
  getContextWindow?(): number;

  /**
   * Active model name after fallback (e.g., capacity exhaustion triggered a model switch).
   * If set, the composed handler writes this to the token file so the status line
   * shows the actual model being used, not the originally requested one.
   */
  getActiveModelName?(): string | undefined;

  /**
   * Get quota remaining fraction (0-1) for a specific model.
   * Used by Code Assist to surface per-model quota in the status bar.
   */
  getQuotaRemaining?(modelName: string): Promise<number | undefined>;

  /**
   * Optional cleanup on shutdown.
   */
  shutdown?(): Promise<void>;
}
