/**
 * #1877 — the old-reasoning trim on the OUTBOUND wire: what the transport
 * actually sent, through the real Claude → OpenAI conversion.
 *
 *  - unset (or empty) = byte-identical to the body sent without the module
 *    (the knob's "off" is not a code path, it is the absence of one);
 *  - armed, listed model, past the share: the reasoning of every assistant
 *    message but the last `<keep>` leaves the body as `reasoning_content: ""`
 *    — the field stays present (AC5) — and the rest of the message is intact;
 *  - the current tool loop is never cut (AC3), through the real converter:
 *    the human boundary is read on the INCOMING request — the last `user`
 *    message carrying no `tool_result` block — because on the converted
 *    wire a system reminder beside a tool result is itself a `user` message;
 *  - unlisted model, never-listed model, Anthropic wire: untouched (AC4);
 *  - one `[ReasoningTrim]` line per step (AC7).
 *
 * Harness: Hono + a stubbed fetch that records the outbound JSON — the shape
 * of composed-handler-thinking-off.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Hono } from "hono";
import {
  ALL_MODELS_CACHE_PATH,
  type DiskCacheV3,
  readAllModelsCache,
  writeAllModelsCache,
} from "../providers/all-models-cache.js";
import {
  clearRuntimeRegistry,
  getDeclaredContextLimit,
  getDerivedContextLimit,
  registerDeclaredContextLimit,
  registerDerivedContextLimit,
} from "../providers/runtime-providers.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import {
  estimateClampTokens,
  getStatedContextLimit,
  rememberOverflowCap,
  resetOverflowCapsForTests,
} from "./shared/context-overflow.js";
import {
  REASONING_TRIM_ENV,
  REASONING_TRIM_MODELS_ENV,
  resetOldReasoningTrimForTests,
} from "./shared/old-reasoning-trim.js";

const GLM = "glm-5.3-flash";
const WINDOW = 40_000;
const ABOVE = 30_000; // 0.75 × window, past the 0.7 gate
const BELOW = 20_000; // 0.5 × window

const savedGate = process.env[REASONING_TRIM_ENV];
const savedList = process.env[REASONING_TRIM_MODELS_ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[REASONING_TRIM_ENV];
  else process.env[REASONING_TRIM_ENV] = savedGate;
  if (savedList === undefined) delete process.env[REASONING_TRIM_MODELS_ENV];
  else process.env[REASONING_TRIM_MODELS_ENV] = savedList;
  resetOldReasoningTrimForTests();
  clearRuntimeRegistry(); // the declared window the handler reads (port note, #641 lot C)
  resetOverflowCapsForTests(); // the stated window the handler reads first
});

function makeTransport(wire: "openai-sse" | "anthropic-sse", provider = "glm"): ProviderTransport {
  return {
    name: provider,
    displayName: "Test GLM",
    streamFormat: wire,
    overrideStreamFormat: () => wire as any,
    getEndpoint: () => "http://upstream.test/v1/chat/completions",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

function openaiUpstream(): Response {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: GLM,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body = `${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const THINKING_CHARS = 120;

/** The assistant half of turn `i`: an answer that thought. */
const answer = (i: number): any => ({
  role: "assistant",
  content: [
    {
      type: "thinking",
      thinking: `thinking ${i} `.padEnd(THINKING_CHARS, "t"),
      signature: `sig-${i}`,
    },
    { type: "text", text: `answer ${i}` },
  ],
});

/** One completed turn: a question, then its answer. */
function turn(i: number, question: string): any[] {
  return [{ role: "user", content: question }, answer(i)];
}

function claudeRequest(opts: {
  turns: number;
  fillerChars: number;
  loop?: number;
  sessionId?: string | null;
  model?: string;
  /** #1914: the text before the filler — the first user message of THAT conversation. */
  opening?: string;
}): any {
  const messages: any[] = [];
  for (let i = 0; i < opts.turns; i++) {
    messages.push(
      ...turn(
        i,
        i === 0
          ? `${opts.opening ?? "question 0"} ${"x".repeat(opts.fillerChars)}`
          : `question ${i}`
      )
    );
  }
  messages.push({ role: "user", content: "the current question" });
  for (let i = 0; i < (opts.loop ?? 0); i++) {
    messages.push({
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: `loop thought ${i} `.padEnd(THINKING_CHARS, "l"),
          signature: `lsig-${i}`,
        },
        { type: "text", text: `loop answer ${i}` },
        { type: "tool_use", id: `tu_${i}`, name: "Bash", input: { command: "true" } },
      ],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: `tool result ${i}` }],
    });
  }
  const payload: any = {
    model: opts.model ?? GLM,
    max_tokens: 1024,
    stream: true,
    messages,
  };
  if (opts.sessionId !== null) {
    payload.metadata = {
      user_id: JSON.stringify({ device_id: "d", session_id: opts.sessionId ?? "s-1" }),
    };
  }
  return payload;
}

/** A request whose clamp estimate lands on `targetEst` tokens. */
function calibrated(
  turns: number,
  targetEst: number,
  extra: { loop?: number; sessionId?: string | null; model?: string; opening?: string } = {}
): any {
  const probe = claudeRequest({ turns, fillerChars: 0, ...extra });
  const base = estimateClampTokens(probe);
  const payload = claudeRequest({
    turns,
    fillerChars: Math.max(0, 4 * (targetEst - base)),
    ...extra,
  });
  return payload;
}

async function run(
  payload: any,
  wire: "openai-sse" | "anthropic-sse" = "openai-sse",
  windows: { declared?: number | null; provider?: string; catalogWindow?: number } = {}
) {
  let wireBody: any;
  const options: Record<string, unknown> = {};
  if (windows.catalogWindow !== undefined) {
    // The catalog fallback, hermetically: a fixture cache, not this seat's
    // ~/.claudish — W1's expectation must not depend on a seat's file. The
    // dialect reads the catalog on its DEFAULT path on BOTH lines (main's
    // `lookupModel(this.modelId)` takes no cache path either, so a
    // `catalogCachePath` handler option would not reach it); the bun preload's
    // sandboxed home is where that path lives for this suite — the same writer
    // advisor.behaviour.test.ts uses.
    const cache: DiskCacheV3 = {
      version: 3,
      catalogGenerationId: "reasoning-trim-test",
      lastUpdated: new Date().toISOString(),
      entries: [
        { modelId: payload.model ?? GLM, aliases: [], contextWindow: windows.catalogWindow },
      ],
      models: [],
      plans: [],
    };
    mkdirSync(dirname(ALL_MODELS_CACHE_PATH), { recursive: true });
    writeAllModelsCache(cache, ALL_MODELS_CACHE_PATH);
  }
  // The window comes from the declared-context registry the handler reads on
  // this line (main passes it as a handler option; this line's handler has
  // none — port note in `applyReasoningTrim`). `declared: null` registers
  // nothing, for the pins on the fallback chain (W1-W3).
  const provider = windows.provider ?? "glm";
  if (windows.declared !== null) registerDeclaredContextLimit(provider, WINDOW);
  const handler = new ComposedHandler(
    makeTransport(wire, provider),
    payload.model ?? GLM,
    payload.model ?? GLM,
    8473,
    options
  );
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (...args: any[]) => {
    const [a, b] = args;
    let raw: unknown;
    if (typeof Request !== "undefined" && a instanceof Request) raw = await a.clone().text();
    else raw = b?.body ?? a?.body;
    try {
      wireBody = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      wireBody = raw;
    }
    return openaiUpstream();
  };
  try {
    await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    return wireBody;
  } finally {
    (globalThis as any).fetch = original;
  }
}

const assistantMessages = (wireBody: any): any[] =>
  (wireBody?.messages ?? []).filter((m: any) => m.role === "assistant");

const reasonings = (wireBody: any): string[] =>
  assistantMessages(wireBody).map((m) => m.reasoning_content);

const THINKING = (i: number) => `thinking ${i} `.padEnd(THINKING_CHARS, "t");

describe("#1877 — unset or empty is the body sent today, byte for byte", () => {
  test("H1: the knob unset and the knob empty produce the SAME outbound body, reasoning intact", async () => {
    delete process.env[REASONING_TRIM_ENV];
    const unset = await run(calibrated(12, ABOVE));
    process.env[REASONING_TRIM_ENV] = "";
    const empty = await run(calibrated(12, ABOVE));
    expect(unset).toBeDefined();
    expect(JSON.stringify(empty)).toBe(JSON.stringify(unset));
    // The converter emitted reasoning_content on every assistant message, untouched.
    const r = reasonings(unset);
    expect(r.length).toBe(12);
    expect(r[0]).toBe(THINKING(0));
    expect(r[11]).toBe(THINKING(11));
  });
});

describe("#1877 — armed: the cut reaches the wire, the field stays present and empty (AC5)", () => {
  test("H2: past the share, every assistant but the last <keep> ships reasoning_content '' ", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const wireBody = await run(calibrated(12, ABOVE));
    expect(wireBody).toBeDefined();
    const assistants = assistantMessages(wireBody);
    expect(assistants.length).toBe(12);
    // keep 8 → cut point 4.
    for (let i = 0; i < 4; i++) {
      expect("reasoning_content" in assistants[i]).toBe(true);
      expect(assistants[i].reasoning_content).toBe("");
      // The rest of the message is intact: the reasoning is left out, nothing else.
      expect(assistants[i].content).toBe(`answer ${i}`);
    }
    for (let i = 4; i < 12; i++) expect(assistants[i].reasoning_content).toBe(THINKING(i));
    // Only the reasoning moved: the wire body without the reasoning fields is
    // the same as the body built from the untouched request.
    delete process.env[REASONING_TRIM_ENV];
    const baseline = await run(calibrated(12, ABOVE));
    const strip = (b: any) =>
      JSON.parse(JSON.stringify(b, (k, v) => (k === "reasoning_content" ? undefined : v)));
    expect(strip(wireBody)).toEqual(strip(baseline));
  });

  test("H3: under the share nothing is cut", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const wireBody = await run(calibrated(12, BELOW));
    expect(wireBody).toBeDefined();
    expect(reasonings(wireBody)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
  });

  test("H4 (AC3): the current tool loop keeps its reasoning — tool results are not human turns", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    // A loop LONGER than <keep>: without the AC3 guard, the last keep-window
    // boundary would reach into the loop (its oldest turns fall below the cut
    // point: 22 assistants, keep 8 → point 14, loop = ordinals 12..21).
    const wireBody = await run(calibrated(12, ABOVE, { loop: 10 }));
    expect(wireBody).toBeDefined();
    const assistants = assistantMessages(wireBody);
    expect(assistants.length).toBe(22);
    // The 12 pre-loop messages follow the cut.
    for (let i = 0; i < 12; i++) expect(assistants[i].reasoning_content).toBe("");
    // The 10 loop assistants keep theirs, wherever the cut point is.
    for (let i = 0; i < 10; i++) {
      expect(assistants[12 + i].reasoning_content).toBe(
        `loop thought ${i} `.padEnd(THINKING_CHARS, "l")
      );
    }
    // The converter did turn the tool_result user messages into `tool` messages.
    expect((wireBody.messages as any[]).filter((m: any) => m.role === "tool").length).toBe(10);
  });

  test("H5: a request without a session id is never trimmed", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const wireBody = await run(calibrated(12, ABOVE, { sessionId: null }));
    expect(wireBody).toBeDefined();
    expect(reasonings(wireBody)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
  });
});

describe("#1877 — the perimeter (AC4): unlisted, never-listed, other wires", () => {
  test("H6: a model outside the list is untouched", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const wireBody = await run(calibrated(12, ABOVE, { model: "swift-1.5-27b" }));
    expect(wireBody).toBeDefined();
    expect(reasonings(wireBody)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
  });

  test("H7: a never-listed model stays untouched even when the operator lists it", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    process.env[REASONING_TRIM_MODELS_ENV] = "*";
    // DeepSeek: its echo is required (#1208) — the dialect also sets the round-trip.
    const deepseek = await run(calibrated(12, ABOVE, { model: "deepseek-chat" }));
    expect(deepseek).toBeDefined();
    expect(reasonings(deepseek)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
    // The native model family is never named by the list.
    const claude = await run(calibrated(12, ABOVE, { model: "claude-sonnet-5-5" }));
    expect(claude).toBeDefined();
    expect(reasonings(claude)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
  });

  test("H8: the Anthropic wire is never trimmed — the history thinking strip owns that lane", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const wireBody = await run(calibrated(12, ABOVE), "anthropic-sse");
    expect(wireBody).toBeDefined();
    // The GLM dialect's converter wrote reasoning_content; the wire guard left it alone.
    const r = reasonings(wireBody);
    if (r.length > 0) expect(r[0]).toBe(THINKING(0));
  });
});

/** A loop turn as Claude Code sends it: thinking + tool_use, then the tool result. */
const loopA = (i: number) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: `loop ${i} `.padEnd(THINKING_CHARS, "r"), signature: `sig-${i}` },
    { type: "tool_use", id: `t_${i}`, name: "Bash", input: {} },
  ],
});
const loopT = (i: number, beside?: string) => ({
  role: "user",
  content: [
    { type: "tool_result", tool_use_id: `t_${i}`, content: "ok" },
    ...(beside ? [{ type: "text", text: beside }] : []),
  ],
});

/** A request carrying `messages` under `sessionId`, as Claude Code sends one. */
function payloadOf(messages: any[], sessionId: string): any {
  return {
    model: GLM,
    max_tokens: 1024,
    stream: true,
    messages,
    metadata: { user_id: JSON.stringify({ device_id: "d", session_id: sessionId }) },
  };
}

/** A request carrying `messages`, its clamp estimate pushed to `targetEst`. */
function sized(
  messages: any[],
  targetEst: number,
  sessionId: string,
  /** #1914: an opening already padded — sent as is, so every request is the same conversation. */
  opening?: any
): any {
  if (opening) return payloadOf([opening, ...messages.slice(1)], sessionId);
  const payload = (msgs: any[]) => payloadOf(msgs, sessionId);
  const base = estimateClampTokens(payload(messages));
  const filler = "x".repeat(Math.max(0, 4 * (targetEst - base)));
  const first = messages[0];
  const filled = [
    { ...first, content: `${typeof first.content === "string" ? first.content : ""} ${filler}` },
    ...messages.slice(1),
  ];
  return payload(filled);
}

describe("#1877 — the human boundary is read on the incoming request, not on the converted body", () => {
  test("P1: ten growing requests, a human message at the 6th — the prefix changes once", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const c: any[] = [{ role: "user", content: "go" }];
    for (let i = 0; i < 6; i++) c.push(loopA(i), loopT(i));
    c.push({ role: "user", content: "again" });
    for (let i = 6; i < 30; i++) c.push(loopA(i), loopT(i));
    const rows: string[][] = [];
    // The opening is padded once, then sent as is (#1914): ten requests of
    // ONE conversation, as a client sends them — not ten conversations.
    const opening = sized(c, ABOVE, "s-p1").messages[0];
    for (let k = 0; k < 10; k++) {
      if (k === 5) c.push({ role: "user", content: "next question" });
      const wire = await run(sized(c, ABOVE, "s-p1", opening));
      expect(wire).toBeDefined();
      rows.push(reasonings(wire));
      c.push(loopA(100 + k), loopT(100 + k));
    }
    // 30 assistants, keep 8 → the keep window would reach ordinal 22, but the
    // last human turn sits before ordinal 6: only those 6 are cut.
    expect(rows[0].filter((x) => x === "").length).toBe(6);
    expect(rows[0].slice(6).every((x) => typeof x === "string" && x.length > 0)).toBe(true);
    // The human message at the 6th request opens a new boundary the dwell
    // holds: in ten requests the prefix changes once, at the first one.
    for (let k = 1; k < rows.length; k++) {
      const shared = Math.min(rows[k - 1].length, rows[k].length);
      expect(rows[k].slice(0, shared), `request ${k} rewrote the prefix`).toEqual(
        rows[k - 1].slice(0, shared)
      );
    }
  });

  test("P2: a system reminder beside a tool_result — zero turn of the current loop is emptied", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const c: any[] = [{ role: "user", content: "go" }];
    for (let i = 0; i < 20; i++) {
      c.push(loopA(i), loopT(i, i === 18 ? "<system-reminder>todo</system-reminder>" : undefined));
    }
    const wire = await run(sized(c, ABOVE, "s-p2"));
    expect(wire).toBeDefined();
    // The fixture hits the case: the converted body's last `user` message is
    // the reminder that rode beside the 19th tool result.
    const roles = (wire.messages as any[]).slice(-5).map((m: any) => m.role);
    expect(roles).toEqual(["assistant", "tool", "user", "assistant", "tool"]);
    // The whole conversation is the current loop: every turn keeps its reasoning.
    const r = reasonings(wire);
    expect(r.length).toBe(20);
    expect(r.filter((x) => x === "").length).toBe(0);
  });
});

describe("#1877 — one [ReasoningTrim] line per step (AC7)", () => {
  test("H9: the crossing request emits one line; the next request of the same session emits none", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: any[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const base = calibrated(12, ABOVE, { sessionId: "s-line" });
      const first = await run(base);
      expect(first).toBeDefined();
      expect(reasonings(first)[0]).toBe("");
      // The next request of the SAME conversation, one turn further: the turn
      // is appended and the opening left as it was (#1914 — two `calibrated`
      // payloads are padded differently, i.e. they are two conversations).
      const current = base.messages[base.messages.length - 1];
      const second = await run({
        ...base,
        messages: [...base.messages.slice(0, -1), ...turn(12, "question 12"), current],
      });
      expect(second).toBeDefined();
      expect(reasonings(second)[0]).toBe("");
    } finally {
      console.log = originalLog;
    }
    const trim = lines.filter((l) => l.includes("[ReasoningTrim]"));
    expect(trim.length).toBe(1);
    expect(trim[0]).toContain("session=s-line");
    expect(trim[0]).toMatch(/estTokensBefore=\d+/);
    expect(trim[0]).toContain(`removedChars=${4 * THINKING_CHARS}`);
    expect(trim[0]).toContain("model=glm@glm-5.3-flash");
    // No request content leaks into the operational line.
    expect(trim[0]).not.toContain("thinking 0");
  });
});

/**
 * The PORTED window seam (#641 lot C). Main's handler carries the window in
 * its options (`derivedContextLimit` → `contextLimit` → the catalog); this
 * line's has none, so the port reads what this line already measures: the
 * STATED window (#674, `getStatedContextLimit`), then the DECLARED one (the
 * registry the #565 census reads), then the catalog (`getModelContextWindow`).
 * Three pins on the port's own behaviour, not on main's:
 *  - W1: with no declared window the CATALOG is the fallback, read and not
 *    assumed: the same fixture cache answers 1 000 000 (a 30 000-token
 *    request is under the share and keeps its reasoning) and 40 000 (it cuts);
 *  - W2: a state the registry publishes (`getDerivedContextLimit`) is NOT read
 *    — with it alone the trim stays inert, and names the model once per process;
 *  - W3: the stated window (#674) outranks the declared one;
 *  - W4: an unknown window never cuts, on a provider and id nothing knows.
 */
describe("#1877 × #641 lot C — the window this line's handler reads", () => {
  test("W1: no declared window for the provider — the catalog's number is the fallback", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    // The registry is the one source run() otherwise supplies: `declared: null`
    // withholds it, so the cut can only come from the catalog
    // (`getModelContextWindow`), or not at all. A known id against a declared
    // one is what W3 below outranks. The catalog is a FIXTURE: this pin must
    // not depend on a seat's ~/.claudish cache.
    const wireBody = await run(calibrated(12, ABOVE), "openai-sse", {
      declared: null,
      catalogWindow: 1_000_000, // glm-5.3-flash's catalog number, measured 22/12
    });
    expect(wireBody).toBeDefined();
    expect(getDeclaredContextLimit("glm")).toBeUndefined();
    // 30 000 tokens under 0.7 × 1 000 000: nothing is cut.
    expect(reasonings(wireBody)[0]).toBe(THINKING(0));
    // And the SAME fixture with a small window DOES cut: the number the
    // catalog carries is what the fallback read, not a constant.
    const small = await run(calibrated(12, ABOVE, { sessionId: "s-w1-small" }), "openai-sse", {
      declared: null,
      catalogWindow: WINDOW,
    });
    expect(reasonings(small)[0]).toBe("");
  });

  test("W2: the derived window alone does NOT arm the trim on this line", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    // A provider whose ONLY measured window is the derived one: no declared
    // entry, no stated cap, a synthetic id the catalog does not know. On main
    // this is `derivedContextLimit`; on this line the trim stays inert.
    registerDerivedContextLimit("glm-derived-only", 262144);
    expect(getDerivedContextLimit("glm-derived-only")).toBe(262144);
    const transport = makeTransport("openai-sse", "glm-derived-only");
    // W1 has just written a fixture cache on this same path; "unknown" must
    // hold against THAT file, not against an absent one.
    expect(readAllModelsCache(ALL_MODELS_CACHE_PATH)?.entries[0]?.modelId).toBe(GLM);
    const handler = new ComposedHandler(
      transport,
      "glm-derived-only-model",
      "glm-derived-only-model",
      8473
    );
    const app = new Hono();
    const payload = calibrated(12, ABOVE);
    app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
    let wireBody: any;
    const original = (globalThis as any).fetch;
    (globalThis as any).fetch = async (_a: any, b: any) => {
      wireBody = JSON.parse(String(b?.body));
      return openaiUpstream();
    };
    const lines: string[] = [];
    const originalStderr = process.stderr.write;
    process.stderr.write = ((chunk: any, ...rest: any[]) => {
      lines.push(String(chunk));
      return originalStderr.call(process.stderr, chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      await app.request("/v1/messages", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      });
      expect(wireBody).toBeDefined();
      expect(reasonings(wireBody)[0]).toBe(THINKING(0));
      const unknown = lines.filter(
        (l) => l.includes("[ReasoningTrim]") && l.includes("window unknown")
      );
      expect(unknown.length).toBe(1);
      expect(unknown[0]).toContain("model=glm-derived-only@glm-derived-only-model");
    } finally {
      process.stderr.write = originalStderr;
      (globalThis as any).fetch = original;
    }
    // The "unknown window" line is once per PROCESS, not once per request: the
    // same synthetic provider with no window anywhere answers a second request
    // in silence (mutation T22: announce on every request).
    const secondLines: string[] = [];
    process.stderr.write = ((chunk: any, ...rest: any[]) => {
      secondLines.push(String(chunk));
      return originalStderr.call(process.stderr, chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      const second = new ComposedHandler(
        makeTransport("openai-sse", "glm-derived-only"),
        "glm-derived-only-model",
        "glm-derived-only-model",
        8473
      );
      const secondApp = new Hono();
      secondApp.post("/v1/messages", async (c: any) => second.handle(c, payload));
      const original2 = (globalThis as any).fetch;
      (globalThis as any).fetch = async () => openaiUpstream();
      try {
        await secondApp.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
        });
      } finally {
        (globalThis as any).fetch = original2;
      }
    } finally {
      process.stderr.write = originalStderr;
    }
    expect(
      secondLines.filter((l) => l.includes("[ReasoningTrim]") && l.includes("window unknown"))
    ).toHaveLength(0);
  });

  test("W4: an unknown window NEVER cuts — a second unknown provider, past every share", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    // W2's pin holds against a known id and the fixture cache; this one uses a
    // DIFFERENT unknown provider and model, so it is hermetic whatever cache
    // exists. The trim's own `!(window > 0)` return is the last line of defence
    // if the handler's early return were dropped (mutation T13).
    const provider = "glm-w4-unknown";
    registerDerivedContextLimit(provider, 262144); // a derived window alone arms nothing
    const handler = new ComposedHandler(
      makeTransport("openai-sse", provider),
      "glm-w4-unknown-model",
      "glm-w4-unknown-model",
      8473
    );
    const app = new Hono();
    const payload = calibrated(12, ABOVE, { sessionId: "s-w4" });
    app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
    let wireBody: any;
    const original = (globalThis as any).fetch;
    (globalThis as any).fetch = async (_a: any, b: any) => {
      wireBody = JSON.parse(String(b?.body));
      return openaiUpstream();
    };
    try {
      await app.request("/v1/messages", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      });
      expect(wireBody).toBeDefined();
      expect(reasonings(wireBody)).toEqual(Array.from({ length: 12 }, (_, i) => THINKING(i)));
    } finally {
      (globalThis as any).fetch = original;
    }
  });

  test("W3: the stated window (#674) outranks the declared one", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    // Stated window = BELOW the request's estimate ⇒ the cut fires even though
    // the declared window (40 000) is above the share.
    expect(getStatedContextLimit("Test GLM", GLM)).toBeUndefined();
    rememberOverflowCap("Test GLM", GLM, BELOW, "test", BELOW);
    expect(getStatedContextLimit("Test GLM", GLM)).toBe(BELOW);
    const wireBody = await run(calibrated(12, BELOW + 1000));
    expect(wireBody).toBeDefined();
    // Under the stated window the estimate is past the share; under the
    // declared one it would not be. The cut is the proof of precedence.
    expect(reasonings(wireBody)[0]).toBe("");
  });
});

/** Turns `from` to `to − 1` after an opening message, closed by the current question. */
function conversation(opening: string, from: number, to: number): any[] {
  return [
    { role: "user", content: opening },
    ...Array.from({ length: to - from }, (_, k) => turn(from + k, `question ${from + k}`)).flat(),
    { role: "user", content: "the current question" },
  ];
}

/**
 * #1914 — the filler rides ONE chosen user message, never the opening: the
 * first user message is what the state key reads, so a fixture must be able
 * to pad a conversation without changing its identity.
 */
function fillAt(messages: any[], targetEst: number, at: number, sessionId: string): any[] {
  if (typeof messages[at]?.content !== "string") {
    throw new Error(`fillAt: message ${at} has no string content`);
  }
  const base = estimateClampTokens(payloadOf(messages, sessionId));
  const filler = "x".repeat(Math.max(0, 4 * (targetEst - base)));
  return messages.map((m, i) => (i === at ? { ...m, content: `${m.content} ${filler}` } : m));
}

const cutCount = (wireBody: any): number => reasonings(wireBody).filter((x) => x === "").length;

/** The outbound body of one run, and the `[ReasoningTrim]` lines it printed. */
async function runCountingLines(payload: any): Promise<{ wire: any; lines: string[] }> {
  const printed: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => {
    printed.push(args.map(String).join(" "));
  };
  try {
    const wire = await run(payload);
    return { wire, lines: printed.filter((l) => l.includes("[ReasoningTrim]")) };
  } finally {
    console.log = original;
  }
}

describe("#1914 — two conversations under one session id never read or write each other's cut point", () => {
  test("W1 (AC2): parent past its cut → sub-agent, same id, more messages → the parent again, its prefix byte-identical", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const id = "s-1914";
    // The parent, 12 turns, past the share: 12 assistants, keep 8 → cut point 4.
    const parent = fillAt(conversation("the parent's opening", 0, 12), ABOVE, 3, id);
    const before = await run(payloadOf(parent, id));
    expect(cutCount(before)).toBe(4);

    // #317: the sub-agent sends the parent's session id. Its own brief opens
    // it, it has more than twice the turns, and it is past the share too:
    // its OWN first cut (30 assistants, keep 8 → 22).
    const subAgent = fillAt(conversation("the sub-agent's brief", 0, 30), ABOVE, 3, id);
    const own = await run(payloadOf(subAgent, id));
    expect(cutCount(own)).toBe(22);
    expect(
      reasonings(own)
        .slice(22)
        .every((x) => typeof x === "string" && x.length > 0)
    ).toBe(true);

    // The parent again, as a client sends its next request: append-only — the
    // question it asked is answered (turn 12), a new one is asked. Every
    // message it sent before is still there, byte for byte, in the same place
    // (`JSON.parse` keeps the key order, so a re-serialised message IS the
    // text that was sent).
    const after = await run(payloadOf([...parent, answer(12), parent[parent.length - 1]], id));
    before.messages.forEach((m: any, i: number) => {
      expect(JSON.stringify(after.messages[i]), `outbound message ${i}`).toBe(JSON.stringify(m));
    });
    // The outbound array opens with exactly the bytes of the one sent before
    // (the needle's closing `]` dropped: the array goes on after it).
    expect(
      JSON.stringify(after.messages).startsWith(JSON.stringify(before.messages).slice(0, -1))
    ).toBe(true);
    expect(after.messages.length).toBe(before.messages.length + 2);
    expect({ ...after, messages: undefined }).toEqual({ ...before, messages: undefined });
    expect(cutCount(after)).toBe(4);
  });

  test("W2 (AC3): the client compacts, then grows past the share again — the second cut is computed from the new conversation", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const id = "s-1914-compaction";
    const opening = "an opening the compaction keeps";
    const firstCut = fillAt(conversation(opening, 0, 12), ABOVE, 3, id);
    const before = await runCountingLines(payloadOf(firstCut, id));
    expect(cutCount(before.wire)).toBe(4);
    expect(before.lines).toHaveLength(1);

    // Compacted: the same opening, the two last turns, far fewer tokens.
    const compacted = await run(payloadOf(conversation(opening, 10, 12), id));
    expect(reasonings(compacted)).toEqual([THINKING(10), THINKING(11)]);

    // It grows back past the share with FEWER messages than it had at its
    // first cut: the count is all that says this is a new conversation.
    // 11 assistants, keep 8: the new conversation's point is 3 — neither the
    // old conversation's 4, nor "nothing until it is as long again" — and it
    // is a FIRST cut: one line for it.
    const regrownMessages = fillAt(conversation(opening, 10, 21), ABOVE, 23, id);
    expect(regrownMessages.length).toBeLessThan(firstCut.length);
    const regrown = await runCountingLines(payloadOf(regrownMessages, id));
    expect(reasonings(regrown.wire)).toEqual([
      "",
      "",
      "",
      ...Array.from({ length: 8 }, (_, k) => THINKING(13 + k)),
    ]);
    expect(regrown.lines).toHaveLength(1);
    expect(regrown.lines[0]).toContain("cut=3/11");
  });

  test("W2b (AC3): a compaction that lands still past the share drops the cut too — the new conversation's cut is a first one", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    const id = "s-1914-compaction-past-the-share";
    const opening = "an opening that survives";
    // 12 turns past the share: one cut (4/12), one line.
    const firstCut = fillAt(conversation(opening, 0, 12), ABOVE, 3, id);
    const before = await runCountingLines(payloadOf(firstCut, id));
    expect(cutCount(before.wire)).toBe(4);
    expect(before.lines).toHaveLength(1);

    // Compacted to 11 turns and STILL past the share: fewer messages than the
    // request that earned the cut — the count is all that says the
    // conversation was rewritten. 11 assistants, keep 8 → its own point, 3,
    // and a FIRST cut: one line for this conversation.
    const compactedMessages = fillAt(conversation(opening, 10, 21), ABOVE, 3, id);
    expect(compactedMessages.length).toBeLessThan(firstCut.length);
    const compacted = await runCountingLines(payloadOf(compactedMessages, id));
    expect(reasonings(compacted.wire)).toEqual([
      "",
      "",
      "",
      ...Array.from({ length: 8 }, (_, k) => THINKING(13 + k)),
    ]);
    expect(compacted.lines).toHaveLength(1);
    expect(compacted.lines[0]).toContain("cut=3/11");

    // It grows: the point holds — the dwell is this conversation's own.
    const grown = await runCountingLines(
      payloadOf(fillAt(conversation(opening, 10, 23), ABOVE, 3, id), id)
    );
    expect(cutCount(grown.wire)).toBe(3);
    expect(grown.lines).toHaveLength(0);
  });
});
