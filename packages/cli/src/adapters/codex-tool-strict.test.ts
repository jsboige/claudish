import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CLIENT_OPENAI_TOOLS } from "../handlers/shared/format/openai-request-to-anthropic.js";
import { CodexAPIFormat } from "./codex-api-format.js";

// #2027 on `replatform/v15` — port of main's #2028 (tool half) and #2038 (its
// carriage through /v1/chat/completions). The eight titles before the last are
// main's, verbatim (they live in main's `codex-turn-note.test.ts`, beside the
// turn-note half): five from #2028, three from #2038. This base carries no
// persistence note (#1751 is main-only), so that half has nothing to move here
// and its tests are not ported. The last title is this base's own: its adapter
// also builds the GENERIC Responses body of a catalog connection (`codexExtras:
// false`), which main's does not.

const strictEnv = "CLAUDISH_CODEX_TOOL_STRICT_FALSE";
const savedEnv = new Map<string, string | undefined>();
beforeEach(() => {
  // A seat's value must never switch the fix off (or on) in a test run.
  savedEnv.set(strictEnv, process.env[strictEnv]);
  delete process.env[strictEnv];
});
afterEach(() => {
  const val = savedEnv.get(strictEnv);
  if (val === undefined) delete process.env[strictEnv];
  else process.env[strictEnv] = val;
});

const model = "gpt-6.1-terra";
const adapter = new CodexAPIFormat(model);

const parameters = {
  type: "object",
  properties: { command: { type: "string" }, run_in_background: { type: "boolean" } },
  required: ["command"],
};
const flat = { type: "function", name: "Bash", description: "Run a command", parameters };
const wrapped = {
  type: "function",
  function: { name: flat.name, description: flat.description, parameters },
};
const explicit = { ...flat, name: "Explicit", strict: true };
const search = { type: "web_search", search_context_size: "low" };
const buildTools = (tools: unknown[]) => adapter.buildPayload({}, [], tools);

describe("#2027 Responses function tools", () => {
  test("strict default: wrapped tools become flat and non-strict", () => {
    expect(buildTools([wrapped]).tools).toEqual([{ ...flat, strict: false }]);
  });

  test("strict default: flat tools without their own strict become non-strict", () => {
    expect(buildTools([flat]).tools).toEqual([{ ...flat, strict: false }]);
    expect(flat).not.toHaveProperty("strict");
  });

  test("strict default: explicit strict and non-function tools are untouched", () => {
    // Include a function-shaped extension on a non-function tool to pin the type guard.
    const custom = { type: "custom", function: { name: "extension" } };
    const { tools } = buildTools([explicit, search, custom]);
    expect(tools[0]).toBe(explicit);
    expect(tools[1]).toBe(search);
    expect(tools[2]).toBe(custom);
  });

  test("strict default: a wrapped tool keeps the strict it carries, inside function first", () => {
    const { tools } = buildTools([
      { ...wrapped, function: { ...wrapped.function, strict: true } },
      { ...wrapped, strict: true },
      { type: "function", strict: true, function: { ...wrapped.function, strict: false } },
      { type: "function", strict: false, function: { ...wrapped.function, strict: true } },
    ]);
    expect(tools).toEqual([true, true, false, true].map((strict) => ({ ...flat, strict })));
  });

  test("strict switch: 0 keeps the legacy wire even when the client wrote a strict", () => {
    process.env[strictEnv] = "0";
    const clientTools = [{ type: "function", function: { ...wrapped.function, strict: true } }];
    expect(
      adapter.buildPayload({ [CLIENT_OPENAI_TOOLS]: clientTools }, [], [wrapped]).tools
    ).toEqual([flat]);
  });

  test("strict default: a tool the OpenAI ingress rebuilt keeps the strict its client wrote", () => {
    // The Anthropic shape has no `strict`, so the rebuilt tool carries none;
    // the ingress converter keeps the client's definitions beside the body.
    const tool = (name: string) => ({
      type: "function",
      function: { name, description: "d", parameters },
    });
    const rebuilt = (name: string, strict: unknown) => ({
      type: "function",
      name,
      description: "d",
      parameters,
      strict,
    });
    const clientTools = [
      tool("a"),
      { ...tool("b"), function: { ...tool("b").function, strict: true } },
      { ...tool("c"), strict: false },
      // By presence, like a tool that carries it: the client's value passes untouched.
      { ...tool("d"), function: { ...tool("d").function, strict: null } },
      { type: "web_search", search_context_size: "low" },
    ];
    const { tools } = adapter.buildPayload(
      { [CLIENT_OPENAI_TOOLS]: clientTools },
      [],
      [tool("a"), tool("b"), tool("c"), tool("d")]
    );
    expect(tools).toEqual([
      rebuilt("a", false),
      rebuilt("b", true),
      rebuilt("c", false),
      rebuilt("d", null),
    ]);
  });

  test("strict default: the rebuilt tool's own strict wins; a lost key is the earlier reading", () => {
    const clientTools = [{ type: "function", function: { ...wrapped.function, strict: true } }];
    const ownFalse = { ...wrapped, function: { ...wrapped.function, strict: false } };
    expect(
      adapter.buildPayload({ [CLIENT_OPENAI_TOOLS]: clientTools }, [], [ownFalse]).tools
    ).toEqual([{ ...flat, strict: false }]);
    expect(adapter.buildPayload({}, [], [wrapped]).tools).toEqual([{ ...flat, strict: false }]);
  });

  test("strict switch: 0 is byte-identical to legacy, empty is on", () => {
    // The legacy wire dropped the strict of a wrapped tool: `0` restores that too.
    const tools = [{ ...wrapped, strict: true }, flat, explicit, search];
    const enabled = JSON.stringify(buildTools(tools));
    process.env[strictEnv] = "0";
    const legacy = { ...buildTools([]), tools: [flat, flat, explicit, search] };
    expect(JSON.stringify(buildTools(tools))).toBe(JSON.stringify(legacy));
    process.env[strictEnv] = "";
    expect(JSON.stringify(buildTools(tools))).toBe(enabled);
  });

  test("strict default on a generic Responses connection: same tools, switch honoured (v15)", () => {
    // `codexExtras: false` builds the generic Responses body of a catalog
    // connection (no `store`, no `include`): the tool wire is the adapter's,
    // so the default and its switch are the same there.
    const generic = new CodexAPIFormat(model, undefined, { codexExtras: false });
    const build = () => JSON.stringify(generic.buildPayload({}, [], [wrapped, explicit, search]));
    const enabled = build();
    expect(JSON.parse(enabled).tools).toEqual([{ ...flat, strict: false }, explicit, search]);
    expect(JSON.parse(enabled)).not.toHaveProperty("store");
    process.env[strictEnv] = "0";
    const legacy = JSON.parse(build());
    expect(legacy.tools).toEqual([flat, explicit, search]);
    process.env[strictEnv] = "";
    expect(build()).toBe(enabled);
  });
});
