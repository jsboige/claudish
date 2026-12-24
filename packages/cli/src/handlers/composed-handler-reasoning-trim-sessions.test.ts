/**
 * #1955 — the old-reasoning trim's SESSION scope, on the outbound wire.
 *
 * #1877's trial paragraph wants 24 h on ONE non student-facing session, but the
 * merged gate is process-wide: set, it trims every listed request of the hub,
 * student lanes included. `CLAUDISH_OLD_REASONING_TRIM_SESSIONS` scopes it.
 *
 * Pinned here, through the real converter:
 *  - scope unset, empty or blank = the body the trim sends TODAY, byte for byte
 *    (a compose file injects "" for an unset name — "empty" must not mean
 *    "nobody", or the trial would silently trim nothing);
 *  - with a scope: the listed session is trimmed, any other session is not, and
 *    a request without a session id is never trimmed either way;
 *  - the scope list is re-read per request, without a restart.
 *
 * Same harness as composed-handler-reasoning-trim.test.ts (Hono + stubbed fetch
 * recording the outbound JSON); that file owns the cut itself.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
// Port note (#641 lot C): this line's handler carries no window option (main
// passes `derivedContextLimit`); the window is registered in the declared-
// context registry the handler reads — same harness as
// composed-handler-reasoning-trim.test.ts.
import {
  clearRuntimeRegistry,
  registerDeclaredContextLimit,
} from "../providers/runtime-providers.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import { estimateClampTokens } from "./shared/context-overflow.js";
import {
  REASONING_TRIM_ENV,
  REASONING_TRIM_SESSIONS_ENV,
  resetOldReasoningTrimForTests,
} from "./shared/old-reasoning-trim.js";

const GLM = "glm-5.3-flash";
const WINDOW = 40_000;
const ABOVE = 30_000; // 0.75 × window, past the 0.7 gate
const THINKING_CHARS = 120;
const THINKING = (i: number) => `thinking ${i} `.padEnd(THINKING_CHARS, "t");

const savedGate = process.env[REASONING_TRIM_ENV];
const savedScope = process.env[REASONING_TRIM_SESSIONS_ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[REASONING_TRIM_ENV];
  else process.env[REASONING_TRIM_ENV] = savedGate;
  if (savedScope === undefined) delete process.env[REASONING_TRIM_SESSIONS_ENV];
  else process.env[REASONING_TRIM_SESSIONS_ENV] = savedScope;
  resetOldReasoningTrimForTests();
  clearRuntimeRegistry(); // the declared window the handler reads (port note, #641 lot C)
});

function makeTransport(): ProviderTransport {
  return {
    name: "glm",
    displayName: "Test GLM",
    streamFormat: "openai-sse",
    overrideStreamFormat: () => "openai-sse" as any,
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

/** A request with `turns` completed human turns, sized so the clamp estimate passes the share. */
function request(sessionId: string | null): any {
  const messages: any[] = [];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: "user", content: i === 0 ? "question 0" : `question ${i}` });
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: THINKING(i), signature: `sig-${i}` },
        { type: "text", text: `answer ${i}` },
      ],
    });
  }
  messages.push({ role: "user", content: "the current question" });
  const probe: any = { model: GLM, max_tokens: 1024, stream: true, messages };
  const base = estimateClampTokens(probe);
  (messages[0].content as string) = `question 0 ${"x".repeat(Math.max(0, 4 * (ABOVE - base)))}`;
  const payload: any = { ...probe };
  if (sessionId !== null) {
    payload.metadata = {
      user_id: JSON.stringify({ device_id: "d", session_id: sessionId }),
    };
  }
  return payload;
}

async function run(payload: any): Promise<any> {
  let wireBody: any;
  registerDeclaredContextLimit("glm", WINDOW);
  const handler = new ComposedHandler(makeTransport(), GLM, GLM, 8474);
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

const reasonings = (wireBody: any): string[] =>
  (wireBody?.messages ?? [])
    .filter((m: any) => m.role === "assistant")
    .map((m: any) => m.reasoning_content);
const intact = () => Array.from({ length: 12 }, (_, i) => THINKING(i));

describe("#1955 — the scope names the sessions the trim applies to", () => {
  test("S1: unset, empty or blank scope = the body sent today, byte for byte", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    delete process.env[REASONING_TRIM_SESSIONS_ENV];
    const unset = await run(request("s-1"));
    expect(reasonings(unset)[0]).toBe(""); // the trim works, as it does without the scope
    process.env[REASONING_TRIM_SESSIONS_ENV] = "";
    const empty = await run(request("s-1"));
    process.env[REASONING_TRIM_SESSIONS_ENV] = "   ";
    const blank = await run(request("s-1"));
    expect(JSON.stringify(empty)).toBe(JSON.stringify(unset));
    expect(JSON.stringify(blank)).toBe(JSON.stringify(unset));
  });

  test("S2: a listed session is trimmed, another session of the same request is not", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    process.env[REASONING_TRIM_SESSIONS_ENV] = "trial-a";
    const inScope = await run(request("trial-a"));
    const other = await run(request("student-b"));
    expect(inScope).toBeDefined();
    expect(reasonings(inScope)[0]).toBe("");
    expect(reasonings(inScope)[3]).toBe(""); // keep 8 → the first four are cut
    expect(reasonings(inScope)[4]).toBe(THINKING(4));
    expect(reasonings(other)).toEqual(intact());
  });

  test("S3: with a scope set, a request without a session id is untouched", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    process.env[REASONING_TRIM_SESSIONS_ENV] = "trial-a";
    const wireBody = await run(request(null));
    expect(wireBody).toBeDefined();
    expect(reasonings(wireBody)).toEqual(intact());
  });

  test("S4: the list is comma-separated, trimmed, and read per request", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    process.env[REASONING_TRIM_SESSIONS_ENV] = " one , two ,three ";
    expect(reasonings(await run(request("two")))[0]).toBe("");
    expect(reasonings(await run(request("four")))).toEqual(intact());
    // A flip without a restart: the trial can be widened or ended by env alone.
    process.env[REASONING_TRIM_SESSIONS_ENV] = "four";
    expect(reasonings(await run(request("four")))[0]).toBe("");
    expect(reasonings(await run(request("two")))).toEqual(intact());
  });

  test("S5: the scope selects who is trimmed — a listed session gets the cut the unscoped gate gives", async () => {
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    delete process.env[REASONING_TRIM_SESSIONS_ENV];
    const unscoped = await run(request("trial-a"));
    process.env[REASONING_TRIM_SESSIONS_ENV] = "other,trial-a,third";
    const scoped = await run(request("trial-a"));
    expect(scoped).toBeDefined();
    expect(JSON.stringify(scoped)).toBe(JSON.stringify(unscoped));
  });
});
