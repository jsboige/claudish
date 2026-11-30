/**
 * The pin behind `serveKeepingRealm`: a node-server suite must not leave a
 * later `Bun.serve` unreachable.
 *
 * The hazard is real and is asserted here rather than trusted to the comment —
 * with the globals restored in a `finally`, because a control that poisoned the
 * realm and then threw would fail every `Bun.serve` suite after this file.
 */
import { describe, expect, test } from "bun:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveKeepingRealm } from "./node-server-realm.js";

const HONO = "from-hono-node-server";
const BUN = "from-bun-serve";

function nodeApp() {
  const app = new Hono();
  app.get("*", () => new Response(HONO));
  return app;
}

describe("@hono/node-server and the Bun.serve realm", () => {
  test("the wrapped serve() leaves a later Bun.serve reachable", async () => {
    const nodeServer = serveKeepingRealm({
      fetch: nodeApp().fetch,
      port: 0,
      hostname: "127.0.0.1",
    });
    await Bun.sleep(150);
    const nodePort = (nodeServer.address() as { port: number }).port;
    expect(await (await fetch(`http://127.0.0.1:${nodePort}/`)).text()).toBe(HONO);

    const bunServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(BUN),
    });
    expect(await (await fetch(`http://127.0.0.1:${bunServer.port}/`)).text()).toBe(BUN);

    bunServer.stop(true);
    nodeServer.close();
  });

  test("positive control: the RAW serve() does poison it — and restoring undoes it", async () => {
    const savedResponse = globalThis.Response;
    const savedRequest = globalThis.Request;
    const rawNode = serve({ fetch: nodeApp().fetch, port: 0, hostname: "127.0.0.1" });
    let poisoned = "";
    try {
      await Bun.sleep(150);
      const bunServer = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(BUN),
      });
      poisoned = await (await fetch(`http://127.0.0.1:${bunServer.port}/`)).text();
      bunServer.stop(true);
    } finally {
      globalThis.Response = savedResponse;
      globalThis.Request = savedRequest;
      rawNode.close();
    }
    // Not asserting Bun's exact default wording — only that our handler never ran.
    expect(poisoned).not.toBe(BUN);

    // ...and with the globals back, a fresh Bun.serve works again.
    const after = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(BUN),
    });
    expect(await (await fetch(`http://127.0.0.1:${after.port}/`)).text()).toBe(BUN);
    after.stop(true);
  });
});
