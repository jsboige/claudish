import type { Context } from "hono";
import { credentials } from "../auth/credentials/authority.js";
// #1055 g2 / #1060 — the harness-lane ledger twin of the session budget.
import { recordLaneBudgetOutput } from "../fork/lane-budget.js";
// Capture pipeline (#641 blocker-2 port): resp-*.sse tap + [resp] stdout
// marker on the streaming branch, and a durable appendUpstreamError trace of
// non-ok bodies — NativeHandler is the ONLY path for Anthropic-native traffic,
// so without it a quota wall from api.anthropic.com left no durable trace.
import { requestNumberFor } from "../fork/middleware/request-logger.js";
import { recordSessionBudgetOutput } from "../fork/session-budget.js";
import { requestHooksOf } from "../hooks/request-stage.js";
import { log, maskCredential } from "../logger.js";
import { redactForClient } from "../redact.js";
import { ANTHROPIC_API_ORIGIN } from "./advisor-claude-route.js";
import { ADVISOR_SWAPPED_CONTEXT_KEY } from "./advisor-decorator.js";
import {
  loadAdvisorSwapConfig,
  logAdvisorEvent,
  stripAdvisorBeta,
} from "./native-handler-advisor.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import { addSigningSecrets, credentialValuesFromRequest } from "./shared/call-context.js";
import {
  nativeCredentialFromAuthority,
  nativeCredentialRefusalResponse,
  nativeCredentialRefusalShape,
  stripForeignCredentialBesideAnthropic,
  writeNativeCredential,
} from "./shared/native-credential-guard.js";
import { noteProxyKeyAuthentication } from "./shared/proxy-key-rotation.js";
import { matchesProxyKey } from "./shared/proxy-keys.js";
import { appendUpstreamError, createResponseCapture } from "./shared/response-capture.js";
import { setServedModel } from "./shared/served-model-header.js";
import {
  type UpstreamReaderSlot,
  cancelEndsUpstreamWork,
} from "./shared/stream-parsers/upstream-cancel.js";
import { stripUnsignedThinkingBlocks } from "./shared/thinking-signature.js";
import { compressUpstreamRequestBody } from "./shared/upstream-compression.js";
import type { ModelHandler } from "./types.js";

/** One SSE line split into its field name and value (one leading space dropped), per the SSE spec. */
function sseField(line: string): { name: string; value: string } {
  const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
  const colon = bare.indexOf(":");
  if (colon < 0) return { name: bare, value: "" };
  const value = bare.slice(colon + 1);
  return { name: bare.slice(0, colon), value: value.startsWith(" ") ? value.slice(1) : value };
}

/**
 * Whether one complete SSE event is an error: its FINAL `event:` name is
 * `error` (the last `event:` field wins, wherever it sits relative to the
 * data), or its data payload is JSON whose `type` is `"error"` — the shape
 * Anthropic puts in an error frame even when no `event:` line names it.
 */
function isSseErrorEvent(lines: readonly string[]): boolean {
  let eventName = "";
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue; // comment
    const { name, value } = sseField(line);
    if (name === "event") eventName = value;
    else if (name === "data") data.push(value);
  }
  if (eventName.trim() === "error") return true;
  if (data.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(data.join("\n"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "error"
    );
  } catch {
    return false;
  }
}

/**
 * The lines of one complete SSE event (each without its "\n"; the blank
 * separator, when present, is the last), ready to forward. An error event's
 * `data:` lines carry upstream text that may echo the request's credential, so
 * each is passed through `redactForClient` (exact-value replacement, so the
 * JSON stays valid); every other line, and every line of a non-error event, is
 * returned unchanged, so the framing and the bytes are preserved.
 */
export function redactSseErrorEvent(lines: string[]): string[] {
  if (!isSseErrorEvent(lines)) return lines;
  return lines.map((line) => (sseField(line).name === "data" ? redactForClient(line) : line));
}

export class NativeHandler implements ModelHandler {
  private apiKey?: string;
  private baseUrl: string;
  private advisorModels?: string[];
  private advisorCollector?: string | null;
  private proxyKeys?: string[];

  constructor(
    apiKey?: string,
    advisorModels?: string[],
    advisorCollector?: string | null,
    proxyKeys?: string[]
  ) {
    this.apiKey = apiKey;
    // Always forward to real Anthropic API (the origin the advisor's Claude call uses too)
    this.baseUrl = ANTHROPIC_API_ORIGIN;
    this.advisorModels = advisorModels;
    this.advisorCollector = advisorCollector;
    this.proxyKeys = proxyKeys;
  }

  async handle(c: Context, incoming: any): Promise<Response> {
    // Hook request stages A and B, first, and only when `withHooks` put the
    // request hooks on the context. A native request is never in a fallback
    // chain, but its payload object is shared with `withAdvisor`, so the stages
    // run on a copy-on-write VIEW: `system`, `messages` and `tools` are replaced
    // on the view, never mutated in place. With no conversion there is one tool
    // representation, so stage B applies to it alone.
    const payload = await this.applyRequestHooks(c, incoming);
    const originalHeaders = c.req.header();
    const target = payload.model;

    // Drop thinking blocks Anthropic cannot have signed, before anything else
    // reads the payload — so the advisor logging below dumps what actually goes
    // on the wire rather than what arrived.
    //
    // Foreign reasoning reaches the client as `{type:"thinking", signature:""}`
    // (openai-sse has no signature to give it), and a single mixed-provider
    // session then 400s every subsequent native turn with
    // "Invalid signature in thinking block". See thinking-signature.ts for why
    // this belongs on the native path only, and which case it deliberately
    // still misses.
    //
    // #597 — on the native wire the opt-in also removes the FOREIGN 64-hex
    // digest and the Claudish-carried marker: this handler IS the native wire,
    // which is what makes the strip wire-discriminated rather than a guess on
    // signature shape.
    const strippedThinking = stripUnsignedThinkingBlocks(payload.messages, {
      stripForeignHexSignature: true,
    });
    if (strippedThinking > 0) {
      log(
        `[Native] stripped ${strippedThinking} unsigned thinking block(s) from history for ${target} (foreign-provider origin)`
      );
    }

    // -------------------------------------------------------------------
    // Advisor. The swap, the response scan and the tool_result rewrite are
    // done ONCE per request by `withAdvisorSwap` (advisor-decorator.ts),
    // which the proxy wraps around whatever handler it resolved — this one
    // included. What stays here is the one thing a wrapper cannot reach: the
    // outbound headers. When the decorator swapped the advisor server tool
    // it sets `advisorSwapped` on the context, and the matching beta flag is
    // stripped below.
    // -------------------------------------------------------------------
    const advisorSwapped = c.get(ADVISOR_SWAPPED_CONTEXT_KEY) === true;

    log("\n=== [NATIVE] Claude Code → Anthropic API Request ===");
    log(
      `[Native] x-api-key: ${originalHeaders["x-api-key"] ? maskCredential(originalHeaders["x-api-key"]) : "(not set)"}`
    );
    log(
      `[Native] authorization: ${originalHeaders.authorization ? maskCredential(originalHeaders.authorization) : "(not set)"}`
    );
    log(`Request body (Model: ${target}):`);
    log("=== End Request ===\n");

    // Build headers - pass through auth headers exactly as received
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": originalHeaders["anthropic-version"] || "2023-06-01",
    };

    // Pass through auth headers as-is. If the incoming request carries NO auth
    // (e.g. the --probe client, which doesn't replicate Claude Code's injected
    // key) fall back to the api key this handler was constructed with, so the
    // native passthrough can still authenticate against api.anthropic.com.
    if (originalHeaders.authorization) {
      headers.authorization = originalHeaders.authorization;
    }
    if (originalHeaders["x-api-key"]) {
      headers["x-api-key"] = originalHeaders["x-api-key"];
    }

    // #282/#296/#305 — the credential that would leave for api.anthropic.com.
    // A client authenticating with the CLUSTER key (x-api-key, or a Bearer
    // carrying it) is swapped for the key this handler holds, exactly as main
    // does: the proxy key must never be handed to Anthropic, and with no stored
    // key the request is refused below rather than forwarded unauthenticated.
    let credentialSubstituted = false;
    if (this.proxyKeys?.length) {
      const bearerToken = originalHeaders.authorization?.startsWith("Bearer ")
        ? originalHeaders.authorization.slice(7)
        : originalHeaders.authorization;
      const clientAuthToken = originalHeaders["x-api-key"] || bearerToken;
      if (matchesProxyKey(clientAuthToken, this.proxyKeys)) {
        // #439 — count the swap when it is the retiring key (no-op outside a
        // rotation window); the middleware's raw-request mark keeps one
        // request = one count.
        noteProxyKeyAuthentication(clientAuthToken, originalHeaders, c.req.raw);
        delete headers["x-api-key"];
        delete headers.authorization;
        if (this.apiKey) {
          // Same shape predicate as every other credential write on this lane
          // (#641 step 4 centralized it in writeNativeCredential).
          credentialSubstituted = writeNativeCredential(headers, this.apiKey);
        }
      }
    }

    // Pass through auth headers as-is. If the incoming request carries NO auth
    // (e.g. the --probe client, which doesn't replicate Claude Code's injected
    // key) fall back to the api key this handler was constructed with, so the
    // native passthrough can still authenticate against api.anthropic.com.
    if (!originalHeaders.authorization && !originalHeaders["x-api-key"]) {
      // No inbound auth → fall back to the construction-time key, else resolve
      // ANTHROPIC_API_KEY through the credential authority (env → config → op://),
      // so even the native fallback is sourced from the single layer. Either
      // source then goes through the SAME shape predicate as the swap above
      // (#641 step 4): an oat token writes `authorization: Bearer`, never
      // x-api-key.
      let fallbackKey = this.apiKey;
      if (!fallbackKey) {
        const auth = await credentials.getRequestAuth("native-anthropic", { model: target });
        // The authority shapes the credential — read BOTH header forms.
        fallbackKey = nativeCredentialFromAuthority(auth.headers) ?? "";
      }
      // The stored key is trusted on the same basis as a swap substitution,
      // so the #296 refusal exempts it.
      credentialSubstituted = writeNativeCredential(headers, fallbackKey);
    }

    // #296 — the credential state that would now leave for api.anthropic.com
    // is either absent (shape A: the swap removed the client's token and there
    // is no stored key to substitute) or foreign (shape B: a Bearer belonging
    // to another party, about to be handed to a third party). Refuse locally,
    // labeled, zero upstream fetch. An sk-ant-* credential and the
    // substituted-key paths stay untouched.
    const refusalShape = nativeCredentialRefusalShape(headers, credentialSubstituted);
    if (refusalShape) {
      log(
        `[Native] refused — no Anthropic credential to send (shape=${refusalShape}, model=${target})`,
        true
      );
      return nativeCredentialRefusalResponse(target);
    }

    // #305 — mixed credentials: a FOREIGN credential riding beside an
    // Anthropic-shaped one is stripped, never forwarded. The sk-ant-
    // credential still authenticates, so the authorized lane survives
    // whatever AC 1 measures; the foreign token never leaves.
    const strippedForeign = stripForeignCredentialBesideAnthropic(headers);
    if (strippedForeign.length > 0) {
      log(
        `[Native] stripped foreign credential beside Anthropic credential (header=${strippedForeign.join(",")}, model=${target})`,
        true
      );
    }

    if (originalHeaders["anthropic-beta"]) {
      const incomingBeta = originalHeaders["anthropic-beta"];
      if (advisorSwapped) {
        // When we swap the advisor tool we must also strip the matching beta
        // flag; otherwise Anthropic rejects the request (beta enabled but no
        // matching server tool declared).
        const { stripped, changed } = stripAdvisorBeta(incomingBeta);
        if (changed) {
          log(
            `[Native][advisor-swap] stripped advisor-tool beta; before=${incomingBeta} after=${stripped ?? "(empty)"}`
          );
          logAdvisorEvent(loadAdvisorSwapConfig(this.advisorModels, this.advisorCollector), {
            kind: "beta_stripped",
            before: incomingBeta,
            after: stripped ?? "",
          });
        }
        if (stripped) headers["anthropic-beta"] = stripped;
      } else {
        headers["anthropic-beta"] = incomingBeta;
      }
    }

    // Register every credential value this request sends (the inbound Claude
    // bearer or key passed through, or the fallback key) on the request's
    // signing lease, for EVERY native request: the lease lives until the body
    // has been delivered or cancelled (`releaseWhenBodyEnds`), so each log line
    // and each echoed error below is redacted against them. The advisor
    // decorator registers the inbound values only on a turn with pending advisor
    // results; an ordinary native turn had an empty lease.
    addSigningSecrets(c, credentialValuesFromRequest(headers));

    // Execute fetch
    // #780: the abort controller reaches the fetch so a client cancel can end
    // the upstream turn instead of letting it run (and bill) to completion.
    // #909 — gzip the request body toward api.anthropic.com (capability proven:
    // Claude Code itself sends gzipped bodies in production — anthropics/
    // claude-code#103218; our credential-free probe showed no regression: the
    // 401 auth answer is identical plain vs gzipped). Kill switch and floor
    // live in upstream-compression.ts.
    const upstreamAbort = new AbortController();
    try {
      const wireBody = compressUpstreamRequestBody({
        capability: "gzip",
        headers,
        body: JSON.stringify(payload),
        label: `Anthropic-native ${String(payload?.model ?? "claude")}`,
      });
      const anthropicResponse = await fetch(`${this.baseUrl}/v1/messages`, {
        method: "POST",
        headers,
        body: wireBody,
        signal: upstreamAbort.signal,
      });

      const contentType = anthropicResponse.headers.get("content-type") || "";

      // Handle streaming
      if (contentType.includes("text/event-stream")) {
        log("[Native] Streaming response detected");
        // Capture pipeline (#641 blocker-2 port) — reqN frozen at ingestion so
        // the resp-* file pairs with its req-* under concurrency. The tap sits
        // on the controller override: v14's passthrough re-encodes and redacts
        // events before forwarding, so the capture holds exactly the bytes the
        // client received (main taps the raw upstream, which IS what its client
        // receives — same invariant, adapted to this wire).
        const cap = createResponseCapture("native", target, true, requestNumberFor(c.req));
        // A downstream cancel cancels this reader and waits for the loop below
        // (which logs the whole stream at its end) before it resolves.
        const upstream: UpstreamReaderSlot = {};
        let cancelled = false;
        const streamResponse = c.body(
          new ReadableStream(
            cancelEndsUpstreamWork<Uint8Array>(upstream, {
              async start(controller) {
                // Mirror every outgoing byte into the response capture.
                const _origEnqueue = controller.enqueue.bind(controller);
                controller.enqueue = ((chunk: any) => {
                  cap.tap(chunk);
                  return _origEnqueue(chunk);
                }) as typeof controller.enqueue;
                const reader = anthropicResponse.body?.getReader();
                if (!reader) throw new Error("No reader");
                upstream.reader = reader;

                const decoder = new TextDecoder();
                const encoder = new TextEncoder();
                // Bytes after the last newline, held until their line completes.
                let pending = "";
                // The complete lines of the current SSE event, held until its
                // blank separator: SSE fixes an event's type only at dispatch,
                // and `event:` may legally FOLLOW the `data:` it names, so no
                // line of an event can be forwarded before the whole event is
                // known (redactSseErrorEvent).
                let held: string[] = [];
                let eventLog = "";

                const forward = (lines: string[], text: string) => {
                  for (const line of lines) if (line.trim()) eventLog += `${line}\n`;
                  if (cancelled || !text) return;
                  controller.enqueue(encoder.encode(text));
                };
                // Forward the held event, plus `tail` (bytes with no newline
                // yet, only at the end of the stream). Every held line had its
                // own "\n", so the framing is rebuilt byte for byte.
                const flushHeld = (tail = "") => {
                  if (held.length === 0 && !tail) return;
                  const lines = redactSseErrorEvent(tail ? [...held, tail] : held);
                  held = [];
                  forward(lines, tail ? lines.join("\n") : `${lines.join("\n")}\n`);
                };

                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    const text = pending + decoder.decode(value, { stream: true });
                    const cut = text.lastIndexOf("\n");
                    if (cut < 0) {
                      pending = text;
                      continue;
                    }
                    pending = text.slice(cut + 1);
                    // Each complete event in this chunk is forwarded as soon as
                    // its blank separator arrives; an unfinished one stays held.
                    const lines: string[] = [];
                    let out = "";
                    for (const line of text.slice(0, cut).split("\n")) {
                      // #317: the terminal message_delta carries the upstream
                      // usage — feed the per-session budget counter. The sink
                      // takes the max per attempt, so this is idempotent and
                      // tolerant of an earlier partial usage line.
                      if (line.includes('"output_tokens"')) {
                        for (const m of line.matchAll(/"output_tokens"\s*:\s*(\d+)/g)) {
                          recordSessionBudgetOutput(c.req.raw, Number(m[1]));
                          // #1055 g2 — the same report feeds the harness-lane ledger.
                          recordLaneBudgetOutput(c.req.raw, Number(m[1]));
                        }
                      }
                      held.push(line);
                      if (line === "" || line === "\r") {
                        const event = redactSseErrorEvent(held);
                        held = [];
                        lines.push(...event);
                        out += `${event.join("\n")}\n`;
                      }
                    }
                    forward(lines, out);
                  }
                  flushHeld(pending + decoder.decode());
                  if (eventLog) log(eventLog);
                  cap.note("reader done");
                  cap.done(
                    cancelled
                      ? { closed: false, reason: "client-cancel" }
                      : { closed: true, reason: "done" }
                  );
                  if (!cancelled) controller.close();
                } catch (e) {
                  // The lines already read are forwarded, as they were before
                  // events were held; the incomplete line is dropped.
                  try {
                    flushHeld();
                  } catch {}
                  if (eventLog) log(eventLog);
                  log(`[Native] Stream Error: ${redactForClient(String(e))}`);
                  cap.note(`stream error: ${String(e)}`);
                  cap.done({ closed: !cancelled, reason: "error", err: String(e) });
                  if (!cancelled) {
                    try {
                      controller.close();
                    } catch {}
                  }
                }
              },
              // Downstream went away: nothing more is enqueued, and the loop
              // above still logs what it read before cancelEndsUpstreamWork
              // resolves the cancel.
              cancel() {
                cancelled = true;
                // Capture pipeline: client abort — `closed=false` in the [resp]
                // marker (idempotent with the loop-end call above).
                cap.done({ closed: false, reason: "client-cancel" });
              },
            })
          ),
          {
            headers: {
              "Content-Type": contentType,
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "anthropic-version": "2023-06-01",
            },
          }
        );
        // #1128: the concrete is `target` — post-pin payload.model, the same
        // string the native capture records (createResponseCapture above).
        setServedModel(streamResponse, target);
        return streamResponse;
      }

      // Handle JSON. A non-success body is upstream text that may echo the
      // request's credential, so it is redacted before it is logged or returned;
      // a success body is parsed exactly as it arrived.
      const raw = await anthropicResponse.text();
      if (!anthropicResponse.ok) {
        // Capture pipeline: durable trace of the refusal body. The redacted
        // echo below is for the client; the capture dir is the local, trusted
        // side — same split as main's appendUpstreamError site (without this,
        // a native quota wall left no durable trace).
        appendUpstreamError({
          model: target,
          provider: "Anthropic (native)",
          status: anthropicResponse.status,
          body: raw,
        });
      }
      const data = JSON.parse(anthropicResponse.ok ? raw : redactForClient(raw));
      // #317: non-streaming native usage feeds the session budget too.
      {
        const n = Number((data as any)?.usage?.output_tokens);
        if (Number.isFinite(n) && n > 0) {
          recordSessionBudgetOutput(c.req.raw, n);
          // #1055 g2 — the same report feeds the harness-lane ledger.
          recordLaneBudgetOutput(c.req.raw, n);
        }
      }
      log("\n=== [NATIVE] Response ===");
      log(JSON.stringify(data, null, 2));

      const responseHeaders: Record<string, string> = { "Content-Type": "application/json" };
      if (anthropicResponse.headers.has("anthropic-version")) {
        responseHeaders["anthropic-version"] = anthropicResponse.headers.get("anthropic-version")!;
      }

      const jsonResponse = c.json(data, {
        status: anthropicResponse.status as any,
        headers: responseHeaders,
      });
      setServedModel(jsonResponse, target); // #1128: the concrete that served — post-pin payload.model
      return jsonResponse;
    } catch (error) {
      const message = redactForClient(String(error));
      log(`[Native] Fetch Error: ${message}`);
      return c.json(wrapAnthropicError(500, message), 500);
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: the Messages API payload is untyped at this layer
  private async applyRequestHooks(c: Context, payload: any): Promise<any> {
    const hooks = requestHooksOf(c);
    if (!hooks || !payload || typeof payload !== "object") return payload;
    const view = { ...payload };
    const model = typeof payload.model === "string" ? payload.model : "";
    const scope = await hooks.beginAttempt(c, {
      claudeRequest: view,
      route: { modelId: model, provider: "anthropic", native: true },
      model,
      stream: payload.stream === true,
    });
    if (scope.hasToolDescriptionWork) {
      // Stage B replaces ELEMENTS of the array it is given; this one may still
      // be the shared payload's own. With no tools at all the actions are
      // journaled `unknown_tool` and the payload keeps having no `tools`.
      if (Array.isArray(view.tools)) view.tools = [...view.tools];
      scope.applyToolDescriptions(Array.isArray(view.tools) ? view.tools : [], null);
    }
    return view;
  }

  async shutdown(): Promise<void> {
    // No state to clean up
  }
}
