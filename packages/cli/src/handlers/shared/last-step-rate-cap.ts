/**
 * #1505 — the LAST-step throughput cap: a cascade's final rung can be paced to
 * a configured rate instead of being served as fast as its provider answers.
 *
 * Constat (hub po-2025, 06/12): when the sonnet nominal (z.ai `glm-5.4`) hits
 * its 5-hour wall, every request of the wall lands on the cascade's LAST step
 * (`ds@deepseek-flash`, PAYG). Arrivals multiplied ×4.5 to ×6 on every machine
 * at once (213 → 1 244 requests per 10 min, 89.5 % of sonnet responses on
 * PAYG), because under the nominal the agent loops were bound by GLM latency
 * (p50 10.8 s, p90 164.7 s — the hub's 1302 patience included) and PAYG
 * released that bound (p50 1.6 s, p90 4.8 s). Most of a wall's cost is that
 * rate jump, not the price difference. The #654 endpoint token budget cannot
 * bound it: it rides the #431 busy skip, and a last step has no successor to
 * skip to.
 *
 * The cap WAITS, in the manner of the #1477 patience, and never skips. The
 * wait is a SLOT RESERVED ON ARRIVAL — one synchronous reservation, no queue,
 * no FIFO, no unbounded waiting:
 *   - a request arriving at or after the step's next free slot is served at
 *     once (the nominal case: the step is below its rate);
 *   - a request whose reserved slot lies inside its wait bound waits for that
 *     slot. The wait is abort-aware: a client that leaves ends it and releases
 *     the slot, and a single unref'd timer carries it (never keeps the process
 *     alive, never leaks);
 *   - a request whose reserved slot lies BEYOND the bound is answered at once
 *     with the labelled 529 the #1477 patience answers with
 *     (`overloaded_error`, worded so `isQuotaExhaustion` never matches it).
 *     Holding it until the bound would answer nothing new, later — and the
 *     reservation is released, so the refusal costs the next arrival nothing.
 *
 * Configuration — startup read, like every cascade rule:
 *
 *   CLAUDISH_FAILOVER_LAST_CAP=<role>:<stepTarget>:<rpm>:<maxWaitMs>[,<role>:…]
 *   e.g.  sonnet:ds@deepseek-flash:12:30000
 *
 * The step is NAMED, and only the role's LAST step can be capped: any other
 * placement (a non-last step, a target absent from the role's cascade, a
 * delegation last step whose concrete is resolved per request, a role with no
 * cascade) is REFUSED AT LOAD with a stderr warning — the entry is ignored and
 * the proxy starts.
 *
 * DISARMED BY DEFAULT: with `CLAUDISH_FAILOVER_LAST_CAP` unset there is no
 * entry, `readLastStepCap` returns null and the cascade loop takes not one
 * added branch — routing is byte-identical (pinned by the differential route
 * test, `proxy-server-last-step-cap-route.test.ts`). Arming it changes who
 * pays (speed versus PAYG), so it stays an explicit maintainer decision (user
 * arbitration 06/12, issue #1505).
 *
 * Kill switch: the WHOLE value `0` (also `none` / `off`) disarms every entry,
 * and it is read PER REQUEST — the fleet can disarm an armed cap mid-flight
 * without a recreate, exactly like the #431/#781/#1477 switches. The PARAMETERS
 * (role, step, rate, bound) are a startup read: changing them needs a recreate
 * (#310's lesson, measured: one more name at the same value is invisible
 * otherwise).
 *
 * Never-hang: the wait sits BEFORE the upstream call, so a waiting request has
 * emitted nothing client-visible and the first-useful-event watchdog is not
 * yet armed (it starts with the response). The bound is the request's own; the
 * timer is unref'd; an aborted wait answers the marked client-gone turn, which
 * the cascade reads as a NON-state (#1209 2/2).
 */

import { log } from "../../logger.js";

/** The structural view of one cascade step this module needs — a target and
 *  whether the step is a `role:` delegation. Kept structural ON PURPOSE: the
 *  module is imported by BOTH `fork/failover.ts` (load/validation) and
 *  `proxy-server.ts` (the serve site), and importing `FailoverStep` back from
 *  `fork/failover.ts` would close an import cycle. */
export interface CapCascadeStep {
  target: string;
  roleRef?: string;
}

export interface CapLookup {
  /** The closed role set (`FAILOVER_ROLES`), passed in so this module cannot
   *  drift from the failover role vocabulary. */
  roles: readonly string[];
  /** The configured cascade of a role, or undefined when none is configured. */
  stepsOf: (role: string) => readonly CapCascadeStep[] | undefined;
}

export interface LastStepCap {
  role: string;
  /** The concrete step target this cap names (matched case-insensitively). */
  target: string;
  /** Requests per minute on that step. */
  rpm: number;
  /** Spacing a reservation imposes on the step, in ms. */
  intervalMs: number;
  /** The longest a request may be held for its slot, in ms. */
  maxWaitMs: number;
}

export interface ParsedLastCaps {
  /** role (lowercased) → accepted entry. */
  caps: Map<string, LastStepCap>;
  /** Every refusal, one full `[Failover] …` line each — logged by the caller. */
  warnings: string[];
  /** The whole value was the kill-switch literal (`0`/`none`/`off`). */
  disarmed: boolean;
}

export const LAST_CAP_ENV = "CLAUDISH_FAILOVER_LAST_CAP";
/** Ceiling for a configured bound: past the client's own 600 s timeout a hold
 *  can only answer a client that left. Clamped WITH a warning, never silently
 *  (same discipline as CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS). */
export const LAST_CAP_WAIT_MAX_MS = 600_000;
/** Above this, a hold outlives the relay's forward budget: `FORWARD_HEADERS_TIMEOUT_MS`
 *  (`fork/server/relay.ts`) abandons a forward that has not seen the hub's headers
 *  after 360 000 ms and replays the request LOCALLY (double execution, off the
 *  central capture). The number is written here rather than imported: this module
 *  is a leaf the hub and the sidecar both load, and reaching into the relay would
 *  invert that dependency. A bound past 300 000 ms leaves too little room under
 *  that deadline once cascade time is spent — warned at load, never clamped (#1535). */
export const LAST_CAP_WAIT_WARN_MS = 300_000;

/** `0` / `none` / `off` — the whole-value kill switch, in the house spelling
 *  (`CLAUDISH_FAILOVER_ACTIVE` accepts `none`; every kill switch accepts `0`).
 *  Read per request: a re-read of the raw value is cheap and is the point. */
export function lastCapDisarmed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.CLAUDISH_FAILOVER_LAST_CAP || "").trim().toLowerCase();
  return raw === "0" || raw === "none" || raw === "off";
}

/** Shape/placement verdict of one `<role>:<target>:<rpm>:<maxWaitMs>` piece —
 *  `null` when the piece is usable. Pure; the caller prefixes the warning. */
function entryFlaw(parts: string[], lookup: CapLookup): string | null {
  if (parts.length < 4) return "want '<role>:<stepTarget>:<rpm>:<maxWaitMs>'";
  const role = parts[0].trim().toLowerCase();
  if (!lookup.roles.includes(role)) {
    return `unknown role '${parts[0].trim()}' (known: ${lookup.roles.join("/")})`;
  }
  const rpmRaw = parts[parts.length - 2].trim();
  if (!/^\d+$/.test(rpmRaw) || Number.parseInt(rpmRaw, 10) <= 0) {
    return `'${rpmRaw}' is not a requests-per-minute count (want a positive integer)`;
  }
  const waitRaw = parts[parts.length - 1].trim();
  if (!/^\d+$/.test(waitRaw)) {
    return `'${waitRaw}' is not a wait bound in ms (want an integer, 0 = never wait)`;
  }
  if (
    !parts
      .slice(1, parts.length - 2)
      .join(":")
      .trim()
  )
    return "empty step target";
  return null;
}

/** Placement verdict of a shape-valid entry against the role's cascade. */
function placementFlaw(target: string, steps: readonly CapCascadeStep[]): string | null {
  const last = steps[steps.length - 1];
  if (last.roleRef || /^role:/i.test(last.target)) {
    // A delegation's concrete is resolved per request (a role keyword at
    // load): a configured concrete cannot be proven to be the rung that will
    // serve, and an unmatched cap would be silently inert. Refused loudly.
    // `roleRef` is the production signal (failover.ts sets it from
    // `parseRoleRef`); the target-prefix test keeps the refusal true for a
    // structural caller that only hands over `{ target }`.
    return `the last step is a delegation (role:${last.roleRef ?? last.target.replace(/^role:/i, "")}) — its concrete is resolved per request, so a named step cannot be checked. Cap the target role's own last step instead. Entry ignored (#1505).`;
  }
  if (last.target.toLowerCase() !== target.toLowerCase()) {
    const nonLast = steps.findIndex((s) => s.target.toLowerCase() === target.toLowerCase());
    return nonLast >= 0
      ? `'${target}' is step ${nonLast} of ${steps.length} — only the LAST step can be capped (there is no successor to skip to, so the cap waits instead). Entry ignored (#1505).`
      : `no cascade step matches '${target}'. Last step is '${last.target}'; declared steps: ${steps.map((s) => s.target).join(" > ")}. Entry ignored (#1505).`;
  }
  return null;
}

/**
 * Parse `CLAUDISH_FAILOVER_LAST_CAP` and validate every entry's PLACEMENT
 * against the role's configured cascade. Pure: no logging, no state — the
 * warnings string array is the caller's to print (`initLastStepRateCap`).
 *
 * Entry shape `<role>:<stepTarget>:<rpm>:<maxWaitMs>`; the split is positional
 * from the END for the two numbers, so a target that carries a colon survives
 * (`ollama@llama3.2:3`, `role:sonnet` — the same LAST-colon discipline #693
 * uses for its machine tail).
 */
export function parseLastStepCaps(raw: string | undefined, lookup: CapLookup): ParsedLastCaps {
  const caps = new Map<string, LastStepCap>();
  const warnings: string[] = [];
  const text = (raw || "").trim();
  if (!text) return { caps, warnings, disarmed: false };
  const lower = text.toLowerCase();
  if (lower === "0" || lower === "none" || lower === "off") {
    return { caps, warnings, disarmed: true };
  }
  for (const piece of text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const parts = piece.split(":");
    const flaw = entryFlaw(parts, lookup);
    if (flaw) {
      warnings.push(`[Failover] Ignoring malformed ${LAST_CAP_ENV} entry '${piece}' — ${flaw}.`);
      continue;
    }
    const role = parts[0].trim().toLowerCase();
    const target = parts
      .slice(1, parts.length - 2)
      .join(":")
      .trim();
    const rpm = Number.parseInt(parts[parts.length - 2], 10);
    const configuredWait = Number.parseInt(parts[parts.length - 1], 10);
    const maxWaitMs = Math.min(configuredWait, LAST_CAP_WAIT_MAX_MS);
    if (configuredWait > LAST_CAP_WAIT_MAX_MS) {
      warnings.push(
        `[Failover] LAST-CAP ${role}: bound ${configuredWait}ms clamped to ${LAST_CAP_WAIT_MAX_MS}ms — past the client's own 600 s timeout a hold can only answer a client that left (#1505).`
      );
    }
    if (maxWaitMs > LAST_CAP_WAIT_WARN_MS) {
      warnings.push(
        `[Failover] LAST-CAP ${role}: bound ${maxWaitMs}ms is above ${LAST_CAP_WAIT_WARN_MS}ms — the relay abandons a forward at 360000ms and replays it locally, so a hold that long only serves direct clients and costs a double execution on a sidecar (#1535).`
      );
    }
    const steps = lookup.stepsOf(role);
    if (!steps || steps.length === 0) {
      warnings.push(
        `[Failover] LAST-CAP ${role}: no cascade configured (CLAUDISH_FAILOVER_${role.toUpperCase()} is unset) — the cap needs a last step to hold. Entry ignored (#1505).`
      );
      continue;
    }
    const placement = placementFlaw(target, steps);
    if (placement) {
      warnings.push(`[Failover] LAST-CAP ${role}: ${placement}`);
      continue;
    }
    const previous = caps.get(role);
    if (previous) {
      warnings.push(
        `[Failover] LAST-CAP ${role}: duplicate entry — '${target}' replaces '${previous.target}' (last entry wins) (#1505).`
      );
    }
    caps.set(role, { role, target, rpm, intervalMs: 60_000 / rpm, maxWaitMs });
  }
  return { caps, warnings, disarmed: false };
}

/** role (lowercased) → accepted entry, set by the last `initLastStepRateCap`. */
let capsByRole = new Map<string, LastStepCap>();

/**
 * Load-time entry point — called from `initFailover` (so the attestations land
 * next to the other startup banners, and so placement is validated against the
 * cascade rules that were JUST parsed).
 */
export function initLastStepRateCap(env: NodeJS.ProcessEnv, lookup: CapLookup): void {
  const parsed = parseLastStepCaps(env.CLAUDISH_FAILOVER_LAST_CAP, lookup);
  capsByRole = parsed.caps;
  for (const warning of parsed.warnings) {
    try {
      log(warning, true); // forceConsole — a refused placement is an operator event
    } catch {
      // attestation must never fail the boot
    }
  }
  if (parsed.disarmed) {
    log(
      `[Failover] LAST-CAP disarmed — ${LAST_CAP_ENV}=0; the switch is read per request, the parameters are a startup read (#1505).`,
      true
    );
    return;
  }
  for (const cap of parsed.caps.values()) {
    log(
      `[Failover] LAST-CAP ${cap.role}: last step '${cap.target}' paced at ${cap.rpm} req/min, wait bound ${cap.maxWaitMs}ms — ARMED (#1505)`,
      true
    );
  }
}

/** Test seam: forget every parsed entry (and the pacing state). */
export function resetLastStepRateCapForTests(): void {
  capsByRole = new Map();
  capStates.clear();
}

/**
 * Request-time read: the cap that applies to THIS attempt, or null.
 *
 * Inert (null) unless every one of these holds — which is what makes the
 * unset case a no-op with zero added routing decisions:
 *   - the kill switch does not disarm (`CLAUDISH_FAILOVER_LAST_CAP` re-read);
 *   - an entry exists for the walked role;
 *   - the attempt IS the role's last cascade step;
 *   - the concrete this attempt would serve is the configured one.
 */
export function readLastStepCap(
  role: string,
  concrete: string | undefined,
  stepIndex: number,
  stepCount: number,
  env: NodeJS.ProcessEnv = process.env
): LastStepCap | null {
  if (lastCapDisarmed(env)) return null;
  if (!concrete || stepIndex !== stepCount - 1) return null;
  const cap = capsByRole.get(role.toLowerCase());
  if (!cap) return null;
  return cap.target.toLowerCase() === concrete.toLowerCase() ? cap : null;
}

interface CapState {
  /** `performance.now()` timestamp of the step's next free slot. */
  nextFreeAt: number;
}

const capStates = new Map<string, CapState>();

export type CapSlotOutcome =
  | { outcome: "admitted"; waitedMs: number }
  | { outcome: "bound"; requiredWaitMs: number }
  | { outcome: "aborted"; waitedMs: number };

/**
 * Reserve this request's slot on the capped step and honour it — the one call
 * the cascade loop makes, immediately before the upstream attempt.
 *
 * The reservation is synchronous (one event-loop turn), so concurrent requests
 * take distinct slots with no queue and no wake-order race. A refused
 * (bound) or abandoned (abort) reservation is RELEASED: the refusal costs the
 * next arrival nothing.
 */
export async function acquireLastStepCapSlot(
  cap: LastStepCap,
  signal?: AbortSignal
): Promise<CapSlotOutcome> {
  const key = `${cap.role.toLowerCase()}\u0000${cap.target.toLowerCase()}`;
  let state = capStates.get(key);
  if (!state) {
    state = { nextFreeAt: 0 };
    capStates.set(key, state);
  }
  const now = performance.now();
  const slotAt = Math.max(state.nextFreeAt, now);
  const slotEnd = slotAt + cap.intervalMs;
  state.nextFreeAt = slotEnd;
  const requiredWaitMs = Math.max(0, slotAt - now);
  if (requiredWaitMs <= 0) return { outcome: "admitted", waitedMs: 0 };
  if (requiredWaitMs > cap.maxWaitMs) {
    // The slot is ours until release; give it back so the next arrival is not
    // charged for a request we answered without serving.
    if (state.nextFreeAt === slotEnd) state.nextFreeAt = slotAt;
    return { outcome: "bound", requiredWaitMs };
  }
  const aborted = await waitForSlot(requiredWaitMs, signal);
  const waitedMs = Math.round(performance.now() - now);
  if (aborted) {
    // Same release as above: an abandoned reservation is not demand.
    if (state.nextFreeAt === slotEnd) state.nextFreeAt = slotAt;
    return { outcome: "aborted", waitedMs };
  }
  return { outcome: "admitted", waitedMs };
}

/**
 * One unref'd timer, cleared on abort. `unref()` so a pending wait never holds
 * the process open (shutdown, test teardown); the listener is removed on
 * either resolution so a long-lived request signal accumulates nothing.
 */
function waitForSlot(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (aborted: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(aborted);
    };
    const onAbort = (): void => finish(true);
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => finish(false), ms);
    // Bun and Node both expose unref on the timeout handle; a lib WITHOUT it
    // (a future runtime, a test shim) must still wait correctly — the guard is
    // on the method, never on the wait.
    (timer as unknown as { unref?: () => void }).unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Test seam: the pacing state of one cap (next free slot, `performance.now()`). */
export function lastCapStateForTests(
  role: string,
  target: string
): { nextFreeAt: number } | undefined {
  const state = capStates.get(`${role.toLowerCase()}\u0000${target.toLowerCase()}`);
  return state ? { nextFreeAt: state.nextFreeAt } : undefined;
}
