/**
 * Shape a request body from a connection's `wire` (catalog 3.7.0).
 *
 * The adapters convert messages and tools: that is protocol work and stays
 * theirs. Everything a connection decides — the output-limit field, the
 * reasoning encoding, the request mode and the speed tier — is written HERE,
 * from the wire alone, after every adapter and dialect has run. First every
 * field any of them may have emitted for those decisions is removed, so nothing
 * a name rule or a model-level field chose can survive onto the wire.
 *
 * Pure: no I/O, no catalog reads. The caller passes the resolved wire and the
 * user's choices, and logs the returned notes.
 */
import type {
  KnownWire,
  WireAssignment,
  WireControl,
  WireHeader,
  WireReasoningWarning,
  WireValue,
} from "./connection-wire.js";
import type { OperatorThinking, QwenOperatorThinking } from "./operator-thinking.js";

/** Catalog effort names, lowest to highest. */
export const WIRE_EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type WireSpeed = "standard" | "fast" | "priority" | "flex" | "ultrafast";
export const WIRE_SPEEDS: readonly WireSpeed[] = [
  "standard",
  "fast",
  "priority",
  "flex",
  "ultrafast",
];
export type WireMode = "standard" | "pro";

export interface WireChoices {
  /** The catalog effort name the user asked for (request signal or `--effort`), if any. */
  effort?: string;
  /** The user turned reasoning off (`thinking.type: "disabled"`, effort `none`). */
  reasoningOff?: boolean;
  /** The request carries function tools. */
  hasTools?: boolean;
  /** The output limit to write at `wire.tokenParam`. */
  maxTokens?: number;
  /**
   * The catalog's `maxOutputTokens` for the connection's model. Written ONLY
   * when `maxTokens` is absent and the API requires a limit (the Messages API
   * requires `max_tokens`); every other API is left to the upstream's default.
   */
  catalogMaxOutputTokens?: number;
  /** `+pro` on the model spec, or pro turned on by `proOnUltracode`. */
  mode?: { value: WireMode; explicit: boolean };
  /**
   * `#<speed>` on the model spec (explicit), or Claude Code's `/fast` toggle,
   * which arrives as `speed: "fast"` in the request body (not explicit: a
   * connection without the tier answers at standard speed, with a note).
   */
  speed?: { value: WireSpeed; explicit: boolean };
  /** The user accepted a `served_model_changes` warning for this connection. */
  acceptServedModelChange?: boolean;
  /**
   * An operator's thinking switch standing in for the request's own ask
   * (`CLAUDISH_QWEN_THINKING`, `CLAUDISH_MINIMAX_THINKING`; #641 D4). Set by the
   * caller from the connection's vendor, per request; absent everywhere else,
   * and nothing below reads it then.
   */
  operatorThinking?: OperatorThinking;
}

export interface WireShapeResult {
  /** Headers the wire requires alongside a field it wrote (append-comma merged by the caller). */
  headers: WireHeader[];
  /** One line per decision worth logging. */
  notes: string[];
  /** Set when an explicit user choice cannot be honoured on this connection: do not send. */
  refusal?: string;
  /** The effort name actually sent, after clamping. */
  sentEffort?: string;
  /** The wire itself wrote its published off switch for this request. */
  turnedOff?: boolean;
  /** The wire itself wrote its published on switch for this request. */
  turnedOn?: boolean;
  /**
   * Pointers written from the OWNER's connection because this connection's own
   * value is unknown (try in turn). A 400 that names one of them is answered by
   * resending without them; nothing else may be dropped on that basis.
   */
  borrowed: string[];
}

// ─── RFC 6901 JSON Pointer ─────────────────────────────────────────────────

function pointerTokens(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error(`invalid JSON pointer "${path}"`);
  return path
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/**
 * Write `value` at `path` in `body`, creating intermediate objects and
 * overwriting whatever is at the target (or in the way of it).
 */
export function setPointer(body: Record<string, unknown>, path: string, value: unknown): void {
  const tokens = pointerTokens(path);
  if (tokens.length === 0) throw new Error("cannot replace the body root");
  let node: Record<string, unknown> = body;
  for (const token of tokens.slice(0, -1)) {
    const next = node[token];
    if (next === null || typeof next !== "object" || Array.isArray(next)) node[token] = {};
    node = node[token] as Record<string, unknown>;
  }
  node[tokens[tokens.length - 1]] = value;
}

/** The value at `path` in `body`, or `undefined` when nothing is there. */
export function readPointer(body: Record<string, unknown>, path: string): unknown {
  let node: unknown = body;
  for (const token of pointerTokens(path)) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[token];
  }
  return node;
}

/** Remove the value at `path`, then any objects left empty above it. */
export function deletePointer(body: Record<string, unknown>, path: string): void {
  const tokens = pointerTokens(path);
  const trail: Array<Record<string, unknown>> = [body];
  let node: unknown = body;
  for (const token of tokens.slice(0, -1)) {
    if (node === null || typeof node !== "object") return;
    node = (node as Record<string, unknown>)[token];
    if (node === null || typeof node !== "object" || Array.isArray(node)) return;
    trail.push(node as Record<string, unknown>);
  }
  delete trail[trail.length - 1][tokens[tokens.length - 1]];
  for (let i = trail.length - 1; i > 0; i--) {
    if (Object.keys(trail[i]).length > 0) break;
    delete trail[i - 1][tokens[i - 1]];
  }
}

// ─── Stripping ─────────────────────────────────────────────────────────────

const TOKEN_LIMIT_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

/**
 * Every field an adapter or dialect may emit for reasoning, mode or speed, on
 * any of the four APIs. Removed before the wire writes its own, so a value a
 * name rule chose never reaches the upstream.
 */
const DECISION_POINTERS = [
  "/reasoning_effort",
  "/reasoning",
  "/thinking",
  "/enable_thinking",
  "/thinking_budget",
  "/include_reasoning",
  "/output_config/effort",
  "/text/verbosity",
  "/generationConfig/thinkingConfig",
  "/service_tier",
  "/speed",
];

export function stripWireDecisions(body: Record<string, unknown>, api: KnownWire["api"]): void {
  if (api !== "gemini") for (const field of TOKEN_LIMIT_FIELDS) delete body[field];
  for (const path of DECISION_POINTERS) deletePointer(body, path);
}

// ─── Effort ────────────────────────────────────────────────────────────────

function effortRank(name: string): number {
  return (WIRE_EFFORT_ORDER as readonly string[]).indexOf(name);
}

/**
 * The published effort name nearest to `requested` (Jack's C2: clamp, never
 * refuse). Ties go to the higher level. A name outside the catalog vocabulary
 * is not clamped: it is returned only if published verbatim.
 */
export function clampEffort(requested: string, published: string[]): string | undefined {
  if (published.includes(requested)) return requested;
  const target = effortRank(requested);
  if (target < 0) return undefined;
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of published) {
    const rank = effortRank(candidate);
    if (rank < 0) continue;
    const distance = Math.abs(rank - target);
    if (
      distance < bestDistance ||
      (distance === bestDistance && best !== undefined && rank > effortRank(best))
    ) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

// ─── Controls ──────────────────────────────────────────────────────────────

function applyControl(
  body: Record<string, unknown>,
  control: WireControl,
  requested: string,
  label: string,
  explicit: boolean,
  result: WireShapeResult
): void {
  if (control.status !== "supported") {
    const message = `${label} "${requested}" is not available on this connection (${control.status})`;
    if (explicit && requested !== "standard") result.refusal = message;
    else result.notes.push(message);
    return;
  }
  if (requested === "standard" && control.values.standard === undefined) {
    // "Standard means the default": leave the field out.
    result.notes.push(`${label} standard: field omitted (connection default)`);
    return;
  }
  const native = control.values[requested];
  if (native === undefined) {
    const offered = Object.keys(control.values).join(", ");
    const message = `${label} "${requested}" is not offered on this connection (offered: ${offered || "none"})`;
    if (explicit) result.refusal = message;
    else result.notes.push(message);
    return;
  }
  setPointer(body, control.path, native);
  result.headers.push(...control.headers);
  result.notes.push(
    `${label} ${requested}: ${control.path} = ${JSON.stringify(native)}${control.access !== "open" ? ` (access: ${control.access})` : ""}`
  );
}

/** True when `speed` would be written on this connection: its control is `supported` and offers it. */
export function wireSpeedOffered(control: WireControl, speed: WireSpeed): boolean {
  return control.status === "supported" && control.values[speed] !== undefined;
}

/**
 * Apply one speed choice to a body `shapeRequestFromWire` already shaped
 * without it: Claude Code's `/fast`, which waits until the request is signed,
 * because only the signing credential says who pays for the faster tier. A
 * value already at the speed pointer came from `--model-params` and is kept.
 */
export function applyWireSpeed(
  body: Record<string, unknown>,
  wire: KnownWire,
  speed: { value: WireSpeed; explicit: boolean }
): WireShapeResult {
  const result: WireShapeResult = { headers: [], notes: [], borrowed: [] };
  if (wire.speed.status === "supported" && readPointer(body, wire.speed.path) !== undefined) {
    result.notes.push(`speed ${speed.value}: ${wire.speed.path} already set by --model-params`);
    return result;
  }
  applyControl(body, wire.speed, speed.value, "speed", speed.explicit, result);
  return result;
}

// ─── Reasoning ─────────────────────────────────────────────────────────────

/** Writes into the body, recording each pointer when the values are borrowed. */
type PointerWriter = (path: string, value: unknown) => void;

function writeAssignments(put: PointerWriter, assignments: WireAssignment[]): void {
  for (const assignment of assignments) put(assignment.path, assignment.value);
}

function warningFor(
  warnings: WireReasoningWarning[] | undefined,
  part: "enable" | "disable"
): WireReasoningWarning | undefined {
  return warnings?.find((warning) => warning.part === part);
}

function applyReasoning(
  put: PointerWriter,
  reasoning: KnownWire["reasoning"],
  toolsWithReasoning: KnownWire["toolsWithReasoning"],
  choices: WireChoices,
  result: WireShapeResult
): void {
  if (reasoning.status !== "supported") {
    result.notes.push(`reasoning ${reasoning.status}: no reasoning field sent`);
    return;
  }

  // Tools plus reasoning on a Chat connection that serves them together only
  // over Responses: send the request without reasoning rather than switch APIs,
  // because the other API's fields are not part of this wire.
  if (choices.hasTools && toolsWithReasoning === "requires-responses") {
    result.notes.push(
      "tools with reasoning require Responses on this connection: reasoning not sent"
    );
    return;
  }

  let off = choices.reasoningOff === true;
  if (off) {
    if (Array.isArray(reasoning.disable)) {
      const warning = warningFor(reasoning.warnings, "disable");
      if (warning && !choices.acceptServedModelChange) {
        result.notes.push(
          `turning reasoning off is served by ${warning.servedModel} on this connection; reasoning kept on (${warning.code}; --accept-served-model allows it)`
        );
        off = false;
      } else {
        writeAssignments(put, reasoning.disable);
        result.turnedOff = true;
        result.notes.push(
          warning
            ? `reasoning off: served by ${warning.servedModel} (${warning.code}, accepted)`
            : "reasoning off"
        );
        return;
      }
    } else {
      result.notes.push(
        `reasoning cannot be turned off on this connection (disable ${reasoning.disable.status})`
      );
      off = false;
      // The operator's off, on the vendor's own host, goes on to try the
      // vendor's switch (`applyOperatorThinking`). An enable or a least effort
      // written here would contradict what is tried next. Not when the catalog
      // says the model cannot be turned off (`not_applicable`): that is an
      // answer, not a gap — nothing is tried against it, and the wire writes
      // its own answer below (MiniMax M3.1-Flash, #585).
      if (
        choices.operatorThinking?.kind === "off" &&
        choices.operatorThinking.vendorOwn &&
        !cannotBeTurnedOff(reasoning)
      )
        return;
    }
  }

  if (Array.isArray(reasoning.enable)) {
    const warning = warningFor(reasoning.warnings, "enable");
    if (warning && !choices.acceptServedModelChange) {
      result.notes.push(
        `enabling reasoning is served by ${warning.servedModel} on this connection; enable not sent (${warning.code})`
      );
    } else {
      writeAssignments(put, reasoning.enable);
      result.turnedOn = true;
    }
  }

  // An operator's number is the whole depth decision on the vendor's own host
  // (#641 D4): `applyOperatorThinking` writes it, and no effort may stand
  // beside it — before the ladder, or a published default would be written.
  if (choices.operatorThinking?.kind === "budget" && choices.operatorThinking.vendorOwn) return;

  const effort = reasoning.effort;
  if (!("path" in effort)) return;
  const published = Object.keys(effort.values);
  let name: string | undefined;
  if (choices.hasTools && toolsWithReasoning === "requires-effort-none") {
    name = published.includes("none") ? "none" : undefined;
    if (!name) {
      result.notes.push(
        "tools require effort none on this connection, which publishes none: effort omitted"
      );
      return;
    }
  } else if (choices.reasoningOff) {
    // Reasoning could not be turned off: the least published effort is the
    // closest honest answer to "off".
    name = clampEffort("none", published);
  } else if (choices.effort) {
    name = clampEffort(choices.effort, published);
    if (name !== choices.effort) {
      result.notes.push(
        `effort ${choices.effort} → ${name ?? "omitted"} (published: ${published.join(", ")})`
      );
    }
  } else if (typeof effort.default === "string") {
    name = effort.default;
  }
  if (!name) return;
  put(effort.path, effort.values[name] as WireValue);
  result.sentEffort = name;
}

const INCLUDE_THOUGHTS_POINTER = "/generationConfig/thinkingConfig/includeThoughts";

/**
 * The catalog's answer that the model cannot be turned off on this connection:
 * `disable` is published as `not_applicable`. A MODEL constraint carried as
 * data (MiniMax M3.1-Flash, #585), where `main` reads the model's name.
 */
function cannotBeTurnedOff(reasoning: KnownWire["reasoning"]): boolean {
  return (
    reasoning.status === "supported" &&
    !Array.isArray(reasoning.disable) &&
    reasoning.disable.status === "not_applicable"
  );
}

/**
 * The catalog effort name a legacy `thinking.budget_tokens` asks for — the only
 * use a budget ladder may still have on a wire; it never picks a wire field.
 */
export function effortNameForBudgetTokens(
  budget: number
): Exclude<(typeof WIRE_EFFORT_ORDER)[number], "minimal"> {
  if (budget <= 0) return "none";
  if (budget < 4000) return "low";
  if (budget < 16000) return "medium";
  if (budget < 32000) return "high";
  return "xhigh";
}

/**
 * An operator's thinking switch on the model's vendor (#641 D4,
 * `CLAUDISH_QWEN_THINKING`, `CLAUDISH_MINIMAX_THINKING`): the decision
 * `operatorThinkingFor` built for this request, spelled on the wire. It stands
 * in for the request's own ask, which `applyReasoning` has already read
 * through `choices` (off, or on with no effort beside the number).
 *
 * What the wire publishes is written by the wire, as for any request. Only what
 * the catalog leaves unpublished for this model is written HERE, and only on
 * the vendor's own host (`vendorOwn`), as a BORROWED field: a 400 that names it
 * is answered by resending without it, like any other borrowed pointer. Qwen's
 * two switches live on two APIs and each ignores the other's (`main`'s
 * `QwenModelDialect`; record `docs/reference/budget-failover.md`
 * §`CLAUDISH_QWEN_THINKING`): DashScope's OpenAI-compatible and Responses APIs
 * take `enable_thinking` + `thinking_budget`, its Anthropic-compatible one the
 * native `thinking` object. On a gateway neither spelling is the gateway's, so
 * nothing is tried and the wire's answer stands — said in a note, never silent.
 *
 * MiniMax's toggle is a published field on both its own APIs, so its `off`
 * normally never gets here (`applyReasoning` wrote it). M3.1-Flash publishes
 * no `disable` at all (`not_applicable`: it cannot think less than `adaptive`,
 * #585) — an answer, not a gap, so nothing is tried there either. What the
 * catalog leaves unpublished for a MiniMax model is the depth knob:
 * `output_config.effort`, the Messages API's own field, which M3.1-Flash
 * reads (`main`'s `MiniMaxModelDialect`); where the catalog publishes a
 * ladder, the level went through it as any level does.
 *
 * `borrow` is undefined where nothing may be borrowed.
 */
function applyOperatorThinking(
  borrow: ((path: string, value: unknown) => void) | undefined,
  wire: KnownWire,
  choices: WireChoices,
  result: WireShapeResult
): void {
  const op = choices.operatorThinking;
  if (!op) return;
  // The label carries "(unrecognized)" when the value was one (#2179's reader).
  const where = `${op.switchName}=${op.label}${op.why ? ` (${op.why})` : ""}`;
  if (op.kind === "none") {
    // An unrecognized value was already said, first, by the caller.
    if (op.unrecognized === null)
      result.notes.push(`${where}: nothing is written for this request`);
    return;
  }
  if (op.kind === "on") {
    // The wire's own on switch is the whole spelling (MiniMax `forced`).
    result.notes.push(
      result.turnedOn
        ? `${where}: reasoning on, by the wire's own switch`
        : `${where}: reasoning on, but this wire publishes no on switch for the model: nothing is written`
    );
    return;
  }
  if (choices.hasTools && wire.toolsWithReasoning === "requires-responses") {
    result.notes.push(
      `${where}: tools with reasoning require Responses on this connection: the switch is not sent`
    );
    return;
  }
  if (op.kind === "off" && result.turnedOff) {
    result.notes.push(`${where}: reasoning off`);
    return;
  }
  if (op.kind === "off" && cannotBeTurnedOff(wire.reasoning)) {
    // `applyReasoning` has already said it and wrote the wire's own answer.
    result.notes.push(
      `${where}: the catalog publishes no off for this model: the wire's answer stands, nothing is tried`
    );
    return;
  }
  // Each vendor spells its own switch: Qwen's two switches live on two APIs,
  // MiniMax's toggle is one published field on its own two APIs.
  if (op.vendor === "minimax") {
    applyMiniMaxOperatorThinking(borrow, wire, op, where, choices, result);
    return;
  }
  // A Qwen switch is an off or a budget (`operatorThinkingFor` produces nothing
  // else; `none` returned above). The guard is a narrowing, not a branch.
  if (op.kind !== "off" && op.kind !== "budget") {
    result.notes.push(
      `${where}: this switch has no spelling on this wire; the wire's answer stands`
    );
    return;
  }
  applyQwenOperatorThinking(borrow, wire, op, where, choices, result);
}

/**
 * MiniMax's switch, spelled on the wire (#641 D4). Its toggle is a PUBLISHED
 * field on both of its own APIs, so the off normally never gets here
 * (`applyReasoning` wrote it); M3.1-Flash publishes no `disable` at all
 * (`not_applicable`: it cannot think less than `adaptive`, #585) — an answer,
 * not a gap, so nothing is tried there either. What the catalog leaves
 * unpublished for a MiniMax model is the depth knob: `output_config.effort`,
 * the Messages API's own field, which M3.1-Flash reads (`main`'s
 * `MiniMaxModelDialect`); where the catalog publishes a ladder, the level went
 * through it as any level does.
 */
function applyMiniMaxOperatorThinking(
  borrow: ((path: string, value: unknown) => void) | undefined,
  wire: KnownWire,
  op: OperatorThinking,
  where: string,
  choices: WireChoices,
  result: WireShapeResult
): void {
  if (op.kind === "effort") {
    // A published ladder is the wire's own: `applyReasoning` wrote the level
    // (or said that it could not) before this point. Nothing is tried beside
    // it — the wire's decision and the operator's are the same field.
    if (wire.reasoning.status === "supported" && "path" in wire.reasoning.effort) {
      result.notes.push(
        result.sentEffort
          ? `${where}: effort ${result.sentEffort}, by the wire's published ladder`
          : `${where}: the wire publishes a depth ladder for this model; the switch is not sent beside it`
      );
      return;
    }
    if (wire.api !== "anthropic-messages") {
      result.notes.push(
        `${where}: output_config.effort is a field of the Messages API: not sent on ${wire.api}`
      );
      return;
    }
    if (!borrow) {
      result.notes.push(
        `${where}: not the vendor's own API, so the depth knob is not tried; the wire's answer stands`
      );
      return;
    }
    // The leaf only: whatever else the request holds under `output_config` stays.
    borrow("/output_config/effort", op.level);
    result.notes.push(
      `${where}: output_config.effort ${op.level} (tried: not published by this connection's catalog wire)`
    );
    return;
  }
  if (!borrow) {
    result.notes.push(
      op.kind === "off"
        ? `${where}: not the vendor's own API, so its switch is not tried; the wire's answer stands`
        : `${where}: not the vendor's own API, so its number is asked as effort ${choices.effort ?? "(the wire's default)"}`
    );
    return;
  }

  const tried = "(tried: not published by this connection's catalog wire)";
  switch (wire.api) {
    case "chat-completions":
    case "responses":
      // `main` does not rewrite the `thinking` object on an OpenAI-shaped
      // routing (its dialect reads the switch on the Anthropic wire only).
      // Here the published toggle was already written by `applyReasoning`
      // when the catalog has one; where it has none, none is invented.
      result.notes.push(
        `${where}: this API does not read the vendor's switch; the wire's answer stands`
      );
      return;
    case "anthropic-messages":
      // Only `off` reaches here: `on` and `effort` returned above.
      borrow("/thinking", { type: "disabled" });
      result.notes.push(`${where}: thinking disabled ${tried}`);
      return;
    default:
      result.notes.push(
        `${where}: this API has no spelling of the switch; the wire's answer stands`
      );
  }
}

/**
 * Qwen's switch, spelled on the wire (#641 D4, `CLAUDISH_QWEN_THINKING`): two
 * switches on two APIs, each ignoring the other's (`main`'s
 * `QwenModelDialect`; record `docs/reference/budget-failover.md`
 * §`CLAUDISH_QWEN_THINKING`): DashScope's OpenAI-compatible and Responses APIs
 * take `enable_thinking` + `thinking_budget`, its Anthropic-compatible one the
 * native `thinking` object. On a gateway neither spelling is the gateway's, so
 * nothing is tried and the wire's answer stands — said in a note, never silent.
 */
function applyQwenOperatorThinking(
  borrow: ((path: string, value: unknown) => void) | undefined,
  wire: KnownWire,
  op: QwenOperatorThinking,
  where: string,
  choices: WireChoices,
  result: WireShapeResult
): void {
  if (!borrow) {
    result.notes.push(
      op.kind === "off"
        ? `${where}: not the vendor's own API, so its switch is not tried; the wire's answer stands`
        : `${where}: not the vendor's own API, so its number is asked as effort ${choices.effort ?? "(the wire's default)"}`
    );
    return;
  }

  const tried = "(tried: not published by this connection's catalog wire)";
  switch (wire.api) {
    case "chat-completions":
    case "responses":
      if (op.kind === "off") {
        borrow("/enable_thinking", false);
        result.notes.push(`${where}: enable_thinking: false ${tried}`);
      } else {
        if (!result.turnedOn) borrow("/enable_thinking", true);
        borrow("/thinking_budget", op.budget);
        result.notes.push(
          `${where}: reasoning on, thinking_budget ${op.budget}${result.turnedOn ? "" : " with enable_thinking: true"} ${tried}`
        );
      }
      return;
    case "anthropic-messages":
      if (op.kind === "off") {
        borrow("/thinking", { type: "disabled" });
        result.notes.push(`${where}: thinking disabled ${tried}`);
      } else if (result.turnedOn) {
        borrow("/thinking/budget_tokens", op.budget);
        result.notes.push(`${where}: reasoning on, thinking budget_tokens ${op.budget} ${tried}`);
      } else {
        borrow("/thinking", { type: "enabled", budget_tokens: op.budget });
        result.notes.push(
          `${where}: reasoning on, thinking budget_tokens ${op.budget} with thinking enabled ${tried}`
        );
      }
      return;
    default:
      result.notes.push(
        `${where}: this API has no spelling of the switch; the wire's answer stands`
      );
  }
}

/**
 * Ask a Gemini model that reasons on this request to stream its thought
 * summaries. Without them the server sends no byte until the reasoning ends,
 * and a think longer than the request deadline is answered as an unreachable
 * host (measured on Antigravity: 270 s of silence on an 86k-token review).
 *
 * Written only beside a reasoning field the wire itself wrote, so the model is
 * one that takes `thinkingConfig`, and not beside `thinkingBudget: 0`, which
 * turns reasoning off. No catalog wire publishes the flag, so it is written as
 * a borrowed field: a 400 that names it is resent without it.
 */
function requestThoughtSummaries(body: Record<string, unknown>, borrow: PointerWriter): void {
  const thinking = readPointer(body, "/generationConfig/thinkingConfig");
  if (thinking === null || typeof thinking !== "object" || Array.isArray(thinking)) return;
  const config = thinking as Record<string, unknown>;
  if (Object.keys(config).length === 0 || config.thinkingBudget === 0) return;
  if ("includeThoughts" in config) return;
  borrow(INCLUDE_THOUGHTS_POINTER, true);
}

// ─── The user's choices, read from Claude Code's request ──────────────────

/**
 * The catalog effort name and on/off intent Claude Code's request carries.
 *
 * `--effort` (pinned) wins. Then `output_config.effort`, the level Claude Code
 * sends. A legacy `thinking.budget_tokens` is translated into a catalog effort
 * name — the only use a budget ladder may still have; it never picks a wire
 * field. `thinking.type: "disabled"` or effort `none` means reasoning off.
 * `speed: "fast"` is Claude Code's `/fast` toggle; it is a request, never an
 * explicit choice, so a `#<speed>` marker still overrides it.
 */
export function wireChoicesFromClaudeRequest(
  claudeRequest: any,
  pinnedEffort?: string
): Pick<WireChoices, "effort" | "reasoningOff" | "hasTools" | "maxTokens" | "speed"> {
  let effort: string | undefined = pinnedEffort;
  if (!effort) {
    const level = claudeRequest?.output_config?.effort;
    if (typeof level === "string" && effortRank(level.toLowerCase()) >= 0)
      effort = level.toLowerCase();
  }
  if (!effort) {
    const budget = claudeRequest?.thinking?.budget_tokens;
    if (typeof budget === "number") effort = effortNameForBudgetTokens(budget);
  }
  const reasoningOff = claudeRequest?.thinking?.type === "disabled" || effort === "none";
  return {
    effort: effort === "none" ? undefined : effort,
    reasoningOff,
    hasTools: Array.isArray(claudeRequest?.tools) && claudeRequest.tools.length > 0,
    maxTokens: typeof claudeRequest?.max_tokens === "number" ? claudeRequest.max_tokens : undefined,
    ...(claudeRequest?.speed === "fast" && { speed: { value: "fast", explicit: false } }),
  };
}

// ─── Output limit ──────────────────────────────────────────────────────────

/** APIs that reject a request with no output limit. */
const LIMIT_REQUIRED_APIS: ReadonlySet<KnownWire["api"]> = new Set(["anthropic-messages"]);

/**
 * The output limit to write: the request's own when it has one, unchanged.
 * Otherwise, only on an API that requires a limit, the catalog's
 * `maxOutputTokens` for this model. With no published ceiling nothing is
 * written: an unknown value is never replaced by a pinned number.
 */
function outputLimitToSend(
  wire: KnownWire,
  choices: WireChoices,
  result: WireShapeResult
): number | undefined {
  if (typeof choices.maxTokens === "number") return choices.maxTokens;
  if (!LIMIT_REQUIRED_APIS.has(wire.api)) return undefined;
  const ceiling = choices.catalogMaxOutputTokens;
  if (typeof ceiling === "number" && ceiling > 0) {
    result.notes.push(`request has no output limit: sent the catalog's maxOutputTokens ${ceiling}`);
    return ceiling;
  }
  result.notes.push(
    "request has no output limit and the catalog publishes no maxOutputTokens: none sent"
  );
  return undefined;
}

// ─── Entry point ───────────────────────────────────────────────────────────

/**
 * Shape `body` from `wire`.
 *
 * `owner` is the wire of the model owner's own direct connection, when the
 * catalog knows it. It fills ONLY a sub-field this connection publishes as
 * `unknown`, ONLY on the same API (a different API's fields mean nothing here),
 * and never mode or speed, which carry entitlement and price. Every pointer so
 * written is returned in `borrowed`, so a 400 naming it is retried without it:
 * try in turn, never a silent guess (Jack's decision B1).
 */
export function shapeRequestFromWire(
  body: Record<string, unknown>,
  wire: KnownWire,
  choices: WireChoices,
  owner?: KnownWire
): WireShapeResult {
  const result: WireShapeResult = { headers: [], notes: [], borrowed: [] };
  stripWireDecisions(body, wire.api);
  const own: PointerWriter = (path, value) => setPointer(body, path, value);
  const borrow: PointerWriter = (path, value) => {
    setPointer(body, path, value);
    if (!result.borrowed.includes(path)) result.borrowed.push(path);
  };
  const sameApiOwner = owner && owner !== wire && owner.api === wire.api ? owner : undefined;

  const maxTokens = outputLimitToSend(wire, choices, result);
  // An operator value nobody recognizes is said first, before what it decided.
  if (choices.operatorThinking?.unrecognized) {
    result.notes.push(
      `${choices.operatorThinking.switchName}='${choices.operatorThinking.unrecognized}' is not a recognized value: using '${choices.operatorThinking.unrecognizedMeans}'`
    );
  }
  if (typeof wire.tokenParam === "string") {
    if (typeof maxTokens === "number") body[wire.tokenParam] = maxTokens;
  } else if (wire.api !== "gemini") {
    // Only an UNKNOWN field is tried from the owner; `not_applicable` is an
    // answer (this connection takes no limit field), not a gap.
    if (
      wire.tokenParam.status === "unknown" &&
      sameApiOwner &&
      typeof sameApiOwner.tokenParam === "string" &&
      typeof maxTokens === "number"
    ) {
      borrow(`/${sameApiOwner.tokenParam}`, maxTokens);
      result.notes.push(
        `tokenParam ${wire.tokenParam.status}: trying the owner's ${sameApiOwner.tokenParam}`
      );
    } else {
      result.notes.push(`tokenParam ${wire.tokenParam.status}: no output limit sent`);
    }
  }

  if (wire.reasoning.status === "unknown" && sameApiOwner?.reasoning.status === "supported") {
    result.notes.push("reasoning unknown: trying the owner's encoding");
    const toolsWithReasoning =
      typeof wire.toolsWithReasoning === "string"
        ? wire.toolsWithReasoning
        : sameApiOwner.toolsWithReasoning;
    applyReasoning(borrow, sameApiOwner.reasoning, toolsWithReasoning, choices, result);
  } else {
    applyReasoning(own, wire.reasoning, wire.toolsWithReasoning, choices, result);
  }
  // After the wire's own decision: it only completes what the catalog left
  // unpublished for an operator switch, and only on the vendor's own host.
  applyOperatorThinking(
    choices.operatorThinking?.vendorOwn ? borrow : undefined,
    wire,
    choices,
    result
  );
  if (wire.api === "gemini") requestThoughtSummaries(body, borrow);

  if (choices.mode) {
    const control = wire.reasoning.status === "supported" ? wire.reasoning.mode : wire.reasoning;
    applyControl(body, control, choices.mode.value, "mode", choices.mode.explicit, result);
  }
  if (choices.speed) {
    applyControl(body, wire.speed, choices.speed.value, "speed", choices.speed.explicit, result);
  }
  return result;
}

/**
 * The resend for a 4xx when the request carried fields this connection's
 * catalog wire does not publish — borrowed from the owner's connection, or a
 * Codex `service_tier` taken from the account's dynamic models catalog for a
 * non-explicit `/fast` (step 5s): without the fields the error names (by the
 * pointer's last segment, e.g. `reasoning_effort`, `max_completion_tokens`),
 * or without all of them when a 400 rejects a parameter without naming which.
 * `null` when nothing was borrowed or the error is not about a parameter.
 * Returns a new payload; the original is not mutated.
 */
export function recoverBorrowedWireFields(
  payload: Record<string, unknown>,
  borrowed: string[],
  errorText: string
): { payload: Record<string, unknown>; note: string } | null {
  if (borrowed.length === 0 || !errorText) return null;
  // A field is named only as a whole identifier: `max_tokens` in "Unknown
  // parameter: 'max_tokens'", never `x` inside "exceeded".
  const names = (token: string) =>
    new RegExp(
      `(^|[^A-Za-z0-9_])${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`
    ).test(errorText);
  // The field's own name decides first: an error that quotes a path names the
  // parents of every borrowed field under it, and only the leaf says which one
  // was refused.
  const byLeaf = borrowed.filter((path) => names(pointerTokens(path).at(-1) ?? ""));
  const named =
    byLeaf.length > 0 ? byLeaf : borrowed.filter((path) => pointerTokens(path).some(names));
  const generic =
    /unknown|unrecognized|unsupported|not supported|not allowed|not permitted|extra (inputs|fields)|invalid (param|field|argument)/i.test(
      errorText
    );
  const drop = named.length > 0 ? named : generic ? borrowed : [];
  if (drop.length === 0) return null;
  const next = structuredClone(payload);
  for (const path of drop) deletePointer(next, path);
  return {
    payload: next,
    note: `dropped ${drop.join(", ")} (not published by this connection's catalog wire)`,
  };
}

/**
 * Merge wire headers into a header map: each value is appended to an existing
 * comma-separated header, never duplicated, never replacing what is there
 * (Anthropic fast mode's beta token sits next to the OAuth beta).
 */
export function mergeWireHeaders(headers: Record<string, string>, extra: WireHeader[]): void {
  for (const header of extra) {
    const key =
      Object.keys(headers).find((name) => name.toLowerCase() === header.name.toLowerCase()) ??
      header.name;
    const existing = headers[key];
    if (!existing) {
      headers[key] = header.value;
      continue;
    }
    const tokens = existing.split(",").map((token) => token.trim());
    if (!tokens.includes(header.value)) headers[key] = `${existing},${header.value}`;
  }
}
