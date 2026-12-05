import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { createProxyAuthMiddleware, collectRoutedBareNames } from "./proxy-auth.js";
import { readRequestBody } from "../server/relay.js";
import { matchesProxyKey, resolveProxyKeys } from "../../handlers/shared/proxy-keys.js";
import {
  inboundInFlight,
  inboundKeyFor,
  type InboundKeyEntry,
} from "../../handlers/shared/inbound-keys.js";
import { createStreamTracker } from "../server/stream-registry.js";
import { isQuotaExhaustion } from "../failover.js";

function buildApp(
  keys: string[],
  inboundKeys: InboundKeyEntry[] = [],
  routedBareNames: ReadonlySet<string> = new Set()
): Hono {
  const app = new Hono();
  app.use("/v1/*", createProxyAuthMiddleware(keys, inboundKeys, routedBareNames));
  app.post("/v1/messages", (c) => c.json({ ok: true }));
  app.get("/v1/models", (c) => c.json({ ok: true }));
  return app;
}

function post(app: Hono, headers: Record<string, string> = {}, model = "gpt-4o"): Promise<Response> {
  return Promise.resolve(app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model }),
  }));
}

describe("resolveProxyKeys", () => {
  it("returns just the primary when no previous is set", () => {
    expect(resolveProxyKeys("new", undefined)).toEqual(["new"]);
  });

  it("keeps primary first, previous second", () => {
    expect(resolveProxyKeys("new", "old")).toEqual(["new", "old"]);
  });

  it("dedupes when previous equals primary", () => {
    expect(resolveProxyKeys("same", "same")).toEqual(["same"]);
  });

  it("drops empty values and yields an empty set when nothing is configured", () => {
    expect(resolveProxyKeys("", "")).toEqual([]);
    expect(resolveProxyKeys(undefined, undefined)).toEqual([]);
  });
});

describe("matchesProxyKey", () => {
  it("accepts any configured key, rejects everything else", () => {
    const keys = ["new", "old"];
    expect(matchesProxyKey("new", keys)).toBe(true);
    expect(matchesProxyKey("old", keys)).toBe(true);
    expect(matchesProxyKey("guess", keys)).toBe(false);
    expect(matchesProxyKey(undefined, keys)).toBe(false);
    expect(matchesProxyKey("new", [])).toBe(false);
  });
});

describe("proxy-auth middleware", () => {
  it("accepts the single configured key and rejects wrong or missing keys", async () => {
    const app = buildApp(["only-key"]);
    expect((await post(app, { "x-proxy-key": "only-key" })).status).toBe(200);
    expect((await post(app, { "x-proxy-key": "wrong" })).status).toBe(401);
    expect((await post(app)).status).toBe(401);
  });

  it("during a rotation accepts BOTH the new and the retiring key", async () => {
    const app = buildApp(["new-key", "old-key"]);
    expect((await post(app, { "x-proxy-key": "new-key" })).status).toBe(200);
    expect((await post(app, { "x-proxy-key": "old-key" })).status).toBe(200);
    expect((await post(app, { "x-proxy-key": "pre-rotation-guess" })).status).toBe(401);
  });

  it("accepts the retiring key in every header form (x-proxy-key, x-api-key, Bearer)", async () => {
    const app = buildApp(["new-key", "old-key"]);
    expect((await post(app, { "x-api-key": "old-key" })).status).toBe(200);
    expect((await post(app, { authorization: "Bearer old-key" })).status).toBe(200);
    expect((await post(app, { authorization: "Bearer wrong" })).status).toBe(401);
  });

  it("native-anthropic targets bypass the proxy key entirely", async () => {
    const app = buildApp(["new-key", "old-key"]);
    expect((await post(app, {}, "anthropic/claude-opus-5")).status).toBe(200);
  });

  it("GET requests are exempt (health / model discovery)", async () => {
    const app = buildApp(["new-key"]);
    expect((await app.request("/v1/models")).status).toBe(200);
  });

  it("a malformed body falls through to the route handler", async () => {
    const app = buildApp(["new-key"]);
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(200);
  });
});

describe("proxy-auth middleware — scoped inbound keys (#400)", () => {
  const fleetKeys = ["fleet-key"];
  const scoped: InboundKeyEntry[] = [
    {
      name: "external",
      key: "scoped-secret",
      allowModels: ["swift-1.5-27b", "qwen3.6-35b-a3b", "frognano-4b"],
    },
  ];
  const build = () => buildApp(fleetKeys, scoped);

  it("an allowlisted model passes with the scoped key", async () => {
    const app = build();
    expect((await post(app, { "x-api-key": "scoped-secret" }, "swift-1.5-27b")).status).toBe(200);
    expect((await post(app, { authorization: "Bearer scoped-secret" }, "qwen3.6-35b-a3b")).status).toBe(200);
  });

  it("a NON-allowlisted model is a labeled 403 — subscriptions and native stay fleet-internal", async () => {
    const app = build();
    for (const model of ["glm-5.3", "MiniMax-M3", "claude-opus-5-5", "or@glm-5.3"]) {
      const res = await post(app, { "x-proxy-key": "scoped-secret" }, model);
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { type: string; message: string } };
      expect(body.error.type).toBe("permission_error");
      expect(body.error.message).toContain("[InboundKey]");
      expect(body.error.message).toContain(model);
      // #296 doctrine: this refusal must never arm isQuotaExhaustion — the
      // wording is load-bearing and pinned here against the real predicate.
      expect(body.error.message).not.toMatch(/quota|usage limit|credit|balance/i);
    }
  });

  it("a scoped key naming a native model is refused 403 — it never rides the Anthropic passthrough exemption", async () => {
    const app = build();
    // Without the scoped branch ordering, this model hits the native exemption
    // BEFORE any key check and would pass keyless.
    const res = await post(app, { "x-api-key": "scoped-secret" }, "anthropic/claude-opus-5");
    expect(res.status).toBe(403);
  });

  it("explicit provider@model forms only pass on an EXACT raw allowlist hit (no cross-transport riding)", async () => {
    const app = build();
    expect((await post(app, { "x-proxy-key": "scoped-secret" }, "or@swift-1.5-27b")).status).toBe(403);
    expect((await post(app, { "x-proxy-key": "scoped-secret" }, "frognano@frognano-4b")).status).toBe(403);
    const explicit: InboundKeyEntry[] = [
      { name: "explicit", key: "s2", allowModels: ["frognano@frognano-4b"] },
    ];
    const app2 = buildApp(fleetKeys, explicit);
    expect((await post(app2, { "x-proxy-key": "s2" }, "frognano@frognano-4b")).status).toBe(200);
  });

  it("the fleet key is UNCHANGED by the presence of scoped keys (regression)", async () => {
    const app = build();
    expect((await post(app, { "x-proxy-key": "fleet-key" }, "glm-5.3")).status).toBe(200);
  });

  it("a key that is neither scoped nor fleet gets the plain 401 on non-exempt routes (no scope matching for strangers)", async () => {
    // NOTE: a BARE unknown model name parses to native-anthropic and rides the
    // native exemption (pre-existing behavior, unchanged by #400) — so the
    // stranger pin must use an explicit-provider form the exemption does not
    // cover. In the real proxy a stranger naming a bare id hits NativeHandler's
    // #296 credential refusal instead, never a scoped lane.
    const app = build();
    expect((await post(app, { "x-proxy-key": "not-any-key" }, "or@glm-5.3")).status).toBe(401);
  });

  it("the matched request is marked for capture attribution — inboundKeyFor returns the name on the route side", async () => {
    // Own app (not buildApp): a second handler stacked on an existing route
    // never runs in Hono — the first registered one's Response wins.
    const app = new Hono();
    app.use("/v1/*", createProxyAuthMiddleware(fleetKeys, scoped));
    const seen: (string | undefined)[] = [];
    app.post("/v1/messages", (c) => {
      // request-logger reads the same raw Request the middleware marked.
      seen.push(inboundKeyFor(c.req.raw));
      return c.json({ ok: true });
    });
    const res = await post(app, { "x-api-key": "scoped-secret" }, "frognano-4b");
    expect(res.status).toBe(200);
    expect(seen).toEqual(["external"]);
  });
});

// ── #1445 — a relayed request carries TWO credentials ────────────────────────
// The sidecar authenticates the HOP with the cluster key in `x-proxy-key` and
// forwards the consumer's own credential beside it (`authorization` verbatim,
// or CONSUMER_KEY_HEADER for a client that used x-api-key). Reading only the
// first credential made every relayed request a fleet-key request: the
// allowlist was never consulted (#400) and an allowlisted explicit pin never
// applied (#1427). The scope decision therefore reads EVERY credential
// presented; the fleet-key checks keep reading the hop's own.
describe("proxy-auth middleware — relayed requests (#1445)", () => {
  const fleetKeys = ["fleet-key"];
  const scoped: InboundKeyEntry[] = [
    { name: "external", key: "scoped-secret", allowModels: ["swift-1.5-27b"] },
  ];
  const build = () => buildApp(fleetKeys, scoped);

  it("the consumer's key in `authorization` governs even when the cluster key authenticated the hop", async () => {
    const app = build();
    const res = await post(
      app,
      { "x-proxy-key": "fleet-key", authorization: "Bearer scoped-secret" },
      "or@glm-5.3"
    );
    // Before #1445 this was 200: `provided` was the cluster key, so the scoped
    // branch never ran and the fleet routed the model freely.
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("permission_error");
    expect(body.error.message).toContain("'external'");
    expect(body.error.message).toContain("or@glm-5.3");
  });

  it("an allowlisted model passes, and the request is attributed to the scoped key", async () => {
    const app = new Hono();
    app.use("/v1/*", createProxyAuthMiddleware(fleetKeys, scoped));
    const seen: (string | undefined)[] = [];
    app.post("/v1/messages", (c) => {
      seen.push(inboundKeyFor(c.req.raw));
      return c.json({ ok: true });
    });
    const res = await post(
      app,
      { "x-proxy-key": "fleet-key", authorization: "Bearer scoped-secret" },
      "swift-1.5-27b"
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual(["external"]);
  });

  it("the relay's re-homed x-api-key (CONSUMER_KEY_HEADER) is a third carrier, and it is scope-only", async () => {
    const app = build();
    // Non-allowlisted → the scope is enforced on the re-homed value alone.
    expect((await post(app, { "x-proxy-key": "fleet-key", "x-claudish-consumer-key": "scoped-secret" }, "or@glm-5.3")).status).toBe(403);
    // Allowlisted → passes (same result as the authorization carrier).
    expect((await post(app, { "x-proxy-key": "fleet-key", "x-claudish-consumer-key": "scoped-secret" }, "swift-1.5-27b")).status).toBe(200);
    // A value that is NOT a scoped key does not authenticate on its own: the
    // header is a scope carrier, never a credential of the fleet lane.
    expect((await post(app, { "x-claudish-consumer-key": "fleet-key" }, "or@glm-5.3")).status).toBe(401);
  });

  it("with no scoped key presented, the cluster key keeps the fleet behaviour unchanged (regression)", async () => {
    const app = build();
    expect((await post(app, { "x-proxy-key": "fleet-key" }, "or@glm-5.3")).status).toBe(200);
    // A foreign x-api-key beside the cluster key is still just a fleet request.
    expect((await post(app, { "x-proxy-key": "fleet-key", "x-api-key": "someone-elses" }, "or@glm-5.3")).status).toBe(200);
  });

  it("the native lane stays exempt for a relayed client whose own key is not scoped", async () => {
    const app = build();
    expect((await post(app, { "x-proxy-key": "fleet-key", authorization: "Bearer sk-ant-oat-ai01" }, "claude-opus-5-5")).status).toBe(200);
  });
});

// ── Per-key concurrency cap (ASK FROGNANO-ACCESS 08/10) ──────────────────────
// Route-level, with the REAL tracker mounted between the middleware and the
// handler (same order as proxy-server: auth on /v1/*, then the tracker on *).
// The slot lifetime is the whole point, and it is a two-party contract — the
// middleware acquires, the tracker's stream `finish()` releases — so a unit
// test of the counter alone would prove nothing about an SSE that outlives the
// middleware that admitted it.
//
// Counter names are unique per test: the counters are module-level process
// state, so a stream a test forgets to terminate would leak into the next one.
describe("proxy-auth middleware — per-key concurrency cap (#400)", () => {
  const fleetKeys = ["fleet-key"];

  /** Auth + tracker + a route returning SSE for "sse-model", JSON for anything else. */
  function buildStreamApp(inboundKeys: InboundKeyEntry[]) {
    const app = new Hono();
    app.use("/v1/*", createProxyAuthMiddleware(fleetKeys, inboundKeys));
    app.use("*", createStreamTracker().middleware);
    const openStreams: Array<() => void> = [];
    app.post("/v1/messages", async (c) => {
      const body = (await c.req.json()) as { model?: string };
      if (body.model === "sse-model") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("event: message_start\n\n"));
            openStreams.push(() => {
              try {
                controller.close();
              } catch {
                /* already closed */
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return c.json({ ok: true });
    });
    return { app, openStreams };
  }

  /** Client-side cancel — the other terminal path the tracker must release on. */
  async function drop(res: Response): Promise<void> {
    try {
      await res.body?.cancel();
    } catch {
      /* already settled */
    }
  }

  it("a non-SSE response frees its slot immediately — cap 1 admits unlimited sequential JSON calls", async () => {
    const { app } = buildStreamApp([
      { name: "json-cap-1", key: "s1", allowModels: ["frognano-4b"], maxConcurrency: 1 },
    ]);
    for (let i = 0; i < 3; i++) {
      expect((await post(app, { "x-api-key": "s1" }, "frognano-4b")).status).toBe(200);
    }
    expect(inboundInFlight("json-cap-1")).toBe(0);
  });

  it("an in-flight SSE holds its slot: the next call is a labeled 429 that cannot arm isQuotaExhaustion", async () => {
    const { app, openStreams } = buildStreamApp([
      { name: "sse-cap-1", key: "s2", allowModels: ["sse-model"], maxConcurrency: 1 },
    ]);
    const first = await post(app, { "x-api-key": "s2" }, "sse-model");
    expect(first.status).toBe(200);
    const draining = first.text(); // client reads; the upstream stream stays open

    const second = await post(app, { "x-api-key": "s2" }, "sse-model");
    expect(second.status).toBe(429);
    const body = (await second.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).toContain("[InboundKey]");
    expect(body.error.message).toContain("in flight");
    // The wording is load-bearing (#296 doctrine): a per-key cap is a LOCAL
    // throttle. If this body armed the quota predicate, one external's burst
    // would divert the whole role's failover cascade.
    expect(isQuotaExhaustion(429, body.error.message)).toBe(false);

    openStreams[0]!();
    await draining;
    expect(inboundInFlight("sse-cap-1")).toBe(0);
  });

  it("the slot is freed when the stream ends — the next call is admitted again", async () => {
    const { app, openStreams } = buildStreamApp([
      { name: "sse-cap-1b", key: "s3", allowModels: ["sse-model"], maxConcurrency: 1 },
    ]);
    const first = await post(app, { "x-api-key": "s3" }, "sse-model");
    const draining = first.text();
    expect((await post(app, { "x-api-key": "s3" }, "sse-model")).status).toBe(429);

    openStreams[0]!();
    await draining;
    expect(inboundInFlight("sse-cap-1b")).toBe(0);

    const third = await post(app, { "x-api-key": "s3" }, "sse-model");
    expect(third.status).toBe(200);
    openStreams[1]!();
    await third.text();
    expect(inboundInFlight("sse-cap-1b")).toBe(0);
  });

  it("a client cancel frees the slot too — a dropped stream must not ratchet the cap shut", async () => {
    const { app } = buildStreamApp([
      { name: "sse-cancel", key: "s4", allowModels: ["sse-model"], maxConcurrency: 1 },
    ]);
    const first = await post(app, { "x-api-key": "s4" }, "sse-model");
    expect(first.status).toBe(200);
    expect(inboundInFlight("sse-cancel")).toBe(1);

    await drop(first); // client abandons the stream mid-body
    expect(inboundInFlight("sse-cancel")).toBe(0);

    // The proof the slot is really back: a new stream is admitted at cap 1.
    const second = await post(app, { "x-api-key": "s4" }, "sse-model");
    expect(second.status).toBe(200);
    await drop(second);
    expect(inboundInFlight("sse-cancel")).toBe(0);
  });

  it("an UNCAPPED scoped key is unaffected — concurrent SSE both pass", async () => {
    const { app, openStreams } = buildStreamApp([
      { name: "no-cap", key: "s5", allowModels: ["sse-model"] },
    ]);
    const a = await post(app, { "x-api-key": "s5" }, "sse-model");
    const b = await post(app, { "x-api-key": "s5" }, "sse-model");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const [da, db] = [a.text(), b.text()];
    for (const close of openStreams) close();
    await Promise.all([da, db]);
    expect(inboundInFlight("no-cap")).toBe(0);
  });

  it("a scoped key at its cap never throttles the fleet key (the cap is per key, not global)", async () => {
    const { app, openStreams } = buildStreamApp([
      { name: "sse-cap-1c", key: "s6", allowModels: ["sse-model"], maxConcurrency: 1 },
    ]);
    const held = await post(app, { "x-api-key": "s6" }, "sse-model");
    const draining = held.text();
    expect((await post(app, { "x-api-key": "s6" }, "sse-model")).status).toBe(429);
    expect((await post(app, { "x-proxy-key": "fleet-key" }, "glm-5.3")).status).toBe(200);

    openStreams[0]!();
    await draining;
  });
});

// ── #410 — the native exemption must not serve routed bare names ────────────
// Measured on the live hub: a POST with NO auth header and a bare name that
// resolves via routing/customEndpoints (frognano-4b, mini, local-fast…) was
// served with the cluster's stored credentials, because parseModelSpec
// defaults family-unknown bare names to "native-anthropic" and the pass-through
// exemption skipped the key check. The exemption stays for claude-* and other
// non-routed names; routed bare names fall through to the proxy-key check.
describe("proxy-auth middleware — routed bare names off the native exemption (#410)", () => {
  const fleetKeys = ["fleet-key"];
  const routed = new Set(["frognano-4b", "mini", "local-fast", "swift-1.5-27b"]);
  const build = (inboundKeys: InboundKeyEntry[] = []) =>
    buildApp(fleetKeys, inboundKeys, routed);

  it("a routed bare name with NO credential is a plain 401 — the measured hole, closed", async () => {
    const app = build();
    for (const model of ["frognano-4b", "mini", "local-fast"]) {
      const res = await post(app, {}, model);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain("invalid proxy authentication");
    }
  });

  it("a routed bare name still serves with the fleet key", async () => {
    const app = build();
    expect((await post(app, { "x-proxy-key": "fleet-key" }, "frognano-4b")).status).toBe(200);
  });

  it("a scoped key naming its allowlisted routed model passes (#402 becomes reachable once #410 loads it)", async () => {
    const scoped: InboundKeyEntry[] = [
      { name: "external", key: "scoped-secret", allowModels: ["frognano-4b", "mini"] },
    ];
    const app = build(scoped);
    expect((await post(app, { "x-api-key": "scoped-secret" }, "frognano-4b")).status).toBe(200);
    // Non-allowlisted stays the labeled 403 even though glm-5.3 is family-known.
    expect((await post(app, { "x-api-key": "scoped-secret" }, "glm-5.3")).status).toBe(403);
  });

  it("the native passthrough itself is untouched: claude-* and unknown bare names stay exempt", async () => {
    const app = build();
    // claude-* is what the exemption exists for (OAuth / proxy-key swap).
    expect((await post(app, {}, "claude-opus-5-5")).status).toBe(200);
    // An unknown bare name is NOT routed anywhere — it stays exempt and the
    // native lane refuses it downstream ("not served on this proxy").
    expect((await post(app, {}, "zzz-nope")).status).toBe(200);
    // Explicit native form, belt and braces.
    expect((await post(app, {}, "anthropic/claude-opus-5")).status).toBe(200);
  });
});

describe("collectRoutedBareNames (#410)", () => {
  it("unions routing-map keys and custom-endpoint model ids, dropping non-strings", () => {
    const names = collectRoutedBareNames({
      routing: { mini: ["frognano@mini"], "glm-5.3": ["gc@glm-5.3"] },
      customEndpoints: {
        frognano: { models: ["frognano-4b", "mini"] },
        vllm: { models: ["qwen3.6-35b-a3b", 7, null] },
        keyless: { url: "http://x" },
      },
    });
    expect([...names].sort()).toEqual(
      ["frognano-4b", "glm-5.3", "mini", "qwen3.6-35b-a3b"].sort()
    );
  });

  it("empty/absent config yields an empty set", () => {
    expect(collectRoutedBareNames({}).size).toBe(0);
    expect(collectRoutedBareNames({ routing: {}, customEndpoints: {} }).size).toBe(0);
  });
});

// --- #717 root cause: the auth peek must be gzip-aware -----------------------
//
// A relay-compressed forward (CLAUDISH_RELAY_COMPRESS) arrives with
// content-encoding: gzip. Before the 06/11 fix the middleware peeked with a
// blind c.req.json(): on a gzipped body that decodes the binary as lossy
// UTF-8 and poisons the body for the route's readRequestBody() — measured
// live on the hub: every probe arm answered 400 "Unrecognized token '\u001f'"
// (the mojibake no longer carries the 1f 8b magic bytes). The peek now goes
// through readRequestBody() itself, so arrayBuffer() is the first touch.
describe("proxy-auth middleware — gzipped body (#717 fix)", () => {
  const gzBody = (model: string): Uint8Array =>
    gzipSync(new TextEncoder().encode(JSON.stringify({ model, max_tokens: 1 })));

  const postGz = (
    app: Hono,
    headers: Record<string, string>,
    model: string
  ): Promise<Response> =>
    Promise.resolve(app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip", ...headers },
      body: gzBody(model),
    }));

  it("a gzipped body reaches the ROUTE parseable — the auth peek must not poison it", async () => {
    const app = new Hono();
    app.use("/v1/*", createProxyAuthMiddleware(["fleet-key"]));
    app.post("/v1/messages", async (c) => {
      try {
        const body = await readRequestBody(c);
        return c.json({ ok: true, model: body?.model });
      } catch (e) {
        return c.json({ ok: false, err: (e as Error).message }, 400);
      }
    });
    const res = await postGz(app, { "x-proxy-key": "fleet-key" }, "gpt-4o");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, model: "gpt-4o" });
  });

  it("the model is EXTRACTED from a gzipped body — a scoped key's allowlist still gates it (403, not silent 200)", async () => {
    // Regression discriminator: with the old blind c.req.json() peek, model
    // stayed undefined on gzipped bodies, the #400 gate silently skipped, and
    // a scoped key could ride a NON-allowlisted model through a gzipped
    // request. The 403 proves the peek really parsed the inflated body.
    const scoped: InboundKeyEntry[] = [
      { name: "external", key: "scoped-secret", allowModels: ["frognano-4b"] },
    ];
    const app = buildApp(["fleet-key"], scoped);
    expect((await postGz(app, { "x-api-key": "scoped-secret" }, "glm-5.3")).status).toBe(403);
    expect((await postGz(app, { "x-api-key": "scoped-secret" }, "frognano-4b")).status).toBe(200);
  });

  it("plain (uncompressed) bodies behave exactly as before", async () => {
    const app = buildApp(["fleet-key"]);
    expect((await post(app, { "x-proxy-key": "fleet-key" })).status).toBe(200);
    expect((await post(app, { "x-proxy-key": "wrong" })).status).toBe(401);
  });

  it("a malformed gzipped body (valid header, corrupt payload) still defers to the route's 400", async () => {
    const app = buildApp(["fleet-key"]);
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "x-proxy-key": "fleet-key",
      },
      // 1f 8b magic but garbage after it: gunzip throws in the peek, the
      // middleware swallows (malformed body) and the route answers the 400.
      body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
    });
    expect(res.status).toBe(200); // buildApp's route is (c) => c.json({ok:true})
  });
});
