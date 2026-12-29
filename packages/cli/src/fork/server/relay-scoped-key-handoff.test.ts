/**
 * #1445 — relay → hub: the consumer's scope survives the hop.
 *
 * Two stages on the WIRE headers, no socket (#604): stage 1 runs the
 * sidecar's own `forwardToUpstream` and captures the exact header set its
 * fetch would send; stage 2 replays that set into the hub's auth middleware,
 * which decides every scope. A header-shape test on either side alone cannot
 * show that the two agree — the first review of #1464 found exactly that gap:
 * the hub read a carrier the relay never wrote for a scoped key sent in
 * `x-proxy-key`, and the scope was lost between two passing unit tests.
 *
 * v15 port: the same stages, plus two pins this base makes possible — the
 * #1427 explicit pin (which exists here: `inboundModelPinFor`) and the
 * native-lane strip (which lives in `handlers/shared/native-credential-guard.ts`
 * on this base, not in `native-handler.ts`).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type InboundKeyEntry,
  inboundKeyFor,
  inboundModelPinFor,
} from "../../handlers/shared/inbound-keys.js";
import { stripProxyOwnHeaders } from "../../handlers/shared/native-credential-guard.js";
import { createProxyAuthMiddleware } from "../middleware/proxy-auth.js";
import { CONSUMER_KEY_HEADER, createRelayState, forwardToUpstream } from "./relay.js";

const realFetch = globalThis.fetch;
const HUB = "http://hub:3000";

/** The header set of the LAST forward this file's tests sent to the hub. */
let sentHeaders: Record<string, string> | null = null;

// Same guard as relay.test.ts (#1076): the stub answers EVERY fetch in the
// process (CI runs the suite in one process), so only calls to this file's
// hub are recorded — a stray from another file gets a benign 200 and is never
// read back as "what the relay sent".
beforeEach(() => {
  sentHeaders = null;
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
    const s = String(url);
    if (s !== HUB && !s.startsWith(`${HUB}/`)) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    sentHeaders = { ...(init?.headers ?? {}) };
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Stage 1 — the sidecar. Runs the real forward and returns the header set it
 * put on the wire (what `fetch` was given), not what the relay intended.
 */
async function sidecarWireHeaders(
  inbound: Record<string, string>,
  model: string
): Promise<Record<string, string>> {
  const state = createRelayState({ upstream: HUB, proxyKey: "cluster-key" });
  const context = {
    req: { raw: { headers: new Headers(inbound) } },
    body: (stream: unknown, init?: ResponseInit) =>
      new Response(stream as BodyInit, {
        status: 200,
        headers: init?.headers ?? { "content-type": "text/event-stream" },
      }),
  };
  await forwardToUpstream(context as never, { model }, state);
  expect(sentHeaders).not.toBeNull(); // the forward reached the wire
  return sentHeaders!;
}

/**
 * Stage 2 — the hub. Its auth middleware, fed the sidecar's wire headers
 * verbatim; `attributed` records which scoped key (name) admitted each request
 * and `pinned` which model the #1427 explicit pin marked.
 */
function hub(inboundKeys: InboundKeyEntry[], proxyKeys = ["cluster-key"]) {
  const app = new Hono();
  app.use("/v1/*", createProxyAuthMiddleware(proxyKeys, inboundKeys));
  const attributed: (string | undefined)[] = [];
  const pinned: (string | undefined)[] = [];
  app.post("/v1/messages", (c) => {
    attributed.push(inboundKeyFor(c.req.raw));
    pinned.push(inboundModelPinFor(c.req.raw));
    return c.json({ ok: true });
  });
  return {
    attributed,
    pinned,
    replay: (wire: Record<string, string>, model: string): Promise<Response> =>
      Promise.resolve(
        app.request("/v1/messages", {
          method: "POST",
          headers: wire,
          body: JSON.stringify({ model }),
        })
      ),
  };
}

describe("#1445 — relay → hub: the consumer's scope survives the hop", () => {
  const scoped: InboundKeyEntry[] = [
    { name: "external", key: "scoped-secret", allowModels: ["swift-1.5-27b"] },
  ];

  it("a scoped key sent in x-api-key: outside the allowlist the hub refuses, inside it serves and attributes", async () => {
    const wire = await sidecarWireHeaders(
      {
        "x-claudish-machine": "myia-po-2024",
        "x-proxy-key": "cluster-key",
        "x-api-key": "scoped-secret",
      },
      "or@glm-5.3"
    );
    // On the wire: the hop is authenticated by the cluster key, and the
    // consumer's key rides the dedicated carrier — never x-api-key.
    expect(wire["x-proxy-key"]).toBe("cluster-key");
    expect(wire["x-api-key"]).toBeUndefined();
    expect(wire[CONSUMER_KEY_HEADER]).toBe("scoped-secret");
    expect(wire["x-claudish-machine"]).toBe("myia-po-2024"); // attribution survives too

    const h = hub(scoped);
    const outside = await h.replay(wire, "or@glm-5.3");
    expect(outside.status).toBe(403); // before #1445: 200, served on the fleet lane
    const body = (await outside.json()) as { error: { message: string } };
    expect(body.error.message).toContain("'external'");

    const inside = await h.replay(wire, "swift-1.5-27b");
    expect(inside.status).toBe(200);
    // Only the served request reached the handler: a refusal admits nothing,
    // so the refused request left no entry at all.
    expect(h.attributed).toEqual(["external"]);
  });

  it("a scoped key sent in x-proxy-key (the review's shape): the same scope, on the same hop", async () => {
    // x-proxy-key is the fleet's own carrier — the shape a relay-configured
    // consumer naturally sends. Before the fix the relay overwrote it with the
    // cluster key and re-homed nothing: the hub saw a fleet request.
    const wire = await sidecarWireHeaders(
      { "x-claudish-machine": "myia-po-2024", "x-proxy-key": "scoped-secret" },
      "or@glm-5.3"
    );
    expect(wire["x-proxy-key"]).toBe("cluster-key"); // the hop is still the relay's
    expect(wire[CONSUMER_KEY_HEADER]).toBe("scoped-secret"); // and the scope is still the client's

    const h = hub(scoped);
    expect((await h.replay(wire, "or@glm-5.3")).status).toBe(403);
    expect((await h.replay(wire, "swift-1.5-27b")).status).toBe(200);
    expect(h.attributed).toEqual(["external"]); // the served request only
  });

  it("two different scoped keys, one per header: both ride the hop, and the hub refuses the conflict", async () => {
    const wire = await sidecarWireHeaders(
      { "x-proxy-key": "narrow-secret", "x-api-key": "wide-secret" },
      "swift-1.5-27b"
    );
    expect(wire[CONSUMER_KEY_HEADER]).toBe("narrow-secret,wide-secret"); // a list — neither is dropped

    const h = hub([
      { name: "narrow", key: "narrow-secret", allowModels: ["swift-1.5-27b"] },
      { name: "wide", key: "wide-secret", allowModels: ["swift-1.5-27b", "glm-5.3"] },
    ]);
    const res = await h.replay(wire, "swift-1.5-27b"); // a model BOTH allow
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("conflicting keys");
    expect(body.error.message).not.toContain("narrow-secret"); // names only
    expect(h.attributed).toEqual([]); // refused before anything was admitted
  });

  it("a fleet client is unchanged across the hop: no consumer key, no attribution", async () => {
    const wire = await sidecarWireHeaders(
      {
        "x-proxy-key": "cluster-key",
        "x-api-key": "cluster-key",
        authorization: "Bearer sk-ant-oat-ai01",
      },
      "or@glm-5.3"
    );
    expect(wire[CONSUMER_KEY_HEADER]).toBeUndefined();
    expect(wire.authorization).toBe("Bearer sk-ant-oat-ai01"); // the client's own OAuth still travels

    const h = hub(scoped);
    expect((await h.replay(wire, "or@glm-5.3")).status).toBe(200);
    expect(h.attributed).toEqual([undefined]);
  });

  it("during a rotation the retiring cluster key rides the hop as an inert passenger — it is no scope", async () => {
    // The relay knows only its primary key, so the retiring one is carried
    // rather than judged (it is not this relay's to drop). At the hub it is a
    // full-access key that is no scoped one: the request stays a fleet request.
    const wire = await sidecarWireHeaders({ "x-proxy-key": "retiring-key" }, "or@glm-5.3");
    expect(wire["x-proxy-key"]).toBe("cluster-key"); // the hub is presented the current key
    expect(wire[CONSUMER_KEY_HEADER]).toBe("retiring-key");

    const h = hub(scoped, ["cluster-key", "retiring-key"]);
    expect((await h.replay(wire, "or@glm-5.3")).status).toBe(200);
    expect(h.attributed).toEqual([undefined]);
  });

  // ── v15 addition: the #1427 pin travels with the scope ───────────────────
  it("the #1427 explicit pin survives the hop: the hub marks the exact provider@model the allowlist names", async () => {
    // The pin is what makes a scoped key's allowlist a decision about the
    // MODEL (served as named, no role lane). Before #1445 the hub never saw
    // the scoped key at all, so the pin could not be set on a relayed
    // request; this base HAS the mark, so the handoff can be pinned.
    const pinned: InboundKeyEntry[] = [
      { name: "explicit", key: "scoped-secret", allowModels: ["or@glm-5.3"] },
    ];
    const wire = await sidecarWireHeaders(
      { "x-proxy-key": "cluster-key", "x-api-key": "scoped-secret" },
      "or@glm-5.3"
    );
    expect(wire[CONSUMER_KEY_HEADER]).toBe("scoped-secret");

    const h = hub(pinned);
    expect((await h.replay(wire, "or@glm-5.3")).status).toBe(200);
    expect(h.pinned).toEqual(["or@glm-5.3"]); // the pin the operator's allowlist asked for
  });

  // ── v15 addition: the consumer secret never reaches a provider ───────────
  it("the consumer key never reaches api.anthropic.com: the native lane strips it with the other x-claudish-* headers", async () => {
    // The carrier is dedicated to the proxy, so the native strip (prefix
    // based: every `x-claudish-*` name) takes it with the hop and attribution
    // headers. A rename that left the prefix would leak a consumer secret to
    // the provider — this pin dies on it.
    const headers: Record<string, string> = {
      [CONSUMER_KEY_HEADER]: "scoped-secret",
      "x-claudish-machine": "myia-po-2024",
      authorization: "Bearer sk-ant-oat-ai01",
    };
    stripProxyOwnHeaders(headers);
    expect(headers[CONSUMER_KEY_HEADER]).toBeUndefined();
    expect(headers["x-claudish-machine"]).toBeUndefined();
    expect(headers.authorization).toBe("Bearer sk-ant-oat-ai01"); // the client's own OAuth travels
  });
});
