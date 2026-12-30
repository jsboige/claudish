/**
 * #1695 — configShape: the counts of the config the process actually loaded.
 * (v15 port of main `3e09b7101`, #1787.)
 *
 * Incident class (13/12, ai-01): `~/.claudish/config.json` was `{}` — written
 * by a test run started outside the tree — the sidecar was started on it and
 * served nothing for ~11 h; the fault was found by its victims (27 refusals,
 * 6 lost batches), and no instrument saw it. The coordinator's rescope keeps
 * VISIBILITY, not absorption: the terminal 400 is what made the empty config
 * visible, and hiding it behind a forwarded request or a 529 would repeat the
 * 401/404 lesson (`isQuotaExhaustion` never arms on those). So the fault gets
 * a name before any request lands on it.
 *
 * Two surfaces, both additive — nothing gates on them, older parsers ignore
 * them:
 *   - `/health` `configShape`: COUNTS ONLY, never a name or a value (the
 *     field is ungated and fleet-read; it must never carry credential
 *     material — not even an env-var NAME). Precedent: `captureBindWrite`
 *     (#291).
 *   - ONE greppable startup line, only when the loaded config holds no
 *     credentialed provider at all. A normal start writes nothing. On this
 *     base it is written to STDERR (`logStderr`), never to stdout — this
 *     base's probe-proxy contract parses a spawned proxy's stdout.
 *
 * "Credentialed provider" here is CONFIG-scoped, per the rescope ("read from
 * the config the process actually loaded"): an `apiKeys` entry whose value is
 * a non-empty string, or a `customEndpoints` entry. Credentials passed as CLI
 * arguments (`openrouterApiKey`, `anthropicApiKey`) are NOT config and do not
 * count — the line's wording names the config, so it never overclaims.
 *
 * v15 differences (two). (1) The line's CHANNEL: stderr here, stdout on main
 * (`log(line, true)`) — a spawned proxy's stdout is a JSON contract on this
 * base, so main's wiring fails its routed-hop pins. (2) The config may be
 * `undefined`. On this base
 * the proxy keeps ONE snapshot (`configSnapshot`), typed
 * `ClaudishProfileConfig | undefined`. `loadConfig()` already answers its
 * defaults for a missing, unreadable or invalid FILE, so the snapshot stays
 * undefined only when the call ITSELF throws (the config directory cannot be
 * created) — and the catch around the call keeps the proxy booting on the
 * builtin-only providers. Nothing loaded is the empty shape: all three counts
 * read 0 and the line is written, exactly as for the defaults such a boot
 * runs on (neither holds `apiKeys`, `customEndpoints` or `routing`). Main
 * needs no such case: its `loadedConfig` is always an object.
 */

import type { ClaudishProfileConfig } from "../../profile-config.js";

/**
 * The config the process loaded — or `undefined` when its read threw (v15: the
 * proxy's one snapshot then stays undefined for the whole process lifetime).
 */
export type LoadedConfig = ClaudishProfileConfig | undefined;

/**
 * The three counts, numbers only. The key set is fixed: a shape that grows a
 * name or a value fails the mutation pins in config-shape.test.ts.
 */
export interface ConfigShape {
  /** Entries in `config.apiKeys` (counted as written — an entry with an
   *  empty value is still an entry; it just is not a credential). */
  apiKeys: number;
  /** Entries in `config.customEndpoints`. */
  customEndpoints: number;
  /** Keys in `config.routing` (model-pattern → ordered routing entries). */
  routingRules: number;
}

/** Count the loaded config. Pure; never throws; never reads a name or a value. */
export function configShapeOf(config: LoadedConfig): ConfigShape {
  return {
    apiKeys: Object.keys(config?.apiKeys ?? {}).length,
    customEndpoints: Object.keys(config?.customEndpoints ?? {}).length,
    routingRules: Object.keys(config?.routing ?? {}).length,
  };
}

/**
 * True when the loaded config holds NO credentialed provider at all: no
 * `apiKeys` entry with a non-empty (trimmed) string value AND no
 * `customEndpoints` entry. An entry whose value is "" or whitespace is an
 * entry but not a credential — counting it would report fuel where there is
 * none, which is the exact confusion this instrument exists to end.
 */
export function hasNoCredentialedProvider(config: LoadedConfig): boolean {
  const apiKeys = config?.apiKeys ?? {};
  const hasUsableKey = Object.values(apiKeys).some(
    (v) => typeof v === "string" && v.trim().length > 0
  );
  return !hasUsableKey && Object.keys(config?.customEndpoints ?? {}).length === 0;
}

/**
 * The ONE startup line, or `null` on a normal start (the rescope: "It writes
 * nothing on a normal start"). Carries COUNTS and the fact only — never an
 * `apiKeys` key name, never a value (the mutation pins enforce it).
 *
 * The counts are interpolated from `configShapeOf(config)`, the same function
 * that feeds `/health` — the two surfaces cannot contradict (`apiKeys` can be
 * 1 on an entry whose value is empty: health says 1, the line says 1).
 * The line states the CONFIG fact only: it never predicts routing, which
 * also reads provider env vars and CLI-passed keys the predicate cannot see.
 *
 * Emitted at startup through `logStderr(line)` — this base's operator-facing
 * channel (the `[Failover] configured=` boot line's): stderr, or the
 * diagnostics pane when one is open, plus the file tiers `log()` keeps (the
 * line starts with `[Proxy]`, so the always-on structural log takes it). It
 * is deliberately NOT `log(line, true)` as on main: that prints to stdout,
 * and this base's probe-proxy contract parses a spawned proxy's stdout as one
 * JSON line. On stderr the line carries the logger's `[claudish] ` prefix.
 */
export function configShapeStartupLine(config: LoadedConfig): string | null {
  if (!hasNoCredentialedProvider(config)) return null;
  const shape = configShapeOf(config);
  return (
    `[Proxy] configShape: apiKeys=${shape.apiKeys} customEndpoints=${shape.customEndpoints} — ` +
    "the loaded config holds no credentialed provider (#1695)"
  );
}
