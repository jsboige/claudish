/**
 * Request logger (fork extension).
 *
 * Logs remote IP + request metadata for cluster traffic analysis.
 * Resolves source IP from x-forwarded-for, x-real-ip, or direct connection map.
 *
 * Leak investigation mode: dumps system prompt excerpt + first + last user message.
 */

import { mkdirSync } from "fs";
import { writeFile } from "fs/promises";
import { inboundKeyFor } from "../../handlers/shared/inbound-keys.js";
import { getInstanceId } from "../../instance-id.js";
import { HOPS_HEADER } from "../server/relay.js";
import {
  type LedgerIdentity,
  deriveCwdTail,
  deriveCwdTailFromMessages,
  deriveSession8,
  deriveSubagentFlag,
  retainIdentity,
  usageLedgerConfigured,
} from "../usage-ledger.js";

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
 * #1697 — the request number ONLY when the request object is keyed, i.e. this
 * process logged it (`assignRequestNumber`). `undefined` otherwise.
 *
 * The usage ledger joins its end points to the identity retained at ingestion
 * by this number, so it takes no fallback: `requestNumberFor`'s global-counter
 * fallback hands an unkeyed caller (a test, a non-HTTP entry point) the LATEST
 * request's number — harmless for a file name or a marker, but a borrowed
 * number is a misattributed ledger line, and a handed stream's state would be
 * consumed by a stranger's end point. Every ledger site uses this accessor.
 */
export function keyedRequestNumberFor(reqLike: unknown): number | undefined {
  const raw = (reqLike as any)?.raw ?? reqLike;
  if (raw && typeof raw === "object") return reqNumberMap.get(raw as Request);
  return undefined;
}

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

export function resolveSourceIp(
  req: Request,
  remoteAddrMap: WeakMap<Request, string>
): string {
  const xff = req.headers.get("x-forwarded-for") || "";
  const xrip = req.headers.get("x-real-ip") || "";
  const directIp = remoteAddrMap.get(req) || "";
  return xff || xrip || directIp || "direct";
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
 * #1697 — the ledger's identity, built AT INGESTION (a second bounded read of
 * the system text, next to `extractAttributionFields`, whose envelope shape is
 * a pinned contract and stays untouched). The point of building it here: the
 * end point joins by request number and never re-reads the body.
 * `subagent` (the `cc_is_subagent` flag) and `cwd_tail` (the
 * `Primary working directory:` marker) are last-marker-wins rules over the
 * WHOLE system text, so the loop reads every text block (bounded: 64 blocks /
 * 256 KiB). Both mirror the Python readers (`scripts/lib/subagent_flag.py`,
 * `scripts/lib/cwd_lane.py`) rule for rule. Never guesses: an absent marker is
 * null. `cwd_tail` has ONE fallback (#1797): absent from `system`, it is read
 * in the inline `role: "system"` messages and the leading blocks of `messages`
 * (`deriveCwdTailFromMessages`) — Claude Code writes the preamble there.
 */
function buildLedgerIdentity(
  body: Record<string, unknown>,
  req: Request,
  n: number
): LedgerIdentity | null {
  try {
    const uid = (body.metadata as Record<string, unknown> | undefined)?.user_id;
    const uidStr =
      typeof uid === "string"
        ? uid
        : uid && typeof uid === "object" && typeof (uid as any).device_id === "string"
          ? JSON.stringify(uid)
          : "";
    const dv = uidStr.match(/"device_id"\s*:\s*"([0-9a-f]{8})/);
    const epRe = /cc_entrypoint=([^;\s]+)/;
    const wlRe = /cc_workload=([^;\s]+)/;
    let entrypoint: string | null = null;
    let workload: string | null = null;
    // Every text block, joined: `subagent` and `cwd_tail` are last-marker-wins
    // rules over the WHOLE system text, so — unlike the attribution scan — this
    // loop does not stop at the first block carrying the billing line. Bounded
    // read: 64 blocks / 256 KiB, past which the marker is simply not sought.
    const sysParts: string[] = [];
    let sysChars = 0;
    const scanText = (text: string): void => {
      if (entrypoint === null) {
        const ep = text.match(epRe);
        if (ep) entrypoint = ep[1];
      }
      if (workload === null) {
        const wl = text.match(wlRe);
        if (wl) workload = wl[1];
      }
      if (sysChars < 262144) {
        sysParts.push(text);
        sysChars += text.length;
      }
    };
    const sys = body.system;
    if (typeof sys === "string") {
      scanText(sys);
    } else if (Array.isArray(sys)) {
      for (const block of sys.slice(0, 64)) {
        const b = block as Record<string, unknown>;
        if (b?.type === "text" && typeof b.text === "string") scanText(b.text);
      }
    }
    const sysText = sysParts.join("\n");
    return {
      req_n: n,
      ts_req: new Date().toISOString(),
      // machine / workspace / lane: the capture envelope's own sanitizing, so
      // the ledger value IS the envelope value the readers attribute by.
      machine: sanitizeToken(req.headers.get("x-claudish-machine")),
      workspace: sanitizeToken(req.headers.get("x-claudish-workspace")),
      lane: sanitizeHarnessLane(req.headers.get("x-claudish-lane")) || null,
      inbound_key: inboundKeyFor(req) || null,
      // The JSON-key fallback form is read only when no billing header exists;
      // the messages are not searched (that is where a prose echo would live).
      subagent: deriveSubagentFlag(
        sysText,
        `${sysText}\n${uidStr}\n${JSON.stringify(body.metadata ?? "")}`
      ),
      // `system` first (the rule above, unchanged); when it carries no marker,
      // the conversation's harness-written text, bounded (#1797 — on real
      // Claude Code traffic the preamble is an inline `role: "system"`
      // message, never `system`).
      cwd_tail: deriveCwdTail(sysText) ?? deriveCwdTailFromMessages(body.messages),
      session8: deriveSession8(uidStr),
      device8: dv ? dv[1] : null,
      // The reader takes `cc_entrypoint=([^;\s]+)` as it stands: bounded, never
      // rewritten, so a ledger table reconciles with a capture table.
      entrypoint: boundToken(entrypoint),
      workload: boundToken(workload),
      model_req: typeof body.model === "string" ? body.model : null,
    };
  } catch {
    return null; // identity is best-effort: the request serves without a ledger join
  }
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

/** [a-zA-Z0-9._-], bounded — client-supplied values that land on disk. */
function sanitizeToken(raw: string | null | undefined, maxLen = 64): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, maxLen);
  return cleaned || null;
}

/** Bounded only (#1697): a value a reader takes as it stands is never rewritten. */
function boundToken(raw: string | null | undefined, maxLen = 128): string | null {
  if (!raw) return null;
  return raw.slice(0, maxLen) || null;
}

export function logRequest(
  body: Record<string, unknown>,
  handlerName: string,
  req: Request,
  remoteAddrMap: WeakMap<Request, string>
): void {
  const src = resolveSourceIp(req, remoteAddrMap);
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
    .map((h) => h.trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64))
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

  // #1697 — retain the ledger identity at INGESTION, in a bounded table keyed by
  // the request number; the capture's end point joins it later (no second body
  // scan at response time). No-op unless the ledger is configured and not
  // kill-switched — the identity is a second bounded read of the system text.
  if (usageLedgerConfigured()) {
    const identity = buildLedgerIdentity(body, req, n);
    if (identity) retainIdentity(identity);
  }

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
    `[claudish] [Request] model=${model} handler=${handlerName} src=${src} ${stream} msgs=${msgs} max_tokens=${maxTokens}${machineTag} ua=${ua.slice(0, 80)}\n`
  );

  // System prompt excerpt (first 300 chars)
  const sysText = typeof body.system === "string"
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
