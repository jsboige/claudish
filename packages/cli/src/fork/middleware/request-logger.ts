/**
 * Request logger (fork extension).
 *
 * Logs remote IP + request metadata for cluster traffic analysis.
 * Resolves source IP from x-forwarded-for, x-real-ip, or direct connection map.
 *
 * Leak investigation mode: dumps system prompt excerpt + first + last user message.
 */

import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { inboundKeyFor } from "../../handlers/shared/inbound-keys.js";
import { getInstanceId } from "../../instance-id.js";
import { modelSpecForDisplay } from "../../providers/model-parser.js";
import { HOPS_HEADER } from "../server/relay.js";

// Capture writes are FIRE-AND-FORGET on purpose. The old writeFileSync stalled the
// ENTIRE event loop on every request (Bun is single-threaded) — over a Docker
// bind-mount to a Windows dir, one slow write froze every handler, including the
// 4s /health heartbeat, while longer streams rode through unnoticed (incident
// 2026-08-20: PROCESS HUNG episodes diagnosed with po-2023, greenlit fix).
// Async writes can land out of request order; the monotonic counter + ISO timestamp
// in the filename is what the traffic-*.ps1 scripts reassemble by.
let captureDirReady: string | null = null;
let capN = 0;

function ensureCaptureDir(dir: string): boolean {
  if (captureDirReady === dir) return true;
  try {
    mkdirSync(dir, { recursive: true }); // no-op on an existing dir, never throws EEXIST
    captureDirReady = dir;
    return true;
  } catch (e) {
    process.stdout.write(`  [capture] mkdir error: ${String(e)}\n`);
    return false;
  }
}

// Per-request number, keyed by the raw Request object. The parsers create their
// stream handlers when the upstream RESPONSE headers arrive — seconds after
// ingestion — and reading the global counter at that point returns whichever
// request number is current then, not this one. Under concurrency every handler
// built in a window logs and names its capture with the same (latest) reqN,
// which both mislabels the [ttft]/[resp] markers and breaks the req-*↔resp-*
// capture pairing the traffic scripts join by. Handlers resolve their own
// number through this map instead (see requestNumberFor).
const reqNumberMap = new WeakMap<Request, number>();

/**
 * The request number assigned at ingestion for THIS request. Accepts a Hono
 * Context ({ raw }) or a raw Request; falls back to the global counter when the
 * request object is unkeyed (tests, non-HTTP entry points).
 */
export function requestNumberFor(reqLike: unknown): number {
  const raw = (reqLike as any)?.raw ?? reqLike;
  if (raw && typeof raw === "object") {
    const n = reqNumberMap.get(raw as Request);
    if (n !== undefined) return n;
  }
  const g = globalThis as Record<string, unknown>;
  return (g.__capN as number) ?? 0;
}

/**
/**
 * The write side of requestNumberFor: take the NEXT request number and key it
 * to `req`. Two call sites, deliberately. logRequest, for a request this process
 * SERVES locally. The relay's forwardToUpstream, for one it RELAYS: that
 * request never reaches logRequest, and without a number of its own every
 * marker it emits resolves the GLOBAL counter — which no relayed request
 * advances, so on a NOMINAL sidecar the whole log carries one frozen reqN.
 */
export function assignRequestNumber(req: Request): number {
  const n = ++capN;
  (globalThis as Record<string, unknown>).__capN = n;
  reqNumberMap.set(req, n);
  return n;
}

/**
 * WIRE-VOCABULARY, not "the client's address": forwarded headers when a proxy
 * set them, the literal `direct` otherwise. It is the token that lands in the
 * capture FILENAME, and turn-autopsy's REQ_RE accepts only `direct` or the
 * relay pair form (`a.b.c.d__e.f.g.h_n`) — so a bare socket address here makes
 * every capture unreadable to that consumer (measured 2026-10-29, #722
 * read-back: `req-…-127.0.0.1.json` → "no req-* members found", while main's
 * 1 371 captures are all `-direct`). The socket address is still recorded, as
 * the additive `remote` payload field — informative, outside the filename.
 */
export function resolveSourceIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") || "";
  const xrip = req.headers.get("x-real-ip") || "";
  return xff || xrip || "direct";
}

function excerpt(s: string, maxLen = 200): string {
  const flat = s.replace(/\n/g, "\\n").replace(/\r/g, "");
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, maxLen) + "...";
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content
      .filter((b: Record<string, unknown>) => b.type === "text")
      .map((b: Record<string, unknown>) => b.text as string);
    return texts.join(" ");
  }
  return "";
}

/**
 * #98: attribution fields the proxy already sees at capture time, persisted into
 * the envelope so traffic attribution (leak hunts, consumption analyses) is exact
 * instead of heuristic — the scripts' per-request regex re-derivations (and their
 * documented traps) collapse to a field read. Values only, never secrets; absent
 * fields simply omitted. Best-effort: never throws.
 *
 * Shapes pinned on the live fleet (native-consumption.py trap 7): device_id is a
 * hex prefix inside metadata.user_id; cc_entrypoint/cc_workload live in the
 * x-anthropic-billing-header line inside system[0]. Capture runs BEFORE
 * stripBillingHeaderFromBody, so the billing line is still present here.
 */
export function extractAttributionFields(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const uid = (body.metadata as Record<string, unknown> | undefined)?.user_id;
    const uidStr =
      typeof uid === "string"
        ? uid
        : uid && typeof uid === "object" && typeof (uid as any).device_id === "string"
          ? JSON.stringify(uid)
          : "";
    const dv = uidStr.match(/"device_id"\s*:\s*"([0-9a-f]{8})/);
    if (dv) out.device_id8 = dv[1];

    const epRe = /cc_entrypoint=([^;\s]+)/;
    const wlRe = /cc_workload=([^;\s]+)/;
    const scanText = (text: string): boolean => {
      if (!out.entrypoint) {
        const ep = text.match(epRe);
        if (ep) out.entrypoint = ep[1];
      }
      if (!out.workload) {
        const wl = text.match(wlRe);
        if (wl) out.workload = wl[1];
      }
      return !!out.entrypoint && !!out.workload;
    };
    const sys = body.system;
    if (typeof sys === "string") {
      scanText(sys);
    } else if (Array.isArray(sys)) {
      for (const block of sys) {
        const b = block as Record<string, unknown>;
        if (b?.type === "text" && typeof b.text === "string" && scanText(b.text)) break;
      }
    }
  } catch {
    /* attribution is best-effort — an unparsable body captures without the fields */
  }
  return out;
}

/**
 * #1055 CR N6 — the ONE harness-lane sanitizer, exported from the g1 site so
 * the attribution key (capture envelope) and the budget ledger key (#1060)
 * cannot drift apart. Leading dot refused (#1060 CR N1): the dot-only lanes
 * `.` and `..` would resolve to the stop dir and its parent on the budget
 * side — a lane starting with `.` is not a lane. Alphabet [a-zA-Z0-9._-],
 * 64 max, same contract as `workspace`.
 */
export function sanitizeHarnessLane(raw: string | null | undefined): string {
  const s = (raw ?? "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  return s.startsWith(".") ? "" : s;
}

export function logRequest(
  body: Record<string, unknown>,
  handlerName: string,
  req: Request,
  remoteAddrMap: WeakMap<Request, string>
): void {
  const src = resolveSourceIp(req);
  // The socket address, when the server could read one. Purely additive: it
  // never reaches `src` or the filename (see resolveSourceIp).
  const remote = remoteAddrMap.get(req) || "";
  const ua = req.headers.get("user-agent") || "";
  const model = (body.model as string) ?? "(none)";
  // Cluster attribution header (set by each Claude Code via ANTHROPIC_CUSTOM_HEADERS).
  // Read once here so it lands in BOTH the captured JSON body and the stdout tag —
  // the capture side is what the traffic-*.ps1 analysis scripts attribute by.
  const machine = req.headers.get("x-claudish-machine") || "";

  // #41 — the workspace half of the attribution chain, persisted so a seat can
  // prove hop 1 (what ITS client actually sent) from its own capture corpus.
  // Without it, `machine` alone leaves a seat able to prove which box emitted a
  // request but not which workspace — and the hub-side `x-claudish-client`
  // (machine:workspace) was unverifiable from the emitting side.
  // Sanitized like the hop chain: the value is client-supplied and lands on
  // disk, read back by the traffic analyzers. Bounded at 64 like one hop id.
  // Forward-ported from #752 (main) — this branch pre-dates it.
  const workspace = (req.headers.get("x-claudish-workspace") || "")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .slice(0, 64);

  // #1055 — the harness-lane half of the attribution chain: `machine` names
  // the box, `workspace` the seat, this names the PRODUCER harness (e.g.
  // "nb-coder"), so its traffic shows as a distinct line in the consumption
  // table. ALWAYS written like `hops` (#566): "" = no lane header on the
  // request, key ABSENT = capture written before #1055. That unconditional
  // write is also what lets traffic-consumption.py take the FIRST regex match
  // on the head — a conditional field would let a body occurrence
  // (e.g. a web tool result quoting `"lane":`) win the search on the
  // pre-#1055 corpus. Sanitized like workspace: client-supplied, lands on
  // disk, read back by the analyzers — [a-zA-Z0-9._-], 64 max.
  const harnessLane = sanitizeHarnessLane(req.headers.get("x-claudish-lane"));

  // #566 — the relay's hop chain (the same header #156/#279 appends for loop
  // detection), captured so a relayed request is distinguishable from a direct
  // one after the fact. `src` cannot answer that: a LAN relay hop leaves no
  // X-Forwarded-For, so both land as `src=direct`. Ids only — each entry is a
  // proxy process's instance id, which names WHICH sidecar forwarded the
  // request. Sanitized and bounded: the value is client-supplied, and captures
  // are written to disk and read back by the traffic-*.ps1 analyzers.
  const hops = (req.headers.get(HOPS_HEADER) || "")
    .split(",")
    .map((h) =>
      h
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, "")
        .slice(0, 64)
    )
    .filter(Boolean)
    .slice(0, 8);

  // #400 — scoped inbound keys attribute by KEY NAME, not IP (an external's IP
  // is dynamic; the name is stable and revocation-scoped). Marked by the auth
  // middleware off the same raw Request object.
  const inboundKey = inboundKeyFor(req);

  // Assign the request number at INGESTION, unconditionally: the parsers and
  // response-capture resolve it through requestNumberFor/reqNumberMap, and the
  // [ttft]/[resp] markers must label the request that spawned them even when
  // capture is off.
  const n = assignRequestNumber(req);

  // Full-body capture (temporary diagnostic — gated by CLAUDISH_CAPTURE_DIR env).
  // Disabled when the env var is unset, so this is a no-op in normal operation.
  const captureDir = process.env.CLAUDISH_CAPTURE_DIR;
  if (captureDir && ensureCaptureDir(captureDir)) {
    const safeSrc = src.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const file = `${captureDir}/req-${process.pid}-${String(n).padStart(4, "0")}-${ts}-${safeSrc}.json`;
    // `hops` is ALWAYS written — `[]` on a direct request — so the corpus stays
    // readable three ways: `[]` = direct, non-empty = relayed by that sidecar,
    // key ABSENT = capture written before #566 (unknown, not "direct"). Omitting
    // the key would make the first two indistinguishable from the third.
    //
    // Order matters: `hops` comes AFTER model/pid/attribution, just before the
    // body. It is a client-supplied value, and the leak-policy method reads
    // attribution from the head of the capture (machine + model within the
    // first 300-400 bytes) — seating it earlier lets a long fake chain push
    // `model` out of that window (measured: offset 73 → 618).
    const payload = JSON.stringify({
      ts,
      src,
      machine,
      ...(inboundKey ? { inbound_key: inboundKey } : {}),
      model,
      // #41 — placed AFTER `model`, deliberately, and not next to `machine`:
      // the leak-policy method reads machine+model from the first 300-400
      // bytes, and this field is client-supplied (up to 64 chars). Seating it
      // between them would spend that window on a field no leak verdict needs.
      // Forward-ported from #752 (main).
      ...(workspace ? { workspace } : {}),
      // #1055 — ALWAYS written (see the harnessLane comment above): "" = no
      // lane, absent key = pre-#1055 capture. Seated after `workspace` and
      // after `model` for the same leak-window reason (#41).
      lane: harnessLane,
      pid: process.pid,
      // #662 — the per-process instanceId (#156) as a payload FIELD: `pid` is 1
      // in EVERY container life (the proxy is the image's command), so it cannot
      // tell two lives apart; the instanceId can, without an external restart
      // boundary. Never the filename — every reader (traffic-*.ps1,
      // turn-autopsy.py) parses the name.
      instanceId: getInstanceId(),
      ...extractAttributionFields(body),
      hops,
      // Server-derived, short, and seated AFTER the attribution head the
      // leak-policy method reads (machine + model within ~400 bytes) and AFTER
      // `hops`; it never participates in the filename contract.
      ...(remote ? { remote } : {}),
      body,
    });
    // Never block the request path: fire-and-forget with a silent catch.
    writeFile(file, payload).catch((e) => {
      process.stdout.write(`  [capture] error: ${String(e)}\n`);
    });
  }

  // Header line
  const msgs = Array.isArray(body.messages) ? body.messages.length : 0;
  const stream = body.stream === true ? "stream" : "sync";
  const maxTokens = body.max_tokens ?? "-";
  const machineTag = machine ? ` machine=${machine}` : "";
  process.stdout.write(
    // NOTE: this line is a PINNED consumer contract (claudish_traffic REQUEST_RE +
    // __fixtures__/traffic-format) — the scoped-key attribution (#400) deliberately
    // does NOT add a tag here; it lives in the capture envelope (inbound_key),
    // which is what the traffic-*.ps1 scripts attribute by.
    // A raw web-address model is shown as origin + model only: a path before the
    // model can carry a credential (upstream raw-url-chosen blackbox pin, which
    // the capture payload's own `model` field keeps raw on disk).
    `[claudish] [Request] model=${modelSpecForDisplay(model)} handler=${handlerName} src=${src} ${stream} msgs=${msgs} max_tokens=${maxTokens}${machineTag} ua=${ua.slice(0, 80)}\n`
  );

  // System prompt excerpt (first 300 chars)
  const sysText =
    typeof body.system === "string"
      ? body.system
      : Array.isArray(body.system)
        ? JSON.stringify(body.system)
        : "";
  if (sysText) {
    process.stdout.write(`  [system] ${excerpt(sysText, 300)}\n`);
  }

  // First user message excerpt
  const messages = (body.messages as Record<string, unknown>[]) ?? [];
  if (messages.length > 0) {
    const first = extractText(messages[0].content);
    if (first) {
      process.stdout.write(`  [msg:0] ${excerpt(first, 200)}\n`);
    }
  }

  // Last user message excerpt
  if (messages.length > 1) {
    const last = extractText(messages[messages.length - 1].content);
    if (last) {
      process.stdout.write(`  [msg:${messages.length - 1}] ${excerpt(last, 300)}\n`);
    }
  }
}
