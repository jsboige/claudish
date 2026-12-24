/**
 * #1877 — the old-reasoning trim: past a share of the window, the reasoning
 * of every assistant message but the last `<keep>` is left out of the
 * outgoing body, in steps.
 *
 * Why. A client sends its whole context back on every request, thinking
 * blocks included. On the OpenAI wire each of those blocks becomes
 * `reasoning_content` on an assistant message (openai-messages.ts,
 * `processAssistantMessage`), and the provider reads it again every turn:
 * measured 19→22/12 on the hub's GLM requests, reasoning an earlier turn
 * produced weighs 14–22 % of a request (#1877). GLM ignores the field
 * (docs/reference/proxy-pipeline-notes.md, the `omitReasoningContent`
 * table), so there those tokens are paid for nothing.
 *
 * Contract (each clause is pinned in old-reasoning-trim.test.ts and, on the
 * outbound wire, in composed-handler-reasoning-trim.test.ts):
 *  - GATE, env only, OFF by default, read per request:
 *    `CLAUDISH_OLD_REASONING_TRIM=<share>:<keep>` (example `0.15:8` — the
 *    hub's ids state a 1 000 000-token window and clients there compact near
 *    300 k, so a share of 0.7 would never engage). Unset, empty, blank or
 *    not of that form is inert: the body is byte-identical to the one sent
 *    without this module.
 *  - LISTED MODELS ONLY, matched on the served concrete with the #1751
 *    pattern grammar: `CLAUDISH_OLD_REASONING_TRIM_MODELS`, default
 *    `glm*,qwen*`. A never-list wins over any pattern (AC4): DeepSeek, whose
 *    echo is required (#1208), MiniMax and its chain (#295), Kimi, Codex and
 *    the native lane each need their own proof.
 *  - OPENAI WIRE ONLY, decided by the caller. On the Anthropic-compatible
 *    wire the history thinking strip in composed-handler.ts already removes
 *    the blocks, and a model that requires the echo
 *    (`preserveThinkingInHistory()`) is never handed here.
 *  - THE CUT IS A POINT IN THE ASSISTANT SEQUENCE, AND IT ONLY MOVES
 *    FORWARD: once a request passes `<share>` of the window, the reasoning
 *    of assistant messages numbered below `min(|A| − <keep>, B)` is left
 *    out, and that point stays where it is until the next step. `B` is the
 *    number of assistant messages before the current human turn, read on
 *    the INCOMING Anthropic request — the last `user` message that carries
 *    no `tool_result` block (a system reminder beside a tool result is a
 *    `user` message on the converted wire, never a human turn). The stored
 *    point is exactly what the wire carried, so it never moves without a
 *    step; a step that would remove nothing is not taken. A cut message
 *    carries the same bytes on every later request, so the cached prefix is
 *    not re-written between steps.
 *  - STEPS ARE PACED: at least MIN_REQUESTS_BETWEEN_CUTS requests of that
 *    conversation between two moves (AC2: ten growing requests, at most one
 *    change of the prefix). The trigger is measured on the INCOMING request,
 *    which only grows in an append-only conversation — "passes the threshold
 *    again" is not observable there, so the step is paced by a request count.
 *  - THE CURRENT TOOL LOOP IS NEVER TOUCHED (AC3): the cut point never
 *    passes `B`, so nothing after the current human turn is cut, whatever
 *    the length of the loop.
 *  - A FIELD THAT WAS PRESENT STAYS PRESENT AND EMPTY (AC5): the cut sets
 *    `reasoning_content` to `""` on a message that carried it, and never
 *    adds the field to one that did not.
 *  - ONE `[ReasoningTrim]` LINE PER STEP (AC7): session, tokens before (the
 *    clamp estimate), characters removed.
 *  - NEVER THROWS, NEVER TRIMS WITHOUT A SESSION ID: with nothing to hold
 *    the cut point still, the cut would move at every request and cost more
 *    cache than it saves.
 *  - SESSION SCOPE (#1955), env only, UNSET BY DEFAULT, read per request:
 *    `CLAUDISH_OLD_REASONING_TRIM_SESSIONS`, a comma-separated list of the
 *    session ids the trim applies to. UNSET, EMPTY OR BLANK = EVERY SESSION —
 *    that is the behavior of the gate before this knob existed, and the empty
 *    string is what compose injects for an unset name, so "empty" must never
 *    mean "nobody" (the trial would silently trim nothing). With a non-empty
 *    list, only the listed sessions are trimmed; a sub-agent carries its
 *    parent's id (#317) and follows it. This narrows the gate, never widens
 *    it: the model list, the never-list and the wire still apply first.
 *    Comparison is EXACT on the id, with the entries' surrounding spaces
 *    dropped — a session id is not a pattern, and a glob on it would name
 *    sessions the operator never listed.
 *
 * State is keyed by the session id the client sends (`extractSessionKey`)
 * AND by the conversation inside it (#1914): a digest of the first `user`
 * message of the incoming request. Sub-agents share their parent's id (#317)
 * and open with their own brief, so two conversations under one id never read
 * or write each other's cut point — each earns its own. Under one key the
 * conversation only grows: a request with FEWER messages than the one that
 * earned the cut is a compaction, and the stored cut is dropped — the
 * conversation that grows from there is cut at its own point, never at one
 * another conversation earned.
 */

import { createHash } from "node:crypto";
import { logStderr } from "../../logger.js";
import { parseModelSpec } from "../../providers/model-parser.js";
// Port note (#641 lot C): main imports this grammar from `./persistence-note.js`
// (#1751, not on this line yet) — the leaf below carries the same two functions.
import { parsePersistenceNotePatterns, persistenceNoteMatches } from "./model-spec-pattern.js";

/** The gate: `<share>:<keep>`. Unset or not of that form means inert. */
export const REASONING_TRIM_ENV = "CLAUDISH_OLD_REASONING_TRIM";
/** The list: served-concrete patterns (#1751 grammar). Unset means the default list. */
export const REASONING_TRIM_MODELS_ENV = "CLAUDISH_OLD_REASONING_TRIM_MODELS";
/** #1955: the sessions the trim applies to. Unset/empty/blank = every session, as before. */
export const REASONING_TRIM_SESSIONS_ENV = "CLAUDISH_OLD_REASONING_TRIM_SESSIONS";
/** The issue's own perimeter: "Per-model list, GLM and Qwen only at first." */
export const DEFAULT_REASONING_TRIM_MODELS = "glm*,qwen*";
/**
 * Requests of one conversation between two moves of the cut. AC2's ten
 * growing requests see at most one change of the prefix at this value.
 */
export const MIN_REQUESTS_BETWEEN_CUTS = 10;

export interface ReasoningTrimConfig {
  /** Share of the window a request must reach before anything is cut (0 < share < 1). */
  share: number;
  /** Assistant messages whose reasoning always stays. */
  keep: number;
}

/**
 * `<share>:<keep>` → config, or null. The value is never echoed by this
 * module's diagnostics: a mistyped knob is inert, not a printed line.
 */
export function parseReasoningTrim(raw: string | null | undefined): ReasoningTrimConfig | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const m = /^(\d*\.?\d+):(\d+)$/.exec(text);
  if (!m) return null;
  const share = Number(m[1]);
  const keep = Number(m[2]);
  // `0` would trim from the first request, `1` never: neither is a share.
  if (!(share > 0 && share < 1)) return null;
  if (!Number.isSafeInteger(keep) || keep < 1) return null;
  return { share, keep };
}

/** Past this many distinct bad values nothing more is announced. */
const MAX_WARNED_VALUES = 8;
let warnedValues = 0;

function warnBadValue(): void {
  if (warnedValues >= MAX_WARNED_VALUES) return;
  warnedValues++;
  logStderr(
    `[ReasoningTrim] ${REASONING_TRIM_ENV} is set but is not of the form <share>:<keep> (example 0.15:8 — share strictly between 0 and 1, keep at least 1): trim inert`
  );
}

// Read per request; parsed once per distinct value.
let cachedRaw: string | undefined;
let cachedValid = false;
let cachedConfig: ReasoningTrimConfig | null = null;

/** The config in force for this request — null when the gate is off or mis-set. */
export function readReasoningTrimConfig(): ReasoningTrimConfig | null {
  const raw = process.env.CLAUDISH_OLD_REASONING_TRIM;
  if (cachedValid && raw === cachedRaw) return cachedConfig;
  cachedRaw = raw;
  cachedValid = true;
  cachedConfig = parseReasoningTrim(raw);
  if (!cachedConfig && (raw ?? "").trim().length > 0) warnBadValue();
  return cachedConfig;
}

/**
 * The patterns in force: the operator's list, else the default. Compose
 * injects an unlisted-value name as `""` — an empty or blank list is the
 * default, never "nothing is listed".
 */
export function reasoningTrimPatterns(raw: string | null | undefined): string[] {
  const listed = parsePersistenceNotePatterns(raw);
  return listed.length > 0 ? listed : parsePersistenceNotePatterns(DEFAULT_REASONING_TRIM_MODELS);
}

/** The patterns in force for this request. */
export function readReasoningTrimPatterns(): string[] {
  return reasoningTrimPatterns(process.env.CLAUDISH_OLD_REASONING_TRIM_MODELS);
}

/**
 * Never trimmed, whatever the list says (AC4). Compared to the model half,
 * lowercased: DeepSeek needs its echo (#1208), MiniMax its chain (#295),
 * Kimi answers 400 without the field, Codex and the native lane each need
 * their own proof.
 */
const NEVER: ReadonlyArray<string> = [
  "claude",
  "deepseek",
  "minimax",
  "kimi",
  "moonshot",
  "codex",
  "gpt-",
];

const modelHalf = (target: string): string => {
  const parsed = parseModelSpec(target);
  return parsed.isExplicitProvider ? parsed.model : target;
};

/**
 * #1955 — the scope, as ids. `null` = no scope: the gate keeps its old,
 * process-wide behavior (unset, empty or blank all land here — see the module
 * doc for why "" is "everybody" and not "nobody"). An empty ARRAY is a list
 * that names nobody: a value made of separators and spaces alone.
 */
export function parseReasoningTrimSessions(raw: string | null | undefined): string[] | null {
  if (raw == null || raw.trim().length === 0) return null;
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/** The scope in force for this request. Read per request, never cached. */
export function readReasoningTrimSessions(): string[] | null {
  // Dot access, like the gate and the list above: the #310 compose-coverage
  // scanner reads this shape, and a name it cannot see fails that gate.
  return parseReasoningTrimSessions(process.env.CLAUDISH_OLD_REASONING_TRIM_SESSIONS);
}

/**
 * Does the scope let this session through? No scope = yes (today's behavior).
 * A session the scope does not name, or no session at all, is never trimmed.
 */
export function reasoningTrimSessionInScope(
  sessionKey: string | null | undefined,
  scope: string[] | null
): boolean {
  if (scope === null) return true;
  if (!sessionKey) return false;
  return scope.includes(sessionKey);
}

/** True for a concrete the never-list names. */
export function reasoningTrimNever(target: string): boolean {
  const model = modelHalf(target).toLowerCase();
  return NEVER.some((n) => model.includes(n));
}

/** Does the list name this concrete, and is it allowed to be trimmed at all? */
export function reasoningTrimAppliesTo(
  target: string | null | undefined,
  patterns: string[]
): boolean {
  if (!target || reasoningTrimNever(target)) return false;
  return patterns.some((p) => persistenceNoteMatches(target, p));
}

export interface ReasoningTrimRequest {
  config: ReasoningTrimConfig;
  /** The session id the client sent; null = no session, nothing is trimmed. */
  sessionKey: string | null;
  /**
   * #1914 — the conversation inside that session: the digest of the first
   * `user` message (`anthropicConversationDigest`). A sub-agent shares its
   * parent's id and not its first message. null = nothing to hold the cut
   * point still: nothing is trimmed.
   */
  conversation: string | null;
  /** Messages in the incoming request. */
  messageCount: number;
  /** The incoming request's size, in the units `window` is expressed in. */
  estimate: number;
  /** The window of the model that serves. `0` or less = unknown = inert. */
  window: number;
  /** Assistant messages of the INCOMING request before its current human turn. */
  boundaryBefore: number;
  /** Assistant messages of the INCOMING request after that turn — the current loop. */
  assistantsAfterBoundary: number;
}

/** The current human turn's boundary, read on the INCOMING Anthropic request. */
export interface HumanBoundary {
  boundaryBefore: number;
  assistantsAfterBoundary: number;
}

/**
 * Read the boundary where it is not ambiguous: the last `user` message of the
 * INCOMING Anthropic request that carries no `tool_result` block. On the
 * converted OpenAI wire a tool result and the text beside it (a Claude Code
 * system reminder, an image lifted out of a result) become `tool` then
 * `user` — the reminder is a `user` message there and is not a human turn.
 * No such message (the whole request is a loop) → 0 before, all after: there
 * is nothing outside the current loop to cut.
 */
export function anthropicHumanBoundary(incoming: unknown): HumanBoundary {
  const list: any[] = Array.isArray(incoming) ? incoming : [];
  let edge = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.role !== "user") continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (!blocks.some((b: any) => b?.type === "tool_result")) {
      edge = i;
      break;
    }
  }
  let total = 0;
  let before = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role !== "assistant") continue;
    total++;
    if (edge >= 0 && i < edge) before++;
  }
  return { boundaryBefore: before, assistantsAfterBoundary: total - before };
}

/**
 * #1914 — what tells two conversations under one session id apart: a digest
 * of the text of the first `user` message of the INCOMING Anthropic request.
 * A sub-agent opens with its brief, its parent with the user's first message,
 * a compaction with its summary; the turns that follow never touch the first
 * one, so the digest holds for the life of a conversation. Only the text is
 * hashed — a string content as is, else each `text` block's text, with the
 * type of every other block — never an image, never a tool result, so the
 * cost never follows their size. No `user` message → null. Never throws.
 */
export function anthropicConversationDigest(incoming: unknown): string | null {
  const list: any[] = Array.isArray(incoming) ? incoming : [];
  const first = list.find((m) => m?.role === "user");
  if (!first) return null;
  const content: unknown = first.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((b: any) => {
        if (typeof b === "string") return b;
        if (b?.type === "text" && typeof b.text === "string") return b.text;
        return `[${typeof b?.type === "string" ? b.type : "block"}]`;
      })
      .join("\n");
  }
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface ReasoningTrimOutcome {
  /** Characters of reasoning left out of this body. */
  removedChars: number;
  /** Assistant messages the cut emptied. */
  trimmed: number;
  /** True when the cut point moved on this request — the one event worth a line. */
  stepped: boolean;
  /** Assistant messages numbered below this had their reasoning cut (0 = none). */
  cutBefore: number;
  /** Assistant messages in the body. */
  assistants: number;
}

const NOTHING: ReasoningTrimOutcome = {
  removedChars: 0,
  trimmed: 0,
  stepped: false,
  cutBefore: 0,
  assistants: 0,
};

interface TrimState {
  cutBefore: number;
  /** Messages in the conversation when the cut point last moved. */
  nAtCut: number;
  /** Requests of that conversation observed since. */
  since: number;
}

/**
 * Cut points, by conversation: the session id and its first message (#1914).
 * An entry exists only for a conversation whose cut moved; a full map drops
 * the oldest, which costs that one conversation a step (its next cut is a
 * superset of the last — never a restored prefix).
 */
const sessions = new Map<string, TrimState>();
const MAX_TRACKED_SESSIONS = 256;

/**
 * The state key (#1914): the session id the client sends AND the
 * conversation inside it. Either half alone shares cut points — the session
 * id alone between a sub-agent and its parent (#317), the conversation alone
 * between two sessions opened with the same message (a scheduled prompt).
 * Either half missing = nothing to hold the cut point still.
 */
function stateKey(r: ReasoningTrimRequest): string | null {
  if (!r.sessionKey || !r.conversation) return null;
  return `${r.sessionKey}\u0000${r.conversation}`;
}

/** Assistant messages in a converted body. */
function countAssistants(messages: ReadonlyArray<{ role?: unknown }>): number {
  let n = 0;
  for (const m of messages) if (m?.role === "assistant") n++;
  return n;
}

/**
 * Empty the reasoning of assistant messages numbered below `cutBefore`. The
 * point is already capped by the human boundary (see `trimOldReasoning`), so
 * nothing of the current loop is ever reached (AC3). Mutates in place — the
 * converted body is built per request. A message without the field is never
 * given one (AC5 is about keeping a present field present).
 */
function applyCut(messages: any[], cutBefore: number): { removedChars: number; trimmed: number } {
  if (cutBefore <= 0) return { removedChars: 0, trimmed: 0 };
  let ordinal = 0;
  let removedChars = 0;
  let trimmed = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    const n = ordinal++;
    if (n >= cutBefore) continue;
    if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) {
      removedChars += m.reasoning_content.length;
      m.reasoning_content = "";
      trimmed++;
    }
  }
  return { removedChars, trimmed };
}

/** Assistant messages in ordinals [from, to) that carry reasoning to remove. */
function countCuttable(messages: any[], from: number, to: number): number {
  let ordinal = 0;
  let count = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    const n = ordinal++;
    if (n < from) continue;
    if (n >= to) break;
    if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) count++;
  }
  return count;
}

/**
 * Apply this request's cut, and move the cut point when the request earns a
 * step. See the module doc for the rules; this never throws and never
 * touches a body it was not given.
 */
export function trimOldReasoning(messages: any[], r: ReasoningTrimRequest): ReasoningTrimOutcome {
  const { share, keep } = r.config;
  const assistants = countAssistants(messages);
  if (!(r.window > 0)) return NOTHING;
  // The human boundary, in ordinals of THIS body: the Anthropic counts are
  // clamped by what the converter kept (an assistant turn the wire drops
  // carries no ordinal), so the point can never reach into the current loop.
  const keptAfter = Math.max(0, assistants - Math.max(0, r.assistantsAfterBoundary));
  const boundary = Math.max(0, Math.min(r.boundaryBefore, keptAfter));
  // `keep` is a floor the cut never crosses, whatever an older cut point
  // says; the human boundary is the ceiling: nothing of the current loop is
  // ever cut (AC3), however long the loop.
  const target = Math.min(Math.max(0, assistants - keep), boundary);
  const above = r.estimate >= share * r.window;
  const key = stateKey(r);
  let state = key ? sessions.get(key) : undefined;
  // #1914 — a stored cut belongs to ONE conversation, and under one key that
  // conversation only grows. A request with FEWER messages than the one that
  // earned the cut is a compaction: the client rewrote the conversation, and
  // the stored point is not the new one's. A conversation back under the
  // share loses its cut as well — a cut is only carried past the share.
  if (state && (r.messageCount < state.nAtCut || !above)) {
    sessions.delete(key as string);
    state = undefined;
  }
  if (!above || !key) {
    return { ...NOTHING, assistants };
  }

  let cutBefore = 0;
  let nAtCut = r.messageCount;
  let since = MIN_REQUESTS_BETWEEN_CUTS; // a first cut owes no dwell
  let stepped = false;
  if (state) {
    cutBefore = state.cutBefore;
    nAtCut = state.nAtCut;
    since = state.since + 1;
  }
  // A step that would remove nothing is not taken: it would move the stored
  // point (and consume the dwell) without changing a byte on the wire.
  if (
    target > cutBefore &&
    since >= MIN_REQUESTS_BETWEEN_CUTS &&
    countCuttable(messages, cutBefore, target) > 0
  ) {
    cutBefore = target;
    nAtCut = r.messageCount;
    since = 0;
    stepped = true;
  }
  // What is stored is what the wire carries: the keep floor or the boundary
  // can sit below an older point (the same conversation carrying few
  // assistants), and the stored point must never be higher than what was cut.
  const effective = Math.min(cutBefore, target);
  const applied = applyCut(messages, effective);

  if (stepped || state) {
    if (!state && sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next();
      if (!oldest.done) sessions.delete(oldest.value);
    }
    sessions.set(key, { cutBefore: effective, nAtCut, since });
  }
  return { ...applied, stepped, cutBefore: effective, assistants };
}

/**
 * The operational line, one per step (AC7): session, tokens before,
 * characters removed. The tokens are the clamp estimate of the incoming
 * request — the same number the context guard compares to a window.
 */
export function reasoningTrimLine(
  r: ReasoningTrimRequest,
  target: string,
  o: ReasoningTrimOutcome
): string {
  return (
    `[ReasoningTrim] model=${target} session=${r.sessionKey} estTokensBefore=${r.estimate} ` +
    `window=${r.window} share=${r.config.share} removedChars=${o.removedChars} ` +
    `messages=${o.trimmed} cut=${o.cutBefore}/${o.assistants}`
  );
}

const unknownWindowAnnounced = new Set<string>();
const MAX_ANNOUNCED_TARGETS = 256;

/**
 * True the first time this process sees the gate armed for a model whose
 * window nothing states — so "armed but nothing happens" is sayable.
 */
export function announceReasoningTrimUnknownWindow(target: string): boolean {
  if (unknownWindowAnnounced.has(target)) return false;
  if (unknownWindowAnnounced.size >= MAX_ANNOUNCED_TARGETS) return false;
  unknownWindowAnnounced.add(target);
  return true;
}

/** Tests only: forget every cut point and every announcement. */
export function resetOldReasoningTrimForTests(): void {
  sessions.clear();
  unknownWindowAnnounced.clear();
  warnedValues = 0;
  cachedRaw = undefined;
  cachedValid = false;
  cachedConfig = null;
}
