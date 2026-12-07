/**
 * Stored profile keys → the environment (#1525).
 *
 * `~/.claudish/config.json` (`apiKeys`, `endpoints`) holds the credentials a
 * seat shares between its CLI and its container proxy. Both start by copying
 * them into the environment, an already-set variable winning. The profile is
 * hand-edited and shared between seats, so it can be unreadable exactly when
 * a key is needed — and until #1525 both copies of this reader swallowed every
 * error: the proxy started healthy, its cascades stayed armed, and every
 * provider refused for want of a credential, without one line of journal.
 *
 * The fallback is unchanged — an unreadable profile never stops a start — but
 * it is SAID, once: names and counts, never a value. The reason comes from a
 * closed vocabulary and the file's SHAPE, never from the parser's message: a
 * JSON error quotes the text around the fault, and that text can be a key.
 *
 * Nothing heavy is loaded: `node:` modules and `profile-shape.ts` (pure
 * functions, no imports), which the config loader shares — it reads the same
 * file just after this reader, and its warning used to print the parser's own
 * message. The CLI entry runs this on every invocation before anything heavy
 * is loaded (`index.ts`, silent unless something is wrong), and the container
 * proxy runs it once at its start (`standalone-proxy.ts`, one line either
 * way). One reader, two logging policies.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { jsonShapeFailure, readFailure } from "../../profile-shape.js";

const SECTIONS = ["apiKeys", "endpoints"] as const;
type Section = (typeof SECTIONS)[number];

export interface StoredKeysReport {
  /** The file exists but was not read as a JSON object: nothing was loaded. A reason from the closed vocabulary of `profile-shape.ts`. */
  unreadable?: string;
  /** Names written into the environment from `apiKeys`, in profile order — every one of them, printed or not. */
  keys: string[];
  /** Names written into the environment from `endpoints`, in profile order — every one of them, printed or not. */
  endpoints: string[];
  /** Stored names left untouched, and why. */
  notLoaded: { name: string; reason: "already set in the environment" | "not a string" }[];
  /** Names written with an EMPTY value — written, as before, and worth a look. */
  empty: string[];
  /** Sections present in the file but not objects: skipped whole. */
  malformed: Section[];
  /**
   * Entries whose name is not in a variable's shape. Written (or skipped) like
   * any other, but never printed: a value pasted in a key's place would ride
   * the name. The line says how many.
   */
  hidden: number;
}

export interface StoredKeysOptions {
  /** Read AND written: the copy lives here. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to `env.CLAUDISH_CONFIG_PATH`, then `~/.claudish/config.json`. */
  configPath?: string;
  /** Receives the single startup line; `warn` is true when something was not loaded as stored. */
  log?: Log;
}

const isTable = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type Log = (line: string, warn: boolean) => void;

const defaultLog: Log = (line, warn) => (warn ? console.warn(line) : console.log(line));

/**
 * The one shape of name the line prints. Every environment name the sources
 * read has it (K1525q), so nothing the code reads is ever hidden — while the
 * looser `[A-Za-z_]…` grammar lets most token shapes through (`ghp_…`,
 * `AIza…`, a 32-character key): measured, and the reason this is stricter
 * than the grammar the review suggested.
 */
const isVariableName = (name: string): boolean => /^[A-Z_][A-Z0-9_]*$/.test(name);

/** The file's text, or why it could not be read. */
function readProfileText(configPath: string): { raw?: string; unreadable?: string } {
  try {
    return { raw: readFileSync(configPath, "utf-8") };
  } catch (err) {
    return { unreadable: readFailure(err) };
  }
}

/** The file as a JSON object, or why not. */
function parseProfile(raw: string): { table?: Record<string, unknown>; unreadable?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { unreadable: jsonShapeFailure(raw) };
  }
  return isTable(parsed) ? { table: parsed } : { unreadable: "not a JSON object" };
}

/** Copy one section's string entries into the environment, recording every name and what became of it. */
function loadSection(
  table: Record<string, unknown>,
  section: Section,
  env: NodeJS.ProcessEnv,
  report: StoredKeysReport
): void {
  for (const [name, value] of Object.entries(table)) {
    if (!isVariableName(name)) report.hidden++; // written or skipped like any other — only the line stays silent
    if (typeof value !== "string") {
      report.notLoaded.push({ name, reason: "not a string" });
    } else if (env[name]) {
      report.notLoaded.push({ name, reason: "already set in the environment" });
    } else {
      env[name] = value;
      (section === "apiKeys" ? report.keys : report.endpoints).push(name);
      if (value === "") report.empty.push(name);
    }
  }
}

/**
 * The one startup line of a profile that WAS read: names and counts, never a
 * value. The counts are complete; a NAME is printed only in a variable's
 * shape (K1525n) — the others are counted, not shown.
 */
export function storedKeysLine(r: StoredKeysReport): string {
  const printed = (list: string[]) => list.filter(isVariableName).join(", ");
  let line = `[Keys] loaded ${r.keys.length} stored key(s)`;
  const keys = printed(r.keys);
  if (keys) line += `: ${keys}`;
  if (r.endpoints.length > 0) {
    line += ` · ${r.endpoints.length} endpoint(s)`;
    const endpoints = printed(r.endpoints);
    if (endpoints) line += `: ${endpoints}`;
  }
  const empty = printed(r.empty);
  if (empty) line += ` — empty value: ${empty}`;
  const notLoaded = r.notLoaded.filter((n) => isVariableName(n.name));
  if (notLoaded.length > 0) {
    line += ` — not loaded: ${notLoaded.map((n) => `${n.name} (${n.reason})`).join(", ")}`;
  }
  if (r.hidden > 0) {
    line += ` — ${r.hidden} ${r.hidden === 1 ? "entry" : "entries"} with a non-variable name, not shown`;
  }
  if (r.malformed.length > 0) {
    line += ` — ${r.malformed.join(", ")} is not an object, section skipped`;
  }
  return line;
}

/** Something stored did not make it into the environment as stored — or could not be named. */
function isWarning(r: StoredKeysReport): boolean {
  return (
    r.hidden > 0 || r.malformed.length > 0 || r.notLoaded.some((n) => n.reason === "not a string")
  );
}

export function loadStoredApiKeys(options: StoredKeysOptions = {}): StoredKeysReport {
  const env = options.env ?? process.env;
  const log = options.log ?? defaultLog;
  const configPath =
    options.configPath ?? env.CLAUDISH_CONFIG_PATH ?? join(homedir(), ".claudish", "config.json");
  const report: StoredKeysReport = {
    keys: [],
    endpoints: [],
    notLoaded: [],
    empty: [],
    malformed: [],
    hidden: 0,
  };

  // No file is the ordinary case on a seat without a stored profile: nothing to say.
  if (!existsSync(configPath)) return report;

  const read = readProfileText(configPath);
  const parsed: { table?: Record<string, unknown>; unreadable?: string } =
    read.raw === undefined ? { unreadable: read.unreadable } : parseProfile(read.raw);
  if (parsed.unreadable !== undefined) {
    report.unreadable = parsed.unreadable;
    log(`[Keys] profile unreadable (${report.unreadable}) — 0 stored key loaded`, true);
    return report;
  }
  for (const section of SECTIONS) {
    const table = parsed.table?.[section];
    if (table === undefined || table === null) continue;
    if (isTable(table)) loadSection(table, section, env, report);
    else report.malformed.push(section);
  }
  log(storedKeysLine(report), isWarning(report));
  return report;
}
