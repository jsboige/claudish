/**
 * Scoped inbound keys (#400).
 *
 * The proxy-key set (primary + previous) is the fleet's own full-access
 * credential. An inbound key authenticates exactly like a proxy key but only
 * reaches the models its allowlist names — everything behind a subscription
 * (glm-5.3, MiniMax, ...) is unreachable by construction. Motivated by the
 * external-consumer key (user GO 07/10: « qu'il ne serve que nos 2 modèles
 * vllm, on garde les abonnements pour nous »): revoking an external is
 * deleting one config entry, never rotating the fleet key again.
 *
 * Allowlist semantics (deliberate, pinned by test):
 *   - bare name ("swift-1.5-27b", alias "qwen3.6-35b-a3b"): the parsed model
 *     id must be allowlisted — the id that will actually serve;
 *   - explicit provider@model / provider/model form: ONLY an exact raw match
 *     with an allowlist entry passes ("frognano@frognano-4b" passes iff that
 *     exact string is listed). A parsed-model match is NOT enough here, or
 *     "or@swift-1.5-27b" would ride an allowlisted id onto a different
 *     transport's wire.
 *
 * Deliberately a leaf module beside proxy-keys.ts: needed by the fork
 * middleware, proxy-server and request-logger, and the fork layer imports
 * core — never the reverse.
 */

import { roleKeywordOf } from "../../fork/failover.js";
import { logStderr } from "../../logger.js";
import type { ClaudishProfileConfig } from "../../profile-config.js";
import { parseModelSpec } from "../../providers/model-parser.js";

/**
 * The role targets a node maps (`models.<role>`): as much of the proxy's
 * RoleModelMap as this module needs to read a role's lane. Structural, so the
 * config layer does not import the routing core.
 */
export type RoleTargets = Partial<Record<"opus" | "sonnet" | "haiku" | "fable", string>>;

export interface InboundKeyEntry {
  /** Config-declared name — what refusals, markers and the capture envelope carry. NEVER the key value. */
  name: string;
  /** Resolved secret (after ${VAR} expansion). Never logged. */
  key: string;
  /** Model ids this key may serve (raw allowlist, compared per the semantics above). */
  allowModels: string[];
  /**
   * Optional per-key in-flight cap (ASK FROGNANO-ACCESS 08/10: an external
   * consumer must not saturate the local GPUs and starve the fleet's own
   * lanes). `undefined` = uncapped; any configured value is a POSITIVE
   * INTEGER and is enforced fail-closed — a malformed value skips the entry
   * rather than silently granting unlimited concurrency.
   */
  maxConcurrency?: number;
}

/**
 * Expand a `${VAR_NAME}` secret reference: config.apiKeys first (the config's
 * own secret store — where e.g. MINIMAX_CODING_API_KEY already lives), then
 * process.env. A literal value passes through unchanged. Unresolvable
 * reference → empty string → the entry is skipped by the caller (a scoped key
 * that can never authenticate beats one that authenticates as "" — which
 * would match an empty header).
 */
function expandSecretValue(
  literal: string,
  config: ClaudishProfileConfig
): string {
  const match = literal.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (!match) return literal;
  return config.apiKeys?.[match[1]] ?? process.env[match[1]] ?? "";
}

/**
 * Resolve the `inboundKeys` config map into validated entries.
 *
 * Doctrine identical to customEndpoints: an entry failing validation is
 * skipped with one stderr warning — it must never crash the proxy. Two extra
 * guards:
 *   - a key value equal to a FULL-ACCESS proxy key is refused (a scoped
 *     definition must never shadow full access — the allowlist would be
 *     cosmetic);
 *   - duplicate key values across entries are refused (first wins) so one
 *     external key can never carry two different scopes.
 */
export function resolveInboundKeys(
  config: ClaudishProfileConfig,
  proxyKeys: string[]
): InboundKeyEntry[] {
  const raw = config.inboundKeys;
  if (!raw || typeof raw !== "object") return [];

  const entries: InboundKeyEntry[] = [];
  const seenKeyValues = new Set<string>(proxyKeys); // full-access values are pre-taken

  for (const [name, value] of Object.entries(raw)) {
    const v = value as
      | { key?: unknown; allowModels?: unknown; maxConcurrency?: unknown }
      | undefined;
    const skip = (why: string): void => {
      // logStderr, not console.error: must reach the durable log file (218c3586).
      logStderr(`[claudish] inboundKeys['${name}'] skipped: ${why}`);
    };

    const key = typeof v?.key === "string" ? expandSecretValue(v.key, config) : "";
    if (!name || key.length === 0) {
      skip("key missing, empty, or unresolvable ${VAR} reference");
      continue;
    }
    const allowModels = Array.isArray(v?.allowModels)
      ? (v!.allowModels as unknown[]).filter(
          (m): m is string => typeof m === "string" && m.length > 0
        )
      : [];
    if (allowModels.length === 0) {
      skip("allowModels missing/empty — a scoped key with no reachable model is a config error");
      continue;
    }
    let maxConcurrency: number | undefined;
    if (v?.maxConcurrency !== undefined) {
      const n =
        typeof v.maxConcurrency === "number" ? v.maxConcurrency : Number(v.maxConcurrency);
      // Fail closed: an unreadable cap must never degrade to "unlimited" — a
      // malformed cap is a config error and the entry is refused loudly.
      if (!Number.isInteger(n) || n < 1) {
        skip(`maxConcurrency must be a positive integer (got ${JSON.stringify(v.maxConcurrency)})`);
        continue;
      }
      maxConcurrency = n;
    }
    if (seenKeyValues.has(key)) {
      skip("key value already used by a full-access proxy key or another inbound key");
      continue;
    }
    seenKeyValues.add(key);
    entries.push({ name, key, allowModels, ...(maxConcurrency !== undefined ? { maxConcurrency } : {}) });
  }
  return entries;
}

/**
 * #1444 (option 3) — the bare role-shaped ids a scoped allowlist reads as a ROLE.
 *
 * A bare id that carries a role keyword (`claude-sonnet-5-5`,
 * `claude-haiku-4-5-20251001`) is NOT a pin: the request is served by
 * `modelMap[role]`, exactly as it was before #1444. That reading is deliberate,
 * not an oversight — seven live `rsm-*` keys list such ids, and
 * `claude-sonnet-5-5` is the LAST link of their `FALLBACK_LLM_MODEL_ID` chain:
 * treating it as a pin would send it to the native lane, where #296 refuses a
 * client that presents no Anthropic credential, and the chain's last resort
 * would fall to truncation (measured 08/12: 17 requests in 24 h across five
 * seats).
 *
 * What was missing is not the behaviour but its VISIBILITY: nothing in the
 * config tells the operator which of the two readings a bare id gets. This
 * returns one line per such allowlist entry, logged once at startup. The
 * `provider@model` spelling (the pin, #1427) is silent — the operator wrote the
 * reading there explicitly.
 *
 * The line states a fact the config must support (#1580 review): whether
 * `modelMap[role]` is SET decides the reading. Mapped, the request takes the
 * role lane and the line names its target. UNMAPPED, `resolveRoleMappedModel`
 * returns undefined, the bare id is served as named by NativeHandler, and #296
 * refuses a client that presents no Anthropic credential — measured on the real
 * route (403 "no Anthropic credential to send"). A line claiming a mapping
 * that does not exist would name the opposite reading, so both cases are
 * stated as what they are.
 *
 * Wording free of quota-class words: `isQuotaExhaustion` must never arm on it
 * (pinned against the real predicate, on both wordings).
 */
export function bareRoleIdReadings(entries: InboundKeyEntry[], modelMap?: RoleTargets): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    for (const model of entry.allowModels) {
      // `provider@model` is the pin (#1427); `prefix/model` is a routing form.
      if (model.includes("@") || model.includes("/")) continue;
      const role = roleKeywordOf(model.toLowerCase());
      if (!role) continue;
      const target = modelMap?.[role];
      lines.push(
        target
          ? `[InboundKey] key '${entry.name}' allowlists bare role id '${model}' — served by modelMap[${role}] (${target}); write provider@${model} for an exact pin`
          : `[InboundKey] key '${entry.name}' allowlists bare role id '${model}' — modelMap[${role}] is unset on this node: served as named, on the native lane (#296 refuses a client presenting no Anthropic credential)`
      );
    }
  }
  return lines;
}

/**
 * Startup glue — one stderr line per bare role-shaped allowlist reading.
 * Called ONCE per proxy lifetime from the site that holds `modelMap`
 * (`createProxyServer`): this module's resolver does not see the role map.
 * Exported so a test can pin that the reading is actually emitted (#1580
 * review: the feature's only observable effect is this line).
 */
export function logBareRoleIdReadings(entries: InboundKeyEntry[], modelMap?: RoleTargets): void {
  for (const line of bareRoleIdReadings(entries, modelMap)) logStderr(line);
}

/** The entry whose secret the client presented, or null (falls back to the full-access check). */
export function matchesInboundKey(
  provided: string | undefined,
  entries: InboundKeyEntry[]
): InboundKeyEntry | null {
  if (!provided || entries.length === 0) return null;
  return entries.find((e) => e.key === provided) ?? null;
}

/** Allowlist verdict per the semantics documented on the module. */
export function inboundModelAllowed(entry: InboundKeyEntry, model: string): boolean {
  if (entry.allowModels.includes(model)) return true; // exact raw hit (any form)
  if (model.includes("@") || model.includes("/")) return false; // explicit provider: exact raw hit only
  try {
    const spec = parseModelSpec(model);
    return entry.allowModels.includes(spec.model);
  } catch {
    return false;
  }
}

// ─── Per-key in-flight accounting (ASK FROGNANO-ACCESS 08/10) ───
// The cap exists so an external consumer cannot saturate the two local GPU
// models and starve the fleet's own lanes. Acquire happens in the auth
// middleware (pre-handler, where the key is known); release happens on the
// response lifecycle — immediately for a non-SSE response, on stream
// close/cancel for SSE (the tracker's `finish()`).
//
// Deliberately module-level process state, like the stream registry's counters:
// one proxy process owns one fleet's worth of inbound keys, and the counters
// must be shared across requests. Keyed by the config-declared NAME (unique by
// construction — duplicate values are refused at resolve time).

const inFlightByKey = new Map<string, number>();

/**
 * Take one in-flight slot. Uncapped entries always succeed. Returns false when
 * the cap is already reached — the caller answers 429 and MUST NOT release.
 */
export function acquireInboundSlot(entry: InboundKeyEntry): boolean {
  const cap = entry.maxConcurrency;
  if (cap === undefined) return true;
  const current = inFlightByKey.get(entry.name) ?? 0;
  if (current >= cap) return false;
  inFlightByKey.set(entry.name, current + 1);
  return true;
}

/**
 * Release one slot. Idempotent-ish by design: an unknown name or a zero count
 * is a no-op, so a double release can never drive a live count negative and
 * hand out free slots.
 */
export function releaseInboundSlot(name: string): void {
  const current = inFlightByKey.get(name);
  if (current === undefined) return;
  if (current <= 1) inFlightByKey.delete(name);
  else inFlightByKey.set(name, current - 1);
}

/** Observable in-flight count for one key — used in markers and tests. */
export function inboundInFlight(name: string): number {
  return inFlightByKey.get(name) ?? 0;
}

// ─── Per-request attribution (#400 goal 2: the capture names the KEY, not the IP) ───
// The middleware authenticates; logRequest captures seconds later off the same
// raw Request object — same WeakMap pattern as requestNumberFor.

const inboundKeyNames = new WeakMap<Request, string>();

/** Middleware marks the request as authenticated by a named scoped key. */
export function markInboundKey(req: Request, name: string): void {
  try {
    inboundKeyNames.set(req, name);
  } catch {
    /* attribution is best-effort */
  }
}

/** Capture side: the scoped key NAME that authenticated this request, if any. */
export function inboundKeyFor(req: Request): string | undefined {
  try {
    return inboundKeyNames.get(req);
  } catch {
    return undefined;
  }
}

// ─── Per-request explicit pin (#1427) ─────────────────────────────────────────
// A scoped key's allowlist IS the operator's decision about the MODEL a
// consumer may reach. When the client asks for an explicit `provider@model`
// the allowlist names EXACTLY, the routing core must serve THAT id: the
// operator's role mapping (`modelMap[role]`) and the role's config-arm are
// decisions about a ROLE, and the allowlist already decided about the model.
//
// The allowlist semantics above are what make the decision exact: an explicit
// form passes ONLY on an exact raw hit, so an allowlisted `provider@model` is
// the operator's own spelling of that model — never a parsed-id coincidence
// ("or@swift-1.5-27b" must not ride an allowlisted bare id onto another wire).
//
// Same WeakMap-on-Request seam as `markInboundKey`: the middleware decides (it
// holds the scoped entry, the client-sent model and the allowlist verdict), the
// routing site reads the MARK later off the same raw Request. The key's NAME
// never reaches the routing core — the mark carries everything the decision
// needs, and a name in the routing core would be a side channel.

const inboundModelPins = new WeakMap<Request, string>();

/** Middleware: this request's client-sent model is an allowlisted explicit pin. */
export function markInboundModelPin(req: Request, model: string): void {
  try {
    inboundModelPins.set(req, model);
  } catch {
    /* attribution is best-effort */
  }
}

/** Routing site: the explicit `provider@model` this request pinned, if any. */
export function inboundModelPinFor(req: Request): string | undefined {
  try {
    return inboundModelPins.get(req);
  } catch {
    return undefined;
  }
}

/**
 * #1427 — is this (scoped key, client-sent model) pair an EXPLICIT pin?
 *
 * True only for the `provider@model` spelling: the request's model carries an
 * explicit provider, and the key's allowlist names that EXACT string. The
 * legacy `prefix/model` spelling is deliberately NOT here — it parses to a
 * chain-eligible bare name (proxy-server 2c), so "served by that id" is not
 * what it means; the `@` form is the one a scoped key's operator writes.
 */
export function isAllowlistedExplicitPin(entry: InboundKeyEntry, model: string): boolean {
  if (!model.includes("@")) return false;
  return entry.allowModels.includes(model);
}
