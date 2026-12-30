# OpenAI-Compatible Ingress (`/v1/chat/completions`)

Decision layer: `CLAUDE.md` § "OpenAI-Compatible Ingress". This file holds the translation detail.

Anthropic is the **native** ingress (`/v1/messages`). `POST /v1/chat/completions` is a **translated**
ingress: an OpenAI-format request is converted to Anthropic shape, run through the **same** routing
pipeline (`getHandlerForRequest` → `ComposedHandler.handle`), and the response translated back to
OpenAI wire shape. Everything the Anthropic path earns — routing cascade, budget failover,
accounting, leak policy — the OpenAI path inherits for free. A consumer flips onto the hub by
changing `base_url` alone.

## Request converter

`handlers/shared/format/openai-request-to-anthropic.ts`:

| OpenAI | Anthropic |
|---|---|
| `system` / `developer` role | top-level `system` field |
| `user` (string, or parts incl. `image_url`) | content blocks |
| assistant `tool_calls` | `tool_use` blocks |
| assistant `reasoning_content` | `thinking` blocks |
| `tool` role | `tool_result` |
| function tools | `input_schema` |
| `tool_choice` | mapped |
| `enable_thinking` / `chat_template_kwargs.enable_thinking` / `reasoning_effort` | `thinking` object — see #435 below |
| `response_format` | *(no Anthropic field)* — carried to a custom OpenAI-wire endpoint, see #1993 below |
| *(absent)* `max_tokens` | defaulted to 16 384 (#2069); `CLAUDISH_OPENAI_INGRESS_MAX_TOKENS` overrides it |

### Absent output cap on v15 (#2069)

When neither OpenAI limit field is numeric, the converter inserts 16 384; a positive whole
number in `CLAUDISH_OPENAI_INGRESS_MAX_TOKENS` replaces that default per request. Invalid or
empty values fall back to 16 384. Either client-supplied numeric field still takes precedence.
This is a ceiling, not a reservation. The compose environment must include the knob at container
creation; changing a compose value requires a recreate.

On the composed path, the ingress marks its placeholder in request context. After request hooks,
the handler bounds that placeholder by a known catalog output ceiling and by the remaining room
in a stated or declared context window, when available. As on main, a remaining-window bound
below `min(requested, 4096)` is not applied: the refusal/recovery path remains responsible.
If a hook has changed the placeholder, the bound is not applied. The request's own numeric limit
is never treated as a placeholder. This is narrower than main's #431/#441 clamps, which also
bound client-supplied limits; the native path is not bounded by this handler. Unknown limits and
the below-floor band can still be refused by an upstream; set the knob to 4096 to restore the
previous default.

## Request-side thinking controls (#435)

vLLM-style `enable_thinking` (top level, or under `chat_template_kwargs`) and OpenAI's
`reasoning_effort` were **silently dropped** by the converter until #435: the reasoning decision
fell to the served dialect's policy (`CLAUDISH_GLM_THINKING` passthrough by default = GLM thinks;
`CLAUDISH_QWEN_THINKING` disabled) and the client's ask never reached `prepareRequest`. They now
map onto the house `thinking` object — the seam every dialect already consults
(`originalRequest.thinking`):

| Client field | Mapped shape |
|---|---|
| `enable_thinking: false` | `{type: "disabled"}` |
| `enable_thinking: true` | `{type: "enabled", budget_tokens: 2048}` |
| `reasoning_effort: minimal/low/medium/high` | `{type: "enabled", budget_tokens: 2000/8000/24000/32000}` |

- Top-level `enable_thinking` wins over the `chat_template_kwargs` spelling; an unknown
  `reasoning_effort` value is ignored (no partial mapping); no controls → no `thinking` field
  (pre-#435 behavior).
- The effort ladder is the exact inverse of `openai-api-format.ts`'s budget→effort map, so an
  o1/o3 round trip (`reasoning_effort` in, budget back out) is stable.
- **Budget legality**: an enabled block always carries `budget_tokens ≥ 1024` (native Anthropic
  floor) and `< max_tokens` (Qwen requirement). Against a **client-sent** `max_tokens` the budget
  clamps into it; against **our placeholder** (16 384 by default) it instead *raises* it to
  `budget + 1` when necessary — clamping "high" (32000) would invert the ask downstream.
  No room for a legal block (tiny `max_tokens`) → the mapping is skipped; dialect policy decides.

**Downstream fates** (dialect `prepareRequest`): GLM openai wire forwards `{type:"disabled"}`
verbatim and reduces an enabled block to its binary `{type:"enabled"}`; Qwen maps to
`enable_thinking` + `thinking_budget` (openai wire) or keeps the native object (anthropic wire);
o1/o3 remaps budget → `reasoning_effort`. `#435` also fixed the Qwen openai-wire passthrough,
which mapped *any* `originalRequest.thinking` to `enable_thinking: true` — inverting an explicit
disabled ask.

### The outbound writer: which client controls actually reach the endpoint (#783)

The ingress half above is necessary but not sufficient — a `{type:"disabled"}` block still has to
reach the endpoint *in the form that endpoint reads*. Until #783 no code wrote vLLM's form
(`chat_template_kwargs.enable_thinking`): a model served by an endpoint with **no dialect** —
`swift-1.5-27b` on `vllm-myia`, whose id matches no model family — had the block silently dropped,
and the engine's template default (**thinking ON**) applied. Measured symptom: a client asking for
no reasoning received 135 chars of it, blocking 6 sk-agent agents on web2.

`composed-handler.ts` step 5a-bis now writes the off-switch, **last**, on the OpenAI wire:

- The predicate is **"the ask would otherwise be LOST"**, never "the client asked". If the payload
  already carries a form its endpoint reads — top-level `enable_thinking` (Qwen/DashScope), the
  binary `thinking` object (GLM, MiniMax), or an operator-supplied `chat_template_kwargs.
  enable_thinking` from the endpoint's extra payload fields — the adapter keeps **full ownership**
  and nothing is added. Two spellings of one intent on the same wire is how a contradiction is
  born (the 2026-08-19 `reasoning_effort` + `thinking_budget` 400).
- Sibling `chat_template_kwargs` keys are preserved, so `effortTarget`'s
  `reasoning_effort` (#667) survives alongside it.
- **Strict-schema backends are skipped** (`omitReasoningContent`, the Mistral `422
  extra_forbidden` family): they reject unknown top-level fields, and a reasoning preference is
  never worth failing a turn over.
- The Anthropic wire is untouched — there the block *is* the native form.

Pins: `composed-handler-thinking-off.test.ts` (8 cases: the mapping, sibling preservation, the
three ownership owners — top-level switch, binary `thinking`, operator-pinned
`chat_template_kwargs` — no-ask/enabled no-op, strict-schema skip, anthropic wire). Each
ownership disjunct has its own pin **and its own red under mutation**: removing
`payload.thinking !== undefined` turns AC3b red — and that disjunct is what excludes the two
reachable non-vLLM OpenAI-wire targets, **DeepSeek** (its dialect writes
`request.thinking={type:"disabled"}` for a client off-switch, `deepseek-model-dialect.ts`) and
**OpenRouter** (its format passes `claudeRequest.thinking` through verbatim), including every
DeepSeek PAYG substitution the cascade's last step makes. An operator-pinned
`chat_template_kwargs.enable_thinking` wins over a contradicting client ask — the #667 "what the
operator armed is not clobbered downstream" doctrine; note a `false`-valued fixture cannot pin
this (the rewrite is idempotent) — the pin carries `true` on purpose. `#667`'s AC4 pin was
narrowed to what it actually asks — no `reasoning_effort` on a disabled block — since the object
itself may now legitimately carry `enable_thinking`.

**Still open on this path**: `swift-1.5-27b-no-thinking` answering **403 "not served on this
proxy"** (symptom 2 of #783) is a *routing/catalog* question, not a translation one — that id must
be checked against the catalog and the inbound-key allowlist (§7.6) on the seat that serves it.

**Measured on the real lane (2026-10-11)**, probe proxy → hub `/v1/messages` → sonnet nominal
`gc@glm-5.3`, prompt `"Reponds exactement: ok"`, `max_tokens: 200`: no controls → **36 completion
tokens, 131 chars of `reasoning_content`**; `enable_thinking: false` → **3 completion tokens,
reasoning absent** — the 37→3 shape of the 2026-08-20 probe of record, end to end through the
ingress. Pins: `openai-request-to-anthropic.test.ts` (mapping matrix),
`qwen-model-dialect.test.ts` + `glm-model-dialect.test.ts` (dialect ends).

## A tool's `strict` (#2027)

Two halves, ported from `main`: the default (#2028) and its carriage through this ingress (#2038).

**The default.** The Responses backend normalizes an absent `strict` to strict mode, and Bash then
comes back with every optional field required, so the model fills in `run_in_background`. A function
tool that carries none of its own now leaves with `strict: false`; one that carries a value keeps it
(inside `function` first, else on the envelope). `CLAUDISH_CODEX_TOOL_STRICT_FALSE=0` restores the
previous wire, with no `strict` key; read per request. Measured on `main` for #2027, on paired
`response.created` captures: omitting `strict` yielded 19/23 strict tools and five required Bash
fields; `strict: false` yielded 0/23 and only `command`.

**The carriage.** The Anthropic tool shape has no `strict`, so the converter drops it: on
`/v1/chat/completions` the default alone turned a tool the client had marked strict into a lax one
(measured 27/12 on `main`, `60f04e2a7`). Same carriage as the `response_format` field below: the
route puts the client's `tools` in the Hono Context (`CLIENT_TOOLS_CONTEXT_KEY`), `ComposedHandler`
hands them to the adapter beside the body under a Symbol key (`CLIENT_OPENAI_TOOLS` — never
serialized), and the Responses adapter uses the value the client wrote for a rebuilt tool that
carries none of its own: by name, inside `function` first, else on the envelope, by presence. A
rebuilt tool's own value wins, and no other wire changes. The hand-off is read from the Context
AFTER the raw `providerRequest` hook stage (step 3b), not before: that stage commits a
`structuredClone` copy of the request, and a clone drops Symbol keys — a stage v15 has and `main`
does not (a no-op hook committed would otherwise turn a `strict` the client wrote into the default).

Pins: `proxy-server-codex-tool-strict-route.test.ts` (T1–T7 both ingresses; the native lane carries
no trace; T8 the committed raw hook), `codex-tool-strict.test.ts` and
`openai-request-to-anthropic.test.ts`. The turn-note half of main's #2028
(`CLAUDISH_CODEX_TURN_NOTE`) is not on this base: it carries no persistence note (#1751 is
main-only).

## Structured outputs: `response_format` (#1993)

Until #1993 the converter never read `response_format`: a `json_schema` ask was answered in free
text, HTTP 200, with no log line. The Anthropic request shape has no such field, so the route reads
it off the original OpenAI body, puts it in the Hono Context (`CLIENT_RESPONSE_FORMAT_CONTEXT_KEY`),
and `ComposedHandler`'s step **5a-quater** writes it back. The converted body is unchanged.

| Lane that serves the attempt | `response_format` |
|---|---|
| Custom endpoint on the OpenAI wire (`openai` simple or complex, `litellm`) | written verbatim |
| Any other wire (Anthropic, native lane included; Codex Responses, Gemini, Ollama) | not sent, one `[ResponseFormat]` console line |
| Built-in provider on the OpenAI wire (`oai@`, `or@`, `glm@`, `gc@`, `ds@`, …) | not sent, one `[ResponseFormat]` console line |

- **The answer is never refused.** Where the field is not sent, the request is served and THAT
  ATTEMPT answers unconstrained — a later cascade step may carry the field (#1999); the console
  line is the only trace of it, and there is no schema emulation on the other wires.
- **Built-in providers are left out by the lane marker** (`customOpenaiEndpoint`, set by the
  custom-endpoint loader only), although some of them accept the field: sending it to one of them
  is a separate decision, per provider.
- **Strict-schema endpoints (`omitReasoningContent`) receive it**: it is a standard OpenAI field,
  not a house extension like `chat_template_kwargs`.
- **Shape**: an object whose `type` is `text`, `json_object` or `json_schema`. Anything else is
  dropped with one console line; absent or `null` is silent. The schema itself is not validated
  here — the engine judges it.
- **Cascade and fallback**: judged per attempt, on the handler that serves. A walk from the local
  engine onto an Anthropic-wire step does not carry the field.
- **Native lane**: a `claude-*` id served natively goes through `NativeHandler`, not the pipeline;
  it writes the same console line before the upstream call.
- **Relay**: a sidecar forwards the raw OpenAI body to the hub's same route, so it needs nothing.

**With `tools`** (#1999; measured 25/12 on the hub at `e498b4cc5`, `swift-1.5-27b`, not streamed
unless said; the schema was in no prompt):

| Call | n | Result |
|---|---|---|
| `response_format` json_schema, no `tools` | 9 | 9 valid against the schema |
| same, `stream: true` | 1 | reassembled text valid |
| `tools` + `response_format`, first turn, default tool choice | 1 | `finish_reason: tool_calls`, with free text beside the call |
| `tools` + `response_format`, turn after the tool result | 3 | 3 valid |
| `tools` + `tool_choice: "none"` + `response_format` | 3 | 3 free text, `finish_reason: stop`, no tool call |

The last row is not a conversion loss: the proxy puts `tools`, `tool_choice: "none"` and
`response_format` on the engine wire together (route test in
`proxy-server-openai-ingress-response-format.test.ts`).

**The layer is the engine, measured directly** (30/12, ai-01 — the engine the hub reaches at
`http://192.168.0.47:5002/v1`, `swift-1.5-27b`, `max_tokens` 2048, the same body, NO proxy in the
path: the call went to the engine with the key this seat's own claudish config holds):

| Call | n | Result |
|---|---|---|
| `response_format` json_schema, no `tools` (the control) | 3 | **3 valid** against the schema, `finish_reason: stop` |
| `tools` + `tool_choice: "none"` + `response_format` | 3 | **0 valid**: free text (`Checking whether 17 is prime — I'll look it up now.`), `finish_reason: stop`, no tool call |
| `tools` (default tool choice) + `response_format` | 3 | 3 `finish_reason: tool_calls` — a turn that ends in a tool call is not the final answer |

The constraint reaches the engine and the engine does not hold the answer to it on that shape: the
proxy loses nothing. A caller that needs the schema on such a turn omits `tools`. A turn that ends
in a tool call is not the final answer, and the text beside the call is not held to the schema.

⚠ Measured on the same engine the same day: `chat_template_kwargs.reasoning_effort: "disabled"` is
refused with HTTP 400 (`Unsupported reasoning_effort: disabled. Expected one of: low, medium,
high, xhigh`) — the engine's own spelling for "no thinking" is not the house one (#1872).

**Thinking and the schema** (measured 25/12 on the local engine behind `swift-1.5-27b`, thinking
left on, `max_tokens` 4096, one primality question): the schema constrains the answer only.
`reasoning_content` stays free prose of the same order as without the field, and `content`
conforms, streamed (reassembled deltas) and not — 4 calls of 4 direct to the engine and 4 of 4
through this proxy; the same 4 calls through the proxy without the change: 0 of 4. The client's
value is therefore sent as is, whatever the thinking setting.

Pins: `proxy-server-openai-ingress-response-format.test.ts` (route level: verbatim write, shape,
each excluded lane, native lane included, cascade walk, relay forward).

## The engine's own depth knob: `chat_template_kwargs.reasoning_effort` (#1872)

A client that writes `chat_template_kwargs.reasoning_effort` names the **engine's** depth knob (vLLM
and its kin), not OpenAI's budget knob. The converter folds only the top-level `reasoning_effort`
into the house `thinking` budget (#435), so the nested field was dropped at the edge and the engine
applied its own default — measured 22/12 on `main`: 296 output tokens through the hub against 117
for the same ask direct. Port of main's #1895.

**The carriage** is the one above: the route reads the value off the original OpenAI body, puts it
in the Hono Context (`CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY`), and `ComposedHandler`'s
step **5a-ter** writes it back at the path the client named. The converted body is unchanged on
every lane.

| Lane that serves the attempt | the client's depth |
|---|---|
| Custom endpoint on the OpenAI wire (`openai` simple or complex, `litellm`) | written verbatim |
| Custom endpoint on another wire (`streamFormat: "anthropic-sse"`, Anthropic transport) | not written, silent |
| Built-in provider on the OpenAI wire (`oai@`, `or@`, `glm@`, `gc@`, `ds@`, …) | not written, silent |
| Native lane (`claude-*` served by `NativeHandler`) | not written — no key is ever set |
| Endpoint with `omitReasoningContent` (strict schema) | not written: `chat_template_kwargs` is a house extension, unlike `response_format` |

- **Accepted levels**: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, exactly as spelled. Anything
  else is dropped with one `[Effort]` console line that names the value's JS type, never its
  content (#1999); the request is still served and the engine's default applies. `HIGH` is unknown:
  rewriting a client's value is how a proxy starts answering a question nobody asked.
- **No console line when the lane does not take it** — unlike `response_format`: a depth the engine
  did not receive has no observable signature to confuse it with, and the strict-schema and wire
  skips are the same class of "this lane does not speak that field".
- **Precedence**: a value already on the wire wins, then the client's value, then
  `--model-params` last (the operator's word). The "already on the wire" case is step 5w: an
  endpoint that declares `reasoning.effort.path` at that pointer had its mapping written first.
- **The lane marker is `customOpenaiEndpoint`**, renamed from `forwardsResponseFormat` in this
  port: two carried fields share one lane, and the old name had outgrown itself. On `main` the same
  lane is the presence of `reasoningEffortKnob`.

**What this port does NOT carry, and why.** Main's #1895 stands on two option-shaped seams that
this branch does not have — `effortTarget` (#667: the client's effort onto
`chat_template_kwargs.reasoning_effort`) and the thinking-off switch (#783: `enable_thinking:
false`), plus its own `reasoningEffortOff`. On this base a custom endpoint **declares its wire**
(`declared-wire.ts`), and step 5w shapes the request from that declaration, so the same behaviours
are config, not code:

| What main does with an option | what this base does with a declaration |
|---|---|
| `effortTarget: "chat_template_kwargs.reasoning_effort"` (#667) | `wire.reasoning.effort.path: "/chat_template_kwargs/reasoning_effort"` (and `values`, the endpoint's own levels) |
| thinking off → `enable_thinking: false` (#783) | `wire.reasoning.disable: [{ path: "/chat_template_kwargs/enable_thinking", value: false }]` |
| `reasoningEffortOff: "low"` (#1872: thinking off is a depth) | `wire.reasoning.disable: [{ path: "/chat_template_kwargs/reasoning_effort", value: "low" }]` |

The two `disable` rows are green on the base without this port (D2, D3 below); the first one is
not, because until the port the field never arrived at the declared pointer (D1).

**A known limit, stated.** A client that sends BOTH a depth and `enable_thinking: false` to an
endpoint that declares nothing gets only the depth on this base (R6): the off-switch is the
endpoint's declaration. Declare it, as the table above shows.

Pins: `proxy-server-openai-ingress-reasoning-effort.test.ts` (route level: R1–R10 each lane; D1–D3
the declared wire), `composed-handler-reasoning-effort-1872.test.ts` (handler level, U1–U8: each
conjunct of the gate, the verbatim write, the precedence). The `test.skip` entries of
`composed-handler-thinking-off.test.ts` and `composed-handler-effort-mapping.test.ts` stay skipped:
they pin main's option seams, which this port does not introduce.

## Response translators

`handlers/shared/anthropic-to-openai.ts`:

- `anthropicMessageToChatCompletion` — non-streaming: collected message → `chat.completion` JSON,
  computes `total_tokens`.
- `createOpenAIChatStreamFromAnthropic` — streaming: Anthropic SSE → `chat.completion.chunk` SSE,
  terminated by `data: [DONE]`.

`thinking` blocks surface as `reasoning_content` (the OpenAI extension DeepSeek and GLM use).
`stop_reason` maps to `finish_reason`: `end_turn`/`stop_sequence` → `stop`, `tool_use` →
`tool_calls`, `max_tokens` → `length`.

**A reasoning model can spend the whole `max_tokens` budget before any text** (measured
2026-10-22, RSM condensation probe): `/v1/chat/completions` with `model: "claude-sonnet-5-5"`
served by the GLM lane at `max_tokens: 2000` returned **no text with `finish_reason: "length"`**
after 25.6 s: `reasoning_content` is billed out of the same `max_tokens` as `content`, and the
reasoning consumed it all before a text block started. On the JSON (non-streaming) response,
`choices[0].message.content` is then **`null`**; on the streaming response no `content` delta
arrives. A consumer that reads only `content` gets no answer and no error, and one that calls
a string method on it throws. Mitigations: raise `max_tokens`, or send `enable_thinking: false`
or `reasoning_effort` (mapped per #435; honored by the DeepSeek dialect under `passthrough`
since #612). Alternatively, use `/v1/messages`: it shares the same budget, but exhaustion is
*visible* there (a `thinking` block plus `stop_reason: "max_tokens"`).

**Never-hang holds on this path**: a malformed stream degrades to a single terminal chunk plus
`[DONE]` rather than stalling the consumer.

## Failover notices (#229)

On this route a failover notice is **never** written into the
content. It is set as the `x-claudish-failover-notice` response header, whose value is base64 of the
UTF-8 notice text (header values are single-line ASCII; the notice is multi-line markdown). It is
present on both the streaming and the non-streaming response, and a relay passes it through from the hub.
On the streaming path it is present on **every** substituted response of a request that names a
session (#1840): the per-session, per-step dedup belongs to the in-content banner of `/v1/messages`
only. The recovery note stays per-session (once, on either channel, no budget unit spent). A streamed
request without a session gets no notice on this channel here: the anonymous walk notice (#1515) is
not on this line (forward-port #1912).

Why: the notices exist for an agent in the loop, which recalibrates when told its model changed
(#126). A programmatic consumer cannot, and for it a notice in the content IS the answer. Measured
on 2026-09-23: a code-review step whose entire content was the recovery notice over an empty model
output, so an empty-output guard never fired. The route is the default channel
(`noticePolicyForIngress` in `handlers/shared/failover-stream-notice.ts`), chosen by an explicit
contract rather than the user-agent, which drifts with client versions. `/v1/messages` keeps the
in-content notice for the Claude Code agent loop; a programmatic client on `/v1/messages` asks for
the header channel with `x-claudish-notice: header` (#1875) — same header, same content-untouched
rule, streamed or not; any other value or its absence changes nothing. A STREAMED request without a
session stays silent on this channel here (no walk notice, #1515, on this line — #1912); the
non-streaming notice needs no session key.

Route-level pins: `proxy-server-openai-notice.test.ts` (header present, content byte-clean, inert
when nothing is armed) and `proxy-server-notice-header-channel.test.ts` (#1875, `/v1/messages`
opt-in).

A request carrying `x-claudish-no-failover: 1` is never substituted on this route either (#1839): its
nominal answers, or the request is refused — a walled nominal is refused locally as a 429 whose OpenAI
`error.message` is the labeled `[No-failover refusal]` text, with no `x-claudish-failover-notice`. Detail:
`docs/reference/budget-failover.md` §Port to `replatform/v15` — a request can renounce every
substitution; pin: `proxy-server-no-failover-route.test.ts` (N8, N14).

## Relay behavior

`relay.ts` is **path-aware**: a sidecar forwards to the SAME route the client hit, so an OpenAI
request on a sidecar reaches the hub's `/v1/chat/completions` in NOMINAL mode. That preserves the
whole resilience model rather than special-casing one ingress. The deep liveness probe stays on
`/v1/messages`.

## Out of scope (for now)

`/v1/models` discovery · OpenAI web-search tool interception · per-role thinking policy on the
OpenAI path.


---

# Migrated verbatim from the repo-level `CLAUDE.md` (#445 A1, 2026-10-12)

## OpenAI-Compatible Ingress (v7.2+)

`/v1/messages` is the **native** ingress; `POST /v1/chat/completions` is a **translated** one — converted to Anthropic shape, run through the **same** `getHandlerForRequest` → `ComposedHandler.handle` pipeline, then translated back. An OpenAI client (sk-agent, any `AsyncOpenAI` consumer) therefore inherits the routing cascade, budget failover, accounting and leak policy for free, by changing `base_url` alone.

- **Never-hang holds here too**: a malformed stream degrades to a single terminal chunk + `data: [DONE]`. `thinking` blocks surface as `reasoning_content`; `stop_reason` maps to `finish_reason`.
- **Request-side thinking controls are mapped (#435)** — `enable_thinking` (top level or under `chat_template_kwargs`) and `reasoning_effort` land on the house `thinking` object: `false` → `{type:"disabled"}`, `true` → enabled with a 2048 default budget, effort → the inverse of `openai-api-format`'s budget ladder (2000/8000/24000/32000). An enabled block is always legal (≥1024, `< max_tokens`): against a client-sent `max_tokens` it clamps; against our own 4096 placeholder it *raises* the placeholder — clamping "high" to 4095 would invert the ask to "minimal" downstream. Same fix closes the Qwen openai-wire passthrough, which mapped *any* `originalRequest.thinking` to `enable_thinking: true` — the exact inversion of a disabled ask. Measured end-to-end on gc@glm-5.3 via the hub (2026-10-11): 36→3 completion tokens, reasoning gone.
- **A failover notice never rides the content here (#229)** — it arrives in the `x-claudish-failover-notice` response header (base64 of the UTF-8 text), on both the streaming and JSON responses, and the relay passes it through. `/v1/messages` keeps the in-content block 0 for the Claude Code agent loop. The gate is the route (`noticePolicyForIngress`), never a user-agent: a programmatic consumer reading a notice as its answer is how an empty model output passed a code review on 2026-09-23.
- **The relay is path-aware** — a sidecar forwards to the *same* route the client hit, so an OpenAI request reaches the hub's `/v1/chat/completions` in NOMINAL mode and the resilience model is preserved. The deep liveness probe stays on `/v1/messages`.
- Out of scope for now: `/v1/models` discovery, OpenAI web-search interception, per-role thinking policy on this path. Detail: `docs/reference/openai-ingress.md`.
