import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import { StepBusyError } from "./shared/concurrency-limiter.js";
import { markCascadeStepAttempt, readStepSkip } from "./shared/step-skip.js";

/**
 * #641 / #431 AC3 on `replatform/v14` — a cascade step that cannot get a
 * concurrency socket within its bound must SKIP FORWARD, not queue and not fail
 * the step.
 *
 * The chain this pins, end to end, is the one main carries: the cascade loop
 * marks the request's Context with the budget (`markCascadeStepAttempt`), the
 * transport's limiter rejects with `StepBusyError` once it expires, and
 * ComposedHandler answers a labeled 529 carrying `x-claudish-step-skip: busy` —
 * the wire the loop reads to advance past a non-last step with no failure mark.
 *
 * Two-sided on purpose. The marked case proves the skip is produced; the
 * UNMARKED case proves the nominal path is untouched (no budget passed, no skip
 * header even on a busy-looking 529) — AC4 of the coordinator's decision.
 */

function makeTransport(record: Array<Record<string, unknown> | undefined>): ProviderTransport {
  return {
    name: "capped-gateway",
    displayName: "Capped Gateway",
    streamFormat: "openai-sse",
    getEndpoint: () => "https://gw.example.com/v1/chat/completions",
    getHeaders: async () => ({}),
    // The real transports gate the FIRST admission on `opts.busyWaitMs` and
    // reject with StepBusyError when their limiter has no socket inside it.
    // This double keeps the observable contract — what opts the handler passes
    // — without a timer, so the pin is about the wiring, not about sleeps.
    enqueueRequest: async (_fn: () => Promise<Response>, opts?: Record<string, unknown>) => {
      record.push(opts);
      if (opts?.busyWaitMs !== undefined) {
        throw new StepBusyError("Capped Gateway", Number(opts.busyWaitMs));
      }
      return new Response(JSON.stringify({ type: "error" }), { status: 529 });
    },
  } as unknown as ProviderTransport;
}

function makeContext(): Context {
  return {
    // The recovery ladder is not what this file tests (same opt-out the
    // connection-error suite uses): a 529 must be answered here, not retried.
    req: {
      header: (name?: string) =>
        name === undefined ? {} : name === "x-claudish-no-recovery" ? "1" : undefined,
    },
    header: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number) =>
      new Response(JSON.stringify(body), { status: status ?? 200 }),
  } as unknown as Context;
}

const PAYLOAD = {
  model: "capped-model",
  max_tokens: 16,
  messages: [{ role: "user", content: "hi" }],
};

function makeHandler(transport: ProviderTransport): ComposedHandler {
  return new ComposedHandler(transport, "capped-model", "capped-model", 8080, {});
}

describe("#641 — a marked cascade step's saturated transport answers the #431 busy skip", () => {
  test("marked step: the handler passes the budget and returns 529 + x-claudish-step-skip: busy", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const handler = makeHandler(makeTransport(seen));
    const c = makeContext();
    markCascadeStepAttempt(c, 1_500);

    const response = await handler.handle(c, PAYLOAD);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.busyWaitMs).toBe(1_500);

    expect(response.status).toBe(529);
    expect(response.headers.get("Retry-After")).toBe("2");
    const skip = readStepSkip(response);
    expect(skip?.reason).toBe("busy");
    expect(skip?.detail).toContain("wait=1500ms");
    expect(skip?.detail).toContain("label=Capped Gateway");
  });

  test("unmarked context: no budget is passed and no skip header is produced (AC4)", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const handler = makeHandler(makeTransport(seen));
    const c = makeContext();

    const response = await handler.handle(c, PAYLOAD);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.busyWaitMs).toBeUndefined();
    // The double answers a plain 529 when it is not bounded; the point is that
    // the handler adds no skip wire, so the loop cannot advance the cascade on
    // a nominal that was merely busy.
    expect(response.status).toBe(529);
    expect(readStepSkip(response)).toBeNull();
  });
});
