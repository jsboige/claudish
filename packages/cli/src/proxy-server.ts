import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { isEffortLevel } from "./adapters/base-api-format.js";
import { credentials } from "./auth/credentials/authority.js";
import {
  type ClassifierConfig,
  NO_CLASSIFIER_MODEL_MESSAGE,
  isAutoModeClassifierRequest,
  rewriteClassifierForNative,
} from "./classifier-passthrough.js";
import { type CodeModeSetting, parseCodeModeSetting } from "./code-mode/policy.js";
import {
  appendCapabilityQueryToMessage,
  isCapabilityVocabEnabled,
  liftCapabilityDeclaration,
} from "./fork/capability-vocabulary.js";
import {
  getClientGoneDetection,
  startClientGoneDetectionProbe,
} from "./fork/client-gone-detect.js";
import {
  ARM_TTL_MAX_MS,
  type DelegationOwner,
  type FailoverRole,
  type FailoverRule,
  type FailoverStep,
  NATIVE_BUCKET,
  aliasOnlyExplicitPin,
  buildRequestServingNote,
  buildRequestWalkNote,
  classifyNominalBucket,
  configArmHolding,
  delegationCandidateBound,
  earliestWalledReprobeAt,
  extractSessionKey,
  getArmGraceMs,
  getFailoverRule,
  holdBusyStep,
  initFailover,
  isFailoverActive,
  isQuotaExhaustion,
  isWiringError,
  machineArmBucket,
  machineNominalFor,
  markStepFailed,
  namesShortWindow,
  noteConcreteServed,
  onNominalRefusal,
  onNominalSuccess,
  parseResetAtFromBody,
  providerBucketOf,
  recordServedStepForNotices,
  resetStepSuccess,
  resolveDelegationExcluding,
  resolveDelegationOwner,
  resolveFailoverTargetForSession,
  resolveTransientStep,
  roleFromModelName,
  servedStepForNotices,
  setRoleNominalBucketResolver,
  setRoleNominalResolver,
  stripServingNoticesFromRequestBody,
} from "./fork/failover.js";
// #1055 g2 — harness-lane budget admission, stop and ledger (fork module; all
// paths inert without a lane header AND a configured bar).
import {
  admitLaneBudget,
  laneBudgetRefusalAnthropic,
  laneStopRefusal,
  openLaneBudgetAttempt,
} from "./fork/lane-budget.js";
// Row 9 of the port map (#101): Claude Code's `cch=` per-turn hash opens the
// system prompt, so a prefix-caching backend re-reads the whole prefix every
// turn. transform.ts's stripBillingHeader already runs in step 1 of EVERY
// ComposedHandler request (transformOpenAIToClaude normalizes before any
// adapter shapes the payload — anthropic-compat and Codex included) and never
// for NativeHandler, so upstream cleanliness is transform-guaranteed. What
// this route-level call adds is what main's fork layer carries it for: parity
// of the fork seam, and defense if a handler ever serves `body` without that
// transform step. Native Anthropic traffic keeps the header — it is the party
// the header is for.
import { stripBillingHeaderFromBody } from "./fork/middleware/billing-header-strip.js";
import { collectRoutedBareNames, createProxyAuthMiddleware } from "./fork/middleware/proxy-auth.js";
// #641 blocker-2 port — capture pipeline (fork extension). request-logger owns
// the req-*.json capture, the pinned [Request] stdout line and the per-request
// number (requestNumberFor) the stream parsers correlate their [ttft]/[resp]
// markers and resp-* captures by. hostname-binding supplies the direct-address
// WeakMap, fed in Bun.serve's fetch wrapper below.
import { logRequest } from "./fork/middleware/request-logger.js";
import { createHostnameConfig } from "./fork/server/hostname-binding.js";
// #641 (v15 port) — the idle budget the listener is given. The value and
// the floor it must clear live in fork/server/idle-timeout.ts, with the lift
// that keeps the budget off a request in flight (#2170).
import { SERVER_IDLE_TIMEOUT_S, serveWithIdleLift } from "./fork/server/idle-timeout.js";
import {
  HOPS_HEADER,
  type RelayState,
  forwardToUpstream,
  readRequestBody,
  relayHealthFields,
  requestLoopedBack,
} from "./fork/server/relay.js";
// #2076 — the shutdown admission gate: a request received after the stop
// signal is refused (503) instead of being served and then cut. The rule, its
// bounds and its wording live in fork/server/shutdown-refusal.ts.
import {
  emitShutdownRefusalCount,
  isShutdownRefusedRequest,
  refuseAfterStop,
  shutdownRefuseEnabled,
} from "./fork/server/shutdown-refusal.js";
import { storedKeyProbeHealth } from "./fork/server/stored-key-probe.js";
// #641 G2 — fork/server re-attachment (relay shell). The stream registry feeds
// /health's liveness fields and bounds shutdown by consumable work; relay.ts is
// the sidecar forward path. Both are fork extensions carried onto the branch
// verbatim (see docs/reference/replatform-v14-layer-manifest.md).
import { createStreamTracker, stallThresholdMs } from "./fork/server/stream-registry.js";
import {
  admitSessionBudget,
  openSessionBudgetAttempt,
  sessionBudgetRefusalAnthropic,
} from "./fork/session-budget.js";
import {
  dropWalkHold,
  nominalBucketContended,
  noteNominalOverload,
  readWalkHold,
  readWalkHoldFreshMs,
  readWalkHoldMs,
  walkHoldLastRungAllowed,
  writeWalkHold,
} from "./fork/walk-hold.js";
import {
  type AdvisorPresenceMonitor,
  advisorKeyArmFor,
  createAdvisorPresenceMonitor,
  withAdvisorSwap,
} from "./handlers/advisor-decorator.js";
import {
  type AdvisorRuntime,
  createAdvisorPanelGateway,
} from "./handlers/advisor-panel-gateway.js";
import { shutdownAdvisorChains } from "./handlers/advisor-route-plan.js";
import { bundledTaggedCache } from "./handlers/bundled-tagged-cache.js";
import {
  type ClaudeApiMeter,
  claudeApiContextWindow,
  createClaudeApiMeter,
} from "./handlers/claude-api-meter.js";
import {
  isConnectionWalkClass,
  isOverloadWalkClass,
  setVisionAuthPolicy,
  syncClientAbortSignal,
} from "./handlers/composed-handler.js";
import type { ComposedHandlerOptions } from "./handlers/composed-handler.js";
import { FallbackHandler } from "./handlers/fallback-handler.js";
import type { FallbackCandidate } from "./handlers/fallback-handler.js";
import { ROUTED_HANDLER_KEY_PREFIX, createHandlerSet } from "./handlers/handler-set.js";
import { loadAdvisorSwapConfig } from "./handlers/native-handler-advisor.js";
import { NativeHandler } from "./handlers/native-handler.js";
import { admissionFreezeState } from "./handlers/shared/admission-freeze.js";
import { wrapAnthropicError } from "./handlers/shared/anthropic-error.js";
import {
  API_SPEC_LOGIN_ONLY_SIGNING,
  LOGIN_ONLY_SIGNING,
  type NativeSigning,
  buildForwardRequest,
  inboundAuthHeaders,
  nativeSigningOf,
  recordInboundBody,
  setNativeSigning,
} from "./handlers/shared/anthropic-forward.js";
// #641 G7 — OpenAI-compatible ingress (/v1/chat/completions): the two
// translation directions are fork files carried verbatim from main (they are
// fully self-contained), and the notice policy rides the same
// failover-stream-notice module G5 brought over.
import {
  anthropicMessageToChatCompletion,
  createOpenAIChatStreamFromAnthropic,
} from "./handlers/shared/anthropic-to-openai.js";
import {
  SIGNING_SECRETS_KEY,
  addSigningSecrets,
  createSigningSecrets,
  credentialValuesFromRequest,
  releaseWhenBodyEnds,
} from "./handlers/shared/call-context.js";
// #641 G6 — fork extensions carried onto the branch: the per-session output-token
// ceiling (#317 option B) and the negotiated capability vocabulary (#83). Both
// are INERT without their env knobs, so their presence changes nothing on a
// fleet that never opts in.
// #291 / #1057 — /health publishes the verdict of an ACTUAL write+unlink into
// CLAUDISH_CAPTURE_DIR (async-refreshed cache, never a sync write here).
import { captureBindWriteVerdict } from "./handlers/shared/capture-bind-probe.js";
import { buildClientGoneResponse, isClientGoneResponse } from "./handlers/shared/client-gone.js";
// #2030 — the compaction note (main's #2036 + #2040, ported here): a
// `## Compact Instructions` paragraph appended to a CONDENSATION request's last
// user message — request side only — when the concrete that SERVES is listed in
// `CLAUDISH_COMPACTION_NOTE_MODELS` (unset = inert). Its pattern grammar is the
// shared leaf `model-spec-pattern.ts` (#1751's grammar; #1751 itself is not on
// this base).
import {
  COMPACTION_NOTE_TEXT,
  announceCompactionNote,
  appendCompactionNoteOnce,
  compactionNoteAppliesTo,
  compactionNoteArmed,
  hasClientCompactInstructions,
  isCondensationRequest,
} from "./handlers/shared/compaction-note.js";
// #1695 (v15 port of #1787) — the COUNTS of the config the process actually
// loaded: `/health` `configShape` (numbers only, never a name or a value) and
// ONE console line on a start whose loaded config holds no credentialed
// provider at all. See handlers/shared/config-shape.ts.
import { configShapeOf, configShapeStartupLine } from "./handlers/shared/config-shape.js";
// #565 (port-map row 1) — the admission census and the recoverable-turn
// constructors its refusal answers with. See handlers/shared/context-overflow.ts.
import {
  type ContextAdmissionDecision,
  type DeclaredWindow,
  buildOverflowRecoveryMessage,
  buildOverflowRecoveryStream,
  contextAdmissionDisabled,
  contextAdmissionRefusalText,
  decideContextAdmission,
  initOverflowCapsPersistence,
} from "./handlers/shared/context-overflow.js";
import {
  endpointPrefixOf,
  evaluateEndpointTokenBudget,
  formatBudgetFacts,
  withBudgetRelease,
} from "./handlers/shared/endpoint-token-budget.js";
import {
  NOTICE_CHANNEL_HEADER,
  applyFailoverNotices,
  carryNoticeHeader,
  noticePolicyForIngress,
} from "./handlers/shared/failover-stream-notice.js";
import {
  CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY,
  CLIENT_RESPONSE_FORMAT_CONTEXT_KEY,
  CLIENT_TOOLS_CONTEXT_KEY,
  INGRESS_DEFAULT_LIMIT_CONTEXT_KEY,
  convertOpenAIRequestToAnthropic,
  readClientChatTemplateReasoningEffort,
  readClientResponseFormat,
  readClientTools,
} from "./handlers/shared/format/openai-request-to-anthropic.js";
import { UNHANDLED_ERROR_HEADER } from "./handlers/shared/hop-decision.js";
import { inboundModelPinFor, resolveInboundKeys } from "./handlers/shared/inbound-keys.js";
// #412 — the middleware half of the keyless-exempt marker rode in with G3
// (proxy-auth + relay); this grain wires the RESOLUTION half that refuses a
// keyless request landing anywhere but the native passthrough.
import { isKeylessExempt, keylessRefusalMessage } from "./handlers/shared/keyless-exempt.js";
import { acquireLastStepCapSlot, readLastStepCap } from "./handlers/shared/last-step-rate-cap.js";
import { isLivenessProbe } from "./handlers/shared/liveness-probe.js";
import { type NativePoolScope, setNativePoolScope } from "./handlers/shared/native-account-swap.js";
import {
  guardInboundNativeForward,
  nativeAuthHeaderNames,
  nativeCredentialFromAuthority,
  nativeCredentialRefusalResponse,
  nativeCredentialRefusalShape,
  nativeHeaderNamesLogEnabled,
} from "./handlers/shared/native-credential-guard.js";
// #1839 — the per-request opt-out of model substitution (`x-claudish-no-failover`).
import { isNoFailoverRequest, noFailoverRefusalResponse } from "./handlers/shared/no-failover.js";
import {
  initProxyKeyRotationTracking,
  previousKeyHitsSnapshot,
} from "./handlers/shared/proxy-key-rotation.js";
import { matchesProxyKey, resolveProxyKeys } from "./handlers/shared/proxy-keys.js";
import {
  type RelayLocalMode,
  labelRelayLocalError,
  markRelayLocalAnswer,
  relayLocalAnswerMode,
  relayLocalMode,
  relayLocalWhy,
} from "./handlers/shared/relay-local-answer.js";
import { isContextOverflowError } from "./handlers/shared/request-shape.js";
// #1128 — the concrete that served, published as `x-claudish-served-model`.
// The handler records it on its own Response (composed-handler), the route
// copies it onto the answer the client receives; unmarked responses
// (synthetic answers, refusals, cascade-exhaustion errors) stay unmarked —
// omitted, never guessed.
import {
  carryServedModelHeader,
  withServedModelHeader,
} from "./handlers/shared/served-model-header.js";
import {
  boundedPatienceExhaustedMs,
  concurrencyPatienceDisabled,
  encodeStepSkipHeader,
  isAnnotatedConcurrencyRefusal,
  isConcurrencyRefusalWalk,
  isNominalQueueExpiry,
  markCascadeStepAttempt,
  markCascadeWalkEligible,
  markNominalQueueAttempt,
  markStepSkipEligible,
  patienceRanOn1302,
  readNominalOverflowMs,
  readNominalQueueWaitMs,
  readStepBusyWaitMs,
  readStepSkip,
  stepSkipDisabled,
} from "./handlers/shared/step-skip.js";
import { clearTokenFileTotals } from "./handlers/shared/token-tracker.js";
import {
  carryUpstreamAuthRefusal,
  isUpstreamAuthRefusal,
  relayLocalAuthRefusalMessage,
  upstreamAuthRefusalHop,
} from "./handlers/shared/upstream-auth-refusal.js";
// #1214 — a provider 5xx RELAYED by the hub carries this marker, so a
// relaying sidecar passes it through instead of reading it as the hub's own
// death and replaying locally.
import { carryUpstreamErrorMarker } from "./handlers/shared/upstream-error-marker.js";
import type { ModelHandler } from "./handlers/types.js";
import type { HookEngine } from "./hooks/engine.js";
import { loadHooksOnce } from "./hooks/index.js";
import type { HostMode } from "./hooks/public.js";
import { withHooks } from "./hooks/response-seam.js";
import { getInstanceId } from "./instance-id.js";
import { log, logStderr } from "./logger.js";
import { warmRecommendedModels } from "./model-loader.js";
import { loadConfig } from "./profile-config.js";
import { DISPLAY_NAMES } from "./providers/auto-route.js";
import { bundledProvenance } from "./providers/bundled-list-data.js";
import {
  catalogOrigin,
  ensureCatalogReady,
  implicitAnthropicTierEntry,
  logResolution,
  resolveTargetForCatalog,
  warmCatalog,
} from "./providers/catalog-client.js";
import {
  deriveContextLimits,
  purgeCapsReplacedByDerivation,
} from "./providers/context-limit-derivation.js";
import { getEndpointUnavailableReason } from "./providers/endpoint-diagnostics.js";
import {
  ensureEndpointsRegistered,
  getCustomEndpointResult,
} from "./providers/endpoint-registration.js";
import {
  modelSpecForDisplay,
  modelSpecForMessage,
  parseModelSpec,
} from "./providers/model-parser.js";
import { applyNativePinOverride, pinAfterModelRefusal } from "./providers/native-pin-auto.js";
import {
  claudeSubscriptionSpecRefusal,
  nativeRouteFor,
  proxyRouteDecision,
} from "./providers/native-route.js";
import { PROBE_HOP_ORIGIN_HEADER, probeHopOriginOf } from "./providers/probe-hop-origin.js";
import { describeMissingCredential, getProviderByName } from "./providers/provider-definitions.js";
import {
  rawUrlKey,
  rawUrlSpecRefusal,
  unchosenRawUrlRefusal,
} from "./providers/provider-registry.js";
import {
  describeRoutingRuleProblem,
  loadRoutingRuleSources,
  loadRoutingRules,
  route,
  routingRuleProblems,
} from "./providers/routing-rules.js";
import { getDeclaredContextLimit } from "./providers/runtime-providers.js";
import { shadowedEndpointRefusal } from "./providers/shadowed-endpoint.js";
// #1876 — Anthropic's own subscription gauges, read by the native handler's
// observer (anthropic-usage-watch.ts). Additive on /health; nothing gates on it.
import {
  announcedWallResetFor,
  anthropicUsageHealth,
  clearAnnouncedWallReset,
} from "./providers/transport/anthropic-usage-watch.js";
// #1667 (v15 port) — the Codex weekly bucket as the last `cx@` responses
// reported it (codex-usage-watch.ts). Additive on /health; nothing gates on it.
import { codexUsageHealth } from "./providers/transport/codex-usage-watch.js";
import { discoverProviderProbeModel } from "./providers/transport/provider-model-discovery.js";
import type { ProviderTransport } from "./providers/transport/types.js";
import {
  describeUnknownShortcut,
  isKnownProviderName,
  typedShortcutOf,
} from "./providers/unknown-shortcut.js";
import { RefusingHandler } from "./providers/wire-handler.js";
import {
  WireMarkerError,
  WireMarkerHandler,
  type WireMarkers,
  splitWireMarkers,
} from "./providers/wire-markers.js";
import { createProxyCallerGuard } from "./proxy-caller-guard.js";
import { closeAllEpisodes } from "./recovery/coordinator.js";
import { acquireSigningLease, redactExactValues, redactForClient } from "./redact.js";
import { warmPricingCache } from "./services/pricing-cache.js";
import { resolveTokenFilePath } from "./session/token-file.js";
import { resolveUpstreamUrl } from "./test-upstream.js";
import type { ProxyServer } from "./types.js";
// #1140 — /health names the running build so a relay verification artifact can
// say WHICH code it probed (fleet-rollout rule: read from the live path, never
// from the change's intent). Same value the CLI ships (version.ts is the
// generate-version.ts output the release bumps in lockstep with
// packages/cli/package.json — what CI publishes is what /health answers).
// REVISION names the BUILD (the Dockerfile's CLAUDISH_REVISION arg); VERSION
// cannot tell two fork images apart (no release bumps since 2026-05).
import { REVISION, VERSION } from "./version.js";
// #587/#615 — lag-probe read windows, module-level so the retirement pin can
// shorten them (a 60 s window cannot expire inside a test); /health reads
// these at CALL TIME, never a cached value.
export const lagProbeWindows = { maxMs: 60_000, blockedMs: 300_000 };

/**
 * #1634 — WHICH no-route class this RoutingError is. The message alone cannot
 * tell the explicit no-credential branch from the unknown-provider one (#1534)
 * without re-parsing prose, and on a relay seat that difference is
 * load-bearing: a KNOWN provider without a credential is a fact about WHICH
 * PIPELINE answered (retryable 503, the hub holds the credential), while an
 * UNKNOWN provider name is a wiring fact about the request (terminal 400, a
 * retry-after would send the client back into a request no hub can serve
 * either). Set at the throw sites; the default is the chain-miss class,
 * which `relayLocalRefusal` still matches on the router's own words (#1405).
 *
 * v15 port: this base's §6b has one no-route branch main does not have — the
 * REASON an endpoint recorder left (`getEndpointUnavailableReason`: a malformed
 * base-URL override, a name collision). It is a wiring fact about the endpoint,
 * never a missing credential, so it has its own class, `endpoint-unavailable`.
 */
type RoutingErrorKind =
  | "chain-miss"
  | "explicit-unknown-provider"
  | "endpoint-unavailable"
  | "explicit-no-credential"
  | "url-model";

/**
 * Routing failures are TERMINAL — no provider can serve the request (missing
 * credential, empty chain, unknown model). They must surface to the client as a
 * non-retryable HTTP 400, not a retryable 500: a 500 makes Claude Code loop on
 * "API error · Retrying · attempt N/10" and hide the real cause. Tagging the
 * error lets the request handlers map it to 400 with the actionable message.
 */
class RoutingError extends Error {
  readonly kind: RoutingErrorKind;
  constructor(message: string, kind: RoutingErrorKind = "chain-miss") {
    super(message);
    this.name = "RoutingError";
    this.kind = kind;
  }
}

// #1405 (v15 port) — narrows to RoutingError, not bare Error: the relay-local
// refusal below reads the error's own class, so the route's catch hands it the
// typed value (this base's guard is the function; main's is `instanceof`).
function isTerminalRoutingFailure(e: unknown): e is RoutingError {
  return e instanceof RoutingError;
}

// #1405/#1634 — a RELAY seat that answers locally (its forward fell through,
// or the relay is AUTONOMOUS because the hub looked unreachable) holds no
// credential for a hub-only model BY DESIGN. There, the missing-credential
// RoutingError is a fact about WHICH PIPELINE answered, not about the
// client's request: the terminal 400 (bbb448f6) tells the caller its request
// is invalid, and no Anthropic SDK retries a 400. Answer 503 + retry-after so
// the client retries against a hub that answers. The 400 stays on a plain
// seat (no relay configured), and for every OTHER no-route reason even on a
// relay.
//
// Two classes match:
//   #1405 (chain miss, on the router's own words, `providers/routing-rules.ts`):
//     No credentialed providers in chain for "<model>" (tried: ...)
//   #1634 (explicit, typed): an EXPLICIT provider@model spec whose provider
//     the router KNOWS and this seat holds no credential for — on this fleet
//     `cx@…` is the documented way to reach the codex-lane models and only
//     the hub holds that credential, so the 400 said "the request is
//     invalid" where it meant "the hub did not take this one". Typed on
//     RoutingError.kind, never prose-matched, so the unknown-provider branch
//     (#1534 — a typo in a provider name) and a URL model (custom-url is not
//     a provider name) stay terminal everywhere.
//
// Kill switch CLAUDISH_RELAY_LOCAL_REFUSAL_503, read per request like every
// other switch here: unset = the 503 is ON; "0" = the pre-#1405 terminal 400.
const RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC = 30;
const MISSING_CREDENTIAL_REASON = 'No credentialed providers in chain for "';
// #1634 — the explicit branch's setup advice is stripped from the reason line a
// relay seat shows its client: it is for the machine that OWNS the credential
// (the hub), never for a seat that was never meant to serve the model — the
// same doctrine as #1421's drop of the "claudish login codex" hint. Main
// strips the one shape its hint has (`Set <ENV_VAR> (env, config, or 1Password
// import)`, emitted only for a provider with an API_KEY_MAP entry; a
// registry-only provider carries no advice).
//
// v15 port — this base's §6b appends ONE hint, built by
// `describeMissingCredential`, with a dual-mode shape main's has not
// (`providers/provider-definitions.ts`). In each shape the FIRST sentence is
// the FACT ("No API key for provider …", "No credential for provider …") and
// what follows is the REMEDY for the machine that owns the credential: `Set
// <KEYS> (env, config, or 1Password import)`, `Sign in with \`claudish login
// …\``, `Or set <KEYS> … to use a metered API key instead`, `Get one at
// <url>`. The prefix names the throw site's own two sentences, so the cut
// starts inside the hint and never inside the model name an operator quoted.
// (The function's third shape, a local server "not enabled", never reaches
// §6b: step 5 builds the local handler whatever the config says.)
const EXPLICIT_NO_CREDENTIAL_PREFIX =
  /^Explicit model "[^"]*" could not be routed — its provider has no credential\. /;
const REMEDY_START = /\.\s+(?=(?:Set |Sign in |Or set ))/;

function relayLocalRefusalEnabled(): boolean {
  return (process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 || "").trim() !== "0";
}

/**
 * Decides the #1405 relay-local refusal and builds its message. Returns null
 * (caller keeps its existing mapping) unless a relay is configured, the switch
 * is on, and the failure is the missing-credential class. The message names the
 * model and WHY this seat answered locally, and it deliberately carries no
 * quota-class word (quota, rate limit, exhausted, credit, billing, plan): a
 * relayed 5xx that spoke budget vocabulary would read as a wall somewhere up
 * the chain.
 */
function relayLocalRefusal(
  relay: RelayState | undefined,
  err: RoutingError,
  routingMode: RelayLocalMode | null
): { message: string; model: string; mode: string; retryAfterSec: number } | null {
  if (!relay?.upstream || !relayLocalRefusalEnabled()) return null;
  // #1634 — the explicit no-credential class is TYPED (RoutingError.kind), not
  // prose-matched: the unknown-provider branch (#1534) and a URL model must
  // stay terminal even on a relay seat, and a prose match could not tell them
  // apart. The chain-miss class keeps its #1405 match on the router's own
  // words — it is the only one whose message names the model.
  const explicit = err.kind === "explicit-no-credential";
  let model: string;
  if (explicit) {
    model = /Explicit model "([^"]+)"/.exec(err.message)?.[1] ?? "this model";
  } else if (err.kind === "chain-miss" && err.message.includes(MISSING_CREDENTIAL_REASON)) {
    model =
      /No credentialed providers in chain for "([^"]+)"/.exec(err.message)?.[1] ?? "this model";
  } else {
    return null;
  }
  // #279's loop-back path serves locally with NO forward attempt, so it is
  // neither a fall-through nor AUTONOMOUS — its own label, or an operator reads
  // a forward that never happened (review 04/12). #1963 moved the three modes
  // and their sentences into ONE table (relay-local-answer.ts): the label the
  // same response carries on the wire reads it too.
  //
  // The mode is the one DECIDED AT ROUTING, stored with the mark — the ONLY
  // source here, never a re-read of `relay.alive` (review 24/12): this
  // sentence and the response header are built from one value, so they cannot
  // name two different routes. Both call sites sit after the mark; a null
  // means the request is not a relay-local answer, and there is no refusal.
  if (!routingMode) return null;
  const why = relayLocalWhy(routingMode);
  // The router's own reason, WITHOUT its trailing hint (review 04/12): "Run:
  // claudish login codex" is the wrong advice on a seat that was never meant to
  // serve the model. The reason line stays — it names the chain it tried.
  const reason = relayLocalRefusalReason(err, explicit);
  const message =
    `Relay seat answered "${model}" locally because ${why}, and this seat holds no credential for it. ` +
    `Retry shortly and the hub will serve it. Routing detail: ${reason}`;
  return { message, model, mode: routingMode, retryAfterSec: RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC };
}

// #1963 (A) — the other half of the state #1405 was written for. Its predicate
// is "this seat holds NO credential for the model"; on 23/12 the seat HELD one
// for the chain's last hop (a stored key) and the issuer refuses it. The
// request is answered locally exactly as in #1405, the hop is asked, and its
// terminal answer leaves as the seat's own status — a verdict on the CALLER's
// key, for a model the seat was never meant to serve (58 in a row on ai-01).
//
// The discriminator is TYPED, never the status: `x-claudish-upstream-auth:
// refused`, written by the upstream-envelope site on its own Response (on this
// base the hop's 401 has already been remapped to the terminal 400 — see
// upstream-auth-refusal.ts). A 401 without it is the seat's own answer about
// the caller's request (#412's keyless refusal) and stays terminal. So does
// everything but the marked class: a 403 also carries moderation and region
// refusals, which are facts about the REQUEST — a retry-after there would
// promise a hub answer that cannot exist.
//
// Same answer as #1405 (503 + retry-after, same switch, same vocabulary rule):
// a retry sends the client to a hub that holds a live credential. The hub's
// own 401 — a NOMINAL forward's answer — never passes here: the branch below
// sits after the relay branch, and a forward that answers returns above it.
// That 401 is a fact about the HUB's credential, and the hub is its owner.
function relayLocalAuthRefusal(
  c: Context,
  relay: RelayState | undefined,
  model: string,
  response: Response
): { message: string; model: string; mode: string; hop: string; retryAfterSec: number } | null {
  const mode = relayLocalAnswerMode(c);
  // On a configured relay `mode` is always set before either call site (both
  // sit after the mark), so `!mode` can only be reached with `!relay?.upstream`;
  // dropping the conjunct is an equivalent mutant (review 24/12). Kept as the
  // function's contract — no mark, no refusal.
  if (!relay?.upstream || !relayLocalRefusalEnabled() || !mode) return null;
  if (!isUpstreamAuthRefusal(response)) return null;
  const hop = upstreamAuthRefusalHop(c);
  return {
    message: relayLocalAuthRefusalMessage(model, mode, hop),
    model,
    mode,
    hop: hop ?? "an upstream hop",
    retryAfterSec: RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC,
  };
}

/**
 * The router's own reason line for a relay-local refusal — its first line,
 * never its trailing hint (review 04/12): "Run: claudish login codex" is the
 * wrong advice on a seat that was never meant to serve the model. The reason
 * stays — it names the chain it tried.
 */
function relayLocalRefusalReason(err: RoutingError, explicit: boolean): string {
  const reason = err.message.replace(/^\[Route\]\s*/, "").split("\n")[0];
  if (!explicit) return reason;
  // The explicit branch carries its hint on the SAME line: the advice is for
  // the machine that owns the credential — the hub — never this seat (#1421
  // review 04/12 doctrine). The fact sentence stays; the remedy goes — every
  // remedy shape this base's hint can take, not the `Set` one alone.
  const hint = reason.replace(EXPLICIT_NO_CREDENTIAL_PREFIX, "");
  if (hint === reason) return reason;
  const remedyAt = REMEDY_START.exec(hint)?.index;
  const kept = remedyAt === undefined ? hint : hint.slice(0, remedyAt + 1);
  return `${reason.slice(0, reason.length - hint.length)}${kept}`;
}

/** #299-B: the overload walk's remaining-patience budget, in ms. Default
 * 300 s — by the time a 429/503 overload reaches the walk it has already
 * climbed the transport ladder (~60 s) and a patient wait (~305 s on main),
 * leaving little of the client's own timeout. `0` disables the bound.
 * Read per request (`CLAUDISH_FAILOVER_WALK_BUDGET_MS`). */
const WALK_BUDGET_DEFAULT_MS = 300_000;
function readWalkBudgetMs(): number {
  const raw = Number.parseInt((process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS || "").trim(), 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : WALK_BUDGET_DEFAULT_MS;
}

/**
 * A single slot-routing entry for `claudish serve`. Claude Desktop sends
 * `body.model = <slot>` (a Claude-recognized id it accepts into its picker);
 * we route that to the user's real `model` on `provider`.
 *
 *   provider: a pinned provider slug (canonical BUILTIN_PROVIDERS name, e.g.
 *             "x-ai", "google", "openrouter"), or null/undefined = autoroute
 *             (let claudish's existing auto-chain pick).
 */
export interface SlotRoute {
  model: string;
  provider?: string | null;
}

export interface ProxyServerOptions {
  summarizeTools?: boolean; // Summarize tool descriptions for local models
  quiet?: boolean; // Suppress informational stderr output (e.g., [Auto-route])
  isInteractive?: boolean; // Whether the current session is interactive (gates consent prompt)
  advisorModels?: string[]; // Advisor models from --advisor flag
  advisorCollector?: string | null; // Collector model (null = no synthesis)
  /**
   * Exact slot-id → real-model map for `claudish serve` (Claude Desktop
   * redirect). Consulted BEFORE the substring tier `modelMap` in
   * getHandlerForRequest, so distinct slots that share a tier substring
   * (e.g. two "opus" slots) don't collide. Optional — existing callers
   * leave it undefined and behavior is unchanged.
   */
  slotMap?: Map<string, SlotRoute>;
  /**
   * Slot ids this gateway advertises on `GET /v1/models` (Claude Desktop
   * builds its picker only from a live /v1/models call). These MUST be the
   * Claude-recognized slot ids, not the real model ids. Defaults to [].
   */
  servedSlotIds?: string[];
  /**
   * An ordered, already-credential-filtered candidate list pinned by a PARENT
   * claudish process (`team` / `create_session`), parsed from a `--model`
   * chain value. Element 0 is also the `model` argument, so a chain is opt-in and
   * additive: absent it, routing behaves exactly as before.
   *
   * See step 2a-chain in `getHandlerForRequest` for why this exists and why it is
   * matched before catalog resolution.
   */
  modelChain?: string[];
  /**
   * True when a PARENT claudish pinned `--model` (`--model-pinned`): the chain, or
   * the one spec, is the parent's routing chain for a bare name, so each element
   * is a routed hop. Absent for a model the user typed, `+` chains included: an
   * explicit spec stays explicit, whatever its provider.
   */
  modelChainPinned?: boolean;
  /**
   * True only for a proxy claudish starts to probe hops (`--probe`, the config
   * TUI's probe, MCP `preflight`). Such a proxy honours `PROBE_HOP_ORIGIN_HEADER`:
   * a request marked `routed` names a hop of a bare name's routing chain and is
   * built as step 2c builds one (`hopOrigin: "routed"`). Every other proxy ignores
   * the header, so a client of a proxy serving Claude Code cannot turn an explicit
   * spec into a routed hop.
   */
  probeProxy?: boolean;
  /**
   * True only for a proxy whose one client is claudish itself (MCP `run_prompt`), so
   * a request's model is the caller's choice. A probe proxy counts as one. On every
   * other proxy a request may name a web address only when the launch chose it.
   */
  requestNamesModel?: boolean;
  /**
   * Classifier passthrough (opt-in). When `enabled`, Claude Code's auto-mode
   * permission classifier request (detected by content) is rewritten onto
   * `model` (absent: the newest Sonnet in the cloud models catalog, read per
   * request) and forwarded via the native Anthropic handler (OAuth passthrough),
   * bypassing role-based routing — so the main loop can run on another provider
   * while the safety classifier still runs on a real Claude model. Undefined /
   * disabled by default. See classifier-passthrough.ts.
   */
  classifier?: ClassifierConfig;
  /**
   * `--effort <level>`: pin the reasoning effort verbatim, skipping the
   * per-model catalog clamp. Undefined leaves the clamped mapping untouched.
   */
  effortOverride?: string;
  /**
   * `--model-params k=v[,...]`: extra request params deep-merged into every
   * outbound payload after the adapter has shaped it.
   */
  modelParams?: Record<string, unknown>;
  /**
   * `--pro-on-ultracode`: apply a model's catalog provider-preset while the
   * session is in ultracode. Opt-in; when false the session-event layer does
   * no filesystem work at all.
   */
  proOnUltracode?: boolean;
  /**
   * `--code-mode`: code mode for `openai-codex` (`auto` | `on` | `off`).
   * Absent ⇒ `DEFAULT_CODE_MODE_SETTING` (`auto`).
   */
  codeMode?: CodeModeSetting;
  /**
   * Every `--advisor` member's startup plan and every routed member's chain,
   * built before the port was bound (advisor-route-plan.ts). Present ⇒ the
   * proxy exposes `advisorPanel` and owns the chains: `shutdown` shuts them
   * down. Absent ⇒ no gateway; nothing is planned lazily.
   */
  advisorRuntime?: AdvisorRuntime;
  /**
   * Bind address for the server (default: "127.0.0.1", "0.0.0.0" for Docker).
   * Fork extension (#641 G2): the hub/sidecar containers publish a port, and a
   * hardcoded loopback bind — the upstream default — makes the container
   * unreachable from sibling machines (the CLAUDISH_HOST_PORT lesson).
   */
  hostname?: string;
  /**
   * Sidecar relay state — fork extension (#641 G2). Undefined → this process
   * is the hub: no relay branch is taken and behavior is exactly as before.
   * Set by standalone-proxy.ts from CLAUDISH_RELAY_UPSTREAM; owned by relay.ts.
   */
  relay?: RelayState;
  /**
   * Skip the startup cache warmers (pricing / recommended / catalog). Default
   * false — warm them. A test that stubs `globalThis.fetch` while a warmed
   * proxy runs in the same process must pass true: the warmers dispatch real
   * fetches in the background, and one landing later resolves against
   * whatever stub is installed THEN, poisoning an unrelated suite (measured
   * on this branch: relay.test.ts counting a warmer's call as its own).
   */
  skipBackgroundWarmers?: boolean;
  /**
   * Who signs this launch's native requests (`NativeSigning`): `login-only` for a
   * Claude subscription launch, `launch-key` for the Claude API launch. Absent ⇒
   * `inbound`: the request's own credentials, then `anthropicApiKey`, then the
   * credential authority, for a request that arrived with none.
   */
  nativeSigning?: NativeSigning;
  /**
   * The Claude account pool may sign this launch's native `/v1/messages` requests
   * (`nativePoolScopeFor`). Absent ⇒ it never does.
   */
  nativeAccountPool?: NativePoolScope;
  /**
   * The Claude API launch's main model, the id Claude Code was given. Read only
   * with `launch-key` signing: the meter that records every request the launch's
   * key signs moves the status line's context occupancy on this model's turns.
   */
  claudeApiMainModel?: string;
  /**
   * The /model lineup of a launch with listing entries, and the user's own
   * `modelPicker` rows that are explicit claudish model specs: each row's `model`
   * is a full claudish model spec Claude Code sends verbatim when the user picks it.
   * A request whose model equals one is routed as sent, before the role
   * mappings and the `--model` fallback. Data only; absent on every other launch.
   */
  modelLineup?: ReadonlyArray<{ model: string; label: string }>;
  /**
   * True on a launch with listing entries whose child keeps the user's login
   * and starts on a Claude model or none (`claudeRowsAsPicked`). A Claude-named
   * request that no role mapping caught is sent to the native passthrough as
   * requested, with the launch's signing, never replaced by the `--model`
   * fallback: Claude Code's own `/model` rows run the model the user picked.
   */
  claudeRowsAsPicked?: boolean;
  /**
   * True when the launch opted into billing a native Claude model to the
   * Anthropic API key (`--anthropic-api-billing`). Without it, a request for a
   * native Claude name that this launch's own model mapping chose is signed
   * `login-only`, never with a key.
   */
  apiBillingOptIn?: boolean;
  /**
   * `advisorKeyLookupAllowed(config)`: false (a launch with no main model and no
   * API-billing opt-in) keeps a Claude advisor member off ANTHROPIC_API_KEY on
   * an `inbound` request. Default true.
   */
  advisorKeyLookup?: boolean;
  /**
   * Run hooks on this proxy's `/v1/messages` traffic. Default true. `--probe`
   * passes false: hooks never see probe traffic. Monitor mode and the
   * classifier passthrough never run hooks whatever this says.
   */
  hooks?: boolean;
  /**
   * Which host this process is, for hook loading and `ctx.host.mode`: the
   * interactive launcher, a pane child, `serve`, the MCP server, or other.
   * Default `"other"`. The first proxy of a process decides it.
   */
  hostMode?: HostMode;
  /**
   * The token a caller must present (`proxy-caller-guard.ts`). Only `serve` sets
   * it: its client is given the token separately and never sees `url`, so setting
   * it also accepts the token as `Authorization: Bearer` or `x-api-key`. Absent ⇒
   * a random token per proxy, accepted only in the path, as `url` carries it.
   */
  callerToken?: string;
  /**
   * Which gate guards this proxy (#641 / #2153 arbitration). Default `"caller-token"`:
   *
   * - `"caller-token"` — upstream 15.8.0's contract to the letter: every request
   *   carries the proxy's caller token (`proxy-caller-guard.ts`), a browser
   *   request is refused, CORS is NOT registered, `GET /health` answers the
   *   exact `{"status":"ok"}` to a loopback caller. The CLI session, the MCP
   *   server, the probe proxies and `serve` take it.
   * - `"network"` — the fleet-facing server, `main`'s contract as on v14: no
   *   caller-token guard; the fork's `createProxyAuthMiddleware` (proxy keys and
   *   scoped inbound keys), its CORS registration for the local pane and its
   *   full `/health` body. Only `fork/server/standalone-proxy.ts` (hub and
   *   sidecars) passes it.
   */
  callerAuth?: "caller-token" | "network";
}

/**
 * Ground-truth capture for classifier passthrough. No-op unless the
 * `CLAUDISH_CLASSIFIER_DEBUG` env flag is set. When active, appends the raw
 * model / sampling params / `system` array / relevant headers of an incoming
 * request to a dedicated `logs/classifier-capture.jsonl` file so the auto-mode
 * permission classifier's system marker (and its payload shape) can be verified
 * or discovered. Writes to a purpose-built file — NOT the redacted always-on
 * log — so it never pollutes structural logging. Best-effort; never throws.
 */
let classifierCaptureDirReady = false;
function maybeCaptureClassifierRequest(c: Context, body: any): void {
  if (!process.env.CLAUDISH_CLASSIFIER_DEBUG) return;
  try {
    const dir = join(process.cwd(), "logs");
    if (!classifierCaptureDirReady) {
      mkdirSync(dir, { recursive: true });
      classifierCaptureDirReady = true;
    }
    const record = {
      ts: new Date().toISOString(),
      model: body?.model,
      stream: body?.stream,
      max_tokens: body?.max_tokens,
      temperature: body?.temperature,
      top_p: body?.top_p,
      top_k: body?.top_k,
      thinking: body?.thinking,
      hasTools: Array.isArray(body?.tools) && body.tools.length > 0,
      tool_choice: body?.tool_choice,
      system: body?.system,
      headers: {
        "anthropic-beta": c.req.header("anthropic-beta") ?? null,
        "anthropic-version": c.req.header("anthropic-version") ?? null,
        "x-app": c.req.header("x-app") ?? null,
        authorization: c.req.header("authorization") ? "Bearer <present>" : null,
        "x-api-key": c.req.header("x-api-key") ? "<present>" : null,
      },
    };
    appendFileSync(join(dir, "classifier-capture.jsonl"), `${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostic capture is best-effort — never break the request path.
  }
}

/** What resolving one request's handler found besides the handler itself. */
interface RequestResolution {
  markers?: WireMarkers;
  refusal?: string;
  /** The bare model a `claude@<id>` target is sent as on the native passthrough.
   *  #1855: also the `<id>` of an `anthropic@<id>` request (the spelling's own
   *  wire form, never a version pin). */
  nativeModel?: string;
  /** The request's own signing when it differs from the launch's (`login-only`). */
  signing?: NativeSigning;
}

/**
 * The `created` field (Unix seconds) of every `GET /v1/models` entry. A fixed
 * value: the field is required by the list's shape, no model here has a real
 * creation time, and the `serve` slot list must stay byte-identical.
 */
const MODEL_LIST_CREATED = 1716000000;

/**
 * The native-lane predicate: a bare model name with neither an explicit
 * provider (`@`) nor a vendor path (`/`) prefix. Exported (#636, carried by
 * #641 G2) so the route a role-shaped relay probe takes is pinnable with the
 * SAME predicate the router applies — a re-expressed copy in a test would pin
 * the wrong route. The `noAnthropicDecision` half of #636 lands with the
 * leak-policy reroute grain (this branch has no `CLAUDISH_NO_ANTHROPIC`
 * reroute to extract it from yet).
 */
export function isNativeTarget(target: string): boolean {
  return !target.includes("/") && !target.includes("@");
}

/**
 * #1855 — the Anthropic model id of a request spelled `anthropic@<id>`, or
 * undefined for every other spelling.
 *
 * The prefix names the NATIVE LANE: the client asks for that exact model, with
 * its own credential. It is a client's decision about a model, so it carries no
 * role — no `modelMap` entry, no machine nominal, no cascade, no arm. Measured
 * on the hub, 21/12: `anthropic@claude-sonnet-5-6` was answered by
 * `gpt-6.1-terra` with a 200, because the role is read as a substring of the
 * id, prefix included.
 *
 * The id is passed on verbatim, whatever it is: an id Anthropic does not serve
 * gets Anthropic's own error, never a substitute.
 *
 * v15 port — main's provider guard is dropped, not forgotten. Main returns
 * undefined while `getProviderByName("anthropic")` is defined, so an operator's
 * custom endpoint named `anthropic` keeps its name. This base carries a BUILTIN
 * provider of that name (the Claude API, shortcuts `anthropic@`, `a@`, `api@`)
 * and reserves it: no custom endpoint can own it, and a config entry written on
 * it is refused by `shadowedEndpointRefusal` — before the route decision below.
 * The builtin is exactly what the prefix stops naming. `a@<id>` and `api@<id>`
 * stay on it: #1855 names one spelling.
 *
 * `anthropic/<id>` is NOT this spelling (an OpenRouter vendor path).
 */
export function explicitNativeModel(requestedModel: string): string | undefined {
  const match = /^anthropic@(\S+)$/i.exec(requestedModel);
  return match ? match[1] : undefined;
}

/** #1855's exemption — an `anthropic@<id>` request names a MODEL, not a role —
 *  lives in `roleOfRequest` below, beside #1427's scoped-pin exemption: ONE
 *  definition, read by every site that derives a role, so they cannot drift. */

/** The role set: opus / sonnet / haiku / fable. `fable` was present in the
 *  pre-replatform trunk and #641 B4 restored it here — the fleet is wired for
 *  Fable 5.2 (user 13/11), and a pin that cannot name the slot silently stops
 *  repointing it. `subagent` is not a request keyword: it never names a model.
 *  Mirrors the substring tier match the serving resolution applies at
 *  `resolveHandlerForRequest` and `resolveNominalTarget`, which is also why a
 *  role keyword anywhere in the name counts.
 *  Exported for the ported role-map pins (#1361); main's file carries the same
 *  body as `resolveRoleMappedModel`, exported there too. */
export function resolveRoleMappedTarget(
  requestedModel: string,
  modelMap?: { opus?: string; sonnet?: string; haiku?: string; fable?: string }
): string | undefined {
  if (!modelMap) return undefined;
  const requested = requestedModel.toLowerCase();
  if (requested.includes("opus")) return modelMap.opus;
  if (requested.includes("sonnet")) return modelMap.sonnet;
  if (requested.includes("haiku")) return modelMap.haiku;
  if (requested.includes("fable")) return modelMap.fable;
  return undefined;
}

/**
 * #1427 — is THIS request's model a scoped inbound key's allowlisted explicit
 * pin?
 *
 * The pin is the model's own spelling: the auth middleware marked the raw
 * Request when the scoped key's allowlist named the client's exact
 * `provider@model` (see handlers/shared/inbound-keys.ts), and the mark carries
 * that id. The comparison keeps the pin attached to the model it was granted
 * for — a request whose model differs from the marked one is not pinned.
 */
export function isScopedPinTarget(requestedModel: string, scopedPin?: string | null): boolean {
  return scopedPin != null && scopedPin === requestedModel;
}

/**
 * #1427 — the ROLE of a request whose model is a scoped inbound key's
 * allowlisted explicit pin: NONE.
 *
 * A role is the operator's decision about a LANE — its `modelMap` entry, its
 * cascade, its config-arm. For a scoped key the operator's decision is the
 * ALLOWLIST, and it names the MODEL: so nothing may read a role out of the
 * client's id. `anthropic-payg-coursia@claude-haiku-5-5` carries the `haiku`
 * keyword, and letting that keyword select a role put the request on the
 * fleet's haiku lane (measured on the hub, 04/12: the scoped key
 * `coursia-anthropic` was answered by `mmc@MiniMax-M3.1-Flash` while its own
 * Anthropic PAYG key was never exercised).
 *
 * "No role" also means "no cascade": a scoped key's allowlist is the CEILING
 * of what that consumer may reach (#400 — everything behind a subscription is
 * unreachable by construction), so the request is served by the model it
 * named or fails there. It writes no fleet state either (no arm, no wall, no
 * dwell pin) — a consumer's own meter must not shape the fleet's failover.
 *
 * ONE definition, read by every site that derives a role (the cascade loop,
 * the route-level bucket, the OpenAI ingress) so they cannot drift.
 *
 * #1855 — the same shape, one exemption further: an `anthropic@<id>` request
 * is a CLIENT's decision about a MODEL, so no reader of the role may see one
 * either (no `modelMap` entry, no machine nominal, no cascade, no config-arm).
 * Measured on the hub, 21/12: `anthropic@claude-sonnet-5-6` was answered 200
 * by `gpt-6.1-terra`, and `native-anthropic@claude-haiku-5-5` by
 * `MiniMax-M3.1-Flash` — the role read as a SUBSTRING of the requested id,
 * prefix included.
 */
export function roleOfRequest(
  requestedModel: string,
  scopedPin?: string | null
): FailoverRole | null {
  // #1427 — the operator's allowlist names the MODEL: no role.
  if (isScopedPinTarget(requestedModel, scopedPin)) return null;
  // #1855 — the client's own spelling names the MODEL: no role.
  if (explicitNativeModel(requestedModel) !== undefined) return null;
  return roleFromModelName(requestedModel);
}

/**
 * Native-lane version pin (#218, Epic #641 row 3): which Anthropic model id
 * the body must carry.
 *
 * The role mapping decides the LANE (native vs a budget provider); on the
 * native lane it historically decided nothing else, because `NativeHandler`
 * forwards `payload.model` verbatim and the resolved target never reached the
 * wire. A `modelMap.opus` naming a specific Anthropic version was therefore a
 * no-op on the version axis — measured on main 2026-09-22: the map read
 * `claude-opus-4-8` for weeks while 6 487 consecutive native responses in 48 h
 * were served as `claude-opus-5`, the id the clients named. That is the natural
 * experiment; the entry classified the lane and pinned nothing.
 *
 * This function closes that gap, so `modelMap.opus` means what it reads like:
 * every request the fleet routes to the native lane for a role is served by the
 * version the hub configures, without touching any client's own config.
 *
 * Deliberately narrow — it returns a pin ONLY when all of these hold:
 *  - the role resolves to a mapped target (otherwise there is nothing to pin);
 *  - that target differs from what the client asked for (never rewrite a no-op).
 *    Since #1017 the comparison runs AFTER the #219 override, on the id that
 *    would actually be sent;
 *  - the target is an ANTHROPIC id (`claude-*`). Bare and native are NOT the same
 *    predicate, and conflating them is how this would misfire: the hub's own
 *    `sonnet: "glm-5.3"` is bare too, and is saved today only by resolving to a
 *    remote handler. Drop `glm-5.3` from the routing table and `isNative`
 *    (`!includes("/") && !includes("@")`) calls it native — at which point a pin
 *    without this guard would put `glm-5.3` on the Anthropic wire. Plain
 *    passthrough would have sent a real Claude id, so a loose guard here is
 *    strictly worse than no pin at all. Every native-lane model is `claude-*`;
 *  - the REQUESTED model is bare too, so an explicit `zai@claude-opus-5` — a
 *    deliberate provider route that merely contains a role keyword — is left alone.
 *
 * #1916: `attemptTarget` is the model the attempt really serves when that is not
 * the role's fleet mapping: the requesting machine's own nominal
 * (`CLAUDISH_MACHINE_NOMINAL`), a cascade step, a delegated role. Without it the
 * client's spelling went out: `claude-sonnet`, which Anthropic does not know, or
 * a Fable id on an attempt recorded as Opus.
 *
 * #219: an adopted catalog override (`CLAUDISH_NATIVE_PIN_AUTO=on`) replaces the
 * version within the same family — inert (byte-identical pass-through) unless the
 * watch resolved and adopted a newer id.
 *
 * #1855: an `anthropic@<id>` request always carries `<id>` on the wire. That is
 * the spelling's own wire form, not a version pin; on this base it rides the
 * `claude@<id>` seam (`RequestResolution.nativeModel`), so this function is
 * never consulted for it (it returns undefined for any `@` spec) and the kill
 * switch does not apply.
 *
 * Kill switch `CLAUDISH_NATIVE_MODEL_PIN=0` restores the pre-pin passthrough. It
 * is read per request, on purpose: the same rationale as the thinking flags — the
 * fleet must be able to flip it without restarting the proxy that is at that
 * moment keeping everyone working.
 */
export function resolveNativeModelPin(
  requestedModel: string,
  modelMap?: { opus?: string; sonnet?: string; haiku?: string; fable?: string },
  env: NodeJS.ProcessEnv = process.env,
  attemptTarget?: string
): string | undefined {
  if (env.CLAUDISH_NATIVE_MODEL_PIN === "0") return undefined;
  if (requestedModel.includes("@") || requestedModel.includes("/")) return undefined;
  const roleTarget = attemptTarget ?? resolveRoleMappedTarget(requestedModel, modelMap);
  if (!roleTarget || !roleTarget.startsWith("claude-")) return undefined;
  // #219: an adopted catalog override (CLAUDISH_NATIVE_PIN_AUTO=on) replaces
  // the version within the same family. Inert — byte-identical pass-through —
  // unless the watch resolved and adopted a newer id.
  // #1017: the no-op comparison runs on the OVERRIDDEN target. Comparing the
  // configured one first made the adoption unreachable for the clients that
  // matter most — those asking for exactly the configured version (the whole
  // fleet sent `claude-fable-5-1` against a hub pinned `claude-fable-5-1`).
  const pinned = applyNativePinOverride(roleTarget);
  return pinned === requestedModel ? undefined : pinned;
}

/**
 * #681/#939 — the ONE predicate for "can a NON-sonnet walk JUMP into the sonnet
 * cascade", shared by the two call sites that must never drift apart: the loop's
 * context-skip jump (#681) and the #565 admission census (#939 — the census may
 * only weigh the sonnet path when the jump could actually fire for this
 * request). Conditions, verbatim from the 25/10 arbitration: the walk's role is
 * defined and not already `sonnet` (single jump by construction), a sonnet rule
 * exists with at least one step, and sonnet has a mapped nominal — without one,
 * an unarmed post-jump resolution would target the literal "sonnet" and die at
 * routing, which is worse than the local advance it replaced.
 *
 * The loop additionally requires an actual `reason=context` skip on a non-last
 * step inside the #431 guard — that part is per-attempt state, not a property
 * of the path, so it stays at the loop.
 *
 * v14 note: main threads the post-jump nominal mapping through a
 * `roleOverride` argument of its multi-arg `getHandlerForRequest`; this base
 * swaps at the loop (`serveModel`), so the caller uses `jump.nominal` directly
 * for the post-jump nominal serve — the same value main's
 * `resolveNominalTarget(roleOverride)` lands on.
 */
export function sonnetJumpTarget(
  fromRole: FailoverRole | null | undefined,
  modelMap?: { opus?: string; sonnet?: string; haiku?: string; fable?: string }
): { rule: FailoverRule; nominal: string } | undefined {
  if (!fromRole || fromRole === "sonnet") return undefined;
  const rule = getFailoverRule("sonnet");
  if (!rule || rule.steps.length === 0) return undefined;
  const nominal = modelMap?.sonnet;
  return nominal ? { rule, nominal } : undefined;
}

export async function createProxyServer(
  port: number,
  // Legacy: the OpenRouter key is now resolved through the credential authority
  // (transport getHeaders()), not passed in. Param retained for signature
  // stability; callers may pass undefined.
  _openrouterApiKey?: string,
  model?: string,
  monitorMode = false,
  anthropicApiKey?: string,
  modelMap?: { opus?: string; sonnet?: string; haiku?: string; fable?: string; subagent?: string },
  options: ProxyServerOptions = {}
): Promise<ProxyServer> {
  // Load user-declared custom endpoints from ~/.claudish/config.json and
  // register them in the runtime provider registry so they appear in lookups
  // and handler creation. Runs once per proxy lifetime; idempotent.
  // `configSnapshot` (assigned inside the try below) keeps that ONE read
  // shareable past its block scope — the keyless marking middleware needs the
  // same object, not a second loadConfig() racing a config edit.
  let configSnapshot: ReturnType<typeof loadConfig> | undefined;
  // #660 r1 (learned-caps row, CR c.6801023769) + the #991 follow-up — the
  // learned-caps restore runs FIRST in the boot order (restore → register →
  // derive → purge) and OUTSIDE the config try below. Restore before the
  // derivation and its purge: the restore loads persisted caps into memory
  // (and arms the write-through), the purge then drops every cap a successful
  // derivation contradicts — inverted, the purge would run on an empty store
  // and every stale cap would resurface right after it (pinned end-to-end by
  // proxy-server-learned-caps-boot.test.ts). Outside the try because the caps
  // store has nothing to do with config.json: a config read that fails
  // degrades the ENDPOINTS (builtin set only, the catch below), and it must
  // not also drop the user's learned caps for the whole process lifetime —
  // the exact skip the hoist removed (pinned by
  // proxy-server-learned-caps-config-error.test.ts).
  const capsRestored = initOverflowCapsPersistence();
  log(
    capsRestored.path
      ? `[ContextLimit] learned caps restored n=${capsRestored.loaded} expired=${capsRestored.expired} path=${capsRestored.path}`
      : "[ContextLimit] learned caps are memory-only (CLAUDISH_OVERFLOW_CAPS_PATH unset)"
  );
  try {
    // ONE config read for both halves. The bundled catalog's suppression set is
    // `Object.keys(config.customEndpoints)`, so if the two halves ever read
    // different config objects — or different SCOPES — a user entry could
    // suppress a bundled row without its replacement registering, deleting the
    // provider. Sharing the object here makes that impossible rather than
    // merely unlikely.
    const config = loadConfig();
    configSnapshot = config;
    // Registers the bundled catalog AND the user's own `customEndpoints`, in
    // that order. Both used to happen here, which is why a custom endpoint was
    // invisible to `--probe` and the picker (#192) — those surfaces run before
    // any proxy exists. The count is READ rather than recomputed because the
    // picker or `--probe` has usually latched registration already, and
    // re-running the loader for a log line would re-register every endpoint.
    // `force` is REQUIRED here, and it is not an optimisation to remove.
    //
    // The latch is per-PROCESS, while this function is told a SPECIFIC config
    // and is the authority on what this proxy serves. Without `force`, a proxy
    // started after anything else already registered — the picker, `--probe`,
    // a previous `createProxyServer` in the same process — silently inherits
    // that earlier config and drops every `customEndpoints` entry in this one.
    //
    // Caught by `default-provider-e2e.test.ts` C1, which sandboxes HOME and
    // spins a fresh proxy per test: in isolation it passed, in a full-suite run
    // the endpoint never registered. Before this change the same site called
    // `loadCustomEndpoints(config)` unconditionally, so the behaviour was
    // correct by accident and folding it into the latched seam is what broke it.
    //
    // Cheap to force: sync, one already-loaded config object, an in-binary
    // array, and `registerRuntimeProvider` is an idempotent `Map.set` per name.
    ensureEndpointsRegistered({ config, force: true });
    const customEpResult = getCustomEndpointResult();
    if (customEpResult.registered > 0) {
      log(`[Proxy] Registered ${customEpResult.registered} custom endpoint(s) from config`);
    }
    // #651 (v14 port, landing-gap row 2) — the DECLARED window, derived from the
    // endpoint's own `/v1/models` when it opts in (`deriveContextLimit: true`).
    // Runs AFTER registration so the measured window OVERWRITES the config
    // literal the loader just recorded — the #565 admission census below then
    // weighs what the engine will actually accept. Bounded per endpoint, never
    // throws, and inert when nothing opts in — an endpoint that says nothing
    // boots byte-identically, with zero probes on the wire.
    try {
      const derived = await deriveContextLimits(config);
      if (derived.length > 0) {
        log(
          `[ContextLimit] derivation: ${derived.filter((d) => d.derived).length}/${derived.length} endpoint(s) derived from /v1/models`
        );
      }
      // #660 (v14 learned-caps row) — a restored cap learned under the OLD
      // window must not outlive the measurement that contradicts it: the
      // learned branch is checked before the derived window on main, so a
      // stale cap would keep refusing what the fresh derivation just allowed.
      // The loop lives in purgeCapsReplacedByDerivation (shared with the pin).
      const capsPurged = purgeCapsReplacedByDerivation(derived);
      if (capsPurged > 0) {
        log(
          `[ContextLimit] derivation replaced ${capsPurged} restored learned cap(s) with the measured window`
        );
      }
    } catch (err) {
      // Belt and braces: deriveContextLimits swallows per-endpoint failures, and
      // a probe must never be able to keep the proxy from booting.
      logStderr(
        `[ContextLimit] derivation skipped: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } catch (err) {
    // Config read failure should not crash the proxy — the rest of startup
    // continues and users get the default (builtin-only) set of providers.
    log(
      `[Proxy] customEndpoints load skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // #1695 — the shape of the config THIS process loaded, counted once here
  // from the one snapshot above (never a second loadConfig() racing a config
  // edit). On this base `configSnapshot` is undefined when its read threw: the
  // module reads that as the empty shape (0/0/0), which is what a boot on the
  // builtin-only providers actually holds. `/health` publishes the counts; the
  // line is written ONLY on a start whose loaded config holds no credentialed
  // provider at all — a normal start writes nothing. It goes through
  // `logStderr`, this base's startup-diagnostic channel (the `[Failover]
  // configured=` boot line's), NEVER through `log(line, true)`: that prints to
  // stdout, and this base's probe-proxy contract parses a spawned proxy's
  // stdout as one JSON line (test-helpers/routing-contract-child.ts) — a
  // startup line there fails every routed-hop pin.
  const configShape = configShapeOf(configSnapshot);
  const configShapeLine = configShapeStartupLine(configSnapshot);
  if (configShapeLine) logStderr(configShapeLine);

  // Load the hook engine before any handler is built and before the first
  // request, so no request sees a half-loaded registry. Memoised per process.
  // Monitor mode forwards everything to Anthropic untouched, so it runs no hooks.
  let hookEngine: HookEngine | null = null;
  if (options.hooks !== false && !monitorMode) {
    try {
      hookEngine = await loadHooksOnce({ hostMode: options.hostMode ?? "other" });
    } catch (err) {
      // loadHooksOnce never rejects; same posture as customEndpoints if it did:
      // a broken optional extension is skipped, it never blocks startup.
      log(`[Proxy] hooks load skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  /**
   * `withHooks` goes on the RESOLVED handler, inside the advisor — never inside
   * `getHandlerForRequest` and never on a FallbackHandler candidate, for the same
   * `instanceof` reasons as the advisor below. Not on the classifier passthrough.
   */
  const withRequestHooks = (handler: ModelHandler): ModelHandler =>
    hookEngine ? withHooks(handler, hookEngine) : handler;

  // Resolved BEFORE the handlers are built: NativeHandler needs the accepted
  // proxy keys to swap a cluster-key client credential for the stored
  // Anthropic one (#282/#296/#305 — same wiring as the fork, #641 étape 3).
  // `||`, not `??` (#310 review): compose injects CLAUDISH_PROXY_KEY as
  // `${VAR:-}`, so an unset key arrives as "" — `??` would keep "" as the
  // resolved key (and "" matches nothing) instead of falling back to the
  // config snapshot's key. Same shape as main (`|| loadedConfig.proxyKey`).
  const proxyKeys = resolveProxyKeys(
    process.env.CLAUDISH_PROXY_KEY || configSnapshot?.proxyKey,
    process.env.CLAUDISH_PROXY_KEY_PREVIOUS
  );
  // #439 — while a rotation window is open, count per-bucket hits of the
  // retiring key so the window can be closed by measurement, not by cutting
  // blind (init with an empty previous leaves the tracker inert).
  initProxyKeyRotationTracking(process.env.CLAUDISH_PROXY_KEY_PREVIOUS);

  /**
   * The signing of a native request the routing step left undecided: the
   * launch's `nativeSigning` (which `launchSigningFor` in
   * `launcher/claude-launch.ts` chose), else `inbound`: the request's own credentials, and for a
   * request that arrived with none, this process's key, then
   * ANTHROPIC_API_KEY through the credential authority.
   */
  const defaultRequestSigning = (model: unknown): NativeSigning =>
    options.nativeSigning ?? {
      kind: "inbound",
      fallbackKey: async () => {
        if (anthropicApiKey) return anthropicApiKey;
        try {
          const auth = await credentials.getRequestAuth("native-anthropic", {
            model: typeof model === "string" ? model : "",
          });
          // #641 step 4 — the authority SHAPES the credential: an OAuth token
          // comes back as `authorization: Bearer`, an api key as `x-api-key`
          // (under either letter case). Read both forms, so the shared guard can
          // write the fallback under the header the token class needs.
          return nativeCredentialFromAuthority(auth.headers);
        } catch (err) {
          log(`[Native] no resolvable Anthropic credential: ${err}`);
          return undefined;
        }
      },
    };

  /**
   * Fork (#2153) — what a request that names the Claude API itself
   * (`anthropic@<id>`, #1855) adds to its resolution on a launch whose rule is
   * `login-only`: the MCP server's proxies, the probe proxies, `serve` without
   * the API-billing opt-in, a launch that runs Claude on its login. That rule,
   * marked, so the refusal names the Claude API: the bare name's text advises
   * `anthropic@<id>`, the very spelling such a launch refuses too. Nothing on
   * any other launch — the request keeps the launch's rule unmarked, and
   * `count_tokens` reads its own keyless rule first (#282).
   */
  const apiSpecSigningOn = (
    launch: NativeSigning | undefined
  ): Pick<RequestResolution, "signing"> =>
    launch?.kind === "login-only" ? { signing: API_SPEC_LOGIN_ONLY_SIGNING } : {};

  /**
   * Fork (#282/#296 on the counting path): the `inbound` rule with no fallback
   * key. `count_tokens` is keyless-exempt (`/v1/*`), so with proxy keys
   * configured a request that arrived with no credential of its own is never
   * counted on this process's key: it carries none, and the shared guard
   * refuses it (shape A) with no upstream call.
   */
  const CREDENTIALLESS_SIGNING: NativeSigning = {
    kind: "inbound",
    fallbackKey: async () => undefined,
  };

  // The Claude API launch signs every forwarded request with the user's key, so
  // every one is metered: stats and claudish's cost line, each turn priced by
  // its own model. The pricing lookup is registered first (a local read), or the
  // first turn would be priced at the generic estimate.
  let claudeApiMeter: ClaudeApiMeter | undefined;
  if (options.nativeSigning?.kind === "launch-key") {
    await warmPricingCache();
    const mainModel = options.claudeApiMainModel ?? "";
    claudeApiMeter = createClaudeApiMeter({
      port,
      mainModel,
      contextWindow: mainModel ? claudeApiContextWindow(mainModel) : 0,
    });
  }

  // Define handlers for different roles. Who signs each native request is set
  // on its context (`setNativeSigning`); the handler holds only this process's
  // key — the #282 swap target for a client that authenticated with a proxy
  // key, and the fallback of a request that carries no signing at all.
  const nativeHandler = new NativeHandler(
    anthropicApiKey,
    options.advisorModels,
    options.advisorCollector,
    claudeApiMeter,
    { proxyKeys }
  );

  // #289/#315 — arm the vision fallback's credential sanitizer with the same
  // policy the native lanes use (proxy key swap + foreign-key drop). Unset,
  // NO key can match and an inbound proxy-shaped key would be forwarded.
  setVisionAuthPolicy({ proxyKeys, anthropicApiKey });

  /**
   * The advisor for ANY main model. `withAdvisorSwap` is applied to the RESULT
   * of `getHandlerForRequest` at the request site — never inside it, and never
   * to a FallbackHandler candidate: `FallbackHandler` tests its candidates with
   * `instanceof ComposedHandler`, and `count_tokens` tests the resolved handler
   * with `instanceof NativeHandler`; a wrapper in either place hides them.
   *
   * With the advisor off (no --advisor, no CLAUDISH_SWAP_ADVISOR=1) this
   * returns the handler itself: no swap, no scan, no records (BC20). The
   * monitor branch of `getHandlerForRequest` is untouched; a `--monitor`
   * launch without the advisor never reaches the wrapper.
   */
  const advisorPresence = createAdvisorPresenceMonitor();
  // The advisor panel gateway: an in-process Hono app that is never served,
  // over the chains startup built from the advisor plans. It shares nothing
  // with `app` below — no lease middleware (the gateway owns one lease per
  // call), no `resolveHandlerForRequest` (no monitor branch, slot map or
  // `--model` remap), no advisor wrapper.
  const advisorRuntime = options.advisorRuntime;
  const advisorPanel = advisorRuntime ? createAdvisorPanelGateway(advisorRuntime) : undefined;
  const withAdvisor = (
    handler: ModelHandler,
    signing: NativeSigning,
    presence?: AdvisorPresenceMonitor
  ): ModelHandler =>
    withAdvisorSwap(
      handler,
      loadAdvisorSwapConfig(options.advisorModels, options.advisorCollector),
      {
        presence,
        ...(advisorPanel ? { panel: advisorPanel } : {}),
        claude: {
          // Without a runtime no launch decision exists, so no bearer may sign.
          ...(advisorRuntime ? { childAuth: advisorRuntime.childAuth } : {}),
          // A Claude member's key follows the request's signing: none on the
          // Claude subscription, the launch key on the Claude API launch.
          keyArm: advisorKeyArmFor(signing, { keyLookup: options.advisorKeyLookup !== false }),
        },
      }
    );
  /**
   * Request-shaping options that must reach EVERY ComposedHandler, whatever
   * route built it. Defined once and spread at each construction site (and
   * into `ProfileContext.sharedOpts`) because a handler that misses them makes
   * the flags work on some models and silently not on others.
   */
  const requestShapingOpts: Pick<
    ComposedHandlerOptions,
    "effortOverride" | "modelParams" | "proOnUltracode" | "codeMode"
  > = {
    // Narrowed HERE, not at the CLI: createProxyServer is also entered from
    // `serve` and `team`, so the boundary must validate whoever calls it.
    // A non-canonical value is dropped rather than passed through — it could
    // not reach the wire anyway, and `--model-params` is its escape hatch.
    effortOverride: isEffortLevel(options.effortOverride) ? options.effortOverride : undefined,
    modelParams: options.modelParams,
    proOnUltracode: options.proOnUltracode,
    // Narrowed here for the same reason as effortOverride: `serve` and `team`
    // enter too. Anything but auto/on/off is dropped, which reads as off.
    codeMode: parseCodeModeSetting(options.codeMode),
  };

  // The four handler getters and their caches, built by one factory so the
  // advisor can own a second, isolated set (`requestRole: "advisor"`) without
  // sharing a cached handler, its token tracker or a FallbackHandler's
  // routing position with the main session. This set is the session's own:
  // exactly the options these getters captured before the move.
  const sessionHandlers = createHandlerSet({
    port,
    isInteractive: options.isInteractive,
    quiet: options.quiet,
    summarizeTools: options.summarizeTools,
    requestShapingOpts,
  });
  const {
    localProviderHandlers,
    remoteProviderHandlers,
    openRouter: getOpenRouterHandler,
    poe: getPoeHandler,
    local: getLocalProviderHandler,
    remote: getRemoteProviderHandler,
  } = sessionHandlers;

  // Check if model is a Poe model (has poe: prefix)
  const isPoeModel = (model: string): boolean => {
    return model.startsWith("poe:");
  };

  // Direct-provider catalog warmup (LiteLLM, Zen, Zen Go) was removed in
  // commit 5 of the model-catalog and routing redesign. The one catalog claudish
  // fetches is the cloud models catalog, warmed below (`warmCatalog`); every
  // provider's wire id comes from its connections (`resolveExternalId`).

  // Load effective routing rules once at startup: the USER's global config +
  // local config (local wins), and nothing else — there is no shipped table any
  // more. The routing engine consults these via route() for every bare-name
  // request, and falls through to the catalog-gathered chain when none matches.
  const routingRuleSources = loadRoutingRuleSources();
  const effectiveRoutingRules = loadRoutingRules(routingRuleSources);
  // Problems in those rules, reported ONCE, here: before Claude Code owns the
  // terminal, and through logStderr, which the quiet flag and a diagnostics pane
  // both govern. `loadRoutingRules` prints nothing, because it also runs inside the
  // config TUI and the `--probe` TUI (and on every `route()` call). The custom and
  // bundled endpoints were registered above, so a rule naming one is not reported
  // as an unknown provider.
  for (const problem of routingRuleProblems(routingRuleSources)) {
    logStderr(`Warning: ${describeRoutingRuleProblem(problem)}`);
  }
  // Cache fallback handlers by target model string. No TTL: claudish is ephemeral
  // per session, so env changes (new API keys) take effect on next session start.
  // The one invalidation is a chain built from the bundled recommended list.
  const fallbackHandlerCache = bundledTaggedCache(new Map<string, ModelHandler>());

  // Detect the invocation mode for a given target model string.
  // Used to populate stats: how did the user specify this model?
  const detectInvocationMode = (
    target: string,
    wasFromModelMap: boolean
  ): ComposedHandlerOptions["invocationMode"] => {
    if (wasFromModelMap) return "model-map";
    if (!target) return "auto-route";
    const parsedSpec = parseModelSpec(target);
    if (parsedSpec.isExplicitProvider) {
      // Check if this came from env var (CLAUDISH_MODEL or ANTHROPIC_MODEL)
      const envModel = process.env.CLAUDISH_MODEL || process.env.ANTHROPIC_MODEL;
      if (envModel && (target === envModel || parsedSpec.model === envModel)) {
        return "env-var";
      }
      return "explicit-model";
    }
    return "auto-route";
  };

  // `+mode` / `#speed` markers ride on the model spec (`oai@gpt-6-sol+pro#fast`).
  // They are split off the resolved target once, here: everything below sees
  // the model alone, and the markers travel with the REQUEST
  // (`wireMarkerContext`), never with a cached handler or in a body.
  //
  // `probeHopOrigin` is the probe's routed-hop mark, already filtered through
  // `probeHopOriginOf`: always absent on a proxy that is not a probe proxy.
  //
  // `resolved.nativeModel` is set when the target was a `claude@<id>` spec (or
  // an `anthropic@<id>` request, #1855): the
  // native passthrough forwards the request's own model, so the caller rewrites
  // it to the bare `<id>` before the handler sees it (Anthropic answers a
  // `claude@` string with a 400).
  const getHandlerForRequest = async (
    requestedModel: string,
    probeHopOrigin?: "routed",
    resolved?: { nativeModel?: string; signing?: NativeSigning },
    opts?: { machine?: string | null; concrete?: boolean }
  ): Promise<ModelHandler> => {
    const out: RequestResolution = {};
    const handler = await resolveHandlerForRequest(requestedModel, out, probeHopOrigin, opts);
    if (out.refusal) return new RefusingHandler(out.refusal);
    if (resolved && out.nativeModel) resolved.nativeModel = out.nativeModel;
    if (resolved && out.signing) resolved.signing = out.signing;
    return out.markers && (out.markers.mode || out.markers.speed)
      ? new WireMarkerHandler(handler, out.markers)
      : handler;
  };

  /** The routed-hop mark of one request: honoured on a probe proxy, absent anywhere else. */
  const requestProbeHopOrigin = (c: Context): "routed" | undefined =>
    probeHopOriginOf(c.req.header(PROBE_HOP_ORIGIN_HEADER), options.probeProxy);

  /**
   * Resolve ONE attempt's handler the way upstream's route resolves a request
   * — with the probe's routed-hop mark and the resolution's other findings —
   * and put that attempt's native signing on the context. On this base the
   * cascade loop (`handleWithCascade`) is where every attempt is resolved, so
   * what upstream's route applies once per request is applied per attempt:
   * `nativeModel` (the bare id a `claude@<id>` target is sent as) is returned
   * for the caller to rewrite `body.model` with, and `signing` (when it differs
   * from the launch's rule) is set here.
   */
  const resolveAttempt = async (
    c: Context,
    target: string,
    resolved: RequestResolution,
    opts?: { machine?: string | null; concrete?: boolean }
  ): Promise<ModelHandler> => {
    const handler = await getHandlerForRequest(target, requestProbeHopOrigin(c), resolved, opts);
    setNativeSigning(c, resolved.signing ?? defaultRequestSigning(target));
    return handler;
  };

  /** Every listed spec of this launch's /model lineup, matched exactly. */
  const lineupSpecs = new Set((options.modelLineup ?? []).map((row) => row.model));

  /** True for a spelling the LAUNCH chose itself: a /model row it lists, or a
   *  slot id it maps. #1855 exempts only a spelling the client brings on its
   *  own; a listed one keeps the base's behaviour whole — its route (2-lineup
   *  and 2a below) and its role. Measured on the pristine base: a listed
   *  `anthropic@claude-haiku-5-5` with haiku config-armed is served by the
   *  role's cascade step. That stays so. */
  const launchListed = (requestedModel: string): boolean =>
    lineupSpecs.has(requestedModel) || options.slotMap?.has(requestedModel) === true;

  /** The role the request machinery reads for a model as the client spelled
   *  it: none for a scoped inbound key's allowlisted pin (#1427), none for an
   *  `anthropic@<id>` brought on its own (#1855), the base's for a spelling the
   *  LAUNCH lists — a listed spelling is the launch's own decision about a
   *  lane, so it keeps the base's role whole. */
  const roleOfSpelledRequest = (
    requestedModel: string,
    scopedPin?: string | null
  ): FailoverRole | null => {
    if (isScopedPinTarget(requestedModel, scopedPin)) return null;
    if (launchListed(requestedModel)) return roleFromModelName(requestedModel);
    return roleOfRequest(requestedModel, scopedPin);
  };

  /** The web addresses this launch chose (`rawUrlKey`); a request may name no other. */
  const chosenRawUrls = new Set(
    [
      model,
      ...(options.modelChain ?? []),
      ...Object.values(modelMap ?? {}),
      ...[...(options.slotMap?.values() ?? [])].map((slot) =>
        slot.provider ? `${slot.provider}@${slot.model}` : slot.model
      ),
    ].map((spec) => (spec ? rawUrlKey(spec) : null))
  );

  const resolveHandlerForRequest = async (
    requestedModel: string,
    out: RequestResolution,
    probeHopOrigin?: "routed",
    /** #1490/#1916 — `machine`: the X-Claudish-Machine whose machine nominal
     * applies (nominal attempts only). `concrete`: the target is already the
     * concrete the attempt serves (a cascade step, a fleet nominal, a machine
     * override) — skip the request-side mapping (main's forceTarget seam). */
    opts?: { machine?: string | null; concrete?: boolean }
  ): Promise<ModelHandler> => {
    // 1. Monitor Mode Override
    if (monitorMode) return nativeHandler;

    // 2. Resolve target model based on mappings or defaults
    // Priority: exact slot map > role mappings > default model (--model) > requested model (native)
    let target = requestedModel;
    let wasFromModelMap = false;
    // True when this launch's configuration (slot map, role mapping or --model)
    // chose the target, rather than the request passing its own model through.
    let targetFromLaunch = false;

    // 2-lineup. A /model pick of a listed model spec is routed as sent. Checked
    // before the slot map, the role mappings (whose substring match would catch
    // `or@anthropic/claude-opus-5` as `opus`) and the `--model` fallback (which
    // would replace the pick with the start model).
    const lineupMatched = lineupSpecs.has(requestedModel);

    // 2a. Exact slot-id map (claudish serve / Claude Desktop redirect).
    // Claude Desktop sends body.model = a Claude-recognized SLOT id; route it
    // to the real model the user assigned that slot. Checked BEFORE the
    // substring tier match below so two slots sharing a tier substring
    // (e.g. claude-opus-4-1 + claude-opus-4-20250514) route distinctly
    // instead of colliding. Rewrite `target` and fall through to the existing
    // pipeline (explicit-provider path for pinned, auto-route + catalog
    // resolution for null-provider, native passthrough for claude-* reals).
    let slotMatched = false;
    const slot = lineupMatched ? undefined : options.slotMap?.get(requestedModel);
    if (slot) {
      target =
        slot.provider != null && slot.provider !== ""
          ? `${slot.provider}@${slot.model}`
          : slot.model;
      slotMatched = true;
      targetFromLaunch = true;
    }

    // 2-claude-row. On a launch that lists providers and keeps the user's login
    // with a Claude start model (or none), a Claude-named request is a row the
    // user picked in /model: the `--model` fallback below must not replace it.
    // A role mapping still catches it first.
    const claudeRowPicked =
      options.claudeRowsAsPicked === true && nativeRouteFor(requestedModel) !== null;

    const req = requestedModel.toLowerCase();
    // #1855 — `anthropic@<id>`: the client named a model on the native lane.
    // Neither the role mapping (a substring match, prefix included) nor the
    // `--model` fallback may touch it. Only the client's own spelling: a
    // target the LAUNCH chose (slot, /model pick, cascade step, machine or
    // fleet nominal, `concrete`) keeps the base's behaviour whole — its route
    // and its role (`roleOfSpelledRequest`).
    const explicitNativeRequest =
      slotMatched || lineupMatched || opts?.concrete ? undefined : explicitNativeModel(target);
    if (slotMatched || lineupMatched || opts?.concrete || explicitNativeRequest !== undefined) {
      // Slot map already set `target`, the request names a listed spec, the
      // caller handed a concrete attempt target (forceTarget seam, #1490/#1916),
      // or the request is an `anthropic@<id>` spelling (#1855) — skip the
      // substring tier match and the --model fallback entirely so they can't
      // override it.
    } else if (modelMap) {
      // Role-specific mappings take highest priority
      if (req.includes("opus") && modelMap.opus) {
        target = modelMap.opus;
        wasFromModelMap = true;
      } else if (req.includes("sonnet") && modelMap.sonnet) {
        target = modelMap.sonnet;
        wasFromModelMap = true;
      } else if (req.includes("haiku") && modelMap.haiku) {
        target = modelMap.haiku;
        wasFromModelMap = true;
      }
      // Default model (--model) is fallback for all roles, except a picked
      // Claude row, which runs as requested with the launch's signing.
      else if (model && !claudeRowPicked) target = model;
      targetFromLaunch = wasFromModelMap || (Boolean(model) && !claudeRowPicked);
    } else if (model && !claudeRowPicked) {
      // No role mappings at all - use default model
      target = model;
      targetFromLaunch = true;
    }

    // #1490 — the machine nominal the request resolves to, if any: its own
    // nominal, mapped (`mapped: true`), exactly as a modelMap entry would.
    if (!slotMatched && !lineupMatched && !opts?.concrete && opts?.machine !== undefined) {
      const machineNominal = machineNominalForRequest(requestedModel, opts.machine);
      if (machineNominal) {
        target = machineNominal;
        wasFromModelMap = true;
        targetFromLaunch = true;
      }
    }

    // A probe's routed mark applies to the spec the probe sent, never to one a
    // slot, role or default model put in its place.
    const requestHopOrigin: "routed" | undefined =
      probeHopOrigin && !slotMatched && !wasFromModelMap && target === requestedModel
        ? probeHopOrigin
        : undefined;

    // A `claude@` spec is checked whole, before its markers are split off: the
    // Claude subscription honours no marker, no `:N` and no chain, and a
    // `claude@` whose inner name Claude Code does not own is served by nothing.
    // Refused here, it never reaches the routing below.
    const claudeRefusal = claudeSubscriptionSpecRefusal(target);
    if (claudeRefusal) {
      out.refusal = claudeRefusal;
      return nativeHandler;
    }
    // A spec on a custom endpoint name a Claude builtin took over would reach
    // the builtin, not the user's endpoint: refused, naming the rename.
    const shadowed = shadowedEndpointRefusal(
      options.modelChain && target === options.modelChain[0] ? options.modelChain : [target]
    );
    if (shadowed) {
      out.refusal = shadowed;
      return nativeHandler;
    }
    // A web address that names no model has no handler of its own and would reach
    // the OpenRouter step below; one with a password or query would be printed
    // with it. Refused before anything routes or logs the target.
    const rawUrlRefusal = rawUrlSpecRefusal([target]);
    if (rawUrlRefusal) {
      out.refusal = rawUrlRefusal;
      return nativeHandler;
    }
    const rawUrl = rawUrlKey(target);
    if (
      rawUrl !== null &&
      !chosenRawUrls.has(rawUrl) &&
      !options.requestNamesModel &&
      !options.probeProxy
    ) {
      out.refusal = unchosenRawUrlRefusal(target);
      return nativeHandler;
    }
    if (slotMatched && !options.quiet) {
      logStderr(`[Serve] slot ${requestedModel} → ${modelSpecForDisplay(target)}`);
    }

    try {
      const markers = splitWireMarkers(target);
      if (markers.mode || markers.speed) {
        out.markers = markers;
        target = markers.spec;
      }
    } catch (err) {
      if (err instanceof WireMarkerError) {
        out.refusal = err.message;
        return nativeHandler;
      }
      throw err;
    }

    // #1855 — `anthropic@<id>`: the native lane, as named. Decided before any
    // routing entry. The bare id rides the `claude@<id>` seam (`nativeModel`):
    // every caller that rewrites the wire model for that target does the same
    // for this one, and the #218 version pin — undefined for any `@` spec —
    // stays out of it. Placed after the marker split and the shadowed-name
    // refusal: an operator's endpoint named `anthropic` keeps its rename hint
    // instead of a silent native serve, and what the split took off the spec
    // is refused below, not honoured. The signing is the launch's rule, as for
    // a bare native id (a proxy-key client is swapped to the stored key, #282
    // — the pass-through's own guard).
    if (explicitNativeRequest !== undefined) {
      const spelled = `anthropic@${explicitNativeRequest}`;
      // A `+mode` / `#speed` marker or a `:N` suffix cannot be honoured by a
      // lane that forwards the request as it is: refused with the reason,
      // never dropped — this base's rule for `claude@` (native-route.ts).
      // Measured on the pristine base: a bare `claude-haiku-5-5+pro` goes to
      // Anthropic with the marker still in the id.
      const refusal =
        out.markers?.mode || out.markers?.speed
          ? `${spelled}: anthropic@ names the native lane, which forwards the request as it is, so claudish's speed and mode markers cannot apply to it — send the setting in the request body, or name the model without its marker`
          : /:\d+$/.test(explicitNativeModel(target) ?? "")
            ? `${spelled}: anthropic@ names the native lane, which serves the request as it is; it takes no :N concurrency suffix`
            : undefined;
      if (refusal) {
        out.refusal = refusal;
        return nativeHandler;
      }
      // Defined: the split only stripped what follows the id.
      out.nativeModel = explicitNativeModel(target) as string;
      // The signing is the launch's rule, marked where that rule is
      // `login-only` (`apiSpecSigningOn`).
      Object.assign(out, apiSpecSigningOn(options.nativeSigning));
      return nativeHandler;
    }

    const invocationMode = detectInvocationMode(target, wasFromModelMap);

    // A parent's pin is a routed hop however many elements it has: the parent
    // routed a bare name and handed the result down. Only the flag the parent
    // sets says so; a spec the user typed, alone or in a `+` chain, is explicit.
    const pinnedHopOrigin: "routed" | undefined = options.modelChainPinned ? "routed" : undefined;
    const isPinnedSingleSpec =
      pinnedHopOrigin !== undefined && !options.modelChain && target === model;

    // 2a-chain. A `+` CHAIN, pinned by a parent process or typed by the user.
    //
    // `team` / `create_session` resolve the route in the parent and spawn
    // the child with explicit specs, because a bare name would make the child
    // re-resolve credentials and open its own 1Password client — one dialog per
    // child instead of one per run (auth/credentials/prehydrate.ts). The cost used
    // to be that "explicit" also means "exactly one candidate": step 2c below is
    // the only place a FallbackHandler is built, it runs only for names the child
    // routes itself, and `isRetryableError` has no other caller. So a spawned child
    // could not fall through on a spent subscription, a rotated key, or a provider
    // that rejects the request shape — failures an interactive run recovers from.
    //
    // The parent now pins the WHOLE credential-filtered chain and this branch
    // rebuilds the FallbackHandler from it. Every element is explicit, so no
    // element re-routes and no SDK client is ever built; and the parent's
    // `route()` already called `credentials.isAvailable()` on each candidate,
    // which write-throughs each resolved op:// key into the env this process
    // inherited — so every candidate here resolves from env at step 1.
    //
    // Matched BEFORE 2b, against the UNRESOLVED target: 2b rewrites the primary to
    // its canonical wire id, so a post-2b comparison against `modelChain[0]` would
    // stop matching for exactly the models whose id needs resolving. Each element
    // gets the same catalog treatment individually, inside the loop.
    //
    // Only the default `--model` carries a chain; a role-mapped target (opus /
    // sonnet / haiku) does not equal `modelChain[0]` and falls through untouched.
    //
    // Elements are routed hops only for a parent's pin (`modelChainPinned`). A
    // chain the user typed is a list of explicit specs, each held to the explicit
    // rule; a one-spec pin takes the ordinary path below with the same origin.
    if (options.modelChain && options.modelChain.length > 1 && target === options.modelChain[0]) {
      const cacheKey = `chain:${options.modelChain.join("+")}`;
      const cached = fallbackHandlerCache.get(cacheKey);
      if (cached) return cached;

      await ensureCatalogReady(5000);
      const originAtStart = catalogOrigin();
      const candidates: FallbackCandidate[] = [];
      for (const spec of options.modelChain) {
        const parsed = parseModelSpec(spec);
        const resolvedSpec = resolveTargetForCatalog(
          spec,
          parsed.isExplicitProvider,
          parsed.model,
          parsed.provider
        ).target;
        const handler =
          parsed.provider === "openrouter"
            ? getOpenRouterHandler(resolvedSpec, invocationMode, !pinnedHopOrigin)
            : ((await getRemoteProviderHandler(resolvedSpec, invocationMode, pinnedHopOrigin)) ??
              getLocalProviderHandler(resolvedSpec, invocationMode));
        // A candidate that cannot be built is DROPPED, never fatal: the parent
        // credential-filtered this chain, so a miss here means the child's view
        // differs (a provider it cannot construct), and the remaining candidates
        // are still strictly better than failing the request.
        if (handler) {
          candidates.push({
            name: DISPLAY_NAMES[parsed.provider] ?? parsed.provider,
            provider: parsed.provider,
            handler,
          });
        }
      }

      if (candidates.length > 0) {
        const resultHandler =
          candidates.length > 1 ? new FallbackHandler(candidates) : candidates[0].handler;
        fallbackHandlerCache.set(cacheKey, resultHandler, originAtStart);
        if (!options.quiet && candidates.length > 1) {
          logStderr(
            `[Route] ${candidates.length} pinned providers for ${target}: ${candidates.map((c) => c.name).join(" → ")}`
          );
        }
        return resultHandler;
      }
      // Nothing built — fall through to the ordinary pipeline, which will report
      // the real reason for the primary spec.
    }

    // 2b. Catalog resolution — map the typed name to the provider's own wire id.
    //
    // Runs for EVERY provider, not just OpenRouter. It is one `aggregators[]`
    // lookup, so it answers `mm@minimax-m2.5` → `MiniMax-M2.5` (MiniMax's own
    // api_official spelling, and their API is case-sensitive) with the same code
    // path that already handled `or@qwen3-coder-next`. Gating it to one provider
    // was why every other provider grew its own bespoke translation. An id the
    // connection's effort map (`modelIdEffort`) publishes is kept as typed. For a
    // base name the lookup returns the base wire id; the effort-specific id is
    // picked later from the effort map (`chooseConnectionModelId`).
    //
    // Safe to run unconditionally: a model the catalog doesn't know — a local
    // GGUF, a custom endpoint's private id — resolves to null and passes
    // through unchanged. Providers that ALSO resolve live (against Antigravity's
    // dynamic models catalog) are unaffected: they re-resolve an exact id to
    // itself.
    //
    // ONLY for an EXPLICIT `provider@model` spec. The rewrite emits a
    // `provider@model` string, and for a BARE name `parsedTarget.provider` is the
    // provider auto-DETECTED from the name — so rewriting a bare name manufactures
    // an explicit spec out of a user request that had none. Step 2c then reads
    // `isExplicitProvider === true`, skips routing entirely, and the model goes to
    // the auto-detected provider with the whole subscription chain unconsulted.
    //
    // This bit exactly one family, which is why it survived: the rewrite only fires
    // when `wasResolved` is true, i.e. when the canonical id DIFFERS from what the
    // user typed — and MiniMax is the only family whose wire id differs by case
    // (`minimax-m2.5` → `MiniMax-M2.5`). Measured across glm-5.2, kimi-k2.7, k3,
    // deepseek-v3.2, grok-4.5, gpt-5.6-sol, gemini-3.6-flash and qwen3.7-plus: all
    // pass through unchanged and keep their chains. Bare `minimax-m2.5` became
    // `minimax@MiniMax-M2.5` and went straight to the METERED MiniMax API, past
    // both `minimax-coding` and `opencode-zen-go`. The user-visible symptom was a
    // subscription-covered model billing per token — or reporting no balance.
    //
    // Nothing is lost by skipping it here: the chain resolves each candidate's wire
    // id itself. `buildRoutingChain` calls `resolveExternalId(modelName, provider)`
    // per candidate, which is the same catalog lookup done PER PROVIDER instead of
    // once against a guessed one — that is what yields `mm@MiniMax-M2.5` for the
    // MiniMax candidate and `zengo@minimax-m2.5` for Zen Go in the same chain, two
    // spellings this single rewrite could never produce.
    {
      const parsedTarget = parseModelSpec(target);
      // `claude@<id>` is the native decision of `<id>`: Claude Code serves it, so
      // there is no wire id to look up.
      if (parsedTarget.isExplicitProvider && proxyRouteDecision(target).type !== "native") {
        await ensureCatalogReady(5000);
        const outcome = resolveTargetForCatalog(
          target,
          parsedTarget.isExplicitProvider,
          parsedTarget.model,
          parsedTarget.provider
        );
        if (outcome.resolution)
          logResolution(parsedTarget.model, outcome.resolution, options.quiet);
        target = outcome.target;
      }
    }

    // 2c. The routing chain for a bare name
    // When no explicit provider@ prefix is given, `route()` calculates the chain:
    // the user's own rules (loaded once above), else the candidates the cloud
    // models catalog publishes plus the fallback hop, each kept only when it has
    // a credential and the account does not deny the model. The kept hops are
    // wrapped in a FallbackHandler.
    // `proxyRouteDecision` IS this gate: only a `bare` target is routed. Every
    // other decision falls through to steps 3-7 below.
    {
      const decision = proxyRouteDecision(target);
      // `claude@<id>`: the Claude subscription, on the native passthrough with the
      // request's model rewritten to the bare `<id>`. A bare native name reaches
      // the same handler at step 6.
      if (decision.type === "native" && parseModelSpec(target).isExplicitProvider) {
        out.nativeModel = decision.route.modelSpec;
        // `claude@` names the Claude subscription: never signed with a key,
        // whatever the launch.
        out.signing = LOGIN_ONLY_SIGNING;
        return nativeHandler;
      }
      if (decision.type === "bare") {
        const cacheKey = `fallback:${target}`;
        const cachedChain = fallbackHandlerCache.get(cacheKey);
        if (cachedChain) return cachedChain;

        // Ensure catalog is warm before route() builds OpenRouter modelSpecs.
        await ensureCatalogReady(5000);
        const originAtStart = catalogOrigin();

        // "resolve": rules alone make route() read no default provider, and this
        // decision needs the machine's setting. Asked per decision, so a key added
        // mid-session counts for a name not yet in the handler cache.
        const plan = await route(decision.model, effectiveRoutingRules, "resolve");
        if (plan.kind === "ok") {
          const chain = [plan.primary, ...plan.fallbacks];
          const candidates: FallbackCandidate[] = [];
          for (const candidate of chain) {
            let handler: ModelHandler | null = null;
            if (candidate.provider === "openrouter") {
              handler = getOpenRouterHandler(candidate.modelSpec, invocationMode);
            } else {
              handler = await getRemoteProviderHandler(
                candidate.modelSpec,
                invocationMode,
                "routed"
              );
            }
            if (handler) {
              candidates.push({
                name: candidate.displayName,
                provider: candidate.provider,
                handler,
              });
            }
          }

          if (candidates.length > 0) {
            const resultHandler =
              candidates.length > 1 ? new FallbackHandler(candidates) : candidates[0].handler;

            fallbackHandlerCache.set(cacheKey, resultHandler, originAtStart);

            const routeSource =
              originAtStart === "bundled"
                ? ` (bundled recommended list, ${bundledProvenance()?.generationId ?? "unknown"})`
                : "";
            const routeLine = `[Route] ${candidates.length} ${candidates.length === 1 ? "provider" : "providers"} for ${decision.model}: ${candidates.map((c) => c.name).join(" → ")}${routeSource}`;
            if (!options.quiet && candidates.length > 1) {
              logStderr(routeLine);
            } else {
              // The debug log gets the chain even when stderr does not: a single
              // hop, or a quiet `-p` run. Without it a request that went to the
              // fallback hop alone left no line naming the provider it used.
              log(routeLine);
            }
            return resultHandler;
          }
        } else {
          // No routable provider for a bare model name. Routing is fully
          // data-driven now (the user's own rules, else the cloud models
          // catalog) — if the chain is empty and credential filtering produces
          // nothing, that is what the data says. Throw so the request handler
          // surfaces a clean error instead of silently falling through to a
          // legacy OpenRouter fallback. (Pre-commit-5 there was a hidden
          // OpenRouter step 7 that masked the no-route case.)
          const message = plan.hint
            ? `[Route] ${plan.reason}\n${plan.hint}`
            : `[Route] ${plan.reason}`;
          // #1634 — default kind `chain-miss`: this throw carries ANY plan
          // reason (a rule miss, an empty chain, the missing-credential one),
          // and `relayLocalRefusal` keeps only the last, on the router's own
          // words.
          throw new RoutingError(message);
        }
      }
    }

    // 3. Check for Poe Model (poe: prefix)
    if (isPoeModel(target)) {
      const poeHandler = await getPoeHandler(target, invocationMode);
      if (poeHandler) {
        log(`[Proxy] Routing to Poe: ${target}`);
        return poeHandler;
      }
    }

    // 4. Check for Remote Provider (g/, gemini/, oai/, openai/, mmax/, mm/, kimi/, moonshot/, glm/, zhipu/)
    // A routed origin (a parent's pin, or a probe proxy's routed mark) builds the
    // hop as step 2c does; the handler set caches routed and explicit apart.
    const remoteHandler = await getRemoteProviderHandler(
      target,
      invocationMode,
      isPinnedSingleSpec ? pinnedHopOrigin : requestHopOrigin
    );
    if (remoteHandler) return remoteHandler;

    // 5. Check for Local Provider (ollama/, lmstudio/, vllm/, or URL)
    const localHandler = getLocalProviderHandler(target, invocationMode);
    if (localHandler) return localHandler;

    // 6. Native vs OpenRouter Decision
    // Models with explicit provider prefix (@) should never fall to native Anthropic handler.
    // They were explicitly routed to a provider - if the handler wasn't created above,
    // it's because the API key is missing, not because it's a native model.
    const hasExplicitProvider = target.includes("@");
    const isNative = isNativeTarget(target);

    if (isNative) {
      // If we mapped to a native string (unlikely) or passed through. A native
      // Claude name this launch's own mapping chose is the Claude subscription:
      // on an `inbound` launch it is signed `login-only` unless the launch opted
      // into API billing. A request passing its own model through keeps the
      // launch's signing.
      if (
        targetFromLaunch &&
        (options.nativeSigning?.kind ?? "inbound") === "inbound" &&
        !options.apiBillingOptIn
      ) {
        out.signing = LOGIN_ONLY_SIGNING;
      }
      return nativeHandler;
    }

    // 6b. Explicit non-OpenRouter spec that produced no handler above means its
    // credential is MISSING — its key didn't resolve, so getRemoteProviderHandler
    // returned null. Per the routing contract, an explicit provider@model must
    // NOT silently fall through to OpenRouter (defaultProvider/last-resort
    // fallback applies to BARE names only). Silently routing e.g. sc@fugu-ultra
    // to OpenRouter caused it to catalog-resolve "fugu-ultra" → an xAI model
    // (status line "Xai") + a confusing "API error", hiding the real cause: no
    // Sakana key. Fail loudly with an actionable hint instead.
    if (hasExplicitProvider) {
      const parsedExplicit = parseModelSpec(target);
      // openrouter@... legitimately uses the OpenRouter handler below.
      if (parsedExplicit.provider !== "openrouter") {
        // A shortcut that names no provider is not a missing credential (D9):
        // say it is unknown, in the same words routing, preflight and --probe use.
        if (!isKnownProviderName(parsedExplicit.provider)) {
          const { reason, hint } = describeUnknownShortcut(
            typedShortcutOf(parsedExplicit.original),
            parsedExplicit.model,
            undefined,
            parsedExplicit.original
          );
          // #1634 — typed as its OWN class: an unknown provider name is a
          // wiring fact about the request (a typo, a reversed spec), terminal
          // 400 on EVERY seat, relay included — a retry-after would send the
          // client back into a request no hub can serve either. A substring
          // match on this wording can be forged from a request body (a model
          // NAME that carries it), which is why the class is typed.
          throw new RoutingError(
            `Explicit model "${target}" could not be routed — ${reason} ${hint}`,
            "explicit-unknown-provider"
          );
        }
        // "No handler" has exactly one default explanation here, and for an
        // endpoint provider it is sometimes the wrong one — a malformed
        // base-URL override or a name collision produces no handler too, and
        // reporting that as a missing key sends the user hunting for a
        // credential they already have. Whoever KNEW the real reason recorded
        // it; prefer it over the guess.
        const recorded = getEndpointUnavailableReason(parsedExplicit.provider);
        if (recorded) {
          // #1634 (v15) — a recorded endpoint reason is a wiring fact about
          // the ENDPOINT, never a missing credential: its own class, so the
          // relay-local refusal cannot reach it.
          throw new RoutingError(
            `Explicit model "${target}" could not be routed — ${recorded}`,
            "endpoint-unavailable"
          );
        }
        // Sourced from the provider DEFINITION (runtime-aware) rather than the
        // hand-maintained builtin-only API_KEY_MAP, which is the same
        // second-table coupling that produces silent mis-routes elsewhere: it
        // names no runtime endpoint at all, so every bundled or user-declared
        // provider got the bare message with no variable to set. The three
        // shapes it can produce — local-not-enabled, sign-in-or-key, plain key —
        // are explained at the function.
        const hint = describeMissingCredential(parsedExplicit.provider);
        // #1634 — typed: the provider is KNOWN and this seat holds no
        // credential for it. On a relay seat answering locally that is a fact
        // about WHICH PIPELINE answered (the hub holds the credential), so it
        // becomes a retryable 503 there; on a plain seat it stays the terminal
        // 400 with the actionable hint.
        //
        // `custom-url` is NOT a provider name (#1534): a URL model names a
        // seat-local endpoint, which no hub can serve either — it keeps the
        // terminal 400 everywhere (its own class, so the relay branch cannot
        // reach it by accident).
        throw new RoutingError(
          `Explicit model "${target}" could not be routed — its provider has no credential. ${hint}`,
          parsedExplicit.provider === "custom-url" ? "url-model" : "explicit-no-credential"
        );
      }
    }

    // 7. OpenRouter Handler (default for any model with "/" or explicit OpenRouter spec).
    // An explicit `openrouter@` spec that is not a routed hop is named, so the
    // bundled recommended list's offline refusal applies to it.
    const hopOrigin = isPinnedSingleSpec ? pinnedHopOrigin : requestHopOrigin;
    const named =
      hasExplicitProvider && parseModelSpec(target).provider === "openrouter" && !hopOrigin;
    return getOpenRouterHandler(target, invocationMode, named);
  };

  /**
   * #83 grain 2: append the capability query to a collected (non-streaming)
   * response — the condensation rail. Streaming passes through untouched
   * (condensation is the non-stream path). The gate is re-read per call
   * (`CLAUDISH_CAPABILITY_VOCAB`, default off), so an operator can flip it
   * without a restart; never throws (a broken body simply serves as-is).
   */
  const applyCapabilityQueryAtCondensation = async (
    response: Response,
    sessionKey: string | null,
    wantsStreaming: boolean
  ): Promise<Response> => {
    if (wantsStreaming || !response.ok || isClientGoneResponse(response)) return response;
    if (!sessionKey || !isCapabilityVocabEnabled(process.env)) return response;
    try {
      const message = await response.clone().json();
      if (appendCapabilityQueryToMessage(message, sessionKey, process.env)) {
        log(`[Capability] query appended to condensation (session=${sessionKey.slice(0, 8)})`);
        const headers = new Headers(response.headers);
        headers.set("Content-Type", "application/json");
        return new Response(JSON.stringify(message), { status: response.status, headers });
      }
      return response;
    } catch {
      return response;
    }
  };

  // #641 / #2153 arbitration — two modes, one explicit option. In the default
  // `caller-token` mode the proxy keeps upstream's contract to the letter: the
  // guard is the FIRST middleware (a refused request reaches nothing else and
  // holds no credential) and CORS is NOT registered — the guard refuses any
  // request that carries an Origin, so a registration could serve nobody. In
  // `network` mode the fleet-facing server keeps `main`'s: no caller-token
  // guard, the fork's CORS registration for the local pane's browser calls.
  const callerGuard =
    options.callerAuth === "network" ? null : createProxyCallerGuard(options.callerToken);
  const app = callerGuard ? new Hono({ getPath: callerGuard.getPath }) : new Hono();
  if (callerGuard) {
    app.use("*", callerGuard.middleware);
  } else {
    app.use("*", cors());
  }
  // `network` without any proxy key on a non-loopback bind serves every caller
  // that can reach the address, as `main` does today: the behaviour is kept,
  // one line says it out loud.
  const bindHost = options.hostname ?? "127.0.0.1";
  if (
    !callerGuard &&
    proxyKeys.length === 0 &&
    !/^(?:127\.|localhost$|\[?::1\]?$)/i.test(bindHost)
  ) {
    log(
      `[Proxy] WARNING: callerAuth "network", host ${bindHost}, no proxy key configured — every caller that can reach this address is served without authentication.`,
      true
    );
  }

  // #641 G3 (fork extension): FULL proxy auth, replacing G2's keyless marker
  // wholesale. Registration order is the security property: this middleware
  // runs BEFORE the /v1/messages route handler, hence before its relay branch
  // — a request is authenticated where it lands, never forwarded first (same
  // order as the fork; the relay's forward reads the same #416 keyless mark,
  // which the auth's native-exemption branch now sets). GET and health routes
  // stay exempt inside the middleware. Registered only when a proxy key
  // exists — a keyless deployment keeps serving everything, as on the fork.
  // (proxyKeys is resolved above, before the handlers are built.)
  // The fork's proxy-key gate belongs to the fleet-facing `network` server: in
  // `caller-token` mode upstream's guard already admits only the local caller
  // that holds the token, and upstream's contract carries no such middleware.
  const inboundKeys = configSnapshot ? resolveInboundKeys(configSnapshot, proxyKeys) : [];
  const routedBareNames = configSnapshot
    ? collectRoutedBareNames(configSnapshot)
    : (new Set<string>() as ReadonlySet<string>);
  if (!callerGuard && proxyKeys.length) {
    app.use("/v1/*", createProxyAuthMiddleware(proxyKeys, inboundKeys, routedBareNames));
    // Count logged unconditionally (lengths, never values): closing a rotation
    // window must be as greppable as opening one (review feedback on #95).
    log(
      `[Proxy] Authentication enabled (Anthropic pass-through; ${proxyKeys.length} proxy key(s) accepted, lengths ${proxyKeys.map((k) => k.length).join("/")}; proxy key required for other providers)`
    );
    // #400 — names only (never values): the count of scoped keys must be as
    // greppable as the proxy-key rotation state, and the hub log is what an
    // operator greps after an external misbehaves.
    if (inboundKeys.length) {
      log(
        `[Proxy] ${inboundKeys.length} scoped inbound key(s) active: ${inboundKeys.map((k) => `${k.name}→[${k.allowModels.join(",")}]`).join("; ")}`
      );
    }
  }

  // Signing-credential redaction (`redact.ts`): every request gets a lease, and
  // every credential value a handler signs with for it is registered there
  // (`ComposedHandler`'s `fetchHeaders`). The lease belongs to the INBOUND
  // request, never to one hop, because `FallbackHandler` logs its combined
  // error after every hop has returned, and it is released only once the
  // response body is fully delivered, cancelled or has errored: a streamed body
  // is still parsed and logged long after the handler returned.
  app.use("*", async (c, next) => {
    const secrets = createSigningSecrets();
    c.set(SIGNING_SECRETS_KEY, secrets);
    const release = () => secrets.lease.release();
    try {
      await next();
    } catch (err) {
      // Hono's compose calls `onError` at the layer that caught a thrown Error,
      // so a route's throw is answered inside `next()` with this lease live.
      // An error reaches HERE only when that inner `onError` itself threw;
      // compose then calls `onError` again for this layer, AFTER the release
      // below. Redact this request's own values out of the error first, so
      // that second pass (its log lines and its 500 body) cannot carry them.
      if (err instanceof Error) {
        try {
          err.message = redactExactValues(err.message, secrets.values);
          if (err.stack) err.stack = redactExactValues(err.stack, secrets.values);
        } catch {
          // A read-only message (DOMException): onError's registry pass stays.
        }
      }
      release();
      throw err;
    }
    c.res = releaseWhenBodyEnds(c.res, release);
  });

  // Did the child ever ask a MODEL for anything? A failed run with this still at
  // zero died inside Claude Code before any model was contacted — the one fact
  // that separates a harness fault from a provider fault. The CLI reads it when
  // a session exits nonzero, because the session log cannot answer the question:
  // it records model traffic, and the whole point is that there was none.
  //
  // Counts `/v1/messages` ONLY. Claude Code pings discovery and health routes
  // while it starts up, and a run that got no further than its trust prompt
  // still leaves those behind — measured, not assumed. Counting every route
  // therefore masked exactly the case this exists for.
  let modelRequestCount = 0;
  app.use("*", async (c, next) => {
    if (c.req.path === "/v1/messages") modelRequestCount++;
    await next();
  });

  // #641 G2 (fork extension): per-request stream registry. /health reads it to
  // answer "serving, and moving" instead of "process alive" (the 2026-09-02
  // outage shape: a constant-time JSON /health answered ok from a hub serving
  // nobody for 2h27), and shutdown waits on it to bound the exit by CONSUMABLE
  // work — streams still writing — rather than by open sockets. See
  // fork/server/stream-registry.ts.
  const streamTracker = createStreamTracker();
  app.use("*", streamTracker.middleware);
  // Capture pipeline (fork extension): bind config + direct-address map. The
  // map is populated in Bun.serve's fetch wrapper (below) and read at capture
  // time by logRequest — x-forwarded-for / x-real-ip take precedence there.
  const hostnameConfig = createHostnameConfig(options.hostname);
  const startedAt = Date.now();
  // #587 gate — event-loop lag probe. bun's perf_hooks.monitorEventLoopDelay
  // is a measured STUB on the hub's production runtime (a 200 ms synchronous
  // block records 0 on oven/bun 1.3.14, script context, top-level and inside
  // a timer callback alike), so the gate cannot ride it. A repeating 20 ms
  // timer measures how late it fires instead — the same quantity, portable.
  //
  // #615 review redesign: the percentiles are GONE. A setInterval does not
  // catch up after a block — one long block leaves ONE sample, so p99 never
  // moved (measured: 2 s block, p99 unchanged at 26), and reading them cost
  // two Array.from().sort() per /health call (7.89 ms on a full ring) on the
  // very loop being measured. What the relay-flip question needs is a signal
  // localizable IN TIME, joinable with the sidecars' AUTONOMOUS lines on the
  // same clock:
  //   - a [EventLoop] log line the moment a tick runs ≥ LAG_LOG_THRESHOLD_MS
  //     late (docker logs -t timestamps it; one line per block, not per tick);
  //   - /health eventLoopMax60sMs — a windowed max that RETIRES;
  //   - /health eventLoopBlockedMs5m — the sum of lag over the window, floored
  //     at LAG_BLOCK_FLOOR_MS so an idle Windows seat's timer granularity (a
  //     20 ms interval fires at ~31 ms → every tick "lags" ~11 ms) does not
  //     read as five minutes of blockage — see docs/reference/relay-internals.md;
  //   - eventLoopMaxMs stays as the cumulative high-water mark — one 03:00 GC
  //     pause can pin it forever, so date episodes with the windowed max.
  // Samples are sparse (positive lags only) with per-sample timestamps: a
  // window read walks backwards from the newest sample and stops at the first
  // one older than the edge — O(samples in window), no sort, no allocation.
  // Observation only: nothing gates on these.
  const LAG_TICK_MS = 20;
  const LAG_RING = 15_000;
  const LAG_LOG_THRESHOLD_MS = 250;
  const LAG_BLOCK_FLOOR_MS = 50;
  const lagRing = new Float64Array(LAG_RING);
  const lagTsRing = new Float64Array(LAG_RING);
  let lagCount = 0;
  let lagMaxCumulative = 0;
  // #615 review point 2: the probe runs on the MONOTONIC clock. `Date.now()`
  // is wall time, so an NTP resync (or the WSL2 VM clock catching up after
  // host load) steps it forward and manufactures a phantom `[EventLoop] lag=`
  // line — precisely the false positive that would correlate with an
  // AUTONOMOUS flip caused by the same host event — while a backward step
  // silently drops samples. `performance.now()` cannot step. The log line
  // still gets its wall time from `docker logs -t`, which is the clock the
  // sidecars' transitions are read on.
  const lagState = { lastTick: performance.now() };
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = now - lagState.lastTick - LAG_TICK_MS;
    if (lag > 0) {
      const slot = lagCount % LAG_RING;
      lagRing[slot] = lag;
      lagTsRing[slot] = now;
      lagCount++;
      if (lag > lagMaxCumulative) lagMaxCumulative = lag;
      if (lag >= LAG_LOG_THRESHOLD_MS) logStderr(`[EventLoop] lag=${Math.round(lag)}ms`);
    }
    lagState.lastTick = now;
  }, LAG_TICK_MS);
  lagTimer.unref?.();
  const lagWindowed = (windowMs: number, mode: "max" | "blockedSum"): number => {
    // Walk sample indices newest→oldest (monotone in lagCount); modulo maps an
    // index to its ring slot once the ring has wrapped. Timestamps are monotone
    // in the index, so the first sample older than the edge ends the walk.
    const edge = performance.now() - windowMs;
    const oldest = Math.max(0, lagCount - LAG_RING);
    let out = 0;
    for (let idx = lagCount - 1; idx >= oldest; idx--) {
      const slot = idx % LAG_RING;
      if (lagTsRing[slot] < edge) break;
      const lag = lagRing[slot];
      if (mode === "max") {
        if (lag > out) out = lag;
      } else if (lag >= LAG_BLOCK_FLOOR_MS) out += lag;
    }
    return Math.round(out * 10) / 10;
  };

  // ── Budget-failover cascade wiring (#641 G8, first wiring) ────────────────────
  //
  // The module (fork/failover.ts, G5) held the whole state machine — rules, arm,
  // walls, per-step backoff, dwell pins, notices — but nothing called it: both
  // ingress routes resolved through `getHandlerForRequest(model)` alone, so no
  // role could ever substitute and the `applyFailoverNotices` calls were inert
  // by construction. This block is the FIRST wiring: the startup registration,
  // the bucket helpers, and the serve loop (nominal → steps, bounded), adapted
  // to the seams that exist on this base. Deliberately narrower than main's
  // loop — the gap list is enumerated in the PR and each entry lands as its own
  // grain: no #654 endpoint token budget, no #218 native-lane version pin, no
  // #769 unroutable-step skip (a RoutingError at construction surfaces).
  // #565 (the admission census over DECLARED windows, port-map row 1) IS wired
  // below: before the loop and any handler, the whole resolved path (nominal +
  // steps, `role:` delegations included) is weighed against the operator
  // `contextLimit`s the loader registered, and a request larger than every
  // DECLARED window is refused at admission as a recoverable turn (200 + real
  // input_tokens — see handlers/shared/context-overflow.ts). Kill switch:
  // CLAUDISH_CONTEXT_ADMISSION=0.
  // #693 (machine-scoped step exclusion) IS wired below: the loop already
  // reads `machineHeader` for the session budget (#317), so the walk it drives
  // — armed resolution, session resolution, #299-B overload walk — is the same
  // machine's, without main's extra `getHandlerForRequest` parameter (this
  // base resolves at the loop, never inside `getHandlerForRequest`).
  // Port-map row 8 (#306 drain-freeze) IS ported — the proxy half only; the
  // drain script that poses the flag is main-only surface (see the
  // admission-freeze module header). Gate below at all three admissions.
  // #609 IS wired below (walkDelegatedTarget): a delegated concrete that fails
  // in-request is followed by the next concrete of the TARGET's path on the same
  // delegating step, before the caller's next step — outside the attempt budget,
  // bounded by the target path's candidate count.
  // #431 IS wired below too (the `[Failover] SKIP … reason=` block in the
  // non-quota branch, main's label since #641 R3c): a non-last step that cannot
  // TAKE this request advances without a failure mark. Its `context` producer is
  // the loop's own reading of the step's error body (`isContextOverflowError`);
  // the handler-side `media` (#575) and `busy` (#679/#684) emitters reach it
  // through the `x-claudish-step-skip` header (measured 08/12 on this base:
  // main's K8, K1302a and K1302e reach the skip line).
  // #747 IS wired below as well (both halves of the (b) arbitration): the
  // serving banners are stripped from assistant history right after the
  // attempt-0 capture (v14's logRequest lives inside the loop, so the strip
  // sits after it — the capture keeps the client's verbatim history), and a
  // substitute serving a request carries its capability note in the top-level
  // `system`, mutate-before / restore-on-failure around the handler call.
  // Kill switches: CLAUDISH_FAILOVER_NOTICE_STRIP / CLAUDISH_FAILOVER_REQUEST_NOTE.
  // #299-B IS wired below as well (the one-shot OVERLOAD walk, in the non-quota
  // branch): a transient overload on the NOMINAL — 529, an overloading 429/503,
  // or the proxy's own 400 `connection_error` synthesis — walks ONCE to the
  // first servable cascade step and writes no failure state; the native lane is
  // excluded. Its own follow-ups are NOT ported and stay on the gap list:
  // #598's connection-class ADVANCE past a dead walk step (the walk is one
  // attempt here), #654's endpoint budget around the walk, and #769's unroutable
  // skip (a construction throw surfaces, as everywhere else on this base).
  // Kill switch: CLAUDISH_FAILOVER_OVERLOAD_WALK=0; patience bound:
  // CLAUDISH_FAILOVER_WALK_BUDGET_MS (default 300 s, 0 = off).
  // #412 IS wired below as well (the resolution half; the middleware and relay
  // halves rode in with G3): a request the auth middleware admitted keyless is
  // refused before any upstream fetch unless the handler is the native
  // passthrough, a keyless NATIVE nominal is never substituted away (the
  // resolved-clause suppression) and its own refusal surfaces un-armed, and
  // count_tokens carries the same refusal. Its clause on the walk above
  // (`!keylessNative`, main #416 point 3) is part of this port — the bucket
  // prefix excludes the native lane today, but that predicate is a property of
  // `nominalBucketOfModel` and a bucketing change would reopen the path
  // silently.
  //
  // Inert with no CLAUDISH_FAILOVER_* env: no rule ⇒ one attempt ⇒ the nominal
  // through the same resolution as before, byte-identical serve.
  initFailover();
  // Index by string, not by FailoverRole: the map's slot set and the role set
  // are maintained separately, so a role a newer map carries keeps resolving
  // here without a type change.
  setRoleNominalResolver((r) => (modelMap as Record<string, string | undefined> | undefined)?.[r]);

  /**
   * #1490 — the machine nominal THIS request resolves to, if any: the piece of
   * `CLAUDISH_MACHINE_NOMINAL` matching the request's role and its
   * X-Claudish-Machine. Undefined for a request without the header (it never
   * matches), a model with no role, and an alias-only explicit pin — the same
   * #1150(b) exemption as a config-arm: a pin is a client's decision about a
   * model, an override is an operator's decision about a role.
   */
  const machineNominalForRequest = (
    requestedModel: string,
    machine?: string | null
  ): string | undefined => {
    if (machine == null || machine === "") return undefined;
    if (aliasOnlyExplicitPin(requestedModel)) return undefined;
    return machineNominalFor(roleOfSpelledRequest(requestedModel), machine);
  };

  /** Would the native lane have an Anthropic credential to send for this
   * request? The answer NativeHandler gives after its own swap: a header that
   * holds a proxy key is replaced by the stored key, or by nothing. */
  const bringsAnthropicCredential = (c: Context): boolean => {
    const authorization = c.req.header("authorization") ?? "";
    const apiKey = c.req.header("x-api-key") ?? "";
    const token =
      apiKey || (authorization.startsWith("Bearer ") ? authorization.slice(7) : authorization);
    if (proxyKeys.length > 0 && matchesProxyKey(token, proxyKeys)) return Boolean(anthropicApiKey);
    return nativeCredentialRefusalShape({ authorization, "x-api-key": apiKey }, false) === null;
  };

  /**
   * #1916 — the machine THIS request's nominal is resolved with: its
   * X-Claudish-Machine, or null when that machine's nominal is an Anthropic
   * model and the request has no Anthropic credential for it. Such a request (a
   * script, an SDK client on a claudish key) would be refused with a 403 (#296);
   * it keeps the fleet nominal instead, unannounced: the override never applied
   * to it. The machine's cascade arms, exclusions and budgets still read the
   * header itself. `mappingInput` is the model, or the role keyword once #681
   * has jumped.
   */
  const nominalMachineOf = (c: Context, mappingInput: string): string | null => {
    const machine = c.req.header("x-claudish-machine") ?? null;
    const target = machineNominalForRequest(mappingInput, machine);
    if (target === undefined || !target.startsWith("claude-")) return machine;
    return bringsAnthropicCredential(c) ? machine : null;
  };

  /** The request-side nominal target, mirroring resolveHandlerForRequest's own
   * mapping steps (slot map → role keywords → --model default) so the bucketer
   * and the serving resolution can never drift — a nominal bucketed as X while
   * it serves from Y walls a meter nobody draws on (#275).
   *
   * #1490: with `machine`, a request whose machine carries an override for its
   * role resolves to THAT target — its own nominal, `mapped: true`, exactly as
   * a modelMap entry would. Undefined for every machine-blind reader (the
   * aggregates, the lane ledger): those speak about the fleet's role and keep
   * the fleet nominal.
   *
   * #1427: a scoped inbound key's allowlisted explicit pin resolves to ITSELF —
   * neither the role mapping, nor the `--model` default, nor a machine's
   * override may rewrite it (all three are the operator's decisions about a
   * ROLE, and the allowlist already decided about the MODEL). The pin is read
   * off the request's mark (`scopedPinFor`); undefined for every other
   * request. */
  const resolveNominalTarget = (
    requestedModel: string,
    machine?: string | null,
    scopedPin?: string | null
  ): { target: string; mapped: boolean } => {
    if (isScopedPinTarget(requestedModel, scopedPin)) {
      return { target: requestedModel, mapped: false };
    }
    const slot = options.slotMap?.get(requestedModel);
    if (slot) {
      return {
        target:
          slot.provider != null && slot.provider !== ""
            ? `${slot.provider}@${slot.model}`
            : slot.model,
        mapped: true,
      };
    }
    let target = requestedModel;
    let mapped = false;
    // #1855: `anthropic@<id>` resolves to the id it names, on the native lane —
    // read before the role keywords (a substring match) and the machine nominal.
    // A spelling the launch lists keeps the base's own resolution.
    const explicitNative = launchListed(target) ? undefined : explicitNativeModel(target);
    if (explicitNative !== undefined) return { target: explicitNative, mapped: false };
    const req = requestedModel.toLowerCase();
    if (modelMap) {
      if (req.includes("opus") && modelMap.opus) {
        target = modelMap.opus;
        mapped = true;
      } else if (req.includes("sonnet") && modelMap.sonnet) {
        target = modelMap.sonnet;
        mapped = true;
      } else if (req.includes("haiku") && modelMap.haiku) {
        target = modelMap.haiku;
        mapped = true;
      } else if (model) target = model;
    } else if (model) {
      target = model;
    }
    const machineNominal = machineNominalForRequest(requestedModel, machine);
    if (machineNominal) return { target: machineNominal, mapped: true };
    return { target, mapped };
  };

  /** Bucket for an ALREADY-CONCRETE cascade step target (#348): classify, never
   * re-map. Narrowed vs main on this base: no user-routing-rule override
   * consultation and no `route()` primary fallback — a bare routing-chain
   * nominal (`glm-5.3`) buckets canonically (`glm`) instead of on the route()
   * primary. Delegations whose nominal is a bare chain name are the one shape
   * that mis-buckets; the armed cascades this base serves today carry concrete
   * `provider@model` steps only. */
  const concreteStepBucketOfSync = (stepTarget: string): string => {
    const decision = classifyNominalBucket(stepTarget, () => false);
    if ("bucket" in decision) return decision.bucket;
    return providerBucketOf(stepTarget);
  };
  setRoleNominalBucketResolver(concreteStepBucketOfSync);
  const concreteStepBucketOf = async (stepTarget: string): Promise<string> =>
    concreteStepBucketOfSync(stepTarget);

  /** The provider bucket a requested model's NOMINAL draws on (#275) — the meter
   * a quota refusal walls. Same classification chain as the concrete twin.
   *
   * #1490: with `machine`, the bucket of the nominal that machine's request
   * actually resolves to — its override's, so a wall keyed on it is the wall
   * the diversion test must read (`resolveNominalTarget()` and this function
   * see the override's real bucket). */
  const nominalBucketOfModel = async (
    requestedModel: string,
    machine?: string | null
  ): Promise<string> => {
    const { target } = resolveNominalTarget(requestedModel, machine);
    const decision = classifyNominalBucket(target, () => false);
    if ("bucket" in decision) return decision.bucket;
    return providerBucketOf(target);
  };

  /** The ONE bucket an ingress request keys every failover decision on: undefined
   * when its role has no cascade (today's behaviour for every unconfigured
   * role). No Context is taken — the machine-arm bucket (#693) is not
   * consulted, the ported resolution takes no machine argument.
   *
   * #1490/#1916: else the bucket of the nominal THIS machine resolves to — its
   * override's when it carries one and can take it, the fleet's otherwise. */
  /**
   * #1427 — the explicit `provider@model` a SCOPED inbound key allowlisted for
   * this request (the mark the auth middleware set); undefined for every other
   * request (no scoped key, a bare name, an id the allowlist does not name
   * exactly). Whether the id being RESOLVED is that pin is `isScopedPinTarget`'s
   * one decision — the mark stays attached to the model it was granted for.
   *
   * Decided from the request alone: the auth middleware marked the raw Request
   * at authentication time (it is the one site holding the scoped entry, the
   * client-sent model and the allowlist verdict), and this reads the MARK. The
   * key's name never enters the routing core — a name threaded through it
   * would be a side channel, and the mark already carries the decision.
   *
   * Same shape as the #412 keyless mark: read at each site that holds the
   * Context — the routes, the count_tokens route, `requestBucketOf` and
   * `handleWithCascade`. On this base the resolution happens at the LOOP
   * (`handleWithCascade` → `resolveAttempt`), so the pin is read there and
   * carried into the attempt's options.
   */
  const scopedPinFor = (c: Context): string | undefined => inboundModelPinFor(c.req.raw);

  const requestBucketOf = async (
    c: Context,
    requestedModel: string
  ): Promise<string | undefined> => {
    // #1427: a scoped inbound key's allowlisted explicit pin has no role,
    // hence no bucket — the config-arm's `haiku@machine` must not reach it.
    // #1855: the same for an `anthropic@<id>` the client brought on its own.
    const role = roleOfSpelledRequest(requestedModel, scopedPinFor(c));
    if (!role || !getFailoverRule(role)) return undefined;
    // #693/#1490: a config arm on this machine (`role@machine`) keys the request
    // on `machine:<name>` — the bucket the loop and the notice builders read.
    return (
      machineArmBucket(role, c.req.header("x-claudish-machine"), requestedModel) ??
      (await nominalBucketOfModel(requestedModel, nominalMachineOf(c, requestedModel)))
    );
  };

  /** #1490 — one override machine's request path, for a role with a cascade.
   * `target`/`bucket`: the machine's own nominal and the meter it draws on.
   * `fleetTarget`/`fleetBucket`: the role's fleet nominal (`modelMap[role]`) —
   * the FIRST substitute when the override's bucket walls, ahead of every
   * cascade step. */
  interface MachineNominalContext {
    target: string;
    bucket: string;
    fleetTarget: string;
    fleetBucket: string;
  }

  /**
   * #1490 — which of the three candidates an override machine's attempt serves,
   * from failover state ALONE (re-read per attempt: an attempt arms a wall):
   *  - `nominal`: the machine's own nominal (a live dwell pin may still hold a
   *    cascade step — that is the resolver's call, as for any nominal);
   *  - `fleet`: that nominal's bucket is walled and the fleet nominal's is not
   *    — the fleet nominal serves, ANNOUNCED (a substitution for this machine);
   *  - `cascade`: an explicit arm holds (role-wide, or `role@machine` — then
   *    `bucket` is `machine:<name>`: it wins as today), or both buckets are
   *    walled — the role's cascade, unchanged.
   * Walls only (`armExempt`): the arm is tested on the request's own bucket.
   */
  const machineNominalPhaseOf = (
    mn: MachineNominalContext,
    role: FailoverRole,
    bucket: string | undefined
  ): "nominal" | "fleet" | "cascade" => {
    if (bucket !== undefined && configArmHolding(role, bucket)) return "cascade";
    if (!isFailoverActive(role, mn.bucket, true)) return "nominal";
    return isFailoverActive(role, mn.fleetBucket, true) ? "cascade" : "fleet";
  };

  /**
   * #1490 — the override path of a request, or undefined when none applies: no
   * role, no cascade for it (a role without a cascade serves its machine
   * nominal as a plain nominal — nothing beneath it, no state read), no
   * override for (role, machine), or no mapped fleet nominal to fall back to
   * (`modelMap[role]` unset — then the override IS the role's only nominal
   * everywhere, or equals it: byte-identical to an unset variable).
   *
   * ONE definition, read by the 2a swap and the cascade loop so the two cannot
   * resolve one request to different candidates. Async: the buckets need the
   * warm catalog exactly like `concreteStepBucketOf`.
   */
  const machineNominalContextOf = async (
    role: FailoverRole | null,
    requestedModel: string,
    machine: string | null | undefined,
    /** #681: the nominal-mapping input — the role keyword once jumped. */
    mappingInput: string = requestedModel
  ): Promise<MachineNominalContext | undefined> => {
    if (!role || !getFailoverRule(role)) return undefined;
    // The override is keyed on the role the mapping input resolves to — the
    // client's spelling pre-jump, the `sonnet` keyword once #681 has jumped.
    const target = machineNominalForRequest(mappingInput, machine);
    if (!target) return undefined;
    const fleet = resolveNominalTarget(mappingInput);
    if (!fleet.mapped || fleet.target === target) return undefined;
    const [bucket, fleetBucket] = await Promise.all([
      concreteStepBucketOf(target),
      concreteStepBucketOf(fleet.target),
    ]);
    return { target, bucket, fleetTarget: fleet.target, fleetBucket };
  };

  /** #1490 — the fleet nominal as the notice builders' `FailoverStep` shape: a
   * nominal-class serve (index -1), lateral by construction (the fleet's own
   * choice for the role — no capability claim is being made), labelled by its
   * target as the #681 synthesized record is. */
  const fleetNominalStep = (target: string): FailoverStep => ({
    target,
    label: target,
    direction: "lateral",
  });

  /**
   * #412 (review ai-01 08/10, point 1) — is this request's NOMINAL target the
   * native passthrough? The auth middleware marked the request keyless
   * precisely because its ASKED name parsed native and is not a routed bare
   * name, but `modelMap`/the slot map can still send it elsewhere
   * (`modelMap.sonnet = glm-5.3`): that shape must keep requiring a key, so
   * the failover-swap suppression is keyed on the nominal TARGET, never on the
   * request merely being keyless.
   */
  const nominalIsNative = (requestedModel: string): boolean => {
    const { target } = resolveNominalTarget(requestedModel);
    const spec = parseModelSpec(target);
    return spec.provider === "native-anthropic" && !routedBareNames.has(target);
  };

  /**
   * #412 — ONE definition of "this request is keyless and its nominal is
   * native", read by the only resolutions that exist on this base: the serving
   * loop (handleWithCascade — both ingress routes funnel through it, so the
   * OpenAI-compatible ingress is covered by construction) and count_tokens.
   * On main the routes also re-resolve for the log label and the
   * billing-header strip and must pass the same suppression; this base has no
   * route-level resolution (logRequest lives INSIDE the loop, after the swap
   * it would need to mirror), so there is no second site to keep in agreement.
   */
  const keylessNativeRequest = (c: Context, requestedModel: string): boolean =>
    isKeylessExempt(c.req.raw) && nominalIsNative(requestedModel);

  /**
   * Serve through the budget-failover cascade: nominal attempt first, then each
   * configured step, bounded (`steps.length + 1`). Each attempt resolves the
   * CURRENT failover state, so a role already armed serves its step on attempt
   * 0. Qualifying quota refusals (isQuotaExhaustion — deliberately narrow, 401
   * and 404 never arm) advance the walk and write fleet state; non-quota
   * failures surface on the nominal and the last step, and fail forward with a
   * marked step in between. #274: a role-step's marks reach the OWNING side.
   * #409: a walled LAST step surfaces as a 429 rate_limit_error the client
   * already retries, never the provider's own 403/402. Called by both ingress
   * routes; applyFailoverNotices wraps the result at the route (content on
   * /v1/messages, response header on /v1/chat/completions — #229).
   */
  /** #747 (b): append a note to an Anthropic payload's top-level `system`
   * (absent, string, or block array) without mutating the original value —
   * the loop's restore is a reference swap. Never throws. */
  const appendSystemNote = (body: any, note: string): void => {
    try {
      if (body.system == null) body.system = note;
      else if (typeof body.system === "string") body.system = `${body.system}\n\n${note}`;
      else if (Array.isArray(body.system))
        body.system = [...body.system, { type: "text", text: note }];
    } catch {
      // The note is advisory — never let it fail the request.
    }
  };

  /** #2030: the compaction note for the CONCRETE this attempt serves when the
   * request is a condensation. #1751's gate grammar and key (the served
   * concrete, never the id the client asked for), its own trigger: the last
   * user message carries both markers of `is_compaction`. The paragraph goes
   * at the end of that message's last text block, on a copy. Returns what the
   * caller restores `body.messages` to, or null when nothing was appended —
   * gate off, an unlisted target, an ordinary request, or a request that
   * already carries the client's own `## Compact Instructions` section. Never
   * throws. Request side only: the routes' `logRequest` (the capture) has
   * already run when the cascade loop calls this. The `[CompactionNote]` line
   * (and the one-per-process announcement) follows the append: nothing is
   * logged, and the concrete stays announceable, when there was nowhere to
   * put the note. */
  const applyCompactionNote = (
    body: { messages?: unknown },
    concrete: string | undefined
  ): { restoreTo: unknown } | null => {
    try {
      if (!compactionNoteAppliesTo(concrete)) return null;
      // An ordinary message is never touched, and the user's own text wins.
      if (!isCondensationRequest(body) || hasClientCompactInstructions(body)) return null;
      const messagesBefore = body.messages; // read BEFORE the append
      if (!appendCompactionNoteOnce(body, COMPACTION_NOTE_TEXT)) return null;
      if (concrete && announceCompactionNote(concrete)) {
        log(
          `[CompactionNote] ${concrete} — the compaction note rides the condensation request (#2030)`,
          true // forceConsole — once per served concrete per process, countable
        );
      }
      return { restoreTo: messagesBefore };
    } catch {
      // The note is advisory — never let it fail the request.
      return null;
    }
  };

  const handleWithCascade = async (
    c: Context,
    body: any,
    requestedModel: string,
    nominalBucket?: string
  ): Promise<Response> => {
    // #681: role/rule/bucket/maxAttempts are `let` — a context-skip can JUMP the
    // whole loop into the sonnet cascade mid-request (see the #431 consumer
    // below), and every subsequent resolution must key on the TARGET role's
    // arm, buckets and bounds, not the client's original role.
    // #1427: a scoped inbound key's allowlisted explicit pin, read off the
    // request's mark HERE (this loop holds the Context). The pin is the
    // model's own spelling: it applies to THIS id only.
    const scopedPin = scopedPinFor(c);
    // #1427: a scoped inbound key's allowlisted explicit pin has NO role — the
    // allowlist is the operator's decision about the model, so neither the
    // mapping nor the cascade below may rewrite it (see roleOfRequest). No
    // role means no rule, no bucket, no cascade and no fleet state written.
    // #1855: the same for an `anthropic@<id>` request — the native lane, as
    // named; a spelling the launch lists keeps the base's role.
    let role = roleOfSpelledRequest(requestedModel, scopedPin);
    // #681: the role the CLIENT asked for — the notices key. `role` above is
    // re-keyed to the jump target mid-request; a served-step record filed under
    // the target role is invisible to the notice reader (it asks for the
    // client's role), and the banner falls back to the generic resolver, which
    // names the step that REFUSED (measured in the #932 review).
    const clientRole = role;
    let rule = role ? getFailoverRule(role) : undefined;
    // #317: the machine half of the budget key — same attribution header the
    // capture pipeline and the proxy-key rotation bucketizer read. Read HERE
    // (#1490): the nominal bucket and the admission census below key on it too.
    const machineHeader = c.req.header("x-claudish-machine") ?? null;
    // #1916: null when this request cannot take its machine's Anthropic nominal.
    // `let`: the #681 jump re-reads it for the sonnet role.
    //
    // #1427: a scoped key's allowlisted explicit pin is NOT neutralised here —
    // the machine nominal stays COMPUTED, as on main, and the pin refuses it
    // where the target is resolved (`resolveNominalTarget`'s pin short-circuit)
    // and where the attempt is built (the `concrete` seam below — this base's
    // second machine-nominal site, main has only the first). Nulling it HERE
    // would also drop the machine's override out of the admission census
    // below, which reads `machineNominalForRequest(requestedModel,
    // nominalMachine)`: main weighs it for a pinned request too, so the port
    // keeps it.
    let nominalMachine = nominalMachineOf(c, requestedModel);
    // #1427 — the marker below is a COUNTABLE one on the hub, and it says the
    // request had no Anthropic credential and that the FLEET nominal serves.
    // Neither is true of a scoped key's allowlisted explicit pin: the pin
    // serves, whatever the machine's override is. The line is suppressed for
    // a pin rather than reworded — a second marker shape would be a new
    // countable the hub's instruments do not know.
    if (!isScopedPinTarget(requestedModel, scopedPin) && nominalMachine !== machineHeader) {
      log(
        `[Nominal] SKIP machine nominal ${machineNominalForRequest(requestedModel, machineHeader)} for ${requestedModel}@${machineHeader} — the request has no Anthropic credential; the fleet nominal serves (#1916)`,
        true // forceConsole — operational event, countable marker
      );
    }
    let bucket =
      nominalBucket ??
      (rule ? await nominalBucketOfModel(requestedModel, nominalMachine) : undefined);
    // ── #565 — admission census over DECLARED windows (port-map row 1) ─────
    // Placed HERE, before the loop and before any handler is built, because the
    // decision needs the whole PATH (nominal + every cascade step), not the
    // attempt that happens to be resolved first: a request no declared window
    // can take is doomed on every candidate, so paying the first round-trip to
    // learn it is pure waste — and the client gets MiniMax/vLLM jargon instead
    // of a number it can act on (hub 2026-10-20: a 1.1M-token `/compact` turn).
    // Both ingress routes funnel through this loop, so the OpenAI-compatible
    // ingress is covered by construction.
    //
    // Declared-only, by design: a provider that declares no `contextLimit` is
    // NOT assumed unbounded — the census simply cannot see it, and a path with
    // ANY such candidate falls open to today's behaviour. Refusing on a guessed
    // window would break the lanes nobody declared (every built-in provider,
    // today); refusing on the declared SUBSET broke the ones somebody did (hub
    // 2026-10-22: swift's 262 144 vetoed the haiku path's whole cascade, its
    // undeclared nominal and PAYG terminator included).
    //
    // The answer is the recoverable turn (200 + factual text + real
    // `usage.input_tokens`), never a bare 400: the gauge advances with the
    // measured size, so the client's own compaction fires. A 400 here would
    // reproduce the `/compact` retry loop #79 closed on main — the client would
    // resend the identical body.
    if (!contextAdmissionDisabled()) {
      const windows: DeclaredWindow[] = [];
      let undeclared = 0;
      const collectWindow = (target: string | undefined): void => {
        const at = target ? target.indexOf("@") : -1;
        // A bare/built-in name, the NATIVE lane (`claude-opus-5` on ai-01 is a
        // 1M-context lane that declares nothing — a smaller step must never
        // veto the model the client named) or an unresolved target: each
        // declares nothing, and each is a candidate that may take the request.
        if (!target || at <= 0) {
          undeclared++;
          return;
        }
        const limit = getDeclaredContextLimit(target.slice(0, at));
        if (limit !== undefined) windows.push({ name: target.slice(0, at), limit });
        else undeclared++;
      };
      // A `role:<r>` step delegates to r's whole path — its nominal and its own
      // steps — not to whichever concrete its `target` was last refreshed to.
      // The delegation graph is proven acyclic at load; `seen` only keeps the
      // census bounded if that proof is ever bypassed.
      const seen = new Set<FailoverRole>();
      const collectSteps = (r: FailoverRole): void => {
        for (const s of getFailoverRule(r)?.steps ?? []) {
          if (!s.roleRef) {
            collectWindow(s.target);
            continue;
          }
          if (seen.has(s.roleRef)) continue;
          seen.add(s.roleRef);
          // Index by string, the same cast as setRoleNominalResolver — the map's
          // slot set and the role set are maintained separately.
          collectWindow((modelMap as Record<string, string | undefined> | undefined)?.[s.roleRef]);
          collectSteps(s.roleRef);
        }
      };
      // #1427: a pinned request is weighed on the window of the model it NAMED,
      // never on the role lane's it must not reach.
      collectWindow(resolveNominalTarget(requestedModel, undefined, scopedPin).target);
      // #1490: an override machine's path starts at its own nominal — a candidate
      // the fleet mapping does not name. Weighed like the rest (ADDED, never
      // removing: the fleet nominal on the line above stays in the census — it
      // is that machine's first substitute).
      const requestMachineNominal = machineNominalForRequest(requestedModel, nominalMachine);
      if (requestMachineNominal) collectWindow(requestMachineNominal);
      if (role) {
        seen.add(role);
        collectSteps(role);
      }
      // #939: when the #681 jump could actually fire for this request — the
      // SAME predicate the loop will consult at its first context skip, one
      // helper for both sites so they cannot drift — the census also weighs
      // the SONNET path. An all-declared origin path whose every window is
      // smaller than the request would otherwise refuse with the #565 numbers
      // text while the sonnet cascade (armed or nominal) has a declared window
      // that fits: the request never reaches the skip that would jump it. Only
      // candidates are ADDED, never removed, so #565's conservative refusal
      // story is preserved for every request with no jump target — and
      // fall-open stays global: an undeclared candidate on the sonnet path
      // stands the whole census down, exactly as on the origin path. `seen`
      // guards the (already-covered) case of an origin cascade that reaches
      // sonnet via a `role:` step — its windows are already counted, and
      // double-weighing a rung would inflate the undeclared tally.
      const jump = sonnetJumpTarget(role, modelMap);
      if (jump && !seen.has("sonnet")) {
        collectWindow(resolveNominalTarget(jump.nominal).target);
        // #1490: on an override machine the jump lands on that machine's sonnet nominal.
        const jumpMachineNominal = machineNominalFor("sonnet", nominalMachineOf(c, "sonnet"));
        if (jumpMachineNominal) collectWindow(jumpMachineNominal);
        collectSteps("sonnet");
      }
      const admission: ContextAdmissionDecision = decideContextAdmission(body, windows, undeclared);
      if (admission.refuse && admission.largest) {
        const text = contextAdmissionRefusalText(admission.estTokens, admission.largest);
        log(
          `[ContextAdmission] REFUSE ${requestedModel}: est=${admission.estTokens} > largest declared ${admission.largest.limit} (${admission.largest.name}) — no upstream fetch`,
          true // forceConsole — operational event, countable marker
        );
        return body?.stream === true
          ? buildOverflowRecoveryStream(text, admission.estTokens, requestedModel)
          : c.json(buildOverflowRecoveryMessage(text, admission.estTokens, requestedModel));
      }
    }
    // #412 — a keyless request whose NOMINAL is native must not be substituted
    // away by the budget failover (review ai-01 08/10, point 1). Two measured
    // shapes, one answer: (a) in-request, the native 429 arms the role and the
    // retry re-resolves to a budget step; (b) a bucket already armed by a
    // PREVIOUS request resolves straight to that step on attempt 0, with no
    // prior response to surface. Both would hand a client its own native wall
    // as a 401 about a key it never needed. On main the suppression is a
    // `suppressFailover` flag inside getHandlerForRequest; on this base the
    // swap lives in THIS loop (single-arg resolution), so the suppression IS
    // the resolved-clause below. It writes NO fleet state (no arm, no step
    // mark, no dwell pin): a request that may not spend fleet budget must not
    // shape the fleet's failover.
    const keylessNative = keylessNativeRequest(c, requestedModel);
    // #1839 — the request opted out of model substitution
    // (`x-claudish-no-failover: 1`): its nominal serves it or it is refused.
    // ONE read of the header, used by every resolution of this request exactly
    // like the keyless mark above. v15 port: this base has no entry
    // resolution — the routes call this loop directly and count_tokens
    // resolves once with no cascade — so the loop's resolved-clause below IS
    // the whole suppression (main threads it to three entry resolutions and
    // to the handler swap as well).
    const noFailover = isNoFailoverRequest(c);
    // #1490 — the machine-nominal path of THIS request (undefined for every
    // machine without an override, a request without the header, a pin): the
    // override is that machine's nominal, then the fleet nominal, then the
    // cascade — one candidate more than any other machine's walk.
    let machineNominal = await machineNominalContextOf(role, requestedModel, nominalMachine);
    // Set when the override proved UNROUTABLE on this host in this request
    // (#769 class: construction threw, zero calls paid) — the request then
    // takes the fleet nominal for the rest of its walk, never the override.
    let machineNominalUnroutable = false;
    let maxAttempts = rule
      ? rule.steps.length + 1 + (machineNominal ? 1 : 0) // nominal (+ a machine's own, #1490) + each step
      : 1;
    const armGraceMs = getArmGraceMs();
    const sessionKey = extractSessionKey(body); // #91 point 4: per-session dwell
    let graceRetried = false; // #91: one wait-and-retry on the nominal per request
    // #609: a delegated concrete that failed in THIS request is followed by the
    // NEXT concrete of the target's path, on the SAME delegating step, before
    // the walk moves on or surfaces — a `role:` step stands for the target's
    // whole chain, not for the single concrete the resolution happened to pick.
    // One-shot override, consumed by the next iteration; it rides OUTSIDE the
    // caller's attempt budget (`attempt--`) and is bounded by the target path's
    // candidate count, excluding every concrete this request already paid.
    type DelegationOverride = { stepIndex: number; concrete: string; owner: DelegationOwner };
    let delegationOverride: DelegationOverride | null = null;
    let delegationWalks = 0;
    // Concretes this request already paid, across steps (the #609 exclusion
    // set). The index-keyed, #331-aware twin on main also feeds a revisit
    // guard this base does not have — here the set has exactly one reader.
    const paidConcretes = new Set<string>();
    // #431: steps THIS request skipped because they cannot take it. A size
    // refusal says nothing about the step's health, so it writes no failure
    // state — this set is the request's ONLY memory of the skip, and it is
    // request-scoped by construction (the next request may fit).
    const skippedSteps = new Set<number>();
    // #1828: the subset of `skippedSteps` refused by provider CONTENT
    // MODERATION. Same walk (the successor serves this request), another
    // dwell: the refusal is about the request's text, not the step and not
    // the session, so the loop's resolution is told to leave the session's
    // pin exactly as it is — neither moved to the successor (#431's rule,
    // right for a step that cannot take this session) nor created for a
    // session that had none. Writes no fleet state either: no markStepFailed,
    // no bucket wall, no arm. v15 port: this base resolves ONCE per attempt,
    // at the loop, so the loop's resolution is the set's only reader (main
    // threads it to the handler swap too).
    const requestOnlySkips = new Set<number>();
    // #1998: the subset of `skippedSteps` the engine refused on the prompt's
    // IMAGE COUNT (#575, `reason=media`). Same walk as #431's (the successor
    // serves this request), another dwell: an image count is a property of the
    // REQUEST, not of the session, so a walk that skipped a step on this
    // request's images writes no pin — the session's next image-free request
    // resolves the skipped step again (and a pin that already sat there is
    // kept as it was). Measured on the hub 25/12: one image refused step 0
    // and the ordinary re-pin held the session on the paid successor for 968
    // requests (9 h 48). A walk that ALSO skipped a step for another reason
    // (context, busy) writes no pin either: the media-refused step may still
    // serve this session's image-free requests. Like #1828's set, and with
    // the same single reader.
    const mediaSkips = new Set<number>();
    // #681: set when a context-skip has JUMPED this request into the sonnet
    // cascade. Single jump per request by construction (the target role is
    // always "sonnet", and the jump predicate excludes an already-sonnet walk),
    // so no ping-pong between cascades is possible. On main the flag threads as
    // roleOverride into handler construction; here the loop's own serveModel
    // swap reads it (the post-jump nominal serves jumpNominal, and the loop's
    // resolution/budget labels re-key on the TARGET role through `role`).
    let cascadeRoleJumped = false;
    // #681: the target role's mapped nominal, captured at the jump — the only
    // label a post-jump NOMINAL serve can be announced under (an unarmed jump
    // records no cascade rung; without this the recorder no-ops and the banner
    // names the refusing origin step).
    let jumpNominal: string | undefined;
    const attemptStepForSession = async (
      target: { step: FailoverStep; stepIndex: number; concrete: string },
      serveOpts: {
        /** #2075 — the role under which this serve is recorded and announced. */
        role: FailoverRole;
        /** #1515 — the status the NOMINAL attempt ended with: the one
         *  fact a notice may state about why the walk opened. */
        triggerStatus: number;
        /** #2075 — write the walk hold when this attempt SERVES (the
         *  walk's case). A held request never writes a hold of its own. */
        holdOnServe?: boolean;
        /** #2075 — this serve is a WALK HOLD (the session is being kept
         *  on the step), not a one-shot walk: the notice says so. */
        hold?: boolean;
      }
    ): Promise<
      | { served: Response }
      | { served: null; status: number; errBody: string; unroutable?: string; skip?: string }
      | { served: null; budgetRefused: true }
    > => {
      const serveRole = serveOpts.role;
      const triggerStatus = serveOpts.triggerStatus;
      const targetDelegation = target.step.roleRef
        ? resolveDelegationOwner(serveRole, target.step)
        : null;
      // #654 r1 — the walk serves through the SAME endpoint budget as
      // the loop. A walk target carrying knobs is evaluated BEFORE the
      // call (on the hub, the budgeted vLLM endpoint is the haiku
      // cascade's step 0 — the first servable target of a haiku
      // overload walk, the exact traffic the budget exists to bound),
      // a refusal is a SKIP (zero calls, no state, advance to the next
      // servable step), and a served attempt commits its lease and
      // wraps its response — a walk-served request holding no lease
      // is the module's own "Σ lies low" failure.
      const walkBudgetPrefix = endpointPrefixOf(target.concrete);
      const walkBudget = walkBudgetPrefix
        ? evaluateEndpointTokenBudget(
            walkBudgetPrefix,
            body,
            { machine: machineHeader ?? undefined, session: sessionKey ?? undefined },
            process.env,
            Date.now(),
            (info) => logStderr(info)
          )
        : null;
      if (walkBudget?.refused) {
        log(
          `[Failover] WALK-SKIP ${role} → ${target.concrete} reason=busy ${formatBudgetFacts(
            walkBudget.facts,
            true,
            walkBudget.reason
          )} — endpoint token budget (#654)`,
          true
        );
        return { served: null, budgetRefused: true };
      }
      // #747 (b) / #1515: the walk's substitute gets the request-side
      // serving note like any substitute. The banner that announces it
      // is stripped from assistant history before the next upstream
      // call, so without this note the model that served a walk lost
      // the capability facts the #747 split promises (review of #1522,
      // blocking finding 2). Same mutate-before / restore-after pattern
      // as the loop's own attempt, scoped to THIS attempt: restored on
      // every exit that did not serve — a first target that fails must
      // not leave its note for the advance to stack a second one on.
      // The text is the banner's own (`buildWalkNoticeText`), so the
      // client and the serving model read the same facts.
      // #2004: the request-side note is OPT-IN
      // (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`), default off.
      const systemBeforeWalkNote = body.system;
      const walkServingNote = buildRequestWalkNote(
        clientRole ?? serveRole,
        target.step,
        target.stepIndex,
        { triggerStatus: triggerStatus },
        cascadeRoleJumped ? serveRole : undefined
      );
      if (walkServingNote) appendSystemNote(body, walkServingNote);
      // #2030: the compaction note on the walk's target too — same key
      // (the walk's concrete), same trigger (a condensation request),
      // same lifetime: restored below unless this step served.
      const messagesBeforeWalkNote = body.messages;
      const walkCompactionNote = applyCompactionNote(body, target.concrete);
      const restoreWalkNote = (): void => {
        if (walkServingNote) body.system = systemBeforeWalkNote;
        // #2030: the compaction note shares that lifetime.
        if (walkCompactionNote) body.messages = messagesBeforeWalkNote;
      };
      let walkRelease: (() => void) | undefined;
      try {
        // Resolved like a loop attempt (`resolveAttempt`): the walk's
        // target carries its own native signing, and a `claude@<id>`
        // target its bare id, for the duration of this one attempt.
        const walkResolution: RequestResolution = {};
        const walkHandler = await resolveAttempt(c, target.concrete, walkResolution);
        const targetHandler = withAdvisor(
          withRequestHooks(walkHandler),
          nativeSigningOf(c) ?? defaultRequestSigning(target.concrete),
          advisorPresence
        );
        const modelBeforeWalk = body.model;
        if (walkResolution.nativeModel) body.model = walkResolution.nativeModel;
        if (walkBudget) walkRelease = walkBudget.commit();
        // #317: the walk is a paid upstream attempt too — fresh token.
        openSessionBudgetAttempt(c.req.raw, machineHeader, sessionKey, process.env);
        // #1055 g2 — the walk feeds the lane ledger too. CR B1: keyed
        // on `requestedModel` (the admission's spelling), same reason
        // as the loop-site open above. CR3 B5: on the #654 budget-skip
        // → walk path this is the ONLY open — the loop-site open lives
        // in the `else` of `budgetSynthResponse`, and a budget-skipped
        // nominal never reaches it (pinned by route L10: without this
        // open, a lane behind a saturated endpoint budget would spend
        // through the walk with no ledger at all).
        openLaneBudgetAttempt(
          c.req.raw,
          c.req.header("x-claudish-lane") ?? null,
          requestedModel,
          process.env
        );
        let targetResp: Response;
        const walkAttemptStartedAtMs = Date.now();
        try {
          targetResp = await targetHandler.handle(c, body);
        } finally {
          // The bare-id rewrite never outlives the walk's attempt.
          if (walkResolution.nativeModel) body.model = modelBeforeWalk;
        }
        // #1209 (2/2): the client left mid-attempt — the marked answer
        // is a NON-state. Mirror the served return's shape (the lease
        // is carried, so it is released with the bytes) but skip the
        // success bookkeeping: a step that answered nobody proved
        // nothing.
        if (isClientGoneResponse(targetResp)) {
          restoreWalkNote(); // nobody received it — the note dies with the attempt
          return {
            served: walkRelease ? withBudgetRelease(targetResp, walkRelease) : targetResp,
          };
        }
        if (targetResp.ok) {
          // #2075 (review, blocking): a HELD step that answers a step-skip
          // is NOT serving this request — the 200 shapes are refusals
          // (the context recovery turn, the content-refusal labeled
          // turn) — and the caller hands the request back to today's
          // path, where the NOMINAL serves it. Nothing of this attempt
          // may survive that hand-off: no notice record (the nominal's
          // own record is a no-op by design), the notes restored (this
          // base restores them by hand on every non-serving exit), and
          // no success bookkeeping. The answer itself is still
          // returned: the caller cancels it (it carries the skip
          // header the give-up line reports) and follows today's path.
          const heldSkip = serveOpts.hold === true ? readStepSkip(targetResp) : null;
          if (heldSkip !== null) {
            restoreWalkNote();
            return {
              served: walkRelease ? withBudgetRelease(targetResp, walkRelease) : targetResp,
            };
          }
          // #1515: this request WAS substituted — the WALK served it —
          // and a substitution is announced (doctrine). The loop's own
          // record site sits below it; the walk mirrors it here so the
          // notice builders name the step that actually answered, and
          // the `walk` mark lets the notice builders announce a serve
          // that by #299 B's no-state contract left nothing armed —
          // with the status the nominal attempt ended with, the one
          // fact the text states about why. Role = the client's, as
          // everywhere: a post-jump walk records under the role the
          // client asked for, `via` naming the cascade that served.
          recordServedStepForNotices(
            c,
            clientRole ?? serveRole,
            target.step,
            target.stepIndex,
            cascadeRoleJumped ? serveRole : undefined,
            undefined,
            { walk: { triggerStatus: triggerStatus, hold: serveOpts.hold === true } }
          );
          // #2075 — the WALK HOLD: this session was served by a step,
          // and while the nominal bucket stays contended its next
          // requests go straight there — no nominal round-trip, no
          // model switch, no re-read of the conversation by a plan
          // that just refused it. The hold writes NO failure state of
          // its own (no arm, no mark, no wall, no dwell pin): it is a
          // memory of where the session was served, not a verdict on a
          // provider. The expiry is fixed here, at the walk — a later
          // read never extends it. A step-skip answer (`busy`,
          // `context`, `media`, `content`) is the step REFUSING this
          // request — the 200 shapes arrive here as `ok` — so it
          // writes no hold either: a session is only ever held on a
          // step that answered.
          if (serveOpts.holdOnServe && readStepSkip(targetResp) === null) {
            writeWalkHold({
              role: serveRole,
              bucket: bucket ?? "",
              session: sessionKey,
              stepIndex: target.stepIndex,
              concrete: target.concrete,
              triggerStatus: triggerStatus,
              ttlMs: readWalkHoldMs(process.env),
              isLastRung: rule ? target.stepIndex === rule.steps.length - 1 : false,
              allowLastRung: walkHoldLastRungAllowed(process.env),
            });
          }
          if (!target.step.roleRef) resetStepSuccess(serveRole, target.stepIndex);
          // #2064: a real answer only, as at the loop's own site.
          if (readStepSkip(targetResp) === null) {
            noteConcreteServed(target.concrete, walkAttemptStartedAtMs);
          }
          // Only credit the owner that actually served: a delegation
          // resolved to a different concrete (or to null ⇒ cannot
          // serve) during the round-trip must not lift a wall or reset
          // a step on a success it did not produce.
          if (targetDelegation && targetDelegation.concrete === target.concrete) {
            if (targetDelegation.owner.nominal) {
              onNominalSuccess(
                targetDelegation.owner.role,
                concreteStepBucketOfSync(targetDelegation.concrete)
              );
            } else {
              resetStepSuccess(targetDelegation.owner.role, targetDelegation.owner.stepIndex);
            }
          }
          return {
            served: walkRelease ? withBudgetRelease(targetResp, walkRelease) : targetResp,
          };
        }
        // Not ok: READ the body — it is both the classifier's input
        // (#598) and the drain; the drained bytes end the lease.
        // Nothing is written. #2075: the skip header is read HERE, before the
        // drain — on this base every skip answer is a NON-OK response (the
        // context recovery turn included) except #1828's `content` labeled
        // turn, a 200 the `ok` branch above already handed back; the held
        // path names the reason in its give-up line.
        restoreWalkNote(); // the attempt did not serve — its note goes with it
        const walkSkip = readStepSkip(targetResp);
        const targetErrBody = await targetResp.text().catch(() => "");
        walkRelease?.();
        return {
          served: null,
          status: targetResp.status,
          errBody: targetErrBody,
          ...(walkSkip ? { skip: walkSkip.reason } : {}),
        };
      } catch (err) {
        // The attempt itself threw — the note (if any) and the lease
        // (if committed) end here, then the throw is classified as
        // below.
        restoreWalkNote();
        walkRelease?.();
        // #769 — a RoutingError here is NOT an attempt failure: the
        // target was unroutable at CONSTRUCTION (no credential for its
        // provider on this host), so zero upstream calls were paid. It
        // is classified apart; every other throw has no class and
        // therefore never advances.
        if (err instanceof RoutingError) {
          return { served: null, status: 0, errBody: "", unroutable: err.message };
        }
        return { served: null, status: 0, errBody: "" };
      }
    };
    let response: Response | undefined;
    // #299-B: one-shot bounded — a nominal transient overload walks to the
    // first servable cascade step at most ONCE per request, whatever the loop
    // does afterwards. The walk's patience is measured from HERE, so it
    // accounts for everything the nominal attempt already spent.
    let overloadWalked = false;
    const cascadeStartedAtMs = Date.now();
    // #2064: when the current attempt left for its upstream.
    let attemptStartedAtMs = cascadeStartedAtMs;
    // ── #2075 — the WALK HOLD ────────────────────────────────────────────────
    // A session the walk served keeps that step while the nominal bucket is
    // still contended: its next requests go straight there, so the whole
    // conversation is not re-read by a model that just refused it (the
    // measured cost of a model change is ~4× the fresh tokens of a request
    // that stays — 18 407 against 564 on the hub's ledger).
    //
    // OFF by default: `CLAUDISH_FAILOVER_WALK_HOLD_MS` unset, empty, `0` or
    // not all digits ⇒ nothing differs from today, and the path below is
    // never entered. The hold writes NO failure state (no arm, no mark, no
    // wall, no dwell pin) — it is a memory of where the session was served,
    // not a verdict on a provider.
    //
    // It is read only while the contention is REAL: the nominal bucket must
    // have been refused for overload within the freshness window, by ANY
    // session. When the contention is over, the session goes back to the
    // nominal and the hold is dropped.
    const walkHoldMs = readWalkHoldMs(process.env);
    if (
      walkHoldMs > 0 &&
      role &&
      sessionKey &&
      bucket &&
      // #1839: a held step is a substitution too — an opted-out request never
      // reads the hold (main's #2085 guard, carried by the port).
      !noFailover &&
      !keylessNative &&
      !isLivenessProbe(c) &&
      // A session under an ARMED cascade never reads the hold: the cascade
      // is already substituting for that role, and the hold would compete
      // with it for the same request.
      !isFailoverActive(role, bucket)
    ) {
      const hold = readWalkHold(role, bucket, sessionKey);
      if (hold) {
        if (!nominalBucketContended(role, bucket, readWalkHoldFreshMs(process.env))) {
          // The contention is over — the next request goes back to the nominal.
          dropWalkHold(role, bucket, sessionKey);
        } else {
          // The held step must still be servable FOR THIS REQUEST: not
          // excluded for this machine, not benched, not walled, and not the
          // nominal's own bucket. The read-only resolver answers that; a step
          // that moved (a delegation re-pointed, a step skipped) is not the
          // held step any more, so the hold is dropped rather than serving a
          // stale target.
          const held = await resolveTransientStep(role, {
            bucketOf: concreteStepBucketOf,
            nominalBucket: bucket,
            afterStepIndex: hold.stepIndex - 1,
            machine: machineHeader,
          }).catch(() => null);
          if (!held || held.stepIndex !== hold.stepIndex) {
            dropWalkHold(role, bucket, sessionKey);
          } else {
            const heldServe = await attemptStepForSession(held, {
              role,
              triggerStatus: hold.triggerStatus,
              hold: true,
            });
            if (heldServe.served) {
              // #2075 point 5 — a step-skip answer (`busy`, `context`, `media`,
              // `content`) is the step REFUSING this request, and its 200
              // shapes (the context recovery turn, the content-refusal labeled
              // turn) reach here as `ok`: the skip header is the only mark that
              // tells them apart. The hold is dropped and the request follows
              // TODAY'S path (the loop re-attempts, nominal first) instead of
              // sitting on a step that just said no to it.
              const skip = readStepSkip(heldServe.served);
              if (skip === null) {
                log(
                  `[Failover] WALK-HOLD ${role} → ${held.concrete} (step ${held.stepIndex}) — served; the nominal bucket ${bucket} is still contended (HTTP ${hold.triggerStatus})`,
                  true // forceConsole — operational event, countable marker
                );
                return heldServe.served;
              }
              try {
                heldServe.served.body?.cancel();
              } catch {}
              dropWalkHold(role, bucket, sessionKey);
              log(
                `[Failover] WALK-HOLD-GIVE-UP ${role} → ${held.concrete} (step ${held.stepIndex}) — the step refused (skip ${skip.reason}); the request follows today's path`,
                true
              );
            } else {
              // The held step refused (it failed): the hold is dropped and the
              // request follows TODAY'S path — nominal first — with no state
              // written by the hold.
              dropWalkHold(role, bucket, sessionKey);
              const refused =
                "status" in heldServe
                  ? `HTTP ${heldServe.status}${"skip" in heldServe && heldServe.skip ? `, skip ${heldServe.skip}` : ""}`
                  : "refused";
              log(
                `[Failover] WALK-HOLD-GIVE-UP ${role} → ${held.concrete} (step ${held.stepIndex}) — the step refused (${refused}); the request follows today's path`,
                true
              );
            }
          }
        }
      }
    }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // #1905 (review P2): each attempt starts with no announced-reset note. The
      // native handler of THIS attempt writes it and the arm of THIS attempt's
      // refusal reads it (below); dropped here it can never be inherited by the
      // next step — a delegated nominal that is not native answers a 402 that
      // must wall on the ladder, not lift at the native 429's reset.
      clearAnnouncedWallReset(c.req.raw);
      // #609: an override attempt serves the walk's concrete verbatim and reads
      // no failover state — the walk chose the concrete, a re-resolution would
      // hand the dead one back. Typed read: the only writer is the closure
      // below, which control-flow narrowing cannot see.
      const override = delegationOverride as DelegationOverride | null;
      delegationOverride = null;
      // #1490 — which candidate an override machine's attempt serves, read from
      // failover state per attempt (an attempt arms). Null for every other
      // request, for a keyless native one (it is never substituted, #412), and
      // on a #609 delegation override (the walk chose the concrete).
      const mnPhase = (() => {
        if (override || !machineNominal || !role || keylessNative) return null;
        const phase = machineNominalPhaseOf(machineNominal, role, bucket);
        // An override this host cannot route is skipped for the rest of THIS
        // request's walk — the fleet nominal takes its place (`fleet` exists
        // only with that bucket free, which the phase just established).
        return phase === "nominal" && machineNominalUnroutable ? "fleet" : phase;
      })();
      // #1839: an opted-out request never takes the fleet nominal in place of
      // its machine's own (#1490's first substitute is a substitution too).
      const servingFleetNominal = mnPhase === "fleet" && !noFailover;
      if (noFailover && role && !override) {
        // #1839 — the request's own nominal is walled and it renounced the
        // cascade: refused HERE, labeled, with no upstream call and no state
        // written (the wall is fleet state another request armed; this one
        // neither walks past it nor re-probes through it). Its own nominal is
        // the machine override's bucket when one applies (#1490), else the
        // request's. Walls only (`armExempt`): under a config arm the nominal
        // is not measured down, so it is called and answers for itself.
        const ownBucket = machineNominal ? machineNominal.bucket : bucket;
        if (ownBucket !== undefined && isFailoverActive(role, ownBucket, true)) {
          log(
            `[Failover] NO-FAILOVER ${role} [${ownBucket}] — nominal ${requestedModel} walled; refused locally (HTTP 429), no upstream call (#1839)`,
            true // forceConsole — operational event, countable marker
          );
          return noFailoverRefusalResponse(requestedModel);
        }
      }
      const resolved =
        override && rule
          ? { step: rule.steps[override.stepIndex], stepIndex: override.stepIndex }
          : servingFleetNominal
            ? { step: fleetNominalStep(machineNominal!.fleetTarget), stepIndex: -1 }
            : role && !keylessNative && !noFailover
              ? resolveFailoverTargetForSession(
                  role,
                  sessionKey,
                  bucket,
                  skippedSteps,
                  machineHeader,
                  // #1150(b): an alias-only explicit pin (`mmc@MiniMax-M3.1-Flash`
                  // under `ROLE_MODELS minimax-m3:haiku`) is never diverted by a
                  // CONFIG ARM — walls still divert it, so the request keys on
                  // its real provider bucket. Undefined for every machine-blind
                  // caller: unchanged behavior.
                  requestedModel,
                  // #1828: a walk with a content skip leaves the session's pin
                  // exactly as it was; #1998: a walk with a media skip writes no
                  // pin. The loop's resolution carries both sets (v15 port:
                  // this base resolves ONCE per attempt, at the loop; main
                  // threads them to the handler swap too).
                  requestOnlySkips,
                  mediaSkips
                )
              : { step: null as FailoverStep | null, stepIndex: -1 };
      const { stepIndex } = resolved;
      // #1808 (b): the OVERFLOW bound THIS attempt's nominal wait was armed
      // with (0 = not armed). Declared at the iteration's level so the walk
      // block below, outside the attempt's `else`, reads it after the attempt.
      // It gates the overflow with the response's own token
      // (`isNominalQueueExpiry`, review R1): the response must be the queue's
      // answer, never an upstream's overload reaching the same block.
      let nominalOverflowMs = 0;
      // #1490: a fleet-nominal serve is nominal-CLASS (no rung, never pinned —
      // its phase is derived from the walls, so every request of the machine
      // flips back the moment the override's bucket reopens). Its bookkeeping
      // keys on the fleet nominal's OWN bucket: a refusal there walls that
      // meter, a success there is that meter's verified recovery. Every other
      // attempt keeps `bucket`.
      const attemptBucket = servingFleetNominal ? machineNominal!.fleetBucket : bucket;
      // #274: when this attempt serves a role-step's DELEGATION, the bookkeeping
      // must reach the OWNING side (target's bucket for its nominal, target's
      // step otherwise) — derived from the RESOLUTION itself.
      const delegation = override
        ? { concrete: override.concrete, owner: override.owner }
        : role && resolved.step?.roleRef
          ? resolveDelegationOwner(role, resolved.step)
          : null;
      // #609: arm the next delegated concrete for THIS step, when the target's
      // path still has one this request has not paid. True = the caller drains
      // and `continue`s; false = today's advance / surface.
      const walkDelegatedTarget = (): boolean => {
        if (!role || !delegation || !resolved.step?.roleRef || stepIndex < 0) return false;
        if (delegationWalks >= delegationCandidateBound(resolved.step)) return false;
        paidConcretes.add(delegation.concrete);
        const next = resolveDelegationExcluding(resolved.step, paidConcretes);
        if (!next) return false;
        delegationWalks++;
        delegationOverride = { stepIndex, concrete: next.concrete, owner: next.owner };
        log(
          `[Failover] DELEGATION-WALK ${role}[${stepIndex}] — ${delegation.concrete} failed in this request; ` +
            `trying ${next.concrete} (${next.owner.role} ${next.owner.nominal ? "nominal" : `step ${next.owner.stepIndex}`})`,
          true // forceConsole — operational event, countable marker
        );
        return true;
      };
      // The step's target is already concrete — serve it verbatim (the v14
      // getHandlerForRequest is single-arg; the swap happens HERE, at the loop,
      // not inside resolution). The nominal goes through the request-side
      // mapping exactly as before the wiring — EXCEPT post-jump (#681): a
      // jumped nominal attempt serves the TARGET role's mapped nominal, the
      // same value main's resolveNominalTarget(roleOverride) lands on; mapping
      // the client's original name would send the walk back to the origin
      // role's lane. #1490: with a machine nominal context the nominal attempt
      // serves the machine's own nominal (or the fleet nominal standing in for
      // it) as a CONCRETE target — the same swap main's machine-aware
      // resolveNominalTarget performs inside getHandlerForRequest.
      const serveModel =
        override?.concrete ??
        (stepIndex >= 0 && resolved.step?.target
          ? resolved.step.target
          : servingFleetNominal && machineNominal
            ? machineNominal.fleetTarget
            : machineNominal
              ? machineNominal.target
              : cascadeRoleJumped && jumpNominal
                ? jumpNominal
                : requestedModel);
      // #681: the nominal LANE label — the keyless refusal names it and the
      // #654 budget prefixes by it. Post-jump it is the target role's nominal,
      // never the origin mapping. #1490: machine-aware — the lane this
      // machine's request would spend is its override's.
      const nominalLane =
        cascadeRoleJumped && jumpNominal
          ? jumpNominal
          : resolveNominalTarget(requestedModel, nominalMachine, scopedPin).target;
      // #412: the guard below (and only it) reads the UNWRAPPED resolution —
      // withRequestHooks/withAdvisor sit outside getHandlerForRequest exactly
      // because `instanceof NativeHandler` must stay visible here (same
      // doctrine as count_tokens' own check, see withAdvisorSwap's note).
      // #769 — an unroutable cascade step skips forward, like the #431 family:
      // the step is HEALTHY (no upstream answered — construction threw before
      // any call), the host just cannot route it, so no markStepFailed, no
      // bucket wall, no arm, no pin. The discriminator is WHO named the target:
      // stepIndex >= 0 (the CASCADE named it) → skip; -1 (the CLIENT named it)
      // → the throw stands, terminal 400 + env-var hint, unchanged.
      //
      // On main the catch wraps main's multi-arg construction; here the
      // construction is the loop's own single-arg call on `serveModel`, so the
      // catch sits at the same seam the swap does.
      let resolvedHandler: ModelHandler;
      // Upstream v15: what this attempt's resolution found besides the handler
      // (see `resolveAttempt`) — read at the pin seam below, for this attempt.
      const attemptResolution: RequestResolution = {};
      // #1490/#1916: a machine nominal (or the fleet nominal standing in for
      // it) is served as a concrete target (main's forceTarget seam); every
      // other nominal attempt keeps the request-side mapping, now machine-aware.
      const attemptOpts: { machine?: string | null; concrete?: boolean } | undefined =
        override ||
        stepIndex >= 0 ||
        servingFleetNominal ||
        machineNominal ||
        (cascadeRoleJumped && jumpNominal) ||
        // #1427: a scoped key's allowlisted explicit pin is the attempt's own
        // target — the `concrete` seam (main's forceTarget) skips the slot map,
        // the role mappings, the `--model` default and the machine override,
        // exactly the four rewrites the allowlist's decision forbids.
        isScopedPinTarget(requestedModel, scopedPin)
          ? { concrete: true }
          : { machine: nominalMachine };
      try {
        resolvedHandler = await resolveAttempt(c, serveModel, attemptResolution, attemptOpts);
      } catch (err) {
        // #1490: a machine override this host cannot route (no credential for its
        // provider, no custom endpoint) is not the machine's role dying — the
        // operator pointed one machine at a model this particular host cannot
        // serve (an AUTONOMOUS sidecar is the measured shape). Construction
        // threw before any call: skip it like an unroutable step (#769) — no
        // mark, no wall, no arm — and let the fleet nominal answer, announced.
        // The attempt is SPENT, not refunded: the override's slot of the
        // machine's walk is the one it would have used, and a refund would let
        // a mis-set flag re-enter this branch until the loop's bound.
        if (
          err instanceof RoutingError &&
          machineNominal &&
          mnPhase === "nominal" &&
          stepIndex === -1 &&
          role &&
          !override
        ) {
          machineNominalUnroutable = true;
          // #2140: the marker is written to be counted — it must count the
          // substitution the request actually gets. An opted-out request
          // (`x-claudish-no-failover: 1`) is NOT served by the fleet nominal:
          // `servingFleetNominal` is false for it and its refusal stands.
          const nominalOutcome = noFailover
            ? "the request renounced substitution, its refusal stands (#1839)"
            : "the fleet nominal serves, announced (#1490)";
          log(
            `[Nominal] SKIP machine override ${machineNominal.target} for ${role}@${machineHeader ?? "?"} — unroutable on this host: ${err.message} — ${nominalOutcome}`,
            true // forceConsole — operational event, countable marker
          );
          continue;
        }
        if (!(err instanceof RoutingError) || !role || stepIndex < 0 || !rule) throw err;
        const concrete = delegation?.concrete ?? resolved.step?.target ?? serveModel;
        // The dead concrete was never PAID (construction threw before any
        // call), and the #609 walk's exclusion set is built only from what a
        // request paid — so without this entry `resolveDelegationExcluding`
        // re-offers the same unroutable concrete (with `attempt--`) until the
        // candidate bound is hit, and the delegation's own routable steps are
        // never tried (R1, measured on main 31/10). NOTE: this base's set is
        // flat across steps (main's `triedConcretes` is index-keyed), so the
        // entry excludes the dead concrete everywhere in this request — a
        // strictly safer reading for a concrete that cannot be built at all.
        paidConcretes.add(concrete);
        // A delegation path may hold another routable concrete — try it first
        // (#609 semantics: the next iteration re-enters this try on the
        // override and skips again if that one is unroutable too).
        if (walkDelegatedTarget()) {
          attempt--; // outside the caller's budget, bounded by the candidate count
          continue;
        }
        const canSkipStep =
          stepIndex < rule.steps.length - 1 && attempt + 1 < maxAttempts && !stepSkipDisabled();
        if (canSkipStep) {
          log(
            `[Failover] SKIP ${role}[${stepIndex}] reason=unroutable ${concrete} — advancing to next step, no failure mark (#769)`,
            true // forceConsole — operational event, countable marker
          );
          skippedSteps.add(stepIndex);
          continue;
        }
        // Last step (or no routable successor): refuse in the labelled overload
        // form — the cascade has no routable step on THIS host, and a bare
        // routing 400 would read as a client error for a host-local gap.
        log(
          `[Failover] STEP-UNROUTABLE ${role}[${stepIndex}] ${concrete} — last step, no routable successor (#769)`,
          true // forceConsole — operational event, countable marker
        );
        return new Response(
          JSON.stringify(
            wrapAnthropicError(
              529,
              `Cascade ${role} has no routable step on this host — ${concrete}: ${err.message}`,
              "overloaded_error"
            )
          ),
          {
            status: 529,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "2",
              "x-claudish-step-skip": encodeStepSkipHeader("unroutable", concrete),
            },
          }
        );
      }
      const handler = withAdvisor(
        withRequestHooks(resolvedHandler),
        nativeSigningOf(c) ?? defaultRequestSigning(serveModel),
        advisorPresence
      );
      // Capture pipeline contract (fork extension): one [Request] line per
      // request, AFTER handler resolution — the handler that actually serves
      // attempt 0, so an armed role logs the step's lane, not the nominal's.
      if (attempt === 0) {
        logRequest(body, handler.constructor.name, c.req.raw, hostnameConfig.remoteAddrMap);
        // #747 (b): serving banners never travel upstream. On main the strip
        // sits at the top of handleWithCascade because logRequest runs at the
        // ROUTE, before the cascade; on this base logRequest lives INSIDE the
        // loop, so the equivalent contract — capture keeps the client's
        // verbatim history (the banner-count instruments read it), every
        // handler of every attempt forwards clean history — puts the strip
        // right HERE, after the capture line and before the first
        // handler.handle below. Attempt 0 is the only capture; later attempts
        // inherit the already-stripped body. Kill switch:
        // CLAUDISH_FAILOVER_NOTICE_STRIP=0.
        if ((process.env.CLAUDISH_FAILOVER_NOTICE_STRIP || "").trim() !== "0") {
          stripServingNoticesFromRequestBody(body);
        }
        // Row 9 (#101) — the billing-header strip, at the same seam as the
        // notice strip above: on main it runs at the ROUTE with the entry
        // handler's `instanceof NativeHandler`, on this base the loop IS the
        // serving path for both ingresses, so it runs here, on the handler
        // that actually serves attempt 0. `resolvedHandler` is the unwrapped
        // one — `withAdvisor(withRequestHooks(…))` hides the `instanceof`
        // (same rule as the keyless check below). Attempt 0 only: later
        // attempts inherit the already-stripped body, exactly as main's
        // single route-level pass leaves the cascade's next steps. The
        // transform-level strip already cleans every ComposedHandler payload
        // (see the import comment) — this is the fork-seam parity pass, and
        // the `isNative` argument is what B3 pins: NativeHandler forwards
        // THIS object, so a strip here with the wrong flag would take the
        // header out of Anthropic's own traffic.
        stripBillingHeaderFromBody(body, resolvedHandler instanceof NativeHandler);
      }
      // #412 — the keyless exemption admits, this decides. A request admitted
      // without a credential of its own may only be served by the native
      // passthrough (which spends the CLIENT's Anthropic-shaped credential).
      // Every other resolution spends one the caller does not hold: a modelMap
      // reroute, a routing entry, a custom endpoint, a cascade step, the vision
      // fallback. On main this sits after the revisit guards' `continue`s and
      // before the native pin mutates the body; on this base the equivalent
      // window is HERE — after the attempt-0 capture (on main logRequest runs
      // at the route, so the refusal is captured there; keeping capture first
      // preserves that observable) and before the session-budget attempt opens,
      // the serving note mutates the body, or any upstream fetch is paid.
      //
      // Refuse BEFORE any upstream fetch. Two shapes, deliberately different:
      //   - nothing answered yet ⇒ labeled 401. The request never had a right
      //     to this lane;
      //   - a prior native attempt already answered ⇒ surface THAT. On a walled
      //     native bucket the honest answer to the client is their own 429 —
      //     their meter is the exhausted one — not a 401 blaming the key they
      //     never needed. (Today the arm-site return below exits the loop first,
      //     so this branch is defense-in-depth for any future path that lets a
      //     keyless request walk past a native refusal.)
      if (isKeylessExempt(c.req.raw) && !(resolvedHandler instanceof NativeHandler)) {
        // #412 (review ai-01 08/10, point 4): name a CONCRETE, non-secret lane,
        // never the handler class alone — `ComposedHandler` as the lane says
        // nothing about which credential the request resolved to, and an
        // operator reading the marker needs the target (`glm-5.3`,
        // `frognano-4b`) to know what would have been spent.
        const lane = resolved.step?.target ?? nominalLane;
        if (response) return response;
        logStderr(
          `[ProxyAuth] keyless request for ${requestedModel} resolves to a server-held credential (${lane}) — refused, zero upstream fetch`
        );
        return c.json(
          wrapAnthropicError(
            401,
            keylessRefusalMessage(requestedModel, lane),
            "authentication_error"
          ),
          401
        );
      }
      // #1651 — the role NOMINAL's slot wait is bounded by
      // CLAUDISH_NOMINAL_QUEUE_WAIT_MS (read per request; 0/unset = the
      // unbounded FIFO). Marked around THIS call only and cleared in the
      // finally: the #299-B walk below reuses the same Context for its step,
      // whose bound is #431's (or none), never the nominal's. Role-less
      // callers keep the unbounded FIFO — a notebook or SDK client with a
      // long deadline must not start receiving 529s it never asked for.
      //
      // #1808 (b) — the OVERFLOW bound, armed only where it can be honoured.
      // CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS (read per request; unset or 0
      // = off, and nothing differs from today). When set, a ROLE nominal
      // attempt waits at most that long for a slot, and the busy 529 its
      // expiry produces (the #431 wire — the mark below carries the bound)
      // is walked into the first servable step by the walk block below. Two
      // rules are decided HERE, before the wait is paid, because each must
      // leave the request exactly as today when it fails:
      //  - NEVER the last step (PAYG). The read-only probe is the walk's own
      //    resolver: when the only servable rung is the last one — or none
      //    is — the bound is NOT armed, and the request waits as it does
      //    today (the unbounded FIFO, or #1651's bound when that is set).
      //  - no overflow without a walk to catch it: the walk's own
      //    pre-response guards are mirrored (its kill switch, the native and
      //    keyless lanes, a role with more than one step) — a bound with no
      //    walk behind it would only cut the wait short and hand the client
      //    a 529 earlier than today.
      // With both bounds set, the tighter one is armed: #1651's promise
      // (never wait longer than it says — on the hub, under a relay's
      // header deadline) must survive the overflow. The probe is one
      // read-only resolution per nominal attempt, and only while set.
      const nominalQueueBoundMs = readNominalQueueWaitMs();
      nominalOverflowMs = 0;
      if (role && stepIndex === -1) {
        const overflowAskedMs = readNominalOverflowMs();
        const stepCount = rule?.steps.length ?? 0;
        if (
          overflowAskedMs > 0 &&
          stepCount > 1 &&
          !keylessNative &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
          (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() !== "0"
        ) {
          const probe = await resolveTransientStep(role, {
            bucketOf: concreteStepBucketOf,
            nominalBucket: attemptBucket ?? undefined,
            machine: machineHeader,
          }).catch(() => null);
          if (probe && probe.stepIndex < stepCount - 1) {
            nominalOverflowMs =
              nominalQueueBoundMs > 0
                ? Math.min(overflowAskedMs, nominalQueueBoundMs)
                : overflowAskedMs;
          }
        }
      }
      // #654 — in-flight token budget per endpoint, evaluated BEFORE the
      // upstream call: a local engine saturates on CONTEXT, not request count
      // (six ~200K-token bodies ≈ 1.2M KV against 750,747 available — measured
      // 2026-10-24, engine-side). The budget rides the #431 `busy` skip wire,
      // never the failure path. Inert unless the endpoint carries its knobs
      // (AC1); estimator bytes/3.5 (AC3); an identical resubmission REPLACES
      // its predecessor's estimate instead of adding one (AC5, arbitrated
      // 24/10 — a budget counting the measured 56% client echo as fresh
      // demand would trip on its own echo and divert a lane that has room).
      // A refusal only ever DIVERTS: a non-last step advances (skip semantics
      // — no mark, no wall, no arm, engine never sees the request); the
      // nominal synthesizes the same 529 the bounded busy wait produces and
      // lets the #299-B walk machinery own the diversion; a lane with no
      // diversion (last step, unconfigured role, walk off) serves anyway —
      // the budget bounds admission, it never refuses a servable request.
      // v14: the attempt's concrete is `serveModel` for a step (the loop's
      // own swap seam) and the mapped nominal for stepIndex -1, exactly the
      // two forms main's `attemptConcreteNow` collapsed.
      const budgetPrefix = endpointPrefixOf(stepIndex >= 0 ? serveModel : nominalLane);
      const budgetDecision = budgetPrefix
        ? evaluateEndpointTokenBudget(
            budgetPrefix,
            body,
            // v14: these two are `string | null` here (main holds
            // `string | undefined`) — normalized at the call site so the
            // module stays byte-identical to the trunk.
            { machine: machineHeader ?? undefined, session: sessionKey ?? undefined },
            process.env,
            Date.now(),
            (info) => logStderr(info)
          )
        : null;
      let releaseBudget: (() => void) | undefined;
      let budgetSynthResponse: Response | undefined;
      if (budgetDecision) {
        const budgetDetail = formatBudgetFacts(
          budgetDecision.facts,
          budgetDecision.refused,
          budgetDecision.reason
        );
        if (budgetDecision.facts.resubmit >= 2) {
          log(
            `[EndpointBudget] ${budgetPrefix} resubmit=${budgetDecision.facts.resubmit} in flight (${budgetDetail}) — estimate replaces its predecessor (#654 AC5)`,
            true // forceConsole — operational event, countable marker (AC5b)
          );
        }
        if (budgetDecision.refused) {
          const canSkipStep =
            role != null &&
            rule != null &&
            stepIndex >= 0 &&
            stepIndex < rule.steps.length - 1 &&
            attempt + 1 < maxAttempts &&
            !stepSkipDisabled();
          if (canSkipStep) {
            log(
              `[Failover] SKIP ${role}[${stepIndex}] reason=busy ${budgetDetail} ` +
                `(${serveModel}) — advancing to next step, no failure mark (endpoint token budget #654)`,
              true // forceConsole — operational event (#431/#654)
            );
            // #2080: a busy step is left for a short hold, not for a dwell. This
            // site is the #654 token-budget refusal; the generic skip site
            // below carries the concurrency-cap and 1302 refusals.
            if (role != null) holdBusyStep(role, sessionKey, stepIndex);
            skippedSteps.add(stepIndex);
            continue;
          }
          const canWalkNominal =
            role != null &&
            stepIndex === -1 &&
            rule != null &&
            rule.steps.length > 0 &&
            !keylessNative &&
            !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
            (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() !== "0";
          if (canWalkNominal) {
            // Same wire shape as ComposedHandler's bounded busy 529: the
            // #299-B walk block below picks it up (`isOverloadWalkClass` on
            // the 529), diverts one-shot to the first servable step, writes
            // no state — and when nothing is servable it surfaces this 529,
            // which the client retries on its own.
            log(
              `[Failover] budget-skip nominal ${requestedModel} (${budgetDetail}) — overload-class diversion (#654)`,
              true // forceConsole — operational event
            );
            budgetSynthResponse = new Response(
              JSON.stringify(
                wrapAnthropicError(
                  529,
                  `${budgetPrefix} busy — in-flight token budget exceeded (${budgetDetail})`,
                  "overloaded_error"
                )
              ),
              {
                status: 529,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "2",
                  "x-claudish-step-skip": encodeStepSkipHeader("busy", budgetDetail),
                },
              }
            );
          } else {
            logStderr(
              `[EndpointBudget] ${budgetPrefix} over budget with no diversion — serving anyway (${budgetDetail})`
            );
          }
        }
      }
      // #747 (b): while a SUBSTITUTE serves, it learns its capability delta
      // from the request side — appended to the top-level `system` of every
      // such request (the banners are stripped from history above, and the
      // in-content banner fires once per depth for the HUMAN). Applied around
      // the upstream call only, mutate-before / restore-on-failure: the
      // mutation never outlives the attempt that earned it (a failed attempt
      // walks to the next candidate, which earns its own note fresh). Nominal
      // attempts (stepIndex -1) carry no note.
      // #2004: the note is OPT-IN (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`); the
      // default is OFF — a small model copies the note and each copy becomes
      // an imitation source (26/12). The client-visible banner and the
      // condensation notice are unchanged.
      // #1490: the exception is a fleet nominal standing in for a machine's
      // own — nominal-class by index, a substitution by fact: it carries the
      // note like any substitute.
      const servingNote =
        role && resolved.step
          ? servingFleetNominal && machineNominal
            ? buildRequestServingNote(role, resolved.step, stepIndex, bucket, {
                target: machineNominal.target,
                label: machineNominal.target,
              })
            : stepIndex >= 0
              ? buildRequestServingNote(role, resolved.step, stepIndex, bucket)
              : null
          : null;
      const systemBeforeNote = body.system;
      // #2030: what `messages` was before THIS attempt's compaction note, or
      // null when it appended none. Iteration-level like the system note: the
      // attempt's own failure restore below hands the client's messages back
      // to the next attempt. An object for the same cause as `systemBeforeNote`
      // (a bare `undefined` messages is a legitimate "before").
      let compactionNoteRestore: { restoreTo: unknown } | null = null;
      // The budget synth path (nominal → 529 for the walk block) must NOT
      // reach the handler — the engine never sees a refused attempt (AC2).
      // NB: `response` outlives the iteration (declared above the loop), so
      // the gate here is the LOCAL flag, never `response` truthiness — a
      // previous iteration's cancelled skip response is stale state.
      if (budgetSynthResponse) {
        response = budgetSynthResponse;
      } else {
        // ── #1505 — the LAST-step throughput cap (DISARMED by default) ──────
        // A walled cascade lands every request of the wall on its last step
        // (measured 06/12: ×4.5–×6 arrivals on `ds@deepseek-flash` the moment
        // the z.ai nominal walled, because PAYG released the GLM latency the
        // agent loops were bound by). With a cap armed for this role's last
        // step, the attempt reserves a slot at the configured rate and waits
        // for it — bounded, abort-aware, BEFORE any upstream call (nothing
        // client-visible was emitted; the first-event watchdog starts with the
        // response). Unset ⇒ `readLastStepCap` returns null on the kill-switch
        // read alone: no added routing decision, no added bytes.
        //
        // v15 port: the attempt's concrete is `serveModel` — this base's own
        // swap seam, the two forms main's `attemptConcreteNow` collapsed — and
        // the wait OPENS the serve branch, ahead of the #747 note that mutates
        // the body, the #654 commit and both ledgers: main's order, kept.
        const lastCap =
          role != null && rule != null && stepIndex >= 0 && stepIndex === rule.steps.length - 1
            ? readLastStepCap(role, serveModel, stepIndex, rule.steps.length)
            : null;
        // #1239 / #1535 — a probe forgoes EVERY wait, this one included. A probe
        // carries its own bound (90 s for the watchdog, 10 s / 30 s for the
        // relay's deep probe), and against a last step saturated past its bound
        // it would wait out its deadline inside the cap's hold, or read the
        // cap's 529 as a hang — a healthy hub read as dead, and the sidecar
        // stuck AUTONOMOUS. So a probe is served UNCAPPED — no slot reserved, no
        // bound 529 — and the skip is countable. The rule is per request: every
        // other request in the same minute keeps the full cap.
        //
        // This base's probe reader is `handlers/shared/liveness-probe.ts` (the
        // #1239 leaf, re-ported with this fix). Only the cap waits on it here:
        // the overload patience, the recovery walk and the transports' 429
        // ladder are not on this base, so no other wait has a probe branch yet.
        const probeRequest = lastCap != null && isLivenessProbe(c);
        if (probeRequest) {
          log(
            `[Failover] LAST-CAP ${role}[${stepIndex}] (${serveModel}) skipped — liveness probe (#1505)`,
            true // forceConsole — operational event, countable marker
          );
        }
        if (lastCap && !probeRequest) {
          const slot = await acquireLastStepCapSlot(lastCap, syncClientAbortSignal(c, body));
          if (slot.outcome === "aborted") {
            // #1209 class: a departed client's answer is a NON-state — the
            // marked turn (shared/client-gone.ts), which the loop's
            // isClientGoneResponse guard returns before any bookkeeping.
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${serveModel}) — client left ${slot.waitedMs}ms into the wait, slot released, no upstream call (#1505)`,
              true // forceConsole — operational event, countable marker
            );
            return buildClientGoneResponse(requestedModel);
          }
          if (slot.outcome === "bound") {
            // Past the bound the request is answered with the labelled 529
            // overload form — on main the one the #1477 patience answers
            // with (that patience is not on this base; the form is). The
            // wording names the CAP, never a quota (isQuotaExhaustion must
            // not match it — pinned by the route test), and the step keeps
            // its health: no markStepFailed, no wall, no arm — the throttle
            // is OURS, not the step's.
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${serveModel}) would wait ${slot.requiredWaitMs}ms > bound ${lastCap.maxWaitMs}ms at ${lastCap.rpm}/min — answering 529 (#1505)`,
              true // forceConsole — operational event, countable marker
            );
            return new Response(
              JSON.stringify(
                wrapAnthropicError(
                  529,
                  `Cascade ${role} last step ${serveModel} is throughput-capped at ${lastCap.rpm} req/min — its slot is ${slot.requiredWaitMs}ms out, past the ${lastCap.maxWaitMs}ms bound; retry shortly (#1505)`,
                  "overloaded_error"
                )
              ),
              {
                status: 529,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "5",
                  "x-claudish-last-cap": `${serveModel}; rpm=${lastCap.rpm}; bound=${lastCap.maxWaitMs}ms; wait=${slot.requiredWaitMs}ms`,
                },
              }
            );
          }
          if (slot.waitedMs > 0) {
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${serveModel}) waited ${slot.waitedMs}ms at ${lastCap.rpm}/min — serving (#1505)`,
              true // forceConsole — operational event, countable marker
            );
          }
        }
        if (servingNote) appendSystemNote(body, servingNote);
        // #2030: the compaction note — a condensation request only, on a listed
        // served concrete. Same key as the serving note: the concrete this
        // attempt serves (`serveModel` for a step or a delegation, the mapped
        // nominal otherwise — the #654 budget prefix's own pair), same
        // lifetime: restored below when the attempt fails, so the next attempt
        // never inherits it. It edits the last user message, not `system`,
        // hence its own restore holder.
        if (compactionNoteArmed()) {
          compactionNoteRestore = applyCompactionNote(
            body,
            stepIndex >= 0 ? serveModel : nominalLane
          );
        }
        if (budgetDecision) releaseBudget = budgetDecision.commit();
        // Upstream v15: a `claude@<id>` target reaches the native passthrough
        // as the bare `<id>` (Anthropic answers a `claude@` string with a 400)
        // — a route-level rewrite on upstream, per attempt here. Restored on a
        // failed attempt, like the #218 pin right below.
        const bareNativeModel = attemptResolution.nativeModel;
        const modelBeforeNativeModel = body.model;
        if (bareNativeModel) body.model = bareNativeModel;
        // Row 3 (#218) — the native-lane version pin. Applied HERE, not at the
        // route, for main's own reason: only the attempt that actually lands on
        // NativeHandler may carry a pinned bare Anthropic id, and every later
        // cascade attempt is a budget provider that must see the body
        // untouched. `resolvedHandler` is the UNWRAPPED handler — the wrappers
        // (withAdvisor/withRequestHooks) hide `instanceof`, the same doctrine as
        // the keyless check above. Restored on a failed attempt so the mutation
        // cannot outlive it (a ComposedHandler later in the chain reads
        // payload.model for its `originalModel` telemetry). Not on a `claude@<id>`
        // spec: it names a version on purpose, like an explicit provider route.
        // #1916: the wire carries the model THIS attempt serves. A step, a
        // delegation (`role:opus` on a native Opus) and the fleet nominal name
        // it themselves; on the request's own nominal it is the machine's, when
        // it has one, else the fleet mapping's.
        const pinMappingInput = cascadeRoleJumped && role ? role : requestedModel;
        const attemptTarget =
          override || stepIndex >= 0
            ? serveModel
            : servingFleetNominal && machineNominal
              ? machineNominal.fleetTarget
              : machineNominalForRequest(pinMappingInput, nominalMachine);
        const pinnedModel =
          resolvedHandler instanceof NativeHandler && !bareNativeModel
            ? resolveNativeModelPin(body.model, modelMap, process.env, attemptTarget)
            : undefined;
        const modelBeforePin = body.model;
        if (pinnedModel) {
          const pinSource =
            override || stepIndex >= 0 || servingFleetNominal
              ? "cascade target"
              : attemptTarget !== undefined
                ? "machine nominal"
                : "modelMap role target";
          log(`[Proxy] native pin: '${modelBeforePin}' → '${pinnedModel}' (${pinSource})`, true);
          body.model = pinnedModel;
        }
        // #317: FRESH attempt token per paid upstream attempt — the usage sink
        // keys its max-ledger on it (two paid attempts of one request must
        // land in two slots). No-op when both bars are off.
        openSessionBudgetAttempt(c.req.raw, machineHeader, sessionKey, process.env);
        // #1055 g2 — the same attempt feeds the lane ledger (inert without a
        // lane header AND a bar for this (lane, model)). CR B1: keyed on
        // `requestedModel` (what the ADMISSION read), never `body.model` — the
        // #218 native pin rewrites body.model to the pinned version BEFORE this
        // site, and the two spellings would split the ledger key: consumption
        // booked under `claude-haiku-5-1` while admission looks up `claude-haiku-5`
        // (measured 200,200,200 against a bar of 700). CR3 B5: this open sits
        // in the `else` of `budgetSynthResponse` — a #654 budget-skipped
        // nominal NEVER reaches it, which is why the walk-site open is the
        // only ledger attach on that path (route L10 pins it).
        openLaneBudgetAttempt(
          c.req.raw,
          c.req.header("x-claudish-lane") ?? null,
          requestedModel,
          process.env
        );
        // #431 AC3 — a NON-LAST cascade step attempt carries a bounded wait for
        // a concurrency slot; on the last step (and on the nominal) the 529-skip
        // has no successor to advance to, so the bound there would convert a
        // long-but-finite queue wait into an empty skip. The unbounded re-mark
        // (0) matters for the SAME request: the marking lives on the Context,
        // per ATTEMPT, so an earlier attempt's bound must not survive into the
        // final one. Kill switch gates both sides: off = no bound anywhere.
        if (role && !stepSkipDisabled()) {
          if (stepIndex >= 0 && rule != null && stepIndex < rule.steps.length - 1) {
            markCascadeStepAttempt(c, readStepBusyWaitMs());
            markStepSkipEligible(c, true); // #679 — 1302-patience exemption
          } else {
            markCascadeStepAttempt(c, 0);
            markStepSkipEligible(c, false);
          }
        } else if (role) {
          // #1477 — switch off: the busy-wire markings stay off (today's
          // behavior — the refusal MARKS the step), but the patience exemption
          // still needs the attempt's step-ness. Without it a non-last step's
          // plain 1302 would pay the whole patient ladder before producing the
          // very skip the switch was asked to restore. isStepSkipEligible's
          // only reader is composed-handler's 1302 patience gate; the skip
          // itself is gated elsewhere, by the switch.
          markStepSkipEligible(
            c,
            rule != null && stepIndex >= 0 && stepIndex < rule.steps.length - 1
          );
        }
        // #1477 — a plain 1302 on the nominal of a walk-armed cascade belongs
        // to the #781 walk (seconds) only when a NON-LAST step is servable
        // RIGHT NOW: composed-handler's patience gate asks this lazily, and a
        // "no" makes the nominal wait. The marks mirror the walk's own
        // structural guards: nominal attempt, steps exist, native and keyless
        // lanes excluded; kill switches are read by the walk predicate itself.
        markCascadeWalkEligible(
          c,
          role != null &&
            stepIndex === -1 &&
            rule != null &&
            rule.steps.length > 0 &&
            !keylessNative &&
            !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`),
          async () => {
            // #1839: an opted-out request never waits for the #1477 patience
            // either — its nominal's refusal is the answer, returned at once.
            if (noFailover) return true;
            if (!role || !rule) return false;
            const target = await resolveTransientStep(role, {
              bucketOf: async (t) => concreteStepBucketOfSync(t),
              nominalBucket: attemptBucket ?? undefined,
              machine: machineHeader,
            }).catch(() => null);
            return target != null && target.stepIndex < rule.steps.length - 1;
          }
        );
        attemptStartedAtMs = Date.now();
        // #1808 (b): the overflow bound (`nominalOverflowMs`) and #1651's
        // bound (`nominalQueueBoundMs`) were armed above, ahead of the #654
        // budget evaluation, so EVERY role-nominal attempt carries them.
        // The mark below rides the handler call alone.
        markNominalQueueAttempt(
          c,
          role && stepIndex === -1
            ? nominalOverflowMs > 0
              ? nominalOverflowMs
              : nominalQueueBoundMs
            : 0
        );
        try {
          response = await handler.handle(c, body);
          // #1854: an auto-adopted version Anthropic does not know costs this
          // request one round trip, never its turn — the pin goes back and the
          // same body is resent once with the version it replaced. Only an
          // ADOPTED id is repaired here (the module knows the id it took);
          // a configured pin that 404s is the operator's to fix.
          const restoredPin = pinnedModel
            ? await pinAfterModelRefusal(modelBeforePin, pinnedModel, response)
            : null;
          if (restoredPin) {
            body.model = restoredPin;
            response = await handler.handle(c, body);
          }
        } finally {
          markNominalQueueAttempt(c, 0);
        }
        if (pinnedModel && !response.ok) body.model = modelBeforePin;
        if (bareNativeModel && !response.ok) body.model = modelBeforeNativeModel;
        if (servingNote && !response.ok) body.system = systemBeforeNote;
        // #2030: the compaction note has the same failure restore.
        if (compactionNoteRestore && !response.ok) body.messages = compactionNoteRestore.restoreTo;
      }
      if (releaseBudget && response) {
        // The lease lives exactly as long as the attempt's bytes: the wrapper
        // releases on stream end, consumer cancel, or error (a skipped/
        // cancelled body releases through its cancel hook; a bodyless
        // response immediately). Below this point every path — skip advance,
        // walk, notice wrap, return — carries the tracked body or drains it.
        response = withBudgetRelease(response, releaseBudget);
      }
      // #1209 (2/2): the client left — the marked answer is a NON-STATE. Every
      // `response.ok` consumer below (nominal success: walls lifted, dwell pins
      // released; step success: backoff cleared; a served step recorded for the
      // notices) would book a verified recovery on an answer NO provider
      // produced, for a client that will never read it. Return before any
      // bookkeeping; the notices and the capability condensation read the same
      // mark and pass it through.
      if (isClientGoneResponse(response)) return response;
      // #431 AC1/AC3 — a step that cannot take THIS request skips forward.
      // On this base every skip answer is a NON-OK response and is read in the
      // non-ok branch below — except ONE: #1828's content refusal, a labeled
      // 200 turn (`end_turn`, `message_stop`) carrying
      // `x-claudish-step-skip: content; code=<provider code>`. A 200 would run
      // the SUCCESS bookkeeping right below — booking a nominal recovery and
      // clearing a step's backoff on a refusal — so it is read here, first.
      // A NON-LAST cascade step with an attempt left advances on the #431 wire:
      // `[Failover] SKIP <role>[<i>] reason=content code=…`, no failure mark,
      // no wall, no arm, and the session's dwell pin left exactly as it was
      // (the request-only set; see resolveFailoverTargetForSession). The LAST
      // step, the nominal and every non-cascade path answer the labeled turn
      // itself: not a serve, never retried (moderation is deterministic for
      // the same text). The skip rides its OWN switch — the handler sets no
      // header while `CLAUDISH_FAILOVER_CONTENT_SKIP=0` — so `stepSkipDisabled`
      // (#431) does not gate it: off, this block would hand back the labeled
      // turn while a healthy successor could serve.
      {
        const contentSkip = readStepSkip(response);
        if (contentSkip?.reason === "content") {
          const hasSuccessor =
            role != null &&
            rule != null &&
            stepIndex >= 0 &&
            stepIndex < rule.steps.length - 1 &&
            // CR S4 (the #431 guard): a skip on the LAST iteration has no
            // attempt left to advance to — without this guard the `continue`
            // would exit the loop and fall through to an answer that is not
            // the client's (`maxAttempts` can be exhausted one iteration
            // before the last step is reached, e.g. a delegated resolution
            // that advanced mid-request).
            attempt + 1 < maxAttempts;
          if (hasSuccessor) {
            // A skip answers 200, so the attempt's own restore (failure only)
            // above did not fire — put `system` and `messages` back the way
            // the attempt found them, before the next attempt reads its notes
            // off this body (#747 serving note, #2030 compaction note). A note
            // never outlives the attempt that earned it.
            if (servingNote) body.system = systemBeforeNote;
            if (compactionNoteRestore) body.messages = compactionNoteRestore.restoreTo;
            log(
              `[Failover] SKIP ${role}[${stepIndex}] reason=content` +
                (contentSkip.detail ? ` ${contentSkip.detail}` : "") +
                ` (${delegation?.concrete ?? resolved.step?.target ?? serveModel}) — advancing to next step, no failure mark`,
              true // forceConsole — operational event (#431 AC4)
            );
            requestOnlySkips.add(stepIndex);
            skippedSteps.add(stepIndex);
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            continue;
          }
          return response;
        }
      }
      if (response.ok) {
        if (role) {
          // #431 CR B1: name the step that actually served, for the notices.
          // #681: the record is keyed on the role the CLIENT asked for
          // (clientRole — `role` is the jump target now), and a post-jump
          // NOMINAL serve records a synthesized step so the banner names the
          // sonnet subscription instead of the refusing origin rung.
          if (cascadeRoleJumped && !resolved.step && jumpNominal) {
            recordServedStepForNotices(
              c,
              clientRole ?? role,
              { target: jumpNominal, label: jumpNominal, direction: "improved" },
              -1,
              role
            );
          } else {
            recordServedStepForNotices(
              c,
              clientRole ?? role,
              resolved.step ?? undefined,
              stepIndex,
              cascadeRoleJumped ? role : undefined,
              // #1490: the fleet nominal standing in for the machine's own is a
              // -1 record of its own — announced, never read as a plain nominal.
              servingFleetNominal && machineNominal
                ? { target: machineNominal.target, label: machineNominal.target }
                : undefined
            );
          }
          // #1490: a fleet-nominal serve books on the fleet nominal's bucket —
          // its refusal run is voided, its recovery verified, by the meter it drew on.
          if (stepIndex === -1)
            onNominalSuccess(role, attemptBucket); // nominal healthy → fresh episode + maybe recovery
          else resetStepSuccess(role, stepIndex);
          // #2064: the same model may be benched in ANOTHER role's cascade, on a refusal
          // this answer has outdated. The header guard is main's: there a 200 carrying it
          // is a turn the proxy built (#79). This base answers that refusal with a 400.
          if (readStepSkip(response) === null) {
            noteConcreteServed(
              override || stepIndex >= 0 || servingFleetNominal ? serveModel : nominalLane,
              attemptStartedAtMs
            );
          }
          // #274: the concrete model succeeded — clear the OWNING side too, in
          // the owner's vocabulary, never the delegating role's own bucket.
          if (delegation) {
            if (delegation.owner.nominal) {
              onNominalSuccess(
                delegation.owner.role,
                concreteStepBucketOfSync(delegation.concrete)
              );
            } else {
              resetStepSuccess(delegation.owner.role, delegation.owner.stepIndex);
            }
          }
        }
        return response;
      }
      if (!role) return response; // no role → no cascade possible
      let errBody = "";
      try {
        errBody = await response.clone().text();
      } catch {
        // unreadable body — status alone still decides for 402
      }
      const reason = `HTTP ${response.status} from ${requestedModel}`;
      if (!isQuotaExhaustion(response.status, errBody)) {
        // #317/#276 bookkeeping below reads this; the #431 skip above needs it
        // BEFORE any mark is written, so it is computed once, here.
        const isIntermediateStep =
          stepIndex >= 0 && rule != null && stepIndex < rule.steps.length - 1;
        // #299-B — one-shot overload walk. A 529 (or a 429/503 whose body names
        // an overload, or the proxy's own 400 `connection_error` synthesis) on
        // the NOMINAL is a PROVIDER saying "unreachable / overloaded", not the
        // role's plan being walled (#299 measured 30 % of MiniMax attempts
        // failing so, 2026-10-02): the client retried a dozen times against the
        // same overloaded provider and then dropped the turn. Try the FIRST
        // SERVABLE cascade step ONCE, for this request only, and write no
        // FAILURE state — no arm, no stepFailures mark, no bucket wall, no
        // dwell pin (a SERVED attempt still mirrors the loop's success
        // bookkeeping, which a wall never feeds). The separation is the #170
        // re-forward's (`no markFail`): the moment the overload lifts, the very
        // next request re-probes the nominal instead of riding a cascade the
        // role was never exiled to.
        //
        // The NATIVE lane is excluded on purpose (review of #326, point 1): its
        // bucket is `anthropic-native/<model>` and its meter is the CLIENT's
        // own Anthropic credential — a native 529 says nothing about a plan
        // being walled, and Claude Code already retries its 529s on its own.
        //
        // v14 shape: no `forceTarget` seam is needed. This base's
        // getHandlerForRequest is single-arg and the loop swaps the step in
        // itself (`serveModel` above), so the walk serves `walk.concrete`
        // through the SAME construction path a step attempt uses.
        // #2075 — the CONTENTION SIGNAL: this nominal bucket was refused for
        // overload. Recorded for EVERY session that hits it (the contention is
        // collective: 83 % of the departures measured on the hub had another
        // session leaving within the 30 seconds before), and it carries no
        // state of ours — a signal, not a verdict. The walk hold is read
        // against it: a session that was served elsewhere keeps its step only
        // while this signal is fresh.
        //
        // It is noted BEFORE the walk's own guards, so a refusal that never
        // walks (no servable step, the walk switched off, the client opted
        // out) still says the bucket is contended. The native lane is
        // excluded — its meter is the client's own credential, and a native
        // 529 says nothing about a plan being contended.
        if (
          stepIndex === -1 &&
          !keylessNative &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
          (isOverloadWalkClass(response.status, errBody) || isConcurrencyRefusalWalk(response))
        ) {
          noteNominalOverload(role, bucket ?? "");
        }
        const walkDisabled = (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() === "0";
        if (
          stepIndex === -1 &&
          !overloadWalked &&
          !walkDisabled &&
          rule != null &&
          rule.steps.length > 0 &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
          // #412 (main #416 point 3): a keyless request never walks — the walk
          // serves the turn from a step the FLEET pays for, which is exactly
          // what the keyless invariant forbids, and its "no failure state"
          // promise would not make that spend legitimate. The native lane is
          // already excluded above by its bucket prefix, but that predicate is
          // a property of `nominalBucketOfModel` and a future bucketing change
          // would reopen the path silently.
          !keylessNative &&
          // #781: a plain 1302 (z.ai plan concurrency, "Rate limit reached for
          // requests") matches none of isTransientOverload's words, so it
          // used to surface bare and stop the client's turn. Same walk, same
          // no-state contract; kill switch CLAUDISH_FAILOVER_1302_WALK=0.
          // The class is read from the #679 annotation (the header is the one
          // place the 1302 code survives the re-enveloping), never from the
          // body — the body no longer carries `error.code` here.
          (isOverloadWalkClass(response.status, errBody) || isConcurrencyRefusalWalk(response))
        ) {
          overloadWalked = true;
          // #1839 — the request carries `x-claudish-no-failover: 1`: its
          // nominal's own answer is the client's answer. No walk, no step, no
          // state — the same placement as the walk's other skip guards (client
          // gone, liveness probe). Checked INSIDE the predicate so a walk that
          // is otherwise eligible still logs why it stood down.
          if (noFailover) {
            log(
              `[Failover] WALK ${role} skipped — no-failover request (x-claudish-no-failover: 1; HTTP ${response.status} on nominal ${requestedModel}) (#1839)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          // #1209 (2/2): the walk is paid recovery work for a client — a
          // `stream:false` client that has already left gets none. The
          // predicate is the request's own signal (`syncClientAbortSignal`);
          // whether it fires before the first write is a runtime property the
          // process measures at boot (`fork/client-gone-detect.ts` → `/health`
          // `clientGoneDetect`). Where the runtime never surfaces the
          // departure the signal reads false and the walk proceeds exactly as
          // before, bounded by the budget alone.
          if (syncClientAbortSignal(c, body)?.aborted) {
            log(
              `[Failover] WALK ${role} skipped — stream:false client gone (HTTP ${response.status} on nominal ${requestedModel})`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          // #1239: the walk is paid recovery work for a client's turn, and a
          // liveness probe is none — same rule as the departure above. Its
          // verdict is the nominal's own answer, already marked; a step's slow
          // ladder must not stretch the probe past the watchdog's bound a second
          // time, and a probe must neither spend a cascade step nor add a
          // `WALK one-shot` line to a countable marker. Zero step calls, no
          // state written.
          if (isLivenessProbe(c)) {
            log(
              `[Failover] WALK ${role} skipped — liveness probe (HTTP ${response.status} on nominal ${requestedModel}) (#1239)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          // #348: the walk is a recovery attempt paid out of the client's
          // REMAINING patience — CLAUDISH_FAILOVER_WALK_BUDGET_MS (default
          // 300 s, 0 = off, read per request) keeps the nominal attempt plus
          // one walk inside the client's own timeout.
          const walkBudgetMs = readWalkBudgetMs();
          const walkElapsedMs = Date.now() - cascadeStartedAtMs;
          // #1545 — the bound that cut this request's 1302 patience, 0 when
          // none did (carried by the handler's mark, printed as carried).
          const boundedPatienceMs = boundedPatienceExhaustedMs(c as unknown as object);
          if (walkBudgetMs > 0 && walkElapsedMs > walkBudgetMs) {
            // #1477/#1483: at the default timings this is the line a nominal
            // 1302 prints, not `withheld` — an exhausted patience lasts >= 305 s,
            // past the 300 s budget. Name the refusal so the deploy stays
            // countable: "the nominal waited" only when the patience ran.
            const concurrencyNote = isAnnotatedConcurrencyRefusal(response)
              ? patienceRanOn1302(c as unknown as object)
                ? " — concurrency refusal (code 1302), the nominal waited (#1477)"
                : " — concurrency refusal (code 1302)"
              : "";
            log(
              `[Failover] WALK ${role} skipped — budget ${walkElapsedMs}ms > ${walkBudgetMs}ms (HTTP ${response.status} on nominal ${requestedModel})${concurrencyNote}`,
              true
            );
            return response;
          }
          // First SERVABLE step, read-only: a step in per-step backoff, a
          // walled bucket (canonical bucket injected below — this base's
          // resolver), or a role-step whose delegation cannot resolve a
          // concrete is skipped — walking there is a round-trip at a target we
          // already know is dead. The NOMINAL's own bucket is skipped too (a
          // 529 is that bucket's capacity saying no). Null ⇒ no servable step:
          // surface the original overload rather than substitute blind.
          // A rejection must NOT escape the try contract of the walk: the
          // resolution is async on this base, and a throw here would turn a
          // retryable 529 into a terminal error — `.catch(() => null)` keeps a
          // resolver failure on the "no servable step" path.
          const walk = await resolveTransientStep(role, {
            bucketOf: async (t) => concreteStepBucketOfSync(t),
            nominalBucket: attemptBucket ?? undefined,
            machine: machineHeader,
          }).catch(() => null);
          // #1477 — the withhold: only the last rung is servable and the
          // nominal's 1302 patience ran whole (no bound cut it). The last rung
          // is not the walk's to spend for a busy slot; the refusal surfaces.
          // #1545 — a bound that cut the patience releases the last rung
          // (`boundedPatienceMs > 0`), and the walk below serves it.
          if (
            walk &&
            !concurrencyPatienceDisabled() &&
            isAnnotatedConcurrencyRefusal(response) &&
            walk.stepIndex === rule.steps.length - 1 &&
            boundedPatienceMs <= 0
          ) {
            // #1483 — the clause follows the same rule as the budget line: a
            // wait is claimed only when the patience ran (on this base the
            // carrier is the request-scoped mark; main reads it off the 529).
            const waitedClause = patienceRanOn1302(c as unknown as object)
              ? "the nominal waited instead"
              : "no patience ran";
            log(
              `[Failover] WALK ${role} withheld — concurrency refusal (code 1302, HTTP ${response.status} on nominal ${requestedModel}), only the last rung is servable; ${waitedClause} (#1477)`,
              true
            );
            return response;
          }
          // #1808 (b) — the OVERFLOW never takes the last rung. The arming
          // site above already withheld the bound when only the last step was
          // servable, so this is the RACE: a non-last rung was servable when
          // the request was armed and stopped being so while it waited (walled,
          // benched, excluded, or a delegation that lost its concrete). The
          // nominal's marked 529 is then the client's answer — retryable, and
          // a relay passes it through (#1213) — never a paid walk into PAYG.
          // The same line makes the corner countable.
          //
          // #1808 (b) review R1: both overflow branches below apply to the
          // QUEUE's own 529 ALONE (`isNominalQueueExpiry` — the `nominal=1`
          // detail token the #1651 branch sets). With the knob armed, an
          // upstream that overloads on a FREE slot reaches this same block
          // carrying a 503/529/1302 — no token — and keeps the #299-B walk
          // untouched: its `WALK … one-shot` line, the last rung included.
          // Status, reason `busy` and the #1213 marker are each shared with
          // those upstream shapes; the token is not.
          const nominalQueueExpiry = nominalOverflowMs > 0 && isNominalQueueExpiry(response);
          if (walk && nominalQueueExpiry && walk.stepIndex === rule.steps.length - 1) {
            log(
              `[Failover] OVERFLOW ${role} withheld — nominal ${requestedModel} gave no concurrency slot within ${nominalOverflowMs}ms, only the last rung is servable now; the 529 is the client's answer (#1808)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          if (walk) {
            // #1808 (b): the nominal's OVERFLOW walks under the walk's whole
            // contract — no arm, no mark, no wall, no pin — under its own
            // countable line, so the two populations stay apart (`WALK …
            // one-shot` = an upstream's own overload; `OVERFLOW` = our queue).
            log(
              nominalQueueExpiry
                ? `[Failover] OVERFLOW ${role} — nominal ${requestedModel} gave no concurrency slot within ${nominalOverflowMs}ms → ${walk.concrete} (step ${walk.stepIndex}), no failure state (#1808)`
                : `[Failover] WALK ${role} one-shot (HTTP ${response.status} on nominal ${requestedModel}) → ${walk.concrete} (step ${walk.stepIndex})${boundedPatienceMs > 0 ? ` (#1477 bounded patience ${boundedPatienceMs}ms exhausted)` : ""}`,
              true
            );
            // #681: `role` is `let` (the jump reassigns it mid-request), so the
            // closure below cannot keep this block's non-null narrowing —
            // capture it as a const, exactly like main's walkRole.
            const walkRole: FailoverRole = role;
            // #1515: the one fact the notice may state about why the walk
            // opened — the status the nominal attempt ended with. Captured
            // here, before any step is tried: it is the nominal's answer, never
            // a walk step's.
            const walkTriggerStatus = response.status;
            // ONE paid walk attempt, factored so the advances below reuse the
            // exact bookkeeping. A served attempt mirrors the loop's success
            // bookkeeping (a success resets a step's failure count; it never
            // arms); a failed one writes NO state, ever — the step's own
            // incident must not become the client's answer, so the ORIGINAL
            // overload stands. The failure is returned CLASSIFIED: only the
            // step's own wire shape can say whether the walk may advance, and
            // its body is also the drain (an unread body is a connection held
            // open for nothing). #654's endpoint budget gates the attempt
            // BEFORE the call, like the loop's own gate.
            //
            // The delegation owner is STATE-DEPENDENT — resolveRoleStep reads
            // the target nominal's bucket wall and can arm it — so it is
            // resolved BEFORE the round-trip, and credited only when it still
            // names the concrete actually attempted. Resolved after the call, a
            // wall moved by another request during the attempt would credit a
            // step that never served (a false recovery that brings a benched
            // step back).
            const firstAttempt = await attemptStepForSession(walk, {
              role: walkRole,
              triggerStatus: walkTriggerStatus,
              holdOnServe: true,
            });
            if (firstAttempt.served) return firstAttempt.served;
            // #654 r1 — a budget-refused target was never called: the
            // admission gate fired before the engine, so the walk advances to
            // the next servable step with the loop's skip semantics — no call,
            // no mark, no wall, no arm. Bounded to ONE hop, like everything
            // the walk buys; a second refusal surfaces the ORIGINAL overload
            // (the budget bounds admission, it never refuses a servable
            // request outright — the next request re-probes the nominal).
            if ("budgetRefused" in firstAttempt && firstAttempt.budgetRefused) {
              const budgetSkip = await resolveTransientStep(role, {
                bucketOf: async (t) => concreteStepBucketOfSync(t),
                nominalBucket: attemptBucket ?? undefined,
                afterStepIndex: walk.stepIndex,
                machine: machineHeader,
              }).catch(() => null);
              if (budgetSkip) {
                const skipped = await attemptStepForSession(budgetSkip, {
                  role: walkRole,
                  triggerStatus: walkTriggerStatus,
                  holdOnServe: true,
                });
                if (skipped.served) return skipped.served;
              }
              return response;
            }
            // Two failures may advance ONE hop, and neither writes plan state:
            //
            // #769 — the target died UNROUTABLE at construction. Zero upstream
            // calls were paid, so no budget is spent and none is re-checked.
            //
            // #598 — the target died CONNECTION-class, which says the HOST was
            // unreachable, not that its plan is walled. Measured 2026-10-22: the
            // nominal's egress and walk step 0's were the same dead host, so
            // 194/194 sonnet walks re-picked step 0 and step 1 was never tried —
            // a transport failure writes no state by design (#299 B), so
            // `firstServable` keeps finding that same dead step servable.
            // Deliberately NOT on a 402/429/503/529: that is capacity the
            // resolver owns, and stepping over it would re-buy exactly what
            // #299 B rejected.
            let advanceReason: "unroutable" | "connection" | null = null;
            // #654 widened the failure union with `budgetRefused` (handled and
            // returned above), so both member reads below narrow explicitly —
            // the trunk's own shape, not fall-through narrowing.
            if ("unroutable" in firstAttempt && firstAttempt.unroutable) {
              log(
                `[Failover] WALK-SKIP ${role} → ${walk.concrete} reason=unroutable — ${firstAttempt.unroutable} (#769)`,
                true // forceConsole — operational event, countable marker
              );
              advanceReason = "unroutable";
            } else if (
              "status" in firstAttempt &&
              isConnectionWalkClass(firstAttempt.status, firstAttempt.errBody)
            ) {
              // The advance is a paid attempt too, so re-check the walk budget
              // before buying it: reaching here already means one more
              // connection failure was absorbed, and a budget that admitted the
              // first attempt but not the second is the intended shape.
              const advanceElapsedMs = Date.now() - cascadeStartedAtMs;
              if (walkBudgetMs > 0 && advanceElapsedMs > walkBudgetMs) {
                log(
                  `[Failover] WALK-ADVANCE ${role} skipped — budget ${advanceElapsedMs}ms > ${walkBudgetMs}ms`,
                  true
                );
              } else {
                advanceReason = "connection";
              }
            }
            // The bound is structural: this block runs once per request
            // (`overloadWalked`) and the advanced attempt never advances in
            // turn — a second dead target surfaces the ORIGINAL overload.
            if (advanceReason) {
              const nextWalk = await resolveTransientStep(role, {
                bucketOf: async (t) => concreteStepBucketOfSync(t),
                nominalBucket: attemptBucket ?? undefined,
                afterStepIndex: walk.stepIndex,
                machine: machineHeader,
              }).catch(() => null);
              if (nextWalk) {
                log(
                  `[Failover] WALK-ADVANCE ${role} — step ${walk.stepIndex} (${walk.concrete}) died ${advanceReason}-class; one extra attempt at ${nextWalk.concrete} (step ${nextWalk.stepIndex})`,
                  true
                );
                const advanced = await attemptStepForSession(nextWalk, {
                  role: walkRole,
                  triggerStatus: walkTriggerStatus,
                  holdOnServe: true,
                });
                if (advanced.served) return advanced.served;
              }
            }
            // #1124: the walk's step died QUOTA-class — its own plan is walled,
            // and that fact belongs in the step's own record. The #299-B
            // contract (a transient walk writes no state) is right for the
            // TRANSPORT class it was drawn from, but a 402/429-that-names-a-wall
            // is not transient: the step will answer the same wall on every
            // re-pick, and nobody else records it — the walk deliberately
            // doesn't, and the nominal's own cascade was never entered.
            // Mark THE STEP (per-step backoff, concrete-bound #331) — never the
            // nominal: no arm, no wall, no pin. W31 holds: no advance in THIS
            // request; the NEXT one skips the benched rung. Kill switch
            // CLAUDISH_FAILOVER_WALK_MARK=0 restores the stateless walk (read
            // per request; a misclassification is then reversible without a
            // redeploy). `walkMark: true` is what makes this bench OUTLIVE the
            // nominal's recovery (#1124): without it the record is erased by
            // the next nominal success — often seconds later — and every new
            // burst re-pays this step.
            if (
              "status" in firstAttempt &&
              isQuotaExhaustion(firstAttempt.status, firstAttempt.errBody) &&
              (process.env.CLAUDISH_FAILOVER_WALK_MARK || "").trim() !== "0"
            ) {
              const walkWhy = `HTTP ${firstAttempt.status} (quota-class) from walk step ${walk.stepIndex} (${walk.concrete})`;
              markStepFailed(
                walkRole,
                walk.stepIndex,
                walkWhy,
                parseResetAtFromBody(firstAttempt.errBody),
                {
                  concrete: walk.concrete,
                  walkMark: true,
                  shortWindow: namesShortWindow(firstAttempt.errBody),
                }
              );
              log(
                `[Failover] WALK-MARK ${walkRole} step ${walk.stepIndex} (${walk.concrete}) quota-class ${firstAttempt.status}`,
                true // forceConsole — countable marker (#1124)
              );
            }
          }
          return response;
        }
        // #431 — a step that cannot TAKE this request is skipped, not failed.
        // Two producers feed one decision: the wire (`x-claudish-step-skip`,
        // what a handler-side emitter sets — `media` #575, `busy` #679/#684)
        // and the loop's own reading of the step's error body. Only a NON-LAST step with a successor is
        // eligible (the last step has nothing to advance to, and its own refusal
        // is what the client must see); `continue` WITHOUT `attempt--` pays the
        // attempt exactly as a step attempt does, and `skippedSteps` keeps the
        // rest of this request off the same step. No mark, no wall, no arm, no
        // dwell pin — that is the whole point of the signal.
        if (isIntermediateStep && !stepSkipDisabled()) {
          const wireSkip = readStepSkip(response);
          const skip =
            wireSkip ??
            (isContextOverflowError(response.status, errBody)
              ? { reason: "context" as const, detail: `status=${response.status}` }
              : null);
          if (skip) {
            // ── #681 — context-skip → enter the SONNET cascade ──────────────
            // A context overflow on a NON-sonnet walk means this request's size
            // class outruns the remaining rungs of its own role (they trend
            // narrower, ending at a PAYG terminator that will refuse the same
            // size). User arbitration 25/10: the oversized request should be
            // RE-ROUTED to the sonnet role — deepseek stays its LAST rung, tried
            // only when sonnet's own path is exhausted. Single jump per request
            // by construction: the target is always "sonnet" and the predicate
            // excludes an already-sonnet walk, so no ping-pong between cascades.
            // busy/media skips keep today's local advance (#431).
            if (skip.reason === "context") {
              // #939: the jump predicate lives in sonnetJumpTarget — ONE helper,
              // shared with the #565 admission census, so the two sites cannot
              // drift (the census weighs the sonnet path exactly when this jump
              // could fire). The `reason=context` part is per-attempt state and
              // stays here.
              const jump = sonnetJumpTarget(role, modelMap);
              if (jump) {
                log(
                  `[Failover] SKIP ${role}[${stepIndex}] reason=context → ROLE-JUMP sonnet[0..] (#681) (${delegation?.concrete ?? resolved.step?.target ?? serveModel}) — entering the sonnet cascade at its first servable step; deepseek stays its last rung`,
                  true // forceConsole — operational event (#681, countable marker)
                );
                skippedSteps.clear(); // origin-role indexes must not filter sonnet's steps
                // #1828: the origin role's request-only indexes mean nothing in the
                // sonnet cascade either — a sonnet pin at a colliding index is not
                // a content-refusal yield (it would log one and skip its renewal).
                requestOnlySkips.clear();
                // #1998: same for a media skip of the origin role's walk.
                mediaSkips.clear();
                role = "sonnet";
                rule = jump.rule;
                // #1490: on an override machine the jump lands on THAT machine's
                // sonnet nominal, and the sonnet phase walks the same three
                // candidates as any sonnet request of its own.
                nominalMachine = nominalMachineOf(c, "sonnet");
                machineNominal = await machineNominalContextOf(
                  role,
                  requestedModel,
                  nominalMachine,
                  "sonnet"
                );
                machineNominalUnroutable = false; // it named the ORIGIN role's override
                jumpNominal = machineNominal?.target ?? jump.nominal;
                // #367 class: sonnet's nominal is already concrete — classify it,
                // never run the request-side mapping (the walls arm on the bucket
                // the nominal ACTUALLY draws on).
                bucket = machineNominal
                  ? machineNominal.bucket
                  : concreteStepBucketOfSync(jump.nominal);
                maxAttempts = jump.rule.steps.length + (machineNominal ? 2 : 1);
                attempt = -1; // restart the bounded loop for the sonnet phase
                cascadeRoleJumped = true;
                try {
                  await response.body?.cancel();
                } catch {
                  // already gone — nothing to drain
                }
                continue;
              }
              // No sonnet lane here (no rule, no steps, or no mapped nominal):
              // fall through to today's local advance.
            }
            // #1998: a media skip is about the request's images alone.
            if (skip.reason === "media") mediaSkips.add(stepIndex);
            // #2080: a busy step is left for a short hold, not for a dwell.
            if (skip.reason === "busy") holdBusyStep(role, sessionKey, stepIndex);
            skippedSteps.add(stepIndex);
            // Main's label (#641 R3c): the fourth skip site rejoins the
            // `[Failover] SKIP <role>[<step>] reason=…` family its three
            // siblings already speak, so the markers stay countable with ONE
            // pattern on both branches.
            log(
              `[Failover] SKIP ${role}[${stepIndex}] reason=${skip.reason}` +
                (skip.detail ? ` ${skip.detail}` : "") +
                ` (${delegation?.concrete ?? resolved.step?.target ?? serveModel}) — advancing to next step, no failure mark`,
              true // forceConsole — operational event (#431 AC4)
            );
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            continue;
          }
        }
        // Wiring faults never advance: a mistyped model id in a step would
        // become permanently invisible, every request stepping over it.
        if (isWiringError(response.status, errBody)) {
          log(
            `[Failover] STEP-WIRING ${role} step=${stepIndex} — HTTP ${response.status} looks like a misconfigured step; surfacing instead of advancing`,
            true // forceConsole — operational event, countable marker
          );
          return response;
        }
        // Fail-forward: a non-quota failure on an INTERMEDIATE step still has a
        // working successor beneath it. The nominal and the last step surface —
        // the user's own model failing must reach the user. Marked, not merely
        // skipped (first backoff rung is 10 min; unmarked, every subsequent
        // request re-pays the round-trip to a step that may be down for hours).
        // The nonQuota flag (#276) forfeits a dwell pin instead of re-pinning
        // deeper. #331: the mark carries the CONCRETE this attempt served.
        if (!isIntermediateStep) {
          // #609: a delegating LAST step whose concrete failed non-quota walks
          // the target's remaining path before surfacing. No mark is written —
          // that is the last step's contract (nothing beneath it to protect);
          // the exclusion set is the request's only memory of the failure. A
          // wiring fault already surfaced above, so a mistyped id stays visible.
          if (walkDelegatedTarget()) {
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            attempt--; // outside the caller's budget, bounded by the candidate count
            continue;
          }
          return response;
        }
        const why = `HTTP ${response.status} (non-quota) from step ${stepIndex}`;
        log(`[Failover] STEP-ADVANCE ${role} — ${why}; trying next step`, true);
        const attemptConcrete = delegation?.concrete ?? resolved.step?.target;
        markStepFailed(role, stepIndex, why, parseResetAtFromBody(errBody), {
          nonQuota: true,
          concrete: attemptConcrete,
        });
        if (delegation && !delegation.owner.nominal) {
          markStepFailed(
            delegation.owner.role,
            delegation.owner.stepIndex,
            why,
            parseResetAtFromBody(errBody),
            {
              nonQuota: true,
              concrete: delegation.concrete,
            }
          );
        }
        continue;
      }
      if (stepIndex === -1) {
        // #412 (review ai-01 08/10, point 1): a keyless NATIVE request surfaces
        // the client's own wall — it is their meter that is exhausted — and
        // arms nothing. Arming here would exile the role for a TTL off a
        // credential the fleet does not hold, and the retry it triggers would
        // then hand the client a 401 about a key they never needed (the
        // suppressed resolution below would serve a step the fleet pays for).
        // One countable marker, then the native response.
        if (keylessNative) {
          logStderr(
            `[ProxyAuth] keyless native ${requestedModel} [${bucket ?? "-"}] → HTTP ${response.status} surfaced, no arm (client's own credential)`
          );
          return response;
        }
        // #1839 — the request opted out of substitution: its nominal's refusal
        // is the answer, returned untouched (status, body, headers — a
        // retry-after stays readable), and nothing is armed, counted or
        // marked. Same contract as the keyless branch above: a request that
        // will never ride the cascade does not shape it. v15 port: on this
        // base a TERMINAL upstream 429 reaches the loop as the composed
        // handler's 400 envelope (`isTerminalError`, composed-handler.ts),
        // quota-class through its wording — returned here as it stands.
        if (noFailover) {
          logStderr(
            `[Failover] NO-FAILOVER ${role} [${attemptBucket ?? "-"}] — nominal ${requestedModel} answered HTTP ${response.status}; returned as-is, no arm, no mark (#1839)`
          );
          return response;
        }
        // Nominal walled (#91 gate: burst discrimination + grace before arming).
        // "armed" also covers the concurrent-request race where another request
        // armed the role between this one's resolution and its refusal: the
        // retry below re-resolves and serves from the cascade.
        // #1490: `attemptBucket` — a fleet nominal standing in for a machine's
        // own walls ITS meter when it refuses (the wall is a fact about the meter
        // that answered, and the cascade below then walks past both nominals).
        // #1905: the reset a native 429 announced in its headers, noted on this
        // request by the native handler — `undefined` for every other lane.
        const verdict = onNominalRefusal(
          role,
          reason,
          response.headers.get("retry-after"),
          errBody,
          attemptBucket,
          announcedWallResetFor(c.req.raw)
        );
        if (verdict.outcome === "burst") {
          // A short retry-after names a burst: surface it, the client ladder
          // absorbs it, the role never exiles for a 10-min TTL off a blip.
          return response;
        }
        if (verdict.outcome === "grace") {
          if (armGraceMs > 0 && !graceRetried) {
            graceRetried = true;
            await new Promise((r) => setTimeout(r, armGraceMs));
            attempt--; // replay the nominal attempt, not a cascade step
            continue;
          }
          return response;
        }
        // "armed" — fall through: the next iteration resolves the cascade.
      } else {
        // #274 delegated bookkeeping: exactly one increment per failure on each
        // side, and the owning side records the wall in ITS OWN vocabulary.
        // #1883: a body that names a window of a few hours marks BOTH sides on
        // the first rung.
        const shortWindow = namesShortWindow(errBody);
        markStepFailed(role, stepIndex, reason, parseResetAtFromBody(errBody), {
          concrete: delegation?.concrete ?? resolved.step?.target,
          shortWindow,
        });
        if (delegation) {
          if (delegation.owner.nominal) {
            onNominalRefusal(
              delegation.owner.role,
              reason,
              response.headers.get("retry-after"),
              errBody,
              concreteStepBucketOfSync(delegation.concrete),
              announcedWallResetFor(c.req.raw)
            );
          } else {
            markStepFailed(
              delegation.owner.role,
              delegation.owner.stepIndex,
              reason,
              parseResetAtFromBody(errBody),
              {
                concrete: delegation.concrete,
                shortWindow,
              }
            );
          }
        }
        // #609: a delegated wall walks the target's remaining path in-request —
        // the marks above are written exactly as before; the walk only decides
        // what THIS request tries next. Exhausted → today's advance / surface.
        if (walkDelegatedTarget()) {
          try {
            await response.body?.cancel();
          } catch {
            // already gone — nothing to drain
          }
          attempt--; // outside the caller's budget, bounded by the candidate count
          continue;
        }
        if (rule && stepIndex === rule.steps.length - 1) {
          // #409: a walled LAST step never surfaces the provider's own 403/402
          // (Claude Code renders a 403 as an auth failure and offers a login
          // prompt; a 402 "Insufficient Balance" reads as a wiring error). Both
          // ARE budget walls — say so in the vocabulary the client already
          // retries: 429 rate_limit_error, retry-after bounded by the proxy's
          // next re-probe. Native lane excluded: its meter is the client's own
          // credential, which already speaks 429.
          if (!(bucket ?? "").startsWith(`${NATIVE_BUCKET}/`)) {
            const lastConcrete = delegation?.concrete ?? resolved.step?.target ?? requestedModel;
            let upstreamMsg = errBody.slice(0, 200);
            try {
              const parsed = JSON.parse(errBody);
              const m = parsed?.error?.message ?? parsed?.message;
              if (typeof m === "string" && m.length > 0) upstreamMsg = m.slice(0, 200);
            } catch {
              // not JSON — the raw slice above already is the message
            }
            const headers = new Headers({ "Content-Type": "application/json" });
            const horizon = earliestWalledReprobeAt(role, bucket);
            let capped = false;
            if (horizon) {
              const seconds = Math.max(1, Math.ceil((horizon.getTime() - Date.now()) / 1000));
              capped = seconds > ARM_TTL_MAX_MS / 1000;
              headers.set(
                "retry-after",
                String(Math.min(Math.ceil(ARM_TTL_MAX_MS / 1000), seconds))
              );
            }
            log(
              `[Failover] WALL-SURFACE ${role} — HTTP ${response.status} from ${lastConcrete} rewritten to 429 rate_limit_error` +
                (horizon
                  ? ` (retry-after ${headers.get("retry-after")}s${capped ? ", capped at wall-TTL max" : ""})`
                  : " (no re-probe horizon — retry-after omitted)"),
              true // forceConsole — operational event, countable marker
            );
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            return new Response(
              JSON.stringify({
                type: "error",
                error: {
                  type: "rate_limit_error",
                  message: `[Failover] ${role}: every step walled — last: ${lastConcrete} ${response.status}: ${upstreamMsg}`,
                },
              }),
              { status: 429, headers }
            );
          }
          return response; // last step also walled (native lane: surface as-is)
        }
      }
    }
    return response as Response;
  };

  // Terminal-safety backstop. Hono's DEFAULT error handler is literally
  // `console.error(err)` + a text/plain "Internal Server Error" (see
  // hono/dist/hono-base.js). During an interactive session claudish's stderr IS
  // Claude Code's TTY (claude-runner spawns with stdio: "inherit"), so that one
  // console.error prints Bun's multi-line error dump — `error: …` / `path: …` /
  // `errno: …` / `code: …` — directly into the frame Claude Code is painting,
  // shredding the status line. Overriding onError means no unhandled route
  // rejection can ever reach a console again: it goes to the log file, and the
  // client gets a single-line Anthropic envelope it can render inline.
  app.onError((err, c) => {
    logStderr(`[Proxy] Unhandled error on ${c.req.method} ${c.req.path}: ${err?.message ?? err}`);
    log(`[Proxy] Unhandled error stack: ${err?.stack ?? "(no stack)"}`);
    // A routing failure stays TERMINAL even when it arrives here. Every
    // route that can raise one maps it already, so this is not a live gap —
    // it is the place a FUTURE route lands, and a 500 there would hand back
    // the retryable status the terminal-400 mapping exists to remove.
    // `instanceof` and not this base's `isTerminalRoutingFailure`: that
    // predicate is declared for `unknown` catch variables, and applied to the
    // handler's already-`Error` argument it narrows the 500 branch to `never`.
    if (err instanceof RoutingError) {
      return c.json(
        wrapAnthropicError(400, redactForClient(err.message), "invalid_request_error"),
        400
      );
    }
    // Marked so a probe of one pinned hop can tell a throw from an upstream 500
    // (`UNHANDLED_ERROR_HEADER`); the status and envelope are unchanged.
    return c.json(
      wrapAnthropicError(500, redactForClient(`Proxy error: ${err?.message ?? String(err)}`)),
      500,
      { [UNHANDLED_ERROR_HEADER]: "1" }
    );
  });

  app.get("/", (c) =>
    c.json({
      status: "ok",
      message: "Claudish Proxy",
      config: { mode: monitorMode ? "monitor" : "hybrid", mappings: modelMap },
    })
  );
  // Liveness, not mere existence (#641 G2, fork extension). A constant-time
  // JSON handler touches nothing in the request pipeline, so it answers 200
  // from a process serving nobody — exactly how the 2026-09-02 outage (hub
  // silent 03:20:45Z → 05:47Z) stayed invisible to every sidecar prober for
  // 2h27 while they kept relaying into it.
  //
  // Streams in flight and nothing moving → 503, the signal the probers
  // already act on (2 failures, 10s apart → AUTONOMOUS). `status` stays first
  // and the body keeps `activeStreams`, so drain scripts and watchdogs are
  // unaffected.
  //
  // #156/#157 family: a relay publishes `role` + `upstream` (origin only) so
  // a hub recreated in the wrong role is visible in one call, and
  // `instanceId` — a random per-process nonce — lets a relay detect that the
  // upstream's /health answered with OUR OWN id (`selfLoop`, detected in
  // relay.ts's heartbeat; the 2026-09-19 ARR-loop shape, answered "ok" 4h40
  // while flapping 193 times).
  app.get("/health", (c) => {
    // Caller-token mode answers upstream's exact body (#2153 arbitration); the
    // rich body below belongs to the fleet-facing `network` server, whose every
    // reader (relay prober, watchdog, container healthcheck, saturation watch)
    // reads a standalone proxy.
    if (callerGuard) return c.json({ status: "ok" });
    const thresholdMs = stallThresholdMs();
    const stalled = streamTracker.isStalled(thresholdMs);
    const { role, upstream } = relayHealthFields(options.relay);
    return c.json(
      {
        status: stalled ? "stalled" : "ok",
        activeStreams: streamTracker.getActiveStreams(),
        pendingRequests: streamTracker.getPendingRequests(),
        msSinceProgress: streamTracker.getMsSinceProgress(),
        stallThresholdMs: thresholdMs,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        role,
        upstream,
        instanceId: getInstanceId(),
        // #1140 — additive; nothing gates on it and older parsers ignore it.
        version: VERSION,
        // #1140 — the BUILD's git revision (Dockerfile ARG → generated
        // version.ts). On this fork VERSION cannot tell two images apart (no
        // release bumps; a thousand commits shipped as the same VERSION since
        // 2026-05), so THIS is the field a fleet-rollout artifact reads to
        // name the build it probed. "unknown" = built outside the arg-fed
        // docker path.
        revision: REVISION,
        // #439 — previous-key hits per bucket during a rotation window.
        // Omitted entirely when no window is open (that absence IS the
        // signal). Nothing renamed, older parsers unaffected.
        ...(previousKeyHitsSnapshot() ?? {}),
        // #306 — the drain reads THIS to confirm the proxy actually sees its
        // flag (drain home vs container mount can differ; a VM clock skew can
        // expire a fresh flag). The reason, never the flag content.
        admissionFreeze: admissionFreezeState().reason,
        ...(options.relay ? { selfLoop: options.relay.selfLoop } : {}),
        // #291 — verdict of an ACTUAL write+unlink into CLAUDISH_CAPTURE_DIR:
        // "ok" | "disabled" (capture off by env) | "error:<code>" (the bind
        // refused — the 29/10 rootfs-full class that no-op'd every writer
        // silently) | "unknown:probing" (cold cache, first refresh in flight
        // — CR #1057: the probe is async-refreshed, NEVER a sync write on
        // this path: the writers paid twice for that, and a wedged bind does
        // not fail fast). Pure cache read; never throws; never blocks.
        //
        // NB on the replatform /health: the #587 event-loop lag counters are
        // published again (#641 R1, ported verbatim from main); the flip
        // segment can date its flips on `eventLoopMax60sMs` once more. Not
        // necessarily 0 on a fresh process — a cold Windows seat measured
        // ~18.5 ms of pure timer granularity (CR #1456 point 2). The TWO
        // WINDOWED fields (`eventLoopMax60sMs`, `eventLoopBlockedMs5m`) retire
        // by window, so a stale non-zero reading there cannot pin an episode;
        // `eventLoopMaxMs` does NOT retire — it is the cumulative high-water
        // mark, so one GC pause can pin it forever. Date episodes with the
        // windowed max.
        eventLoopMax60sMs: lagWindowed(lagProbeWindows.maxMs, "max"),
        eventLoopBlockedMs5m: lagWindowed(lagProbeWindows.blockedMs, "blockedSum"),
        eventLoopMaxMs: Math.round(lagMaxCumulative * 10) / 10,
        captureBindWrite: captureBindWriteVerdict(),
        // #1695 (v15 port of #1787) — the counts of the config the process
        // loaded at start: {apiKeys, customEndpoints, routingRules}. NUMBERS
        // ONLY — never a key name, never a value (same fleet-read rule as
        // captureBindWrite). A startup snapshot, not a re-read: a config edit
        // reaches it at the next start. Additive; nothing gates on it.
        configShape,
        // #1209 (2/2), #641 R3a: what the boot probe measured on THIS runtime
        clientGoneDetect: getClientGoneDetection(),
        // #1876 — Anthropic's own gauges as the last native responses reported
        // them: one entry per credential (keyed by a digest), the 5 h and 7 d
        // windows' utilization (a FRACTION: 0.37 = 37 %) and reset (epoch
        // seconds), the last status, the claim, and when each field was read.
        // A field a response did not carry keeps its previous value and its
        // own read time — never 0. Always present: an empty list means THIS
        // process has served no native response yet; on a NOMINAL relay seat
        // the reading an operator wants is the HUB's. Additive; nothing gates.
        anthropicUsage: anthropicUsageHealth(),
        // #1667 (v15 port) — the Codex WEEKLY subscription bucket as the last
        // `cx@` responses reported it: one entry per account (keyed by a digest
        // of the account id), the weekly used percent and its reset, the
        // purchased credits, and whether the bucket is exhausted — plus when
        // each reading was taken. Always present: an empty list means THIS
        // process has served no Codex response yet (on a NOMINAL relay seat the
        // reading an operator wants is the HUB's). Additive; nothing gates.
        codexUsage: codexUsageHealth(),
        // #1963 (C) — the stored-key startup probe's verdicts, OPT-IN
        // (CLAUDISH_STORED_KEY_PROBE=1): one entry per probeable variable whose
        // key is present, with the issuer's status and a 12-hex SHA-256 prefix
        // an operator compares across seats. ABSENT when the probe was never
        // armed — "not measured" must not read as "all keys fine". Armed, a
        // `phase` says where the pass stands (review 25/12): `probing` (in
        // flight), `done` (keys holds its rows), `nothing-to-probe` (no
        // probeable stored key present — keys stays empty for good). Never a
        // key, never a body. v15 port: no usage-ledger sibling field here (#1697
        // is main-only).
        ...storedKeyProbeHealth(),
      },
      stalled ? 503 : 200
    );
  });

  // Model discovery for Claude Desktop "third-party inference" mode.
  // The app builds its model picker ONLY from a live GET /v1/models, and
  // silently drops any id it doesn't recognize — so `serve` advertises the
  // Claude-recognized SLOT ids here (supplied via options.servedSlotIds),
  // NOT the real model ids those slots route to. Defaults to an empty list
  // for non-serve callers (the picker is irrelevant to them).
  const servedSlotIds = options.servedSlotIds ?? [];
  /**
   * Model ids advertised to a NON-serve caller.
   *
   * Computed once, at server construction, deliberately. The obvious shape is
   * to build this per request so a config edit shows up live, but this route
   * feeds a picker that gets refreshed on a whim, and every per-request option
   * is worse than it looks: `loadConfig()` is a disk read, and credential-
   * filtering the list means resolving each rule's provider chain, which can
   * reach 1Password — where a burst of concurrent handshakes trips a
   * 15-second machine-wide suppression that then fails unrelated requests.
   * A picker refresh must not be able to do that.
   *
   * NOT credential-filtered, and that is a decision rather than an omission.
   * Filtering has two failure modes and they are not symmetric. Advertising a
   * model with no key costs the user one clear credential error, which claudish
   * already renders inline complete with the 1Password notice. Hiding a model
   * whose key lives somewhere a SYNC check cannot see — an `op://` reference,
   * resolvable at request time — makes a working model unpickable with no
   * error at all and nothing to diagnose. The second is worse, so the list is
   * everything routable by configuration.
   */
  const discoverableModelIds = ((): string[] => {
    const seen = new Set<string>();
    try {
      const cfg = loadConfig();
      for (const name of Object.keys(cfg.routing ?? {})) {
        // `*` is the catch-all routing wildcard, not a model anyone can ask for.
        if (name === "*") continue;
        seen.add(name);
      }
      for (const ep of Object.values(cfg.customEndpoints ?? {})) {
        for (const m of (ep as { models?: string[] }).models ?? []) seen.add(m);
      }
    } catch (err) {
      // Same posture as every other optional read in this file: a broken config
      // degrades the picker, it does not take the proxy down.
      log(`[Proxy] /v1/models discovery skipped: ${err instanceof Error ? err.message : err}`);
    }
    return [...seen];
  })();

  /**
   * A launch with listing entries advertises exactly its /model lineup, each row
   * with the label it has in /model. Claude Code's own `/model` does not read
   * this route (it reads `modelPicker`); other clients of the proxy do. A label
   * is upstream text, so it reaches the body only through `redactForClient`,
   * applied per request so a signing value leased since startup is covered.
   */
  const lineupModels = () =>
    (options.modelLineup ?? []).map((row) => ({
      id: row.model,
      type: "model",
      object: "model",
      display_name: redactForClient(row.label),
      created: MODEL_LIST_CREATED,
      owned_by: "claudish",
    }));

  app.get("/v1/models", (c) => {
    // Slot mode wins whenever `serve` supplied ids: Claude Desktop only
    // recognizes the slot ids, and this branch must stay byte-identical to what
    // it has always returned.
    if (servedSlotIds.length === 0 && options.modelLineup !== undefined) {
      return c.json({ object: "list", has_more: false, data: lineupModels() });
    }
    const ids = servedSlotIds.length > 0 ? servedSlotIds : discoverableModelIds;
    return c.json({
      object: "list",
      has_more: false,
      data: ids.map((id) => ({
        id,
        object: "model",
        type: "model",
        created: MODEL_LIST_CREATED,
        owned_by: "claudish",
      })),
    });
  });

  /**
   * Probe-model discovery for self-hosted / user-deployed providers
   * (litellm, ollama, lmstudio, vllm, mlx, ollamacloud). The cloud
   * /probeModels catalog can't enumerate user deployments — only the
   * endpoint itself knows what's available. The TUI calls this when the
   * catalog has no entry for a provider.
   *
   * GET /v1/probe-discover?provider=<slug>
   * → 200 { provider, model } on success
   * → 200 { provider, model: null, reason } on discovery failure
   * → 404 if provider has no transport-level discoverer
   */
  app.get("/v1/probe-discover", async (c) => {
    const provider = c.req.query("provider");
    if (!provider) return c.json({ error: "missing provider query" }, 400);
    // Optional exclude list — TUI's probe loop passes models that already
    // failed so discovery returns the next candidate. Format: comma-separated.
    const excludeQuery = c.req.query("exclude") ?? "";
    const exclude = new Set(
      excludeQuery
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
    // Use a sentinel model name — the handler factory needs one, but
    // discoverProbeModel doesn't consult the modelName field.
    const targetModel = `${provider}@<discover>`;
    // Try local providers first (ollama, lmstudio, vllm, mlx). They're
    // filtered out of the remote registry by design, so getRemoteProviderHandler
    // returns null for them and we'd otherwise report "transport does not
    // support discovery" even though LocalTransport DOES implement it.
    const handler =
      getLocalProviderHandler(targetModel) ?? (await getRemoteProviderHandler(targetModel));
    const transport = (handler as unknown as { provider?: ProviderTransport })?.provider;
    // A handler that exposes no transport (a catalog provider built as a
    // try-in-turn handler) still answers from the provider's own dynamic
    // models catalog when its definition declares one.
    const definition = getProviderByName(provider);
    const discover = transport?.discoverProbeModel
      ? (ex?: ReadonlySet<string>) => transport.discoverProbeModel!(ex)
      : definition?.modelDiscovery
        ? (ex?: ReadonlySet<string>) =>
            discoverProviderProbeModel(provider, definition.displayName, ex)
        : undefined;
    if (!discover) {
      return c.json({ provider, model: null, reason: "transport does not support discovery" }, 404);
    }
    try {
      const outcome = await discover(exclude);
      return c.json({
        provider,
        model: outcome.model,
        reason: outcome.model ? null : (outcome.reason ?? "no model available"),
      });
    } catch (e: unknown) {
      return c.json(
        {
          provider,
          model: null,
          reason: redactForClient(e instanceof Error ? e.message : String(e)),
        },
        500
      );
    }
  });

  /**
   * #306 — admission freeze gate for the drain's final pre-restart window.
   * Returns the 503+Retry-After Response when the freeze is live, null when
   * admissions flow. Called after the body is read (keep-alive hygiene: an
   * unread body would poison the next request on the connection) and before
   * any handler/relay work. In-flight streams never re-enter a route, so they
   * are untouched by construction; /health is not gated, so the drain keeps
   * polling right through the freeze.
   */
  const drainFreezeGate = (): Response | null => {
    const state = admissionFreezeState();
    if (!state.frozen) return null;
    log(`[DrainFreeze] admission refused — 503 + Retry-After (state=${state.reason})`, true);
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "overloaded_error",
          message:
            "Proxy is draining for a restart (admission freeze). Retry shortly — in-flight streams are unaffected.",
        },
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "retry-after": "15",
          // #318 — marks this 503 as OUR deliberate drain window. A relaying
          // sidecar treats an unmarked 503 as a hub failure (markFail + local
          // replay, this base's fork/server/relay.ts drainFreeze503 check);
          // the marker lets it pass this one through like a 4xx instead.
          // Explicit header, not body sniffing: real provider overloads emit
          // an Anthropic-shaped overloaded_error body too.
          "x-claudish-drain-freeze": "1",
        },
      }
    );
  };

  // Token counting
  app.post("/v1/messages/count_tokens", async (c) => {
    try {
      // Recorded with its parse, as on `/v1/messages`, so the native branch can
      // send Claude Code's own bytes.
      const rawBody = await c.req.text();
      const body = JSON.parse(rawBody);
      recordInboundBody(c, rawBody, body);
      // #306 — same admission freeze as the serving routes: messages are
      // refused during the window, so counting for a message that can no
      // longer be admitted is the asymmetry po-2024 flagged. Same 503 +
      // Retry-After, in-flight streams untouched.
      const freeze = drainFreezeGate();
      if (freeze) return freeze;
      if (typeof body?.model !== "string" || body.model.length === 0) {
        return c.json(wrapAnthropicError(400, "missing required field: model"), 400);
      }
      const resolved: { nativeModel?: string; signing?: NativeSigning } = {};
      // #1427: a scoped key's allowlisted explicit pin is resolved as ITSELF —
      // the `concrete` seam, the same one the serving loop uses for it.
      const countScopedPin = scopedPinFor(c);
      const handler = await getHandlerForRequest(
        body.model,
        requestProbeHopOrigin(c),
        resolved,
        isScopedPinTarget(body.model, countScopedPin)
          ? { concrete: true }
          : { machine: nominalMachineOf(c, body.model) }
      );
      if (resolved.nativeModel) body.model = resolved.nativeModel;

      // #412 — same invariant on the counting path as on the serving one, and
      // for the same reason: a keyless request resolves here to a handler that
      // would spend the FLEET's credential (modelMap reroute, routing entry,
      // custom endpoint). No cascade on this route, so there is no prior
      // attempt to surface — it is always the labeled 401. No suppression to
      // carry either: this route resolves once and runs no cascade.
      if (isKeylessExempt(c.req.raw) && !(handler instanceof NativeHandler)) {
        // #1490: machine-aware — the lane an override machine's request would
        // spend is its own nominal's.
        const lane = resolveNominalTarget(
          body.model,
          nominalMachineOf(c, body.model),
          countScopedPin
        ).target;
        logStderr(
          `[ProxyAuth] keyless request for ${body.model} resolves to a server-held credential (${lane}) — refused, zero upstream fetch (count_tokens)`
        );
        return c.json(
          wrapAnthropicError(401, keylessRefusalMessage(body.model, lane), "authentication_error"),
          401
        );
      }

      // If native, we just forward. OpenRouter needs estimation.
      if (handler instanceof NativeHandler) {
        // Row 3 (#218): counting against a different model than the one that
        // answers makes the client's own context accounting drift — the same
        // pin as the serving loop, applied to the body sent upstream. Not on a
        // `claude@<id>` spec (`resolved.nativeModel`): it names a version on
        // purpose, like an explicit provider route, which the pin leaves alone.
        if (!resolved.nativeModel) {
          const pinnedModel = resolveNativeModelPin(
            body.model,
            modelMap,
            process.env,
            machineNominalForRequest(body.model, nominalMachineOf(c, body.model))
          );
          if (pinnedModel) body.model = pinnedModel;
        }
        // Forwarded the SAME WAY `/v1/messages` is: Claude Code's own headers,
        // its `?beta=true` and its body bytes, signed by the same rule
        // (`NativeSigning`): on `inbound`, the caller's own credentials first
        // (Claude Code injects them), then this process's key, and only then
        // the credential authority. Every credential sent goes on the request's
        // signing lease, so a log line or an echoed upstream body that quotes it
        // is redacted by value.
        //
        // A subscription user has no API key at all, so a count signed only by
        // key would reach api.anthropic.com unsigned and answer 401. A Claude
        // subscription count with no login is refused here, with no upstream call.
        //
        // Fork (#282/#296): under the `inbound` rule with proxy keys configured,
        // a request that arrived with no credential of its own gets NO fallback
        // (`CREDENTIALLESS_SIGNING`) — this route is keyless-exempt, so the
        // fallback would count for a caller that proved nothing on this
        // process's key. The shared guard below then refuses it (shape A).
        // The launch's own rule (`launch-key`, `login-only`) is used as is.
        const signing: NativeSigning =
          resolved.signing ??
          (proxyKeys.length > 0 && options.nativeSigning === undefined
            ? CREDENTIALLESS_SIGNING
            : defaultRequestSigning(body.model));
        const forward = await buildForwardRequest(
          c,
          body,
          resolveUpstreamUrl("https://api.anthropic.com/v1/messages/count_tokens"),
          signing
        );
        if ("refused" in forward) {
          log(`[CountTokens] refused: ${forward.refused}`);
          return c.json(
            wrapAnthropicError(401, redactForClient(forward.refused), "authentication_error"),
            401
          );
        }

        // #282/#439/#296/#305 — the same inbound-credential sequence as
        // NativeHandler.handle, through the ONE shared function: a cluster-key
        // credential is swapped for this process's key and never handed to
        // Anthropic, a credential state that is absent or foreign is refused
        // locally (zero upstream fetch), a foreign credential beside an
        // Anthropic one is stripped.
        if (signing.kind === "inbound") {
          const refusalShape = guardInboundNativeForward({
            headers: forward.headers,
            inboundAuth: inboundAuthHeaders(c.req.raw.headers),
            proxyKeys,
            storedKey: anthropicApiKey,
            model: body.model,
            requestHeaders: c.req.header(),
            rawRequest: c.req.raw,
            site: "count_tokens",
          });
          // A credential the sequence wrote (the swapped or reshaped key) goes
          // on the request's signing lease too: the status text below and any
          // echoed upstream body are redacted against it.
          addSigningSecrets(c, credentialValuesFromRequest(forward.headers));
          // #305 AC 1 — the measurement instrument (header NAMES only, OFF by
          // default), same as the serving lane's.
          if (nativeHeaderNamesLogEnabled()) {
            log(
              `[Native][hdr-names] ${nativeAuthHeaderNames(c.req.header())} (count_tokens)`,
              true
            );
          }
          if (refusalShape) return nativeCredentialRefusalResponse(body.model);
        }

        const res = await fetch(forward.url, {
          method: "POST",
          headers: forward.headers,
          body: forward.body,
        });

        // An auth failure is NOT a token count. Fall back to the local estimate
        // rather than handing the client an error object shaped like a success:
        // count_tokens exists to size a request, and a working estimate keeps
        // the session usable where a propagated 401 would not.
        if (res.status === 401 || res.status === 403) {
          log(`[CountTokens] upstream ${res.status} — falling back to the local estimate`);
          return c.json({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) });
        }

        // Every other status is the UPSTREAM's, carried through. Discarding it
        // published a 429 or a 400 as a 200 whose body happened to say "error".
        // A non-success body is upstream text that may quote the credential it
        // received, so it is redacted before it is parsed and returned.
        const raw = await res.text().catch(() => "");
        let payload: unknown = null;
        try {
          payload = JSON.parse(res.ok ? raw : redactForClient(raw));
        } catch {
          payload = null;
        }
        if (payload === null) {
          return c.json(
            wrapAnthropicError(res.status, `count_tokens returned a non-JSON ${res.status}`),
            res.status as any
          );
        }
        return c.json(payload, res.status as any);
      }
      // OpenRouter handler logic (estimation)
      const txt = JSON.stringify(body);
      return c.json({ input_tokens: Math.ceil(txt.length / 4) });
    } catch (e) {
      if (isTerminalRoutingFailure(e)) {
        return c.json(
          wrapAnthropicError(400, redactForClient(e.message), "invalid_request_error"),
          400
        );
      }
      // This branch logged NOTHING at all before: same blind spot as the
      // /v1/messages catch, and this route is on the relay's forward path too.
      // logStderr, NOT log: log() is file-only and a no-op unless --debug,
      // and a hub runs with debug off — a 500 here was invisible on the very
      // machine that produced it (#212, measured 2026-09-22).
      logStderr(`[Proxy] ERROR 500 on POST ${c.req.path}: ${e}`);
      return c.json(wrapAnthropicError(500, redactForClient(String(e))), 500);
    }
  });

  // #1963 (B) — an ERROR answer of a relay seat's LOCAL SERVING PIPELINE names
  // why (`x-claudish-relay-local: autonomous|forward-fell-through|loop-back`).
  // The route marks the request the moment it enters the local serving pipeline
  // (after the relay branch); this wrapper labels whatever it returned. Answers
  // returned BEFORE the routing decision (bad-JSON 400, drain freeze, lane stop)
  // name no skipped route and stay unlabelled. A plain seat — and every NOMINAL
  // forward, which returns above the mark — is never marked: untouched. A
  // healthy answer is never rebuilt (relay-local-answer.ts states why).
  //
  // v15 port note: main's /v1/messages has a missing-model guard above the
  // relay branch (#1422) that labels itself; that guard is not on this base
  // (a model-less body reaches the pipeline here), so there is no in-guard
  // label to carry.
  const labelRelayLocalErrorAnswer = async (
    c: Context,
    next: () => Promise<void>
  ): Promise<Response> => {
    await next();
    // Assigned to the context, not merely returned: a route that answered with
    // c.json()/c.body() has FINALIZED it, and Hono's compose keeps `c.res` in
    // that case — a Response only returned by a middleware is ignored.
    const res = c.res;
    // The mode is the one DECIDED AT ROUTING (stored by markRelayLocalAnswer),
    // never a re-read of `relay.alive` here: a local serve can outlast the hub's
    // outage, and a late read would relabel it (review 24/12).
    const labeled = labelRelayLocalError(res, relayLocalAnswerMode(c));
    if (labeled !== res) c.res = labeled;
    return labeled;
  };

  app.post("/v1/messages", labelRelayLocalErrorAnswer, async (c) => {
    // Set when the resolved handler itself threw (not the body parse, not routing):
    // that 500 is marked `UNHANDLED_ERROR_HEADER`, like `app.onError`'s.
    let handlerThrew = false;
    try {
      // The body text is recorded with its parse before anything reads or
      // changes the parsed object, so the native passthrough can send Claude
      // Code's own bytes while the payload is still what they parse to.
      const raw = await c.req.text();
      const body = JSON.parse(raw);
      recordInboundBody(c, raw, body);
      // #306 — opt-in admission freeze, BEFORE the relay branch: the freeze
      // belongs to THIS container's restart, so a frozen admission must not
      // be forwarded either (a forward would die mid-body when the local
      // container restarts — strictly worse than a clean retryable 503).
      const freeze = drainFreezeGate();
      if (freeze) return freeze;
      // Request-metadata trace (debug log only — the [RequestMeta] prefix is
      // NOT structural-log-worthy, so it never reaches the always-on redacted
      // log). Captures the three fields claudish otherwise never reads, to
      // diff ultracode vs plain-xhigh sessions for a wire-level marker.
      log(
        `[RequestMeta] model=${typeof body.model === "string" ? modelSpecForMessage(body.model) : body.model} output_config=${JSON.stringify(body.output_config) ?? "(none)"} metadata=${JSON.stringify(body.metadata) ?? "(none)"} anthropic-beta=${c.req.header("anthropic-beta") ?? "(none)"}`
      );

      // Ground-truth capture (no-op unless CLAUDISH_CLASSIFIER_DEBUG). Runs
      // before detection so a drifted marker can still be discovered.
      maybeCaptureClassifierRequest(c, body);

      // Sidecar relay (#641 G2, fork extension). In NOMINAL mode (upstream
      // configured + alive) forward the raw request to the central hub and
      // return its piped response. This branch sits BEFORE the classifier
      // passthrough, handler resolution and any request logging, so nominal
      // forwards are served entirely by the hub — which also means the
      // sidecar never double-handles them. A pre-stream forward failure
      // returns null → fall through to the normal local path for this one
      // request (and feeds the prober's hysteresis toward AUTONOMOUS).
      //
      // #1055 g2 CR B4 — the operator STOP check sits ABOVE the relay branch:
      // the stop file belongs to THIS node's operator, so the stop must hold
      // in BOTH relay modes. A NOMINAL forward would relay a stopped lane to
      // the hub and keep spending (measured: 200 with the hub called, both
      // ingresses), and a stop enforced only at the hub would miss a sidecar
      // that has gone AUTONOMOUS. The BUDGET admission stays BELOW the relay
      // (see there): only the node that serves counts tokens — for relayed
      // traffic that is the hub. A per-request stat of an operator-named
      // file; inert without CLAUDISH_LANE_STOP_DIR / an x-claudish-lane
      // header.
      {
        const stop = laneStopRefusal(
          c.req.header("x-claudish-lane") ?? null,
          (body.model as string) ?? "",
          process.env
        );
        if (stop) return laneBudgetRefusalAnthropic(stop);
      }
      //
      // #279 — checked BEFORE forwarding: a request whose hop list carries
      // our own instanceId is one of our forwards coming back (boot window
      // before the heartbeat latched selfLoop, or an A→B→A cycle heartbeat
      // identity cannot see). Serving locally is the only reaction — never a
      // refusal.
      const relay = options.relay;
      // #1963 (review 24/12) — the mode is decided HERE, once, before the relay
      // branch: `alive` is the liveness this request was ROUTED with. Reading it
      // later (when the answer is built) would name a route the request did not
      // take — a serve that outlasts the outage would be labelled
      // `forward-fell-through` although no forward was ever attempted.
      const loopedBack = relay?.upstream ? requestLoopedBack(c) : false;
      const routingMode: RelayLocalMode | null = relay?.upstream
        ? relayLocalMode(relay, loopedBack)
        : null;
      if (relay?.upstream && loopedBack) {
        log(
          `[Relay] request returned via ${HOPS_HEADER} — own id in hop list (boot window or relay cycle) — serving LOCALLY`,
          true
        );
      } else if (relay?.upstream && relay.alive) {
        const forwarded = await forwardToUpstream(c, body, relay);
        if (forwarded) return forwarded;
      }
      // #1963 (B) — from here on this seat ANSWERS LOCALLY: the relay is
      // AUTONOMOUS, the forward fell through, or the request looped back. The
      // error answers below carry the label; the (A) conversion reads the mark.
      if (routingMode) markRelayLocalAnswer(c, routingMode);

      // Classifier passthrough (opt-in, default off): Claude Code's auto-mode
      // permission classifier is identified by CONTENT (a marker in its system
      // prompt), not model name. When enabled, reroute it to a native Claude
      // model on api.anthropic.com via nativeHandler (which forwards the inbound
      // Claude Max OAuth and the system array — incl. the x-anthropic-billing-header
      // block — verbatim), bypassing role-based routing. This lets the main loop
      // run on another provider (e.g. Codex) while the safety classifier still
      // runs on a real Claude model. Skipped in monitor mode (everything is
      // already native there). See classifier-passthrough.ts.
      if (!monitorMode && options.classifier?.enabled && isAutoModeClassifierRequest(body)) {
        const classifierModel =
          options.classifier.model ?? implicitAnthropicTierEntry("sonnet")?.modelId;
        if (!classifierModel) {
          // Refused, never forwarded or routed on: the body still names the main
          // loop's model, and the classifier must run on a real Claude model.
          log("[Classifier] refused: no model named and no Sonnet in the cloud models catalog");
          return c.json(
            wrapAnthropicError(400, NO_CLASSIFIER_MODEL_MESSAGE, "invalid_request_error"),
            400
          );
        }
        log(
          `[Classifier] auto-mode permission classifier → native Anthropic (model ${body.model} → ${classifierModel})`
        );
        // Rewrite onto the native Claude model + strip 400-prone fields (see
        // classifier-passthrough.ts). Log first — it reads the original body.model.
        rewriteClassifierForNative(body, classifierModel);
        // Signed by the LAUNCH's rule, never a hard-wired `inbound`: on a Claude
        // subscription launch the classifier carries the login or is refused,
        // and on a foreign-model launch it keeps the user's own credential.
        const classifierSigning = defaultRequestSigning(body.model);
        setNativeSigning(c, classifierSigning);
        if (options.nativeAccountPool) setNativePoolScope(c, options.nativeAccountPool);
        // Wrapped like every other request so the advisor work NativeHandler
        // used to do here still happens; not counted by the absent-tool
        // monitor, which watches the main loop.
        return await withAdvisor(nativeHandler, classifierSigning).handle(c, body);
      }

      // #317 option B — per-session output-token ceiling. Admission runs BEFORE
      // any handler resolution: a refused request pays no upstream and writes no
      // failover state (not even the dwell pin the resolution below writes).
      // Inert without CLAUDISH_SESSION_BUDGET_* (null admission, zero work), and
      // never reached on a relayed request — the relay branch returned above, so
      // a sidecar never counts what the hub serves.
      const sessionKey = extractSessionKey(body);
      const machineHeader = c.req.header("x-claudish-machine") ?? null;
      {
        const admission = admitSessionBudget(machineHeader, sessionKey, process.env);
        if (admission?.refused) return sessionBudgetRefusalAnthropic(admission);
      }

      // Upstream v15 resolves the request here, at the route, and takes from
      // its resolution the signing of the request's native attempts and the bare
      // id a `claude@<id>` target is sent as; the advisor wrapper goes on the
      // RESOLVED handler there (FallbackHandler included), once per request.
      // On this base the cascade loop (`handleWithCascade`) resolves EVERY
      // attempt and wraps it, so both facts are applied per attempt there
      // (`resolveAttempt`, then the pin seam) — and the role, the bucket and
      // the admissions below keep reading the body as the client sent it. Only
      // the account-pool scope belongs to the request, never to one attempt.
      if (options.nativeAccountPool) setNativePoolScope(c, options.nativeAccountPool);

      // #1055 g2 — harness-lane BUDGET admission (per-(lane, model) daily
      // bar). CR B4: the emergency-stop half runs ABOVE the relay branch (see
      // there); this site stays below because only the node that serves
      // counts tokens — on a NOMINAL sidecar the hub admits relayed traffic.
      // CR3 B5: the stop is route-side ONLY — the pre-relay check above is
      // unconditional, so it refuses FIRST on every ingress, hub included;
      // this site is the budget half everywhere. Null
      // (zero work) for every request without an `x-claudish-lane` header —
      // the pre-#1055 path is byte-identical. Refusals are TYPED
      // (`x-claudish-lane-refusal`) so the harness defers the notebook
      // instead of queueing silently; paid before any handler.
      {
        const admission = admitLaneBudget(
          c.req.header("x-claudish-lane") ?? null,
          (body.model as string) ?? "",
          process.env
        );
        if (admission?.refused) return laneBudgetRefusalAnthropic(admission);
      }

      // #83 grain 2: capability vocabulary — lift the session's declaration from
      // trailing assistant history, once per session (the same #91 p4 dwell seam
      // the budget keys on), gated CLAUDISH_CAPABILITY_VOCAB (default off).
      if (sessionKey && isCapabilityVocabEnabled(process.env)) {
        const declared = liftCapabilityDeclaration(sessionKey, body);
        if (declared) {
          log(
            `[Capability] session=${sessionKey.slice(0, 8)} declared ${JSON.stringify(declared)}`
          );
        }
      }

      // Budget-failover cascade (#641 G8, first wiring): the nominal attempt
      // through the SAME resolution as before, then each configured step. The
      // [Request] log line and the per-attempt budget token moved INSIDE the
      // loop — one log per request naming attempt 0's lane (an armed role logs
      // the step's lane, not the nominal's), and a FRESH token per paid
      // attempt (#317). Inert with no CLAUDISH_FAILOVER_* env.
      // #1427 — a scoped inbound key's allowlisted explicit `provider@model`:
      // served as named, and NOT a role request (no mapping, no cascade, no
      // config-arm). The mark was set by the auth middleware; the pin is the
      // model's own spelling, so it applies to THIS id only.
      // #1855 — and for an `anthropic@<id>` the client brought on its own.
      const scopedPin = scopedPinFor(c);
      const requestRole = roleOfSpelledRequest(body.model, scopedPin);
      const requestBucket = await requestBucketOf(c, body.model);
      // Route. The `await`s are load-bearing: handing a promise back BEFORE it
      // settles lets a rejection escape this try/catch entirely and land in
      // Hono's error handler instead. That is how connect failures bypassed
      // every message we build here.
      try {
        // #1128: apply the served-model header right after the cascade, before
        // the notices — every downstream rebuild copies existing headers, so
        // an early set survives to the wire. Unmarked responses (synthetic
        // answers, refusals, cascade-exhaustion errors) return untouched:
        // omitted, never guessed.
        const cascaded = await handleWithCascade(c, body, body.model, requestBucket);
        // #1963 (A) — a hop's 401 about THIS seat's own credential, on a
        // request the seat answered locally: the #1405 retryable 503, naming
        // the model, the mode and the hop. (v15 port: no usage ledger here —
        // main's `answeredRequest` call has no counterpart on this base.)
        const authRefusal = relayLocalAuthRefusal(
          c,
          options.relay,
          typeof body.model === "string" ? body.model : "",
          cascaded
        );
        if (authRefusal) {
          logStderr(
            `[Route] relay local auth refusal -> 503 for "${authRefusal.model}" (${authRefusal.mode}): local hop ${authRefusal.hop} answered HTTP 401 to this seat's credential`
          );
          return c.json(
            wrapAnthropicError(503, redactForClient(authRefusal.message), "overloaded_error"),
            503,
            { "retry-after": String(authRefusal.retryAfterSec) }
          );
        }
        const response = withServedModelHeader(cascaded);
        // Inject onset/recovery notices: in-content on this ingress (the
        // Claude Code agent loop), response header on /v1/chat/completions
        // (#229) — and on this ingress too for a request that asks for the
        // header channel with `x-claudish-notice: header` (#1875). The wrap
        // never throws — a thrown error would turn a working condensation into
        // a failed one.
        const noticed = await applyFailoverNotices(
          response,
          // #1839: an opted-out request was never substituted — nothing to
          // announce, and the notice builders' per-session notified-state is not
          // written for it (the role argument is what gates them, #275).
          isNoFailoverRequest(c) ? null : requestRole,
          sessionKey,
          body.stream === true,
          noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
          requestBucket,
          servedStepForNotices(c, requestRole) // #431 CR B1: name the step that served
        );
        return await applyCapabilityQueryAtCondensation(noticed, sessionKey, body.stream === true);
      } catch (handlerError) {
        handlerThrew = true;
        throw handlerError;
      }
    } catch (e) {
      log(`[Proxy] Error: ${e}`);
      // Routing failures are terminal — surface as a non-retryable 400 so the
      // client shows the real reason (e.g. missing key) instead of looping on
      // "API error · Retrying". Other errors stay 500.
      if (isTerminalRoutingFailure(e)) {
        // #1405 — a relay seat answering locally has no credential for a
        // hub-only model by design; a terminal 400 is the wrong status there.
        // Answer 503 + retry-after so the client retries against the hub.
        const refusal = relayLocalRefusal(options.relay, e, relayLocalAnswerMode(c));
        if (refusal) {
          logStderr(
            `[Route] relay local refusal -> 503 for "${refusal.model}" (${refusal.mode}): ${e.message}`
          );
          // This base's catch redacts the router's text before it reaches the
          // client (redactForClient); the 503 carries the same text, so the
          // same pass applies — never a second, unredacted door.
          return c.json(
            wrapAnthropicError(503, redactForClient(refusal.message), "overloaded_error"),
            503,
            {
              "retry-after": String(refusal.retryAfterSec),
            }
          );
        }
        return c.json(
          wrapAnthropicError(400, redactForClient(e.message), "invalid_request_error"),
          400
        );
      }
      // A handler that threw is a hop that threw: inside a routing chain
      // FallbackHandler advances past it, so a probe of one pinned hop must be
      // able to tell it from an upstream 500 (`UNHANDLED_ERROR_HEADER`).
      // logStderr, NOT log: log() is file-only and a no-op unless --debug,
      // and a hub runs with debug off — so a 500 here was invisible on the
      // very machine that produced it (#212, measured 2026-09-22: the relays
      // reported `hub HTTP 500` while the hub logged nothing).
      logStderr(`[Proxy] ERROR 500 on POST ${c.req.path}: ${e}`);
      return c.json(
        wrapAnthropicError(500, redactForClient(String(e))),
        500,
        handlerThrew ? { [UNHANDLED_ERROR_HEADER]: "1" } : undefined
      );
    }
  });

  // OpenAI-compatible ingress (#641 G7, fork extension). An OpenAI client
  // (sk-agent, any AsyncOpenAI consumer) POSTs here; we translate the body to
  // Anthropic shape, run the SAME pipeline as /v1/messages, and translate the
  // response back to OpenAI wire shape. Anthropic remains the native ingress;
  // this is a translated ingress into the same pipeline. Carried from main's
  // proxy-server.ts route, adapted to the seams that exist on this branch —
  // the deltas are marked #641-G7-GAP inline:
  //   - drain-freeze gate: ported in port-map row 8 (#306, this base's proxy
  //     half — the drain script that poses the flag stays main-only);
  //   - since G8 the route serves through handleWithCascade like /v1/messages,
  //     so this ingress inherits the budget-failover substitution and the
  //     applyFailoverNotices call below is live (the narrower-than-main gap
  //     list lives with the cascade wiring block);
  //   - stripBillingHeaderFromBody: ported in port-map row 9 — not at this
  //     route but once, in the cascade loop's attempt-0 block, which both
  //     ingresses funnel through (this route included). keylessNativeRequest
  //     stays not ported.
  app.post("/v1/chat/completions", labelRelayLocalErrorAnswer, async (c) => {
    try {
      // Same client-error terminal 400 as /v1/messages (#548 on main), in this
      // route's OpenAI error envelope: readRequestBody() throws a SyntaxError
      // on empty / non-JSON input that the catch below would otherwise map to
      // a retryable 500 (which relays count toward hub hysteresis). It also
      // inflates a gzipped relay body — a sidecar forward arrives with
      // content-encoding: gzip, which c.req.json() would not decode.
      let openaiBody: any;
      try {
        openaiBody = await readRequestBody(c);
      } catch (parseErr) {
        return c.json(
          {
            error: {
              message: `Invalid request body: ${(parseErr as Error)?.message ?? parseErr}`,
              type: "invalid_request_error",
              param: null,
              code: null,
            },
          },
          400
        );
      }
      // #306 — same admission freeze as /v1/messages, same placement before
      // the relay branch, for the same reason.
      const freeze = drainFreezeGate();
      if (freeze) return freeze;
      if (openaiBody === null || typeof openaiBody !== "object" || Array.isArray(openaiBody)) {
        return c.json(
          {
            error: {
              message: "Invalid request body: expected a JSON object",
              type: "invalid_request_error",
              param: null,
              code: null,
            },
          },
          400
        );
      }

      // #1055 g2 CR B4 — the operator STOP check above the relay, same rule
      // as /v1/messages (this ingress is the sk-agent wire of #1055's
      // harness): the stop holds on THIS node in BOTH relay modes — a NOMINAL
      // forward would relay a stopped lane to the hub and keep spending. The
      // budget admission stays below the relay (the hub counts relayed
      // tokens). Inert without CLAUDISH_LANE_STOP_DIR / a lane header.
      {
        const stop = laneStopRefusal(
          c.req.header("x-claudish-lane") ?? null,
          typeof openaiBody?.model === "string" ? openaiBody.model : "",
          process.env
        );
        if (stop) {
          return c.json(
            {
              error: {
                message: stop.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            {
              "retry-after": String(stop.retryAfterSec),
              "x-claudish-lane-refusal": stop.type,
            }
          );
        }
      }

      // Relay (sidecar NOMINAL): forward the RAW OpenAI body to the hub's
      // /v1/chat/completions — the hub translates. forwardToUpstream is
      // path-aware, so the forward reaches the route the client hit, not
      // /v1/messages. #279: same hop-list gate as /v1/messages — a loop can
      // enter on either ingress.
      // #306: the admission freeze was already applied above, before this
      // branch — a frozen admission is never forwarded.
      const relay = options.relay;
      // #1963 (review 24/12) — same routing-time read as /v1/messages: the mode
      // is the liveness this request was routed with, stored before any serve.
      const loopedBack = relay?.upstream ? requestLoopedBack(c) : false;
      const routingMode: RelayLocalMode | null = relay?.upstream
        ? relayLocalMode(relay, loopedBack)
        : null;
      if (relay?.upstream && loopedBack) {
        log(
          `[Relay] request returned via ${HOPS_HEADER} — own id in hop list (boot window or relay cycle) — serving LOCALLY`,
          true
        );
      } else if (relay?.upstream && relay.alive) {
        const forwarded = await forwardToUpstream(c, openaiBody, relay);
        if (forwarded) return forwarded;
      }
      // #1963 (B) — same mark, same meaning as /v1/messages: from here on this
      // seat answers locally.
      if (routingMode) markRelayLocalAnswer(c, routingMode);

      if (typeof openaiBody?.model !== "string" || openaiBody.model.length === 0) {
        return c.json(
          {
            error: {
              message: "missing required field: model",
              type: "invalid_request_error",
              param: "model",
              code: null,
            },
          },
          400
        );
      }

      const anthropicBody = convertOpenAIRequestToAnthropic(openaiBody);
      if (
        typeof openaiBody.max_tokens !== "number" &&
        typeof openaiBody.max_completion_tokens !== "number"
      ) {
        (c as { set: (key: string, value: unknown) => void }).set(
          INGRESS_DEFAULT_LIMIT_CONTEXT_KEY,
          anthropicBody.max_tokens
        );
      }
      // #2027 (port of main's #2038) — same carriage for the `strict` a client
      // wrote on its tools: the Anthropic tool shape has no room for it.
      // ComposedHandler hands the client's `tools` to the adapter beside the
      // body.
      const clientTools = readClientTools(openaiBody);
      if (clientTools !== undefined) {
        (c as { set: (key: string, value: unknown) => void }).set(
          CLIENT_TOOLS_CONTEXT_KEY,
          clientTools
        );
      }
      // #1993 — the converted (Anthropic) body cannot express
      // `response_format`: it rides the Hono Context and ComposedHandler's
      // step 5a-quater writes it back.
      const clientResponseFormat = readClientResponseFormat(openaiBody);
      if (clientResponseFormat !== undefined) {
        (c as { set: (key: string, value: unknown) => void }).set(
          CLIENT_RESPONSE_FORMAT_CONTEXT_KEY,
          clientResponseFormat
        );
      }
      // #1872 — the client's `chat_template_kwargs.reasoning_effort` is the
      // ENGINE's own depth knob, not OpenAI's budget knob: the converter folds
      // only the top-level `reasoning_effort` into the house `thinking` block
      // (#435). Same carriage as #1993 above — the Context, never the
      // converted body — and ComposedHandler's step 5a-ter writes it back on
      // the OpenAI wire of a custom endpoint only.
      const clientDepth = readClientChatTemplateReasoningEffort(openaiBody);
      if (clientDepth !== undefined) {
        (c as { set: (key: string, value: unknown) => void }).set(
          CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY,
          clientDepth
        );
      }
      const wantsStream = openaiBody.stream === true;

      // #317 option B — same admission as /v1/messages, on the OpenAI wire
      // shape this ingress speaks (sk-agent / AsyncOpenAI consumers get a
      // programmatic consumer's error envelope, with the same retry-after).
      // Inert without CLAUDISH_SESSION_BUDGET_*.
      const openaiSessionKey = extractSessionKey(anthropicBody);
      const machineHeader = c.req.header("x-claudish-machine") ?? null;
      {
        const admission = admitSessionBudget(machineHeader, openaiSessionKey, process.env);
        if (admission?.refused) {
          return c.json(
            {
              error: {
                message: admission.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            { "retry-after": String(admission.retryAfterSec) }
          );
        }
      }

      // #1055 g2 CR B3 — the lane admission mirrors here too. The repo names
      // this ingress as the sk-agent one in four places (route comments,
      // openai-ingress.md, #1055's harness IS an sk-agent agent), so the
      // budget must gate this wire exactly like /v1/messages. CR B4: the
      // emergency-stop half runs ABOVE the relay branch on both wires (see
      // the pre-relay stop block); this admission is the budget half.
      // Same typed header as the native ingress; the ledger keys on the same
      // client spelling (`anthropicBody.model` — pre-pin, pre-failover).
      {
        const admission = admitLaneBudget(
          c.req.header("x-claudish-lane") ?? null,
          (anthropicBody.model as string) ?? "",
          process.env
        );
        if (admission?.refused) {
          return c.json(
            {
              error: {
                message: admission.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            {
              "retry-after": String(admission.retryAfterSec),
              "x-claudish-lane-refusal": admission.type,
            }
          );
        }
      }

      // Serve through the v14 pipeline + the budget-failover cascade (same
      // loop as /v1/messages since G8; the [Request] log line and the attempt
      // token live inside the loop). Inert with no CLAUDISH_FAILOVER_* env.
      // #1427 — and the same scoped-key pin: this ingress shares the auth
      // middleware, so a pinned request must resolve as pinned here too.
      // #1855 — and the same `anthropic@<id>` exemption.
      const openaiScopedPin = scopedPinFor(c);
      const openaiRole = roleOfSpelledRequest(anthropicBody.model, openaiScopedPin);
      const openaiBucket = await requestBucketOf(c, anthropicBody.model);

      // Inject onset/recovery notices on the Anthropic-shape response BEFORE
      // translation to OpenAI wire shape. #229: this ingress's consumers are
      // programmatic (sk-agent, any AsyncOpenAI client) — the notice rides the
      // response header, NOT the content, so an empty model output stays
      // visibly empty instead of being masked by the notice-as-answer. The
      // route is the default channel (#1875); the requester's `x-claudish-notice`
      // is read here like on the other ingress — it cannot move this route OFF
      // the header channel, the call is the same on both for that reason.
      // The wrap never throws.
      const cascaded = await handleWithCascade(c, anthropicBody, anthropicBody.model, openaiBucket);
      // #1963 (A) — same conversion as /v1/messages, built HERE in the OpenAI
      // wire shape: the error translation below rebuilds its headers from
      // scratch, so a retry-after set on an Anthropic-shaped 503 would be lost.
      const authRefusal = relayLocalAuthRefusal(
        c,
        options.relay,
        typeof anthropicBody.model === "string" ? anthropicBody.model : "",
        cascaded
      );
      if (authRefusal) {
        logStderr(
          `[Route] relay local auth refusal -> 503 for "${authRefusal.model}" (${authRefusal.mode}): local hop ${authRefusal.hop} answered HTTP 401 to this seat's credential`
        );
        return c.json(
          {
            error: {
              message: redactForClient(authRefusal.message),
              type: "overloaded_error",
              code: null,
            },
          },
          503,
          { "retry-after": String(authRefusal.retryAfterSec) }
        );
      }
      let response = withServedModelHeader(cascaded);
      response = await applyFailoverNotices(
        response,
        // #1839: the same suppression as /v1/messages.
        isNoFailoverRequest(c) ? null : openaiRole,
        openaiSessionKey,
        wantsStream,
        noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
        openaiBucket,
        servedStepForNotices(c, openaiRole) // #431 CR B1: name the step that served
      );

      // Translate the final Anthropic response to OpenAI shape.
      if (!response.ok) {
        // Error: convert the Anthropic error envelope to OpenAI's error shape
        // so an OpenAI SDK can surface it instead of choking on the foreign
        // body.
        let errJson: any;
        try {
          errJson = await response.json();
        } catch {
          errJson = { error: { type: "api_error", message: `upstream HTTP ${response.status}` } };
        }
        const anthropicErr = errJson?.error ?? errJson;
        const oaiErr = {
          error: {
            message: anthropicErr.message ?? `upstream HTTP ${response.status}`,
            type: anthropicErr.type ?? "api_error",
            code: anthropicErr.code ?? null,
          },
        };
        // #1213 — this rebuild drops the hub's response headers, and the
        // upstream-error marker is one of them. A relay is path-aware: a
        // sidecar forwards /v1/chat/completions to this route, and without the
        // marker on the translated error it reads a plain 5xx — the hub's own
        // death — and replays locally (sk-agent and nb_coder ride this ingress).
        // The same carry as the notice and the served-model header below.
        // #1963 — the upstream-auth marker (#1963) rides the same rebuild, same
        // site: a plain seat's terminal envelope keeps its typed fact on this
        // wire too.
        return carryUpstreamAuthRefusal(
          response,
          carryUpstreamErrorMarker(response, c.json(oaiErr, response.status as any))
        );
      }

      if (wantsStream) {
        // #229 review: both translations below rebuild their headers from
        // scratch, which is where the notice header set above used to die —
        // consumed (dedup + recovery-budget side effects) then never
        // delivered.
        // #1128: the served-model header dies at the same seam — carried the
        // same way (carryServedModelHeader), around the notice carry.
        return carryServedModelHeader(
          response,
          carryNoticeHeader(
            response,
            createOpenAIChatStreamFromAnthropic(response, anthropicBody.model)
          )
        );
      }
      const message = await response.json();
      return carryServedModelHeader(
        response,
        carryNoticeHeader(
          response,
          c.json(anthropicMessageToChatCompletion(message, anthropicBody.model), {
            headers: { "Content-Type": "application/json" },
          })
        )
      );
    } catch (e) {
      log(`[Proxy] /v1/chat/completions error: ${e}`);
      // Same routing-failure doctrine as /v1/messages, on the OpenAI wire
      // shape this ingress speaks — this route resolves through the same
      // getHandlerForRequest, so the missing-credential throw reaches it too.
      if (isTerminalRoutingFailure(e)) {
        // #1405 — same relay-local exception as /v1/messages: a relay seat that
        // answered locally holds no credential for a hub-only model by design,
        // so it refuses 503 + retry-after (the client retries) instead of the
        // terminal 400 a plain seat still earns.
        const refusal = relayLocalRefusal(options.relay, e, relayLocalAnswerMode(c));
        if (refusal) {
          logStderr(
            `[Route] relay local refusal -> 503 for "${refusal.model}" (${refusal.mode}): ${e.message}`
          );
          return c.json(
            {
              error: {
                message: redactForClient(refusal.message),
                type: "overloaded_error",
                code: null,
              },
            },
            503,
            { "retry-after": String(refusal.retryAfterSec) }
          );
        }
        return c.json(
          {
            error: {
              message: redactForClient(e.message),
              type: "invalid_request_error",
              code: null,
            },
          },
          400
        );
      }
      return c.json(
        { error: { message: redactForClient(String(e)), type: "api_error", code: null } },
        500
      );
    }
  });

  // Bun's NATIVE server — not @hono/node-server.
  //
  // claudish only ever runs under Bun (bin/claudish.cjs is a Node bootstrapper
  // that locates bun and re-execs; the CLI uses bun:ffi / Bun.spawn and cannot
  // run on Node), and Hono runs natively on Bun. Using the NODE adapter here was
  // a runtime mismatch that dragged in its Node-compat global polyfills:
  //   - at import:  an unconditional `global.fetch = …` that replaced Bun's
  //                 native fetch with a wrapper (different streaming/abort
  //                 semantics — every proxy outbound request went through it);
  //   - at serve(): `Object.defineProperty(global, "Response"/"Request", …)`,
  //                 a process-global swap to its own classes that broke any
  //                 Bun-native consumer sharing the process.
  // Bun.serve touches no globals, so the whole class of problem is gone rather
  // than patched up afterwards.
  // #2076 — the shutdown admission gate. `refusingAfterStop` flips on the
  // FIRST instruction of `shutdown()` (below), and every request the server
  // still receives on an inference route from then on is answered by the gate
  // in `fetch` — before the capture, before the routing, before any relay
  // forward and any provider call. Measured 28/12 on the hub: 18 requests in
  // 30 s of grace, 10 of them cut mid-answer at the exit. The rule, its bounds
  // and its wording live in fork/server/shutdown-refusal.ts.
  //
  // v15 port: this base's shutdown is Bun.serve's (#641 G2), not main's
  // @hono/node-server. The gate lands in the same place — the first thing a
  // request meets — and the difference is stated in the port's note: the
  // listening socket here stays open for the whole grace (this base waits for
  // the stream registry to drain before `server.stop(true)`, #631), so the
  // gate — not a closed listener — is what refuses the late requests.
  let refusingAfterStop = false;
  let refusedAfterStop = 0;

  const server = Bun.serve({
    fetch(req, srv) {
      // #2076 — the first thing a request meets once the stop signal has
      // landed. Only this branch is async: the serving path is untouched.
      if (refusingAfterStop && isShutdownRefusedRequest(req)) {
        refusedAfterStop++;
        return refuseAfterStop(req);
      }
      // Capture pipeline (fork extension): remember the direct remote address.
      // It is recorded as the additive `remote` field ONLY — never as `src`,
      // never in the filename, whose vocabulary turn-autopsy's REQ_RE pins to
      // `direct` / the relay pair form (#722 read-back, measured 2026-10-29).
      // (Main's @hono/node-server wrapper read ctx.remoteAddress; Bun.serve
      // exposes the same fact as srv.requestIP — same WeakMap, native API.)
      if (!req.headers.get("x-forwarded-for") && !req.headers.get("x-real-ip")) {
        try {
          const ip = srv.requestIP(req);
          if (ip) hostnameConfig.remoteAddrMap.set(req, ip.address);
        } catch {
          // Address unavailable (unix socket, detached) — capture falls back
          // to "direct", which is what an unattributable source means.
        }
      }
      // #2170 — Bun applies `idleTimeout` to a request IN FLIGHT too: a
      // stream that sends no byte for the budget is cut at the socket, before
      // any of our own deadlines (first useful event 300 s, relay header
      // 360 s, buffered forward 900 s — #1209) can produce the labelled turn.
      // The two inference routes get the budget lifted once their answer is on
      // the wire, and put back once that answer is over (the measurements are
      // in idle-timeout.ts). Not before: a request body still uploading keeps
      // the budget, so one that never completes is closed by the server — a
      // drain counts on it. Every other route is returned as it was: the same
      // promise, no wrapper.
      return serveWithIdleLift(req, srv, SERVER_IDLE_TIMEOUT_S, () => app.fetch(req, srv));
    },
    port,
    // Fork extension (#641 G2): configurable bind — the hub and sidecar
    // containers must reach sibling machines ("0.0.0.0"), everything else
    // keeps the loopback default.
    hostname: options.hostname ?? "127.0.0.1",
    // Streamed provider responses can outlive the default idle timeout.
    // #641 (v15 port) — the budget is named and pinned (idle-timeout.ts):
    // it must outlive the front's own 110 s idle window.
    idleTimeout: SERVER_IDLE_TIMEOUT_S,
  });

  // Bun types `port` as optional (a unix-socket server has none); for a TCP
  // listen it is always set. `port` 0 means "pick a free one", so read it back.
  const resolvedPort = server.port ?? port;

  // The caller token opens every credential this proxy signs with, so it is
  // redacted by value for as long as the proxy accepts it (caller-token mode
  // only: the network server holds no caller token).
  const callerTokenLease = callerGuard ? acquireSigningLease() : null;
  if (callerTokenLease && callerGuard) callerTokenLease.add([callerGuard.token]);

  log(`[Proxy] Server started on port ${resolvedPort}`);

  // Warm pricing cache in background (non-blocking)
  if (!options.skipBackgroundWarmers) warmPricingCache().catch(() => {});

  // #1209 (2/2) - measure whether THIS runtime surfaces a `stream:false` client's
  // departure before the first write (bun < 1.4 does not), publish it on /health
  // and say it out loud when the capability is missing. Fire-and-forget, bounded,
  // never throws; see fork/client-gone-detect.ts for the measured matrix.
  if (!options.skipBackgroundWarmers) startClientGoneDetectionProbe();

  // Warm recommended models from Firebase in background (non-blocking)
  if (!options.skipBackgroundWarmers) warmRecommendedModels().catch(() => {});

  // Warm the cloud models catalog in the background (non-blocking). Routing and
  // step 2b read wire ids from it. A request that finds neither a warm nor a
  // cached catalog waits in `ensureCatalogReady`, up to five seconds.
  if (!options.skipBackgroundWarmers)
    warmCatalog().catch(() => {
      // Non-fatal: a cached catalog still answers. With none at all, an explicit
      // spec passes through unchanged and a bare name gets the no-catalog no-route.
    });

  return {
    port: resolvedPort,
    // Holds the caller token in `caller-token` mode: a secret, never logged or
    // printed. The network-mode server accepts no caller token.
    url: callerGuard
      ? `http://127.0.0.1:${resolvedPort}/${callerGuard.token}`
      : `http://127.0.0.1:${resolvedPort}`,
    modelRequestCount: () => modelRequestCount,
    // #641 G2 (fork extension): what a drain script asks before picking its
    // moment — how many streams are still writing. Reads the same registry
    // /health publishes, so the two can never disagree.
    getActiveStreams: () => streamTracker.getActiveStreams(),
    ...(advisorPanel ? { advisorPanel } : {}),
    shutdown: async () => {
      // #2076 — the FIRST instruction, so that "received after the stop
      // signal" has an exact meaning: everything the server receives from
      // here on is refused (the gate in `fetch` above). Read once per
      // shutdown; `CLAUDISH_SHUTDOWN_REFUSE=0` keeps this base's behaviour,
      // where such a request is served and then cut.
      //
      // v15 port: main also marked the responses in progress whose headers
      // had not left yet with `Connection: close` (it holds the Node response
      // objects in `inFlight`). Bun.serve exposes no per-response header
      // state, so that half has no equivalent here — this base closes the
      // connections itself at the end of the grace (`server.stop(true)`).
      const refusing = shutdownRefuseEnabled();
      if (refusing) refusingAfterStop = true;
      // CR #1456 point 1: v14 builds and tears down servers IN-PROCESS, so a
      // timer left running would outlive its server and print one
      // `[EventLoop] lag=` line per block PER BUILT SERVER (main's design is
      // one line per block). First statement here, as on main.
      clearInterval(lagTimer);
      // #631, ported to the Bun.serve stack (#641 G2). On the fork's
      // @hono/node-server the shutdown gate polled each connection's Node
      // handles (`req.complete && !res.writableEnded`): count CONSUMABLE
      // work — a response still being written — and ignore idle keep-alive
      // sockets, which otherwise hold the close callback forever. Bun's
      // `stop(true)` aborts instead of waiting, so the wait moves BEFORE it:
      // poll the stream registry (the same consumable-work registry /health
      // reads — a request counts while its response stream is open) until it
      // drains to zero, THEN stop. The wait is deliberately not bounded here:
      // the container runtime's stop timeout (`stop_grace_period`) is the
      // bound, and a shorter one in code would only re-create the abrupt kill
      // this exists to avoid; standalone-proxy's second signal is the human
      // way out.
      const settleStepMs = 250;
      while (streamTracker.getActiveStreams() > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleStepMs));
      }
      // `true` = close active connections too, so nothing keeps the port
      // alive after shutdown resolves (idle keep-alives included).
      await server.stop(true);
      // #2076 (6) — one line at the end: how many requests the gate refused.
      // After the cut, since nothing can arrive past it. A zero is written
      // too: the line's presence says the gate was armed and counted.
      if (refusing) emitShutdownRefusalCount(refusedAfterStop);
      // The advisor chains were handed over at startup; the proxy owns them.
      if (advisorRuntime) await shutdownAdvisorChains(advisorRuntime.chains.values());
      // "No episode may outlive the process that owns its timers" —
      // `closeAllEpisodes`'s own doc, which until now nothing but tests
      // invoked. `server.stop(true)` aborts the client signals, so waiters
      // unwind and most episodes self-close; the residual that matters is
      // `serve`, which is long-lived and can be shut down and REBUILT
      // in-process, and would otherwise carry a stale episode — and its stale
      // banner — across the rebuild.
      closeAllEpisodes();
      // This proxy's session totals end with it: its handlers' trackers wrote
      // the file keyed by `port`, and a later proxy on that port starts at zero.
      clearTokenFileTotals(resolveTokenFilePath(port));
      callerTokenLease?.release();
    },
    invalidateHandlerCache: (providerSlug?: string) => {
      if (!providerSlug) {
        localProviderHandlers.clear();
        remoteProviderHandlers.clear();
        return;
      }
      // Handler cache keys are model specs like "lmstudio@<model>". Drop
      // any whose left-of-@ matches the slug, plus any using the slug as
      // a legacy prefix (e.g. "ollama/llama3"). Both forms route to the
      // same transport so both need invalidation.
      const matches = (key: string) => {
        const k = key.startsWith(ROUTED_HANDLER_KEY_PREFIX)
          ? key.slice(ROUTED_HANDLER_KEY_PREFIX.length)
          : key;
        return (
          k === providerSlug ||
          k.startsWith(`${providerSlug}@`) ||
          k.startsWith(`${providerSlug}/`) ||
          k.startsWith(`${providerSlug}:`)
        );
      };
      for (const k of [...localProviderHandlers.keys()]) {
        if (matches(k)) localProviderHandlers.delete(k);
      }
      for (const k of [...remoteProviderHandlers.keys()]) {
        if (matches(k)) remoteProviderHandlers.delete(k);
      }
    },
  };
}
