/**
 * #1259 C — route pin: a request the `CLAUDISH_NO_ANTHROPIC` backstop reroutes
 * to the sonnet mapping is ANNOUNCED, on the ingress's own channel.
 *
 * The coordinator decision of 02/12 sets the acceptance conditions: block 0 on
 * `/v1/messages`, the failover notice header on `/v1/chat/completions`, and a
 * wording `isQuotaExhaustion` never matches (unit-pinned in
 * handlers/shared/native-substitute-notice.test.ts). Measured defect
 * (po-2028, 28/11): 25 `nb-minimax` requests answered by `glm-5.3`, with a log
 * line and nothing else.
 *
 * This file drives the REAL routes in-process (same harness contract as
 * proxy-server-openai-notice.test.ts): the client→proxy leg stays on the real
 * network, only the proxy→endpoint leg is intercepted. The reroute goes through
 * `getHandlerForRequest` → the backstop → `handleWithCascade` → the route, so a
 * pin built on `applyNativeSubstitutionNotice` alone would pass whatever the
 * routes wired.
 *
 * Matrix:
 *   R1/R2  /v1/messages, streaming and JSON — the notice is block 0, literal
 *   R3/R4  /v1/chat/completions, streaming and JSON — NOTICE_HEADER, literal,
 *          and the content EXACTLY the model's own (#229)
 *   R5     the inert path stays inert: flag unset, and flag EMPTY (the ai-01
 *          exemption — the truthiness test) — no reroute, no notice
 *   R6     a walled reroute, then a cascade step serves — announced as the
 *          cascade's step, never as a reroute that did not serve. (The #299-B
 *          OVERLOAD walk cannot be the second server here: it is excluded by
 *          the NATIVE bucket prefix, and a bare id — the only shape that
 *          reaches the backstop — always buckets native. Measured while
 *          writing these pins; the walk path needs no reroute pin.)
 *   R7     an ok attempt the loop CONTINUES past: a tagged non-last rung
 *          answers a `context` step-skip (HTTP 200, #431), the successor
 *          serves — no reroute notice on that answer (coordinator review
 *          09/12: R6 cannot see a record that is never cleared, because its
 *          failed attempt was a 402)
 *   R8     the history strip (#747): the notice of turn N never reaches the
 *          upstream on turn N+1
 *   R9     the keyless guard still refuses a reroute (#412): the tag changed
 *          the object the backstop returns, the guard must read it the same
 *   R10/R11  `x-claudish-notice: header` (#1875) on `/v1/messages`: the reroute
 *          notice rides NOTICE_HEADER, streaming and JSON, and the content is
 *          exactly the model's own — pins the policy argument at the
 *          `applyNativeSubstitutionNotice` call site (proxy-server.ts), which
 *          the failover-notice route pin does not reach
 *
 * Mutation proof — EXECUTED: 18 mutants over the four source files, each run
 * against this file and the unit file. The pins that went red, per mutant:
 *  - tag removed at the reroute site ⇒ R1 R2 R3 R4 R8
 *  - record write removed ⇒ R1 R2 R3 R4 R8
 *  - "record written only when tagged AND ok, no clear" ⇒ R7 (first bench:
 *    SURVIVED, misclassified EQUIVALENT — "no control path continues after a
 *    successful attempt" is false: the #431 context skip is such a path)
 *  - "an untagged attempt leaves the record alone" (the clear alone) ⇒ R7
 *  - /v1/messages wiring removed ⇒ R1 R2 R8; OpenAI wiring removed ⇒ R3 R4
 *  - `constructor` bound again ⇒ the unit constructor.name pin AND R1 (the
 *    capture's `handler=` field would read "bound ComposedHandler"); methods
 *    not bound to the inner object ⇒ the unit private-field pin
 *  - a quota word in the wording ⇒ the classifier pin + 14 literal pins
 *  - served and requested swapped ⇒ the two wording pins + 13 literal pins
 *  - header overwrite instead of merge ⇒ the unit merge pin; error answers
 *    announced ⇒ the unit #65 pin; client-gone answers announced ⇒ the unit
 *    #1209 pin; header channel ignored ⇒ 3 unit pins + R3 R4; content channel
 *    ignored ⇒ 7 unit pins + R1 R2 R8; history strip removed ⇒ 3 unit pins + R8
 *  - SURVIVED, one, classified EQUIVALENT on the record: "record written
 *    regardless of ok, clear kept". The walk only follows the nominal, and a
 *    bare native nominal buckets native (#299-B), so no walk step follows a
 *    reroute; a failed LAST attempt is `!ok`, which `applyNativeSubstitutionNotice`
 *    returns untouched.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isFailoverActive, resetFailoverForTests } from "./fork/failover.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { NOTICE_HEADER, noticeFromHeaderValue } from "./handlers/shared/failover-stream-notice.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20271;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-keyless-exempt-route.test.ts: a
// provisioned machine must behave like a bare CI runner.
const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_NATIVE_FOREIGN_TOKEN_GUARD",
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_NOTICE_STRIP",
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_RELAY_UPSTREAM",
  // R7 depends on the #431 skip being ON and on no admission refusal.
  "CLAUDISH_FAILOVER_STEP_SKIP",
  "CLAUDISH_CONTEXT_ADMISSION",
  "CLAUDISH_EXACT_COUNT",
];
const savedEnv: Record<string, string | undefined> = {};

const PROXY_KEY = "fake-cluster-key-1259-test";
/** The client's own OAuth token — an Anthropic-shaped credential (#296). */
const OAUTH_BEARER = "Bearer sk-ant-oat01-1259-test";

/** The measured shape: a bare id with no provider and no role. */
const ASKED = "nb-minimax";
/** A bare native id that carries a role the map does not name. */
const ASKED_HAIKU = "claude-haiku-5-5";
/** The sonnet mapping — where the backstop reroutes. */
const BUDGET_TARGET = "bud-ep@fake-bud";
/** A cascade step, behind the second endpoint. */
const STEP_TARGET = "step-ep@fake-step";

/** The whole notice, typed by hand. */
const NOTICE =
  "[claudish] This request was served by bud-ep@fake-bud instead of nb-minimax: this seat does not reach Anthropic models, so it answers requests for that id with its sonnet nominal (bud-ep@fake-bud). This is a routing fact of this seat, not a budget failover: it says nothing about the requested model elsewhere.";
/** The one opening no other banner of this proxy uses. */
const NOTICE_HEAD = "[claudish] This request was served by ";

const BUDGET_TEXT = "Hello from the substitute.";
const STEP_TEXT = "Hello from the cascade step.";

type Answer = "ok" | "overload" | "wall" | "overflow";
let budgetAnswer: Answer = "ok";
let stepAnswer: Answer = "ok";
/** R7 scripts the reroute endpoint call by call: its answers differ per
 * attempt of ONE request. Shifted on each call; empty = `budgetAnswer`. */
let budgetScript: Answer[] = [];
const nextBudgetAnswer = (): Answer =>
  budgetScript.length > 0 ? (budgetScript.shift() as Answer) : budgetAnswer;

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
/** Every line the proxy prints, both channels — the `[Request]` line carries
 * the capture's `handler=` field, which the traffic instruments read. */
let output: string[] = [];
const realStdoutWrite = process.stdout.write.bind(process.stdout);
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);
/** Upstream call counters. `anthropic` = the native lane, the one the seat
 * forbids; `bud` = the reroute's substitute; `step` = a cascade step. */
let calls: { anthropic: number; bud: number; step: number } = { anthropic: 0, bud: 0, step: 0 };
/** The raw upstream request bodies, in call order (R8 reads the first). */
let sent: string[] = [];

const sseOf = (text: string): string => {
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  return `${chunk({ role: "assistant", content: "" })}${chunk({ content: text })}${chunk({}, "stop")}data: [DONE]\n\n`;
};

function stream(text: string): Response {
  // The proxy always drives the upstream in streaming mode, so the fake only
  // needs the SSE shape.
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** An Anthropic-shape text answer — what the native lane passes through. The
 * fake honours the request's own `stream` flag: the native lane forwards the
 * body as it is, while every composed adapter streams. */
function anthropicNative(init: any): Response {
  let wantsStream = false;
  try {
    // An absent `stream` means non-streaming on the Anthropic wire (the OpenAI
    // ingress with stream:false converts to a body that carries no `stream`).
    wantsStream = JSON.parse(String(init?.body ?? "{}")).stream === true;
  } catch {
    /* not JSON — answer non-streaming */
  }
  const body = {
    id: "msg_native",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "Hello from the native lane." }],
    model: ASKED,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 5 },
  };
  if (!wantsStream) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  const frame = (type: string, payload: unknown) =>
    `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  return stream(
    frame("message_start", {
      type: "message_start",
      message: { ...body, content: [], usage: { input_tokens: 1, output_tokens: 0 } },
    }) +
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }) +
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hello from the native lane." },
      }) +
      frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
      frame("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }) +
      frame("message_stop", { type: "message_stop" })
  );
}

function answer(kind: Answer, text: string): Response {
  if (kind === "ok") return stream(sseOf(text));
  // The vLLM refusal, verbatim family (same text as the #431 route pin): the
  // upstream's own word that the prompt does not fit. On a non-last cascade
  // step it becomes the #431 `context` skip — which rides an HTTP 200.
  if (kind === "overflow")
    return new Response(
      JSON.stringify({
        object: "error",
        message:
          "This model's maximum context length is 262144 tokens. However, you requested 294816 tokens (294816 in the prompt and 0 in the completion), which exceeds the maximum context length.",
        type: "BadRequestError",
        param: null,
        code: 400,
      }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  // MiniMax's real 02/10 shape (the #299-B walk's driver).
  if (kind === "overload")
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "overloaded_error",
          code: "2064",
          message: "The server cluster is currently under high load",
        },
      }),
      { status: 529, headers: { "content-type": "application/json" } }
    );
  // 402 arms on status alone.
  return new Response(JSON.stringify({ detail: "Check your subscription" }), {
    status: 402,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  calls = { anthropic: 0, bud: 0, step: 0 };
  sent = [];
  budgetAnswer = "ok";
  stepAnswer = "ok";
  budgetScript = [];
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "bud-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/bud/v1`,
          format: "openai",
          apiKey: "test-key",
        },
        "step-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/step/v1`,
          format: "openai",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    // biome-ignore lint/performance/noDelete: the sandbox must start from an UNSET variable — an empty CLAUDISH_NO_ANTHROPIC is a different value (the ai-01 exemption)
    delete process.env[k];
  }
  // Intercept only the proxy→endpoint leg; the client→proxy leg (the leg under
  // test) keeps the real fetch.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith("https://api.anthropic.com/")) {
      calls.anthropic++;
      return anthropicNative(init);
    }
    if (url.startsWith(UPSTREAM_BASE)) {
      if (url.includes("/bud/")) {
        calls.bud++;
        sent.push(typeof init?.body === "string" ? init.body : "");
        return answer(nextBudgetAnswer(), BUDGET_TEXT);
      }
      calls.step++;
      return answer(stepAnswer, STEP_TEXT);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  output = [];
  (process.stdout as any).write = ((chunk: any, ...rest: any[]) => {
    output.push(typeof chunk === "string" ? chunk : String(chunk));
    return realStdoutWrite(chunk, ...rest);
  }) as any;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    output.push(typeof chunk === "string" ? chunk : String(chunk));
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = (...args: unknown[]) => {
    output.push(args.map((a) => String(a)).join(" "));
    realConsoleLog(...args);
  };
});

afterEach(async () => {
  (process.stdout as any).write = realStdoutWrite;
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  // R7 teaches the reroute endpoint an overflow cap (the #431 learned cap is
  // process state): no later test in this file may inherit it.
  resetOverflowCapsForTests();
  for (const k of SANDBOX_ENV_KEYS) {
    // biome-ignore lint/performance/noDelete: a variable that was UNSET returns to UNSET — "" is a different value for CLAUDISH_NO_ANTHROPIC
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

/** Only `sonnet` is mapped: every other bare id stays native and meets the
 * backstop — which reroutes to exactly this mapping. */
const MODEL_MAP = { sonnet: BUDGET_TARGET } as Record<string, string>;

async function spin(): Promise<void> {
  process.env.CLAUDISH_PROXY_KEY = PROXY_KEY;
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, MODEL_MAP, {
    quiet: true,
  });
  PROXY_PORT = activeProxy!.port;
}

/** `flag === undefined` leaves CLAUDISH_NO_ANTHROPIC unset. */
async function spinWithFlag(flag: string | undefined): Promise<void> {
  // biome-ignore lint/performance/noDelete: UNSET is the state under test — "" is the ai-01 exemption case
  if (flag === undefined) delete process.env.CLAUDISH_NO_ANTHROPIC;
  else process.env.CLAUDISH_NO_ANTHROPIC = flag;
  await spin();
}

const keyed = { "x-proxy-key": PROXY_KEY, authorization: OAUTH_BEARER };

async function postMessages(
  model: string,
  wantsStream: boolean,
  extraBody: Record<string, unknown> = {},
  auth: Record<string, string> = keyed,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      // #921: keep every request on a socket that cannot outlive the server
      // generation that served it.
      connection: "close",
      ...auth,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      max_tokens: 32,
      stream: wantsStream,
      metadata: { user_id: JSON.stringify({ session_id: "sess-1259" }) },
      messages: [{ role: "user", content: "say hi" }],
      ...extraBody,
    }),
  });
}

async function postChat(model: string, wantsStream: boolean): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", connection: "close", ...keyed },
    body: JSON.stringify({
      model,
      stream: wantsStream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

const dataEvents = (sse: string): any[] => {
  const out: any[] = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      out.push(JSON.parse(line.slice(6)));
    } catch {
      /* not JSON */
    }
  }
  return out;
};

/** The text of a streamed content block, its deltas joined. */
function blockText(events: any[], index: number): string {
  return events
    .filter(
      (e) => e.type === "content_block_delta" && e.index === index && e.delta?.type === "text_delta"
    )
    .map((e) => e.delta.text)
    .join("");
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

/** The `[Request]` line of the asked model — where `logRequest` writes the
 * handler's class name, the capture's `handler=` field. */
const requestLineOf = (model: string): string | undefined =>
  output
    .join("")
    .split("\n")
    .find((l) => l.includes("[Request]") && l.includes(`model=${model} `));

// ---- R1/R2: the native ingress ---------------------------------------------------

describe("#1259 C — /v1/messages: the reroute is block 0", () => {
  test("R1 streaming: block 0 is the notice, the model's text is block 1, the native lane is never called", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, true);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });

    const sse = await res.text();
    const events = dataEvents(sse);
    expect(events[0].type).toBe("message_start");
    // The proxy emits a `ping` between message_start and the first block, so
    // the pin anchors on the first content event, not on an absolute position.
    const first = events.find((e) => e.type === "content_block_start");
    expect(first).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    expect(blockText(events, 0)).toBe(NOTICE);
    expect(blockText(events, 1)).toBe(BUDGET_TEXT);
    expect(events.at(-1)).toEqual({ type: "message_stop" });
    // Once, and on this ingress it rides the content — never the header.
    expect(occurrences(sse, NOTICE_HEAD)).toBe(1);
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
    // A response rebuilt for the notice keeps the header that names the concrete.
    expect(res.headers.get("x-claudish-served-model")).toBeTruthy();
    // The tag is transparent to the capture: `handler=` names the INNER
    // handler's class, as it did before the tag existed (a bound constructor
    // would print "handler=bound ComposedHandler", a wrapper "handler=Object").
    expect(requestLineOf(ASKED)).toContain("handler=ComposedHandler");
  }, 30_000);

  test("R2 JSON: content[0] is the notice, content[1] the model's own", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, false);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
    const raw: any = await res.json();
    expect(raw.type).toBe("message");
    expect(raw.content).toEqual([
      { type: "text", text: NOTICE },
      { type: "text", text: BUDGET_TEXT },
    ]);
    expect(raw.stop_reason).toBe("end_turn");
    expect(res.headers.get("x-claudish-served-model")).toBeTruthy();
  }, 30_000);
});

// ---- R3/R4: the OpenAI ingress ----------------------------------------------------

describe("#1259 C — /v1/chat/completions: the reroute rides NOTICE_HEADER", () => {
  test("R3 streaming: the header carries the notice, the content stays the model's own", async () => {
    await spinWithFlag("1");
    const res = await postChat(ASKED, true);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);

    const text = await res.text();
    expect(text).not.toContain("[claudish]");
    expect(text).toContain(BUDGET_TEXT);
    expect(text).toContain("[DONE]");
  }, 30_000);

  test("R4 JSON: the same header, the same clean content", async () => {
    await spinWithFlag("1");
    const res = await postChat(ASKED, false);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);

    const body: any = await res.json();
    expect(body.choices[0].message.content).toBe(BUDGET_TEXT);
    expect(JSON.stringify(body)).not.toContain("[claudish]");
  }, 30_000);
});

// ---- R5: the inert path -----------------------------------------------------------

describe("#1259 C — the inert path stays inert", () => {
  // `unset` is the CI/bare shape; "" is ai-01's exemption (compose materializes
  // the variable empty). Both are falsy: no reroute, so nothing to announce.
  for (const [label, flag] of [
    ["unset", undefined],
    ["EMPTY", ""],
  ] as const) {
    test(`R5 flag ${label}: no reroute, the native lane answers, no notice on either ingress`, async () => {
      await spinWithFlag(flag);

      const native = await postMessages(ASKED, true);
      expect(native.status).toBe(200);
      expect(await native.text()).toContain("Hello from the native lane.");
      expect(native.headers.get(NOTICE_HEADER)).toBeNull();

      const chat = await postChat(ASKED, false);
      expect(chat.status, `chat body: ${(await chat.clone().text()).slice(0, 300)}`).toBe(200);
      expect(chat.headers.get(NOTICE_HEADER)).toBeNull();
      expect(await chat.text()).not.toContain("This request was served by");

      expect(calls).toEqual({ anthropic: 2, bud: 0, step: 0 });
    }, 30_000);
  }
});

// ---- R6: a reroute that did NOT serve is never announced -------------------------

describe("#1259 C — a reroute whose attempt failed is not announced", () => {
  test("R6 wall: the step that serves after the walled reroute is announced as a cascade step, and only as that", async () => {
    await spinWithFlag("1");
    // A quota wall arms the role's cascade: the answer comes from the step, and
    // the step is no reroute.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: STEP_TARGET,
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    budgetAnswer = "wall";
    const res = await postMessages(ASKED_HAIKU, true);
    const sse = await res.text();

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 1 });
    expect(isFailoverActive("haiku")).toBe(true);

    const events = dataEvents(sse);
    // The cascade's own banner names the step that served…
    expect(blockText(events, 0)).toContain("[claudish] You are serving this session as");
    expect(blockText(events, 0)).toContain("step-ep@fake-step");
    expect(blockText(events, 1)).toBe(STEP_TEXT);
    // …and the reroute, whose attempt was the 402, is nowhere in the answer.
    expect(sse).not.toContain(NOTICE_HEAD);
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
  }, 30_000);
});

// ---- R7: an ok attempt the loop CONTINUES past ------------------------------------

describe("#1259 C — a tagged step that answers a context SKIP did not serve", () => {
  test("R7 the successor's answer carries no reroute notice, only its own step announcement", async () => {
    await spinWithFlag("1");
    // The haiku cascade's FIRST rung is a native id. On this seat it never
    // reaches the native lane: a cascade step resolves through
    // `getHandlerForRequest(concrete, 0, …)`, which meets the backstop and
    // reroutes it to the sonnet mapping — a TAGGED handler.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: `claude-sonnet-5-5>${STEP_TARGET}`,
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    // Attempt 1 (the nominal, rerouted): the wall that arms the cascade.
    // Attempt 2 (haiku[0], rerouted and tagged): the vLLM overflow. On a
    // non-last step that is the #431 `context` skip, and it rides an HTTP 200
    // the loop continues past — an ok attempt whose response is NOT the answer.
    budgetScript = ["wall", "overflow"];
    // Same request shape as the #431 route pin (its K1).
    const big = "x".repeat(400_000);
    const res = await postMessages(ASKED_HAIKU, true, {
      messages: [{ role: "user", content: `read: ${big}` }],
    });
    const sse = await res.text();

    expect(res.status).toBe(200);
    // The path under test, by its calls: nominal walled, the rung answered
    // the overflow, the successor served — one call each.
    expect(calls).toEqual({ anthropic: 0, bud: 2, step: 1 });
    expect(isFailoverActive("haiku")).toBe(true);
    expect(output.join("")).toContain("[Failover] SKIP haiku[0] reason=context");

    const events = dataEvents(sse);
    // The step that served is announced as the cascade's step…
    expect(blockText(events, 0)).toContain("[claudish] You are serving this session as");
    expect(blockText(events, 0)).toContain("step-ep@fake-step");
    expect(blockText(events, 1)).toBe(STEP_TEXT);
    // …and the rung that answered the SKIP is nowhere in the answer. A record
    // written on that ok attempt and never cleared would label THIS answer
    // "served by bud-ep@fake-bud instead of claude-sonnet-5-5": a false fact,
    // on the channel whose doctrine is facts only. R6 cannot see it — there
    // the skipped attempt was a 402, never ok.
    expect(sse).not.toContain(NOTICE_HEAD);
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
  }, 30_000);
});

// ---- R8: the history strip --------------------------------------------------------

describe("#1259 C — the notice of turn N never reaches the upstream on turn N+1", () => {
  test("R8 the banner-only block is dropped from the request body, the model's own text is sent", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, false, {
      messages: [
        { role: "user", content: "say hi" },
        // What the client kept from the previous answer (R2's shape).
        {
          role: "assistant",
          content: [
            { type: "text", text: NOTICE },
            { type: "text", text: BUDGET_TEXT },
          ],
        },
        { role: "user", content: "and now?" },
      ],
    });

    expect(res.status).toBe(200);
    expect(calls.bud).toBe(1);
    const upstream = sent[0];
    expect(upstream).not.toContain("This request was served by");
    expect(upstream).not.toContain("instead of nb-minimax");
    expect(upstream).toContain(BUDGET_TEXT);
    expect(upstream).toContain("and now?");
    // And THIS answer is labelled in its turn: an unlabelled rerouted answer is
    // the defect.
    expect(((await res.json()) as any).content[0]).toEqual({ type: "text", text: NOTICE });
  }, 30_000);
});

// ---- R9: the keyless guard --------------------------------------------------------

describe("#1259 C — the keyless guard reads the tagged handler as before (#412)", () => {
  test("R9 a keyless request that would be rerouted is refused before any upstream call, with no notice", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, true, {}, { authorization: OAUTH_BEARER }); // no cluster key

    expect(res.status).toBe(401);
    expect(calls).toEqual({ anthropic: 0, bud: 0, step: 0 });
    const raw: any = await res.json();
    expect(raw.type).toBe("error");
    expect(raw.error.message).toContain("proxy key required");
    expect(raw.error.message).toContain(ASKED);
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
  }, 30_000);
});

// ---- #1875: the opt-in header channel on the reroute ------------------------------

describe("#1875 — x-claudish-notice: header moves the reroute notice to NOTICE_HEADER", () => {
  const headerChannel = { "x-claudish-notice": "header" };

  test("R10 streaming: the header carries the notice, block 0 is the model's own text", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, true, {}, keyed, headerChannel);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);

    const sse = await res.text();
    const events = dataEvents(sse);
    expect(blockText(events, 0)).toBe(BUDGET_TEXT);
    expect(events.some((e) => e.type === "content_block_start" && e.index === 1)).toBe(false);
    expect(sse).not.toContain(NOTICE_HEAD);
    expect(events.at(-1)).toEqual({ type: "message_stop" });
  }, 30_000);

  test("R11 JSON: content is exactly the model's own, the notice rides NOTICE_HEADER", async () => {
    await spinWithFlag("1");
    const res = await postMessages(ASKED, false, {}, keyed, headerChannel);

    expect(res.status).toBe(200);
    expect(calls).toEqual({ anthropic: 0, bud: 1, step: 0 });
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);

    const raw: any = await res.json();
    expect(raw.type).toBe("message");
    expect(raw.content).toEqual([{ type: "text", text: BUDGET_TEXT }]);
    expect(JSON.stringify(raw)).not.toContain("[claudish]");
  }, 30_000);
});
