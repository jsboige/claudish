/**
 * Stdout marker line builders — the traffic-format contract's single source
 * (claudish #72 grain 1, roo-extensions #3391 mirror).
 *
 * `docker logs` stdout is the wire two consumer families parse:
 *  - the MCP tool `claudish_traffic` (roo-state-manager,
 *    mcps/internal/servers/roo-state-manager/src/tools/claudish-traffic.ts)
 *    field-parses `[Request]` lines and lifecycle banners;
 *  - the traffic-*.ps1 scripts and every ad-hoc `grep '\[ttft\]'` count/join
 *    `[resp]` / `[ttft]` lines, keyed by reqN (request-based attribution only:
 *    these lines carry NO machine=).
 *
 * The `[ttft]` template used to exist as THREE inline copies (openai-sse,
 * anthropic-sse, openai-responses-sse) — identical modulo the parser label,
 * each free to drift alone. They now all call ttftMarkerLine, and the
 * producer-side pinning test (fork/middleware/traffic-format-producer.test.ts)
 * holds builders and `__fixtures__/traffic-format/` files to the exact shape,
 * so a format change fails HERE, in the emitting repo — not in the consumer
 * repo weeks later (the #3391 lesson: the parser lives elsewhere, the breakage
 * must be visible at the producer).
 */

/**
 * #1566 — the trailing flags of the `[ttft]` line. Additive by construction: a
 * streamed answer passes nothing (or a false flag) and its line is
 * byte-identical to the pre-#1566 shape; a flag is appended only when true.
 */
export interface TtftMarkerFlags {
  /**
   * The client asked for a buffered answer (`stream` absent or not `true`).
   * The upstream stream this line measures was never forwarded as it arrived:
   * ComposedHandler collects it into one JSON `message`
   * (`collectAnthropicSseToMessage`). The upstream is still driven in streaming
   * mode, so the marker fires exactly as for a streamed answer — which is why
   * the line needed to say it. Without the flag a local sync answer read as a
   * relayed stream: on a NOMINAL sidecar a header-deadline fallthrough is
   * served LOCALLY and still logs `[ttft] openai` for a client that never
   * asked to stream (#1566 class 2).
   */
  sync?: boolean;
}

/**
 * First-upstream-event marker. Emitted once per stream, on the first `data:`
 * line the parser sees.
 *
 *   `  [ttft] <label> model=<model> reqN=<n> headers=<hdr>ms firstEvent=<fe>ms total=<hdr+fe>ms[ sync]`
 *
 * - `label` is the PARSER id (openai | anthropic | responses), not the
 *   provider billed — a GLM on the anthropic wire logs `[ttft] anthropic`.
 *   `relay` (#1566 g2) is the one non-parser label: the NOMINAL relay served a
 *   buffered forward, so no local parser ran.
 * - `headers` is dispatch → upstream response headers; `-1` means "not
 *   measured" and MUST also force `total=-1` (never a bogus sum with -1).
 * - On a NOMINAL relay these are the ONLY per-request volume lines (a forwarded
 *   request writes no capture and no [Request] line) — the field order and
 *   units are load-bearing for every latency histogram built from them.
 * - ` sync` (#1566) is the ONE optional token, always LAST: every reader that
 *   ignores it keeps parsing the line exactly as before. Absent = the answer
 *   was streamed to the client — or the line was written by an image built
 *   before #1566. It says the client received a BUFFERED answer, so on a parser
 *   label it marks a LOCAL sync serving (a header-deadline fallthrough logs
 *   `[ttft] openai … sync`), and on `relay` a buffered forward served by the
 *   hub. Both are local *servings* of a buffered body; only the label tells
 *   which process produced it.
 */
export function ttftMarkerLine(
  label: string,
  model: string,
  reqN: number,
  headerLatencyMs: number | null | undefined,
  firstEventMs: number,
  flags?: TtftMarkerFlags
): string {
  const hdr = headerLatencyMs ?? -1;
  return `  [ttft] ${label} model=${model} reqN=${reqN} headers=${hdr}ms firstEvent=${firstEventMs}ms total=${
    hdr >= 0 ? hdr + firstEventMs : -1
  }ms${flags?.sync === true ? " sync" : ""}\n`;
}

/**
 * Stream-close marker, emitted by createResponseCapture.done() BEFORE the
 * capture write is dispatched (it is the real-time hang signal: a [Request]
 * line whose [resp] never appears means the parser loop never reached close).
 *
 *   `  [resp] <label> model=<model> reqN=<n> events~=<e> bytes=<b> closed=<c> stop=<s> <ms>ms -> <file>`
 *
 * - `closed`/`stop` fall back to `?` when done() carried no value — `?` is a
 *   meaning ("the stream ended without one"), never a bug.
 * - `stop=client-cancel` (closed=false) is how a client abort closes out.
 * - `file` is the in-container capture path; the scripts join req-*↔resp-* by
 *   (pid, reqN), never by parsing this filename.
 */
export function respMarkerLine(
  label: string,
  model: string,
  reqNumber: number,
  events: number,
  bytes: number,
  closed: unknown,
  stopReason: unknown,
  elapsedMs: number,
  file: string
): string {
  return `  [resp] ${label} model=${model} reqN=${reqNumber} events~=${events} bytes=${bytes} closed=${closed} stop=${stopReason} ${elapsedMs}ms -> ${file}\n`;
}

/**
 * Upstream wall line — the candidate half of the two-pass client-error
 * instrument (`docs/reference/traffic-analysis.md` §"Client-visible final
 * errors"). One line per walled upstream step, so on its own it answers "how
 * many walls did we hit", NEVER "how many clients got an error" — the walk is
 * the recovery, and only the absence of a closing `[resp]` makes it a client
 * error.
 *
 *   `Error [<provider>]: HTTP <status> reqN=<n>. <hint>`
 *
 * - NO leading spaces and NO `[claudish] ` prefix: `logStderr` adds both
 *   (`process.stderr.write(\`[claudish] ${message}\n\`)`).
 * - `reqN` is the SAME per-request number `[ttft]`/`[resp]` carry, resolved
 *   from the raw Request at the call site (`requestNumberFor`). That is what
 *   makes pass 2 an exact join (`Error … reqN=K` ↔ `[resp] … reqN=K`) instead
 *   of a temporal adjacency reading — adjacency is only opposable where
 *   interleaving is visible (#601).
 * - This one is emitted on **stderr**, unlike the two markers on stdout: both
 *   streams are interleaved by `docker logs`, which is the wire the instrument
 *   reads.
 */
export function wallMarkerLine(
  providerDisplayName: string,
  status: number,
  reqNumber: number,
  hint: string
): string {
  return `Error [${providerDisplayName}]: HTTP ${status} reqN=${reqNumber}. ${hint}`;
}

/**
 * #1208: the Responses lane's reasoning tally — emitted once per stream at close
 * (`  [ResponsesSSE] REASONING model=<model> reqN=<n> items=<k> encrypted=<e> encChars=<c> summary=<s> replayed=<r>`).
 *
 * Answers a question the `resp-*.sse` capture CANNOT: that file is the parser's
 * OUTPUT (Anthropic frames), so a reasoning item — and any `encrypted_content`
 * a backend puts on it — never reaches it. This line counts the RAW upstream
 * events while they are in hand: `items` reasoning items observed (deduped by
 * id when the wire states one), `encrypted` how many carried a non-empty
 * `encrypted_content`, `encChars` their total length, `summary` the
 * reasoning_summary deltas seen.
 *
 * Same family and indentation as `[ResponsesSSE] CONTEXT-OVERFLOW`: NOT a
 * `[resp]` line, so traffic-live's /\[resp\]/ count is unchanged.
 *
 * `replayed=<r>` (#1208) closes the round trip the other fields open: those
 * count what the backend GAVE on this stream, this counts the `reasoning` items
 * the REQUEST of this stream sent back with their `encrypted_content`
 * (`countReplayedReasoningItems`). Before the fix every line read `replayed=0`;
 * a first turn of a conversation still does. Read together on a tool loop, the
 * two say whether the reasoning of turn N reached turn N+1.
 */
export function responsesReasoningMarkerLine(
  model: string,
  reqNumber: number,
  items: number,
  encrypted: number,
  encChars: number,
  summary: number,
  replayed: number
): string {
  return `  [ResponsesSSE] REASONING model=${model} reqN=${reqNumber} items=${items} encrypted=${encrypted} encChars=${encChars} summary=${summary} replayed=${replayed}\n`;
}
