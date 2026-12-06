import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * #641 — the cap is WIRED, not only declared.
 *
 * The coordinator's AC names it literally: "a `ConcurrencyLimiter` is built per
 * transport that declares the key (pin: number of construction sites > 0
 * outside tests)". A runtime pin would have to leave a real limiter saturated
 * for the duration of the test and depend on `CLAUDISH_LOCAL_QUEUE_ENABLED`,
 * which every other file in the process shares; the read below asserts the two
 * facts that can silently regress — the limiter is BUILT in each transport, and
 * every custom-endpoint construction site FEEDS it the declared value.
 *
 * A dropped argument is the failure this pin exists for: the schema would still
 * validate, the log line would still print "Concurrency: 16", and the endpoint
 * would run unbounded — the exact silent-ignore shape #1460 measured on v14.
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

const TRANSPORTS = ["openai.ts", "anthropic-compat.ts"] as const;

describe("#641 — a declared cap builds one limiter per transport", () => {
  for (const file of TRANSPORTS) {
    test(`${file}: constructs ConcurrencyLimiter from the declared value, under the env gate`, () => {
      const src = read(`./${file}`);
      expect(src).toContain("new ConcurrencyLimiter(this.maxConcurrency");
      expect(src).toContain("LocalModelQueue.isEnabled()");
      // The log line is not decoration: it is how an operator sees a cap take
      // effect without reading `/health`. #1487 moved its text into
      // `describeConcurrencyCap`, derived from whether a limiter was BUILT and
      // not from the declared value alone — so this file must call it with the
      // gate's answer, and the `unlimited` wording must still exist where the
      // text now lives.
      expect(src).toContain(
        "describeConcurrencyCap(this.maxConcurrency, gateOpen, this.displayName)"
      );
    });
  }

  test("concurrency-limiter: the banner still names `unlimited` for 0", () => {
    const src = read("../../handlers/shared/concurrency-limiter.ts");
    expect(src).toContain("Concurrency: unlimited");
  });

  test("proxy-server: the cascade loop marks a non-last step with the budget, and clears it otherwise", () => {
    // The producer half. The consumer half (the handler turns the budget into a
    // 529 + skip header) is exercised behaviourally in
    // `handlers/composed-handler-busy-skip.test.ts`; what cannot be seen from
    // there is the LOOP deciding which attempt carries a bound. Both markings
    // must exist: the bounded one for a non-last step, and the `0` re-mark that
    // clears an earlier attempt's bound on the SAME request.
    const src = read("../../proxy-server.ts");
    expect(src).toContain("markCascadeStepAttempt(c, readStepBusyWaitMs())");
    expect(src).toContain("markCascadeStepAttempt(c, 0)");
  });

  test("custom-endpoints-loader: every construction site passes ep.maxConcurrency", () => {
    const loader = read("../custom-endpoints-loader.ts");
    for (const ctor of ["OpenAIProviderTransport", "AnthropicProviderTransport"] as const) {
      const args = [...loader.matchAll(new RegExp(`new ${ctor}\\(([^)]*)\\)`, "g"))].map(
        (m) => m[1] ?? ""
      );
      expect(args.length).toBeGreaterThan(0);
      for (const a of args) expect(a).toContain("ep.maxConcurrency");
    }
  });
});
