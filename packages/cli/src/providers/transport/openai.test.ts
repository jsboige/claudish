import { describe, expect, test } from "bun:test";
import { StepBusyError } from "../../handlers/shared/concurrency-limiter.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { OpenAIProviderTransport } from "./openai.js";

const mockProvider: RemoteProvider = {
  name: "opencode-zen",
  baseUrl: "https://opencode.ai/zen",
  apiPath: "/v1/chat/completions",
  apiKeyEnvVar: "OPENCODE_API_KEY",
  prefixes: ["zen@"],
};

describe("OpenAIProviderTransport.getHeaders()", () => {
  test('authScheme "none" omits auth keys while preserving provider headers', async () => {
    const provider: RemoteProvider = {
      name: "keyless-openai",
      baseUrl: "https://gateway.example.com/v1",
      apiPath: "/chat/completions",
      apiKeyEnvVar: "CUSTOM_KEYLESS_OPENAI_KEY",
      prefixes: ["keyless-openai@"],
      authScheme: "none",
      headers: { "X-Team": "platform" },
    };

    // A non-empty sentinel makes the scheme, rather than an accidentally empty
    // key, responsible for suppressing both standard auth headers.
    const transport = new OpenAIProviderTransport(provider, "test-model", "must-not-leak");
    const headers = await transport.getHeaders();

    expect(headers["X-Team"]).toBe("platform");
    expect("Authorization" in headers).toBe(false);
    expect("x-api-key" in headers).toBe(false);
  });

  test('authScheme "x-api-key" still emits the declared key', async () => {
    const provider: RemoteProvider = {
      name: "x-api-key-openai",
      baseUrl: "https://gateway.example.com/v1",
      apiPath: "/chat/completions",
      apiKeyEnvVar: "CUSTOM_X_API_KEY_OPENAI_KEY",
      prefixes: ["x-api-key-openai@"],
      authScheme: "x-api-key",
    };

    const headers = await new OpenAIProviderTransport(
      provider,
      "test-model",
      "declared-x-api-key"
    ).getHeaders();

    expect(headers["x-api-key"]).toBe("declared-x-api-key");
    expect("Authorization" in headers).toBe(false);
  });
});

describe("OpenAIProviderTransport 429 retry (#66)", () => {
  test("retries on 429 with exponential backoff", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount <= 2) {
        return Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(3); // 2 retries + 1 success
  }, 15000); // 2s + 4s backoff

  test("respects Retry-After header", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.resolve(
          new Response('{"error":"rate limited"}', {
            status: 429,
            headers: { "Retry-After": "1" },
          })
        );
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    const elapsed = Date.now() - startTime;
    expect(response.status).toBe(200);
    expect(callCount).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(900); // ~1s Retry-After
  }, 10000);

  test("returns 429 response after max retries exhausted", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(3); // 1 initial + 2 retries (bounded budget)
  }, 10000);

  test("does not retry non-429 errors", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"bad request"}', { status: 400 }));
    });

    expect(response.status).toBe(400);
    expect(callCount).toBe(1); // No retry
  });

  test("skips retry on terminal 429 (billing/balance)", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    // GLM-style insufficient-balance error
    const body = JSON.stringify({
      error: {
        code: "1113",
        message: "Insufficient balance or no resource package. Please recharge.",
      },
    });
    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(body, { status: 429 }));
    });

    const elapsed = Date.now() - startTime;
    expect(response.status).toBe(429);
    expect(callCount).toBe(1); // No retry
    expect(elapsed).toBeLessThan(500); // No backoff sleep
  });

  // #679/#684 (port-map row 7b): the plan's REQUEST-concurrency slot frees on
  // its own, so no wait inside this ladder can outlast it. The code is the
  // contract — the wording has two measured spellings.
  test("does not retry a 1302 plan-concurrency refusal — the cascade's skip is the only action", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const body = JSON.stringify({
      error: {
        code: "1302",
        message: "Request concurrency limit exceeded",
        type: "rate_limit_error",
      },
    });
    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(body, { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(1); // No retry
  });
});

describe("isTerminal429", () => {
  test("detects insufficient balance variants", async () => {
    const { isTerminal429 } = await import("./openai.js");
    expect(isTerminal429('{"error":"Insufficient balance"}')).toBe(true);
    expect(isTerminal429('{"error":"insufficient_balance"}')).toBe(true);
    expect(isTerminal429('{"error":"insufficient_quota"}')).toBe(true);
    expect(isTerminal429('{"error":"You exceeded your current quota"}')).toBe(true);
    expect(isTerminal429('{"code":"1113"}')).toBe(true);
    expect(isTerminal429('{"code":1113}')).toBe(true);
  });

  test("retries unknown 429 bodies", async () => {
    const { isTerminal429 } = await import("./openai.js");
    expect(isTerminal429('{"error":"rate limit exceeded"}')).toBe(false);
    expect(isTerminal429('{"error":"too many requests"}')).toBe(false);
    expect(isTerminal429("")).toBe(false);
  });

  test("matches the real OpenAI insufficient_quota body (composed-handler remaps it to a visible 400)", async () => {
    const { isTerminal429 } = await import("./openai.js");
    // Exact shape OpenAI returns on a billing/quota failure. composed-handler
    // remaps this 429 → 400 invalid_request_error so Claude Code surfaces the
    // message instead of silently retrying.
    const realBody = JSON.stringify({
      error: {
        message: "You exceeded your current quota, please check your plan and billing details.",
        type: "insufficient_quota",
        code: "insufficient_quota",
      },
    });
    expect(isTerminal429(realBody)).toBe(true);
    // A genuine transient rate-limit must still be retried (not remapped).
    const transient = JSON.stringify({
      error: { message: "Rate limit reached for requests", code: "rate_limit_exceeded" },
    });
    expect(isTerminal429(transient)).toBe(false);
  });
});

test.each(["codex-mini-latest", "gpt-5-codex", "plain-model"])(
  "transport uses baseUrl + apiPath and declares Chat Completions for %s",
  (model) => {
    const transport = new OpenAIProviderTransport(mockProvider, model, "test-key");
    expect(transport.getEndpoint()).toBe(mockProvider.baseUrl + mockProvider.apiPath);
    expect(transport.streamFormat).toBe("openai-sse");
    const custom = new OpenAIProviderTransport(
      { ...mockProvider, baseUrl: "https://fixture.invalid/custom", apiPath: "/endpoint" },
      model,
      "test-key"
    );
    expect(custom.getEndpoint()).toBe("https://fixture.invalid/custom/endpoint");
  }
);

/**
 * #641 / #431 AC3 — the declared cap is what bounds a cascade step's wait.
 *
 * Three sides, because each one alone can be green for the wrong reason: a
 * capped transport rejects a bounded admission once its single slot is held
 * (the limiter exists AND the first-admission gate reads the budget); an
 * uncapped transport resolves the same call (absence means unbounded, AC4);
 * and the bound is charged on the FIRST admission only, so a 429 retry is never
 * charged a second time.
 */
describe("#641 — a declared cap bounds a step's first admission only", () => {
  const ok = () => Promise.resolve(new Response("{}", { status: 200 }));

  test("cap 1 + busyWaitMs: the second admission rejects with StepBusyError", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let release!: (response: Response) => void;
    const first = transport.enqueueRequest(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    await new Promise((r) => setTimeout(r, 20)); // let the first admission take the slot

    await expect(transport.enqueueRequest(ok, { busyWaitMs: 50 })).rejects.toBeInstanceOf(
      StepBusyError
    );

    release(new Response("{}", { status: 200 }));
    await first;
  }, 15000);

  test("no cap declared: the same call resolves — behaviour unchanged (AC4)", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    const response = await transport.enqueueRequest(ok, { busyWaitMs: 50 });
    expect(response.status).toBe(200);
  }, 15000);

  test("a 429-retry admission is unbounded — the bound never rides the ladder", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    const b = transport
      .enqueueRequest(
        () => {
          calls++;
          if (calls === 1) {
            // While B backs off (Retry-After: 0), A takes the only slot and
            // holds it ~400 ms — B's RETRY admission finds the limiter full.
            void transport
              .enqueueRequest(
                () =>
                  new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response("{}", { status: 200 })), 400);
                  })
              )
              .then(() => {});
            return Promise.resolve(
              new Response('{"error":"rate limited"}', {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            );
          }
          return ok();
        },
        { busyWaitMs: 100 }
      )
      .then((r) => r.status);

    // Pre-fix (main's CR S1): the retry's gate re-applied the 100 ms bound and
    // rejected with StepBusyError — a skip-shaped failure for a request the
    // backend had ALREADY answered 429 on. Post-fix the retry admits unbounded
    // and waits out A's lease.
    await expect(b).resolves.toBe(200);
  }, 15000);
});
