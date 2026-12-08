import { describe, expect, test } from "bun:test";
import type { LocalProvider } from "../../providers/provider-registry.js";
import { LocalTransport } from "./local.js";

const config = {
  name: "vllm",
  baseUrl: "http://127.0.0.1:8000",
  apiPath: "/v1",
} as LocalProvider;

/**
 * #1590, hub side — Bun's fetch bounds the wait for headers on its own (~300 s
 * on 1.4.5, by a ~60 s sweep) and does not honour the undici agent's
 * `headersTimeout`. Measured in-image on 08/12: this transport's init verbatim
 * died at 360 458 ms against a server holding its headers 420 s; with
 * `timeout: false` the headers arrived at 420 006 ms.
 *
 * With it off the signal is what cuts: on a 5 s stand-in, a withheld-header
 * call died at 5 011 ms and a trickled body at 5 001 ms, so the 10 minutes are
 * a total for the call.
 *
 * The bound itself cannot be pinned here (it needs a 300 s wait); what is
 * pinned is the init every fetch of a local call is issued with.
 */
describe("LocalTransport.getRequestInit — the runtime's fetch timeout is off, the signal is the bound (#1590)", () => {
  test("disables the runtime's own fetch timeout: `timeout: false` rides the init", () => {
    const init = new LocalTransport(config, "m").getRequestInit();
    expect(init.timeout).toBe(false);
  });

  test("keeps its own deadline and its dispatcher — the signal is the only bound left", () => {
    const init = new LocalTransport(config, "m").getRequestInit();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
    expect(init.dispatcher).toBeDefined();
  });

  test("the 401 re-auth and the in-stream retry read the same shape (a fresh init per call)", () => {
    const transport = new LocalTransport(config, "m");
    const first = transport.getRequestInit();
    const again = transport.getRequestInit();
    expect(first).not.toBe(again); // a fresh 10-minute signal each time
    expect(first.signal).not.toBe(again.signal);
    expect(first.dispatcher).toBe(again.dispatcher);
    expect(first.timeout).toBe(false);
    expect(again.timeout).toBe(false);
  });
});
