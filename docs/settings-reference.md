# Claudish Settings Reference

**Session**: dev-research-claudish-settings-20260316-012741-6e25c3bb
**Date**: 2026-03-16
**Status**: COMPLETE
**Sources**: Live codebase investigation (cli.ts, config.ts, model-parser.ts, provider-resolver.ts, auto-route.ts, remote-provider-registry.ts, profile-config.ts, routing-rules.ts, local.ts, vertex-auth.ts, local-queue.ts)

---

## Executive Summary

Claudish is a proxy tool that wraps Claude Code with support for non-Anthropic AI providers. It intercepts Claude Code's API calls and reroutes them to providers like OpenRouter, Google Gemini, OpenAI, MiniMax, Kimi, GLM, and local models (Ollama, LM Studio, vLLM, MLX). Configuration is layered: CLI flags override environment variables, which override profile settings from config files. The routing syntax uses `provider@model[:concurrency]` (v4.0+, preferred) or the legacy `prefix/model` format (still supported, deprecated). Auto-routing selects a provider automatically based on available credentials. The priority chain is configurable via `defaultProvider` (v7.0.0+). The default chain (when no `defaultProvider` is set and only `OPENROUTER_API_KEY` is present) is: OpenCode Zen → provider subscription plan → native API → OpenRouter fallback. LiteLLM is never promoted into that chain automatically — it must be named through `defaultProvider` (see §6.3). Configuration files live at `~/.claudish/config.json` (global) and `.claudish.json` (local/project); local always takes precedence.

---

## 1. CLI Flags and Options

All flags recognized by `parseArgs()` in `packages/cli/src/cli.ts`.

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--model` | `-m` | string | none (prompts interactively) | Model to use. Accepts `provider@model` syntax, legacy `prefix/model`, or bare model name for auto-detection. Repeatable: `<provider>@` with no model lists that provider's models in Claude Code's `/model`, `'<provider>@*'` lists every chat model a gateway serves, and the last full model spec starts the session. See [Listing providers' models in `/model`](#522-listing-providers-models-in-claude-codes-model) |
| `--default-provider` | | string | none | Default provider for auto-routing (v7.0.0+). Overrides env var and config file. Valid: built-in provider names or custom endpoint names |
| `--model-opus` | | string | none | Model for Opus role (planning, complex tasks) |
| `--model-sonnet` | | string | none | Model for Sonnet role (default coding) |
| `--model-haiku` | | string | none | Model for Haiku role (fast tasks, background) |
| `--model-fable` | | string | none | Model for Fable role (version-independent family mapping) |
| `--model-subagent` | | string | none | Model for sub-agents (Task tool) |
| `--port` | | number | random (3000–9000) | Proxy server port |
| `--auto-approve` | `-y` | boolean | false | Skip permission prompts (passes `--dangerously-skip-permissions` to Claude Code) |
| `--no-auto-approve` | | boolean | | Explicitly enable permission prompts (overrides -y) |
| `--dangerous` | | boolean | false | Pass `--dangerouslyDisableSandbox` to Claude Code |
| `--interactive` | `-i` | boolean | auto | Interactive mode (default when no prompt argument given) |
| `--debug` | `-d` | boolean | false | Enable debug logging to `logs/claudish_*.log`; also sets `--log-level debug` unless overridden |
| `--log-level` | | string | `"info"` | Log verbosity: `debug` (full content), `info` (truncated content), `minimal` (labels only) |
| `--quiet` | `-q` | boolean | auto | Suppress `[claudish]` log messages (default in single-shot mode) |
| `--verbose` | `-v` | boolean | auto | Show `[claudish]` messages (default in interactive mode) |
| `--json` | | boolean | false | Output JSON format for tool integration; implies `--quiet` |
| `--monitor` | | boolean | false | Proxy to real Anthropic API and log all traffic (uses Claude Code's native auth) |
| `--stdin` | | boolean | false | Read prompt from stdin instead of positional arguments |
| `--free` | | boolean | false | Show only free models in interactive model selector |
| `--profile` | `-p` | string | default profile | Named profile for model mapping |
| `--cost-tracker` | | boolean | false | Enable cost tracking; also enables monitor mode |
| `--audit-costs` | | action | | Show cost analysis report and exit |
| `--reset-costs` | | action | | Reset accumulated cost statistics and exit |
| `--models` / `--list-models` | `-s` / `--search` | action | | List ALL models (from OpenRouter + LiteLLM + local Ollama) or fuzzy-search by query |
| `--top-models` | | action | | List curated recommended models and exit |
| `--force-update` | | boolean | false | Force refresh of model catalog cache (used with `--models` or `--top-models`) |
| `--summarize-tools` | | boolean | false | Summarize tool descriptions to reduce prompt size for local/small models |
| `--version` | | action | | Show version and exit |
| `--help` | `-h` | action | | Show help message and exit |
| `--help-ai` | | action | | Show AI agent usage guide (from `AI_AGENT_GUIDE.md`) and exit |
| `--init` | | action | | Install Claudish skill in `.claude/skills/claudish-usage/SKILL.md` |
| `--mcp` | | action | | Run as MCP server |
| `--kimi-login` | | action | | Login to Kimi/Moonshot AI via OAuth |
| `--kimi-logout` | | action | | Clear Kimi OAuth credentials |
| `--` | | separator | | Everything after `--` passes directly to Claude Code without processing |

**Passthrough behavior**: Any unrecognized flag is automatically forwarded to Claude Code. If the token immediately following the flag does not start with `-`, it is consumed as that flag's value. Examples: `--agent detective`, `--effort high`, `--permission-mode plan`.

**Fork-only flags** (this fork): `--model-freshness` — action; check the configured Fable/Astra pins via catalog metadata; no inference or mutation.

**Positional arguments**: Tokens without a leading `-` are treated as the prompt text and forwarded to Claude Code.

**Interactive mode detection**: If no positional arguments are given and `--stdin` is not set, Claudish automatically enters interactive mode (as if `--interactive` was specified).

**`--json` implies `--quiet`**: When `--json` is set, `config.quiet` is forced to `true` regardless of other flags.

**`--cost-tracker` enables monitor mode**: Setting `--cost-tracker` automatically sets `config.monitor = true` if it is not already set.

---

## 2. Subcommands

These are top-level subcommands recognized before flag parsing begins (checked in `packages/cli/src/index.ts`).

| Command | Description |
|---------|-------------|
| `claudish init [--local\|--global]` | Setup wizard: creates config file and first profile interactively |
| `claudish profile list [--local\|--global]` | List all profiles from one or both scopes |
| `claudish profile add [--local\|--global]` | Add a new profile interactively |
| `claudish profile remove <name> [--local\|--global]` | Remove a named profile |
| `claudish profile use <name> [--local\|--global]` | Set the default profile |
| `claudish profile show [name] [--local\|--global]` | Show profile details (models, timestamps) |
| `claudish profile edit [name] [--local\|--global]` | Edit a profile interactively |
| `claudish update` | Check for updates and install the latest version (detects npm, bun, brew) |
| `claudish telemetry on` | Enable telemetry (opt-in) |
| `claudish telemetry off` | Disable telemetry |
| `claudish telemetry status` | Show current telemetry consent and configuration |
| `claudish telemetry reset` | Reset telemetry consent to unasked state |

**Scope flags for profile commands**:
- `--local`: Target `.claudish.json` in the current working directory
- `--global`: Target `~/.claudish/config.json`
- (omit): Prompted interactively; suggests `--local` if CWD appears to be a project directory (has `.git`, `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, or `.claudish.json`)

---

## 3. Environment Variables

Claudish automatically loads `.env` from the current working directory at startup using dotenv. All variables below can be set in `.env`.

### 3.1 Claudish-Specific Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `CLAUDISH_DEFAULT_PROVIDER` | Default provider for auto-routing (v7.0.0+); overrides config file `defaultProvider` | none |
| `CLAUDISH_MODEL` | Default model (higher priority than `ANTHROPIC_MODEL`) | none |
| `CLAUDISH_PORT` | Default proxy port | random (3000–9000) |
| `CLAUDISH_CONTEXT_WINDOW` | Override context window size for local models (integer) | auto-detected |
| `CLAUDISH_MODEL_OPUS` | Override model for Opus role | none |
| `CLAUDISH_MODEL_SONNET` | Override model for Sonnet role | none |
| `CLAUDISH_MODEL_HAIKU` | Override model for Haiku role | none |
| `CLAUDISH_MODEL_FABLE` | Override model for Fable role | none |
| `CLAUDISH_MODEL_SUBAGENT` | Override model for sub-agents | none |
| `CLAUDISH_MACHINE_NOMINAL` | Per-machine role **nominal** — `<role>@<machine>=<target>`, comma-separated. That machine's requests resolve here first, then the fleet nominal, then the cascade. A routing choice, **not an arm**; unset/empty is inert. Read at startup (§7.7) | none |
| `CLAUDISH_SUMMARIZE_TOOLS` | Summarize tool descriptions (`true` or `1` to enable) | false |
| `CLAUDISH_TELEMETRY` | Override telemetry (`0`, `false`, or `off` to disable) | from config |
| `CLAUDISH_ACTIVE_MODEL_NAME` | (Internal) Set by Claudish to display model name in status line | auto |
| `CLAUDISH_IS_LOCAL` | (Internal) Set to `"true"` for local models; used by status line to show "LOCAL" instead of cost | auto |
| `CLAUDISH_LOCAL_QUEUE_ENABLED` | Enable/disable local model request queue (`false` or `0` to disable) | `true` |
| `CLAUDISH_LOCAL_MAX_PARALLEL` | Max concurrent local model requests (integer 1–8; values above 8 are capped) | `1` |
| `CLAUDISH_QWEN_NO_THINK` | Prepend `/no_think` to system prompt for Qwen local models (set to `"1"`) | none |
| `CLAUDISH_ROUTE_PRIMARY_RETRY_MS` | Plain route (`FallbackHandler`): how long a preference for a candidate other than the first survives (ms) before the first candidate is probed again — one request per period takes that probe: its win puts the preference back on the first; a probe the first candidate does not win leaves the preference where it is by that outcome (the rest of its walk, and other requests, still move it); when the first cannot be reached, the probe resumes at the preferred candidate and the verdict arrives at once (#1984); and a request already in flight when the probe is won does not move it back (#1989); `0` = today's permanent preference. Read per request (#1982) | `600000` |
| `CLAUDISH_DISABLE_BUNDLED_LIST` | Set to `1` to turn off the bundled recommended list, so a bare model name with no catalog file is refused instead. See [No catalog available](#no-catalog-available) | none |

#### No catalog available

claudish routes a bare model name from the cloud models catalog, cached on disk after the first successful refresh. With no catalog file and the backend unreachable, it uses the **bundled recommended list**: the recommended models and their efforts, as they were when this claudish release was built. It covers each model's vendor subscription and native API, plus any subscription whose account lists the model. `--probe` and the `[Route]` log line say so when it is in use, and name the generation and date. Any catalog file on disk, of any age, is used instead.

A name outside the list stops the launch and tells you why, with no vendor-key demand:

```
Error: "<name>" cannot be routed: no cloud models catalog is on disk and the models-index backend is unreachable (<detail>), and "<name>" is
  not in the bundled recommended list (claudish <version>, generation <id>).
  Run `claudish --models-refresh` once online, or name the provider explicitly (provider@model).
```

No OpenRouter hop is added on the bundled list unless you set one up: `--default-provider`, `CLAUDISH_DEFAULT_PROVIDER`, `defaultProvider` in the config, or an OpenRouter key.

### 3.2 Claude Code Compatibility Variables

| Variable | Purpose | Fallback for — read only when this `CLAUDISH_*` variable is unset (`cli.ts`: the `CLAUDISH_*` value wins) |
|----------|---------|-------------|
| `ANTHROPIC_MODEL` | Claude Code standard model selection | `CLAUDISH_MODEL` |
| `ANTHROPIC_SMALL_FAST_MODEL` | Claude Code standard fast model var | — |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | Claude Code opus model var | `CLAUDISH_MODEL_OPUS` |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` | Claude Code sonnet model var | `CLAUDISH_MODEL_SONNET` |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | Claude Code haiku model var | `CLAUDISH_MODEL_HAIKU` |
| `ANTHROPIC_DEFAULT_FABLE_MODEL` | Claude Code fable model var | `CLAUDISH_MODEL_FABLE` |
| `CLAUDE_CODE_SUBAGENT_MODEL` | Claude Code subagent model var | `CLAUDISH_MODEL_SUBAGENT` |
| `ANTHROPIC_API_KEY` | Non-secret onboarding placeholder in proxy-only mode | (placeholder set by Claudish) |
| `ANTHROPIC_AUTH_TOKEN` | Non-secret onboarding placeholder in proxy-only mode | (placeholder set by Claudish) |
| `CLAUDE_PATH` | Custom path to Claude Code binary | `~/.claude/local/claude`, then global `PATH` |

The two placeholder values only satisfy Claude Code's local API/login checks. They do **not** authenticate an upstream provider or the Claudish hub. Hub access is authenticated separately, commonly through `x-proxy-key` in `ANTHROPIC_CUSTOM_HEADERS`; provider credentials remain on the Claudish host.

Claudish applies the placeholders together with `forceLoginMethod: "console"` only when every configured role is proxied to a non-native provider. Monitor mode and any configuration containing a `native-anthropic` mapping preserve the user's Claude/Anthropic authentication instead. An OS-managed policy forcing `forceLoginMethod: "claudeai"` cannot be overridden by a temporary `--settings` file and blocks proxy-only onboarding until an administrator permits Console/API authentication.

**Priority for model selection (highest to lowest)**:
1. CLI flag (`--model`, `--model-opus`, etc.)
2. `CLAUDISH_MODEL_*` environment variables
3. `ANTHROPIC_DEFAULT_*` / `CLAUDE_CODE_SUBAGENT_MODEL` environment variables
4. Profile models from config (local `.claudish.json` first, then global)
5. Interactive selector (if no model specified in interactive mode)

### 3.3 API Keys (Cloud Providers)

| Variable | Provider | Aliases | Where to Get |
|----------|----------|---------|-------------|
| `OPENROUTER_API_KEY` | OpenRouter (default backend / universal fallback) | | https://openrouter.ai/keys |
| `GEMINI_API_KEY` | Google Gemini direct API (`g@`, `google@`) | | https://aistudio.google.com/app/apikey |
| `OPENAI_API_KEY` | OpenAI direct API (`oai@`) | | https://platform.openai.com/api-keys |
| `MINIMAX_API_KEY` | MiniMax (`mm@`, `mmax@`) | | https://www.minimaxi.com/ |
| `MINIMAX_CODING_API_KEY` | MiniMax Coding Plan (`mmc@`) | | https://platform.minimax.io/ |
| `MOONSHOT_API_KEY` | Kimi/Moonshot (`kimi@`, `moon@`) | `KIMI_API_KEY` | https://platform.moonshot.cn/ |
| `KIMI_CODING_API_KEY` | Kimi Coding Plan (`kc@`); also accepts OAuth via `claudish --kimi-login` | | https://kimi.com/code |
| `ZHIPU_API_KEY` | GLM/Zhipu direct API (`glm@`, `zhipu@`) | `GLM_API_KEY` | https://open.bigmodel.cn/ |
| `GLM_CODING_API_KEY` | GLM Coding Plan at Z.AI (`gc@`) | `ZAI_CODING_API_KEY` | https://z.ai/subscribe |
| `ZAI_API_KEY` | Z.AI Anthropic-compatible API (`zai@`) | | https://z.ai/ |
| `OLLAMA_API_KEY` | OllamaCloud hosted API (`oc@`, `llama@`, `lc@`, `meta@`) | | https://ollama.com/account |
| `OPENCODE_API_KEY` | OpenCode Zen (`zen@`); optional for free models (falls back to `"public"` bearer) | | https://opencode.ai/ |
| `XAI_API_KEY` | xAI / Grok (direct API, detected in model selector) | | https://x.ai/ |
| `LITELLM_API_KEY` | LiteLLM proxy (`ll@`, `litellm@`) | | https://docs.litellm.ai/ |
| `POE_API_KEY` | Poe (`poe@`) | | https://poe.com/ |
| `VERTEX_API_KEY` | Vertex AI Express mode (`v@`, `vertex@`) | | https://console.cloud.google.com/vertex-ai |
| `VERTEX_PROJECT` | Vertex AI OAuth mode — GCP project ID | `GOOGLE_CLOUD_PROJECT` | GCP Console |
| `VERTEX_LOCATION` | Vertex AI region | `us-central1` | |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to GCP service account JSON file (Vertex OAuth) | | GCP Console |
| `GOOGLE_CLOUD_PROJECT` | GCP project ID (alias of `VERTEX_PROJECT`) | `GOOGLE_CLOUD_PROJECT_ID` | |

**Note on Vertex AI**: Vertex supports two authentication modes:
- Express mode (`VERTEX_API_KEY`): Uses the Gemini API endpoint; supports Gemini models only.
- OAuth mode (`VERTEX_PROJECT` + Application Default Credentials via `gcloud auth application-default login` or `GOOGLE_APPLICATION_CREDENTIALS`): Supports all Vertex models including partner models (Anthropic Claude, Mistral, etc.).

**Note on OpenCode Zen**: Free-tier models (cost.input === 0) work without any API key; Claudish automatically uses `"Bearer public"`. Paid models on the zen endpoint require `OPENCODE_API_KEY`.

### 3.4 Custom Endpoints (Remote Providers)

| Variable | Provider | Default |
|----------|----------|---------|
| `GEMINI_BASE_URL` | Google Gemini API | `https://generativelanguage.googleapis.com` |
| `OPENAI_BASE_URL` | OpenAI API (also for Azure-compatible) | `https://api.openai.com` |
| `MINIMAX_BASE_URL` | MiniMax API | `https://api.minimax.io`; set `https://api.minimaxi.com` for a China-platform key |
| `MINIMAX_CODING_BASE_URL` | MiniMax Coding Plan endpoint | `https://api.minimax.io` |
| `MOONSHOT_BASE_URL` | Kimi/Moonshot API | `https://api.moonshot.ai` |
| `KIMI_BASE_URL` | Alias for `MOONSHOT_BASE_URL` | |
| `ZHIPU_BASE_URL` | GLM/Zhipu API | `https://open.bigmodel.cn` |
| `GLM_BASE_URL` | Alias for `ZHIPU_BASE_URL` | |
| `ZAI_BASE_URL` | Z.AI API | `https://api.z.ai` |
| `OLLAMACLOUD_BASE_URL` | OllamaCloud hosted API | `https://ollama.com` |
| `OPENCODE_BASE_URL` | OpenCode Zen API (base; `/v1/chat/completions` appended) | `https://opencode.ai/zen` |
| `LITELLM_BASE_URL` | LiteLLM proxy server URL (**required** to enable LiteLLM routing) | none |

**Note on `OPENCODE_BASE_URL`**: For the Zen Go plan endpoint, Claudish replaces `/zen` with `/zen/go` automatically. Setting `OPENCODE_BASE_URL=https://opencode.ai/zen` is equivalent to the default.

**Fork note (this fork)**: the table above documents the upstream default `https://api.minimax.io` for `MINIMAX_BASE_URL`; this fork's code keeps `https://api.minimaxi.com` as the built-in MiniMax default (`providers/provider-definitions.ts`, `config-command.ts` — the China-platform host), pinned by `provider-definitions.test.ts`. Set `MINIMAX_BASE_URL` explicitly on seats that target the `.io` host.

### 3.5 Local Provider Endpoints

| Variable | Provider | Default |
|----------|----------|---------|
| `OLLAMA_BASE_URL` | Ollama local server | `http://localhost:11434` |
| `OLLAMA_HOST` | Alias for `OLLAMA_BASE_URL` | |
| `LMSTUDIO_BASE_URL` | LM Studio local server | `http://localhost:1234` |
| `VLLM_BASE_URL` | vLLM local server | `http://localhost:8000` |
| `MLX_BASE_URL` | MLX local server | `http://127.0.0.1:8080` |

### 3.6 Gemini Code Assist (removed)

Google retired "Code Assist for individuals" for gemini-cli's OAuth client (`UNSUPPORTED_CLIENT`), so the provider is gone from Claudish and nothing below is read any more:

- the `gemini-codeassist` provider, the `go` shortcut and the `go@` / `go/` prefixes (`go@` was removed in v7.36.0);
- the `--gemini-login` / `--gemini-logout` flags and the `~/.claudish/gemini-oauth.json` file;
- `GEMINI_CLIENT_ID` / `GEMINI_CLIENT_SECRET`.

`google` / `g@` / `gemini@` remains the direct pay-per-use Gemini API, keyed by `GEMINI_API_KEY`. The Gemini subscription flow is Antigravity (`ag@`).

---

## 4. Configuration Files

### 4.1 `~/.claudish/config.json` (Global Configuration)

```json
{
  "version": "1.0.0",
  "defaultProfile": "default",
  "defaultProvider": "openrouter",
  "profiles": {
    "default": {
      "name": "default",
      "description": "Default profile",
      "models": {
        "opus": "oai@gpt-5.3",
        "sonnet": "google@gemini-3-pro",
        "haiku": "mm@MiniMax-M2.1",
        "subagent": "google@gemini-2.0-flash"
      },
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  },
  "telemetry": {
    "enabled": false,
    "askedAt": "2026-01-01T00:00:00Z",
    "promptedVersion": "5.10.0"
  },
  "routing": {
    "kimi-*": ["kc", "kimi", "openrouter"],
    "glm-*": ["gc", "glm", "openrouter"],
    "*": ["litellm", "openrouter"]
  },
  "customEndpoints": {
    "my-vllm": {
      "kind": "simple",
      "url": "http://gpu-box:8000",
      "format": "openai",
      "apiKey": "${VLLM_API_KEY}"
    }
  }
}
```

**Field descriptions**:

- **`version`**: Config schema version string (currently `"1.0.0"`).
- **`defaultProfile`**: Name of the profile to use when `--profile` is not specified.
- **`defaultProvider`** (v7.0.0+): Default provider for auto-routing. Accepts built-in provider names (`"openrouter"`, `"litellm"`, `"openai"`, `"anthropic"`, `"google"`) or a custom endpoint name. See Section 6.1 for precedence. Absent means use legacy auto-detection.
- **`customEndpoints`** (v7.0.0+): Named map of custom endpoint definitions. See Section 7.5 for schema.
- **`profiles`**: Map of profile name to profile object. Each profile has:
  - **`name`**: Profile identifier (matches the map key).
  - **`description`**: Optional human-readable description.
  - **`models`**: Model mapping with optional keys `opus`, `sonnet`, `haiku`, `fable`, `subagent`. Each value is a full model spec (e.g., `"google@gemini-3-pro"`). Absent keys mean no override for that role.
  - **`createdAt`** / **`updatedAt`**: ISO 8601 timestamps (managed by Claudish).
- **`telemetry`**: Consent state.
  - **`enabled`**: Whether telemetry is on. Default is `false` until user explicitly opts in.
  - **`askedAt`**: ISO 8601 timestamp of when the user was last prompted. Absent means never prompted.
  - **`promptedVersion`**: Claudish version string at time of prompting.
- **`routing`**: Custom routing rules (see Section 7). Absent means use default auto-routing chain.

### 4.2 `.claudish.json` (Local/Project Configuration)

Same schema as `~/.claudish/config.json`. Placed in the project root directory (wherever Claudish is run from).

**Resolution order**:
- Profile lookup: local `.claudish.json` profiles checked first, then global `~/.claudish/config.json`.
- Default profile: local `defaultProfile` takes precedence if the local config exists and specifies one.
- Custom routing rules: local `routing` key **entirely replaces** global routing rules (no merge).
- Local config does not include `telemetry` (consent is global only).

**Note**: The default profile in the local config is looked up first in local profiles, then in global profiles. A local config can reference global profiles by name.

### 4.3 `~/.claudish/` Directory Contents

| File | Purpose | Auto-updated |
|------|---------|-------------|
| `config.json` | Global config: profiles, telemetry, routing | Manual (via `claudish profile` commands) |
| `all-models.json` | Cached full model catalog from OpenRouter | Every 2 days, or on `--force-update` |
| `litellm-models-{hash}.json` | Cached LiteLLM model list per server (hash = SHA-256 of `LITELLM_BASE_URL`) | On each LiteLLM model fetch |
| `kimi-oauth.json` | Kimi OAuth credentials (access + refresh tokens) | On `claudish --kimi-login` |
| `logs/` | Debug log files (created when `--debug` is used) | Per session |

---

## 5. Provider Routing Syntax

### 5.1 Current Syntax (v4.0+): `provider@model[:concurrency]`

The preferred syntax. The `@` separator unambiguously identifies the provider.

```
google@gemini-3-pro              # Direct Google Gemini API
oai@gpt-5.3                     # Direct OpenAI API
openrouter@deepseek/deepseek-r1  # Explicit OpenRouter with vendor-prefixed model
ollama@llama3.2                  # Local Ollama, sequential (default)
ollama@llama3.2:3                # Local Ollama, allow up to 3 concurrent requests
ollama@llama3.2:0                # Local Ollama, no concurrency limit (bypass queue)
ll@my-model                      # LiteLLM proxy with auto catalog resolution
```

Provider part is **case-insensitive**. Shortcuts are resolved to canonical provider names.

### 5.2 Provider Shortcuts

#### Remote Providers

| Shortcut(s) | Canonical Provider | Notes |
|-------------|-------------------|-------|
| `claude` | `native-anthropic` | Claude subscription: Claude Code's own login, never an API key. See [5.2.1](#521-claude-the-claude-subscription-and-the-claude-api) |
| `anthropic`, `a`, `api` | `anthropic` | Claude API: Anthropic's API, metered on your `ANTHROPIC_API_KEY`. See [5.2.1](#521-claude-the-claude-subscription-and-the-claude-api) |
| `g`, `gemini` | `google` | Direct Google Gemini API (`GEMINI_API_KEY`) |
| `oai` | `openai` | Direct OpenAI API (`OPENAI_API_KEY`) |
| `cx`, `codex` | `openai-codex` | OpenAI Codex — Responses API (`OPENAI_CODEX_API_KEY` or OAuth via `claudish login codex`; `OPENAI_API_KEY` is accepted as an auth-header alias but does **not** make the lane routable — plain OpenAI keys get 400 on `/v1/responses`; `OPENAI_CODEX_BASE_URL` overrides) |
| `or`, `openrouter` | `openrouter` | OpenRouter (`OPENROUTER_API_KEY`) |
| `mm`, `mmax` | `minimax` | MiniMax direct API (`MINIMAX_API_KEY`) |
| `mmc` | `minimax-coding` | MiniMax Coding Plan (`MINIMAX_CODING_API_KEY`) |
| `kimi`, `moon`, `moonshot` | `kimi` | Kimi/Moonshot API (`MOONSHOT_API_KEY` or `KIMI_API_KEY`) |
| `kc` | `kimi-coding` | Kimi Coding Plan (`KIMI_CODING_API_KEY` or OAuth) |
| `glm`, `zhipu` | `glm` | GLM/Zhipu direct API (`ZHIPU_API_KEY` or `GLM_API_KEY`) |
| `gc` | `glm-coding` | GLM Coding Plan at Z.AI (`GLM_CODING_API_KEY` or `ZAI_CODING_API_KEY`) |
| `zai` | `zai` | Z.AI Anthropic-compatible API (`ZAI_API_KEY`) |
| `oc`, `llama`, `lc`, `meta` | `ollamacloud` | OllamaCloud hosted API (`OLLAMA_API_KEY`) |
| `zen` | `opencode-zen` | OpenCode Zen (`OPENCODE_API_KEY`; optional for free models) |
| `zengo`, `zgo` | `opencode-zen-go` | OpenCode Zen Go subscription plan |
| `v`, `vertex` | `vertex` | Vertex AI (`VERTEX_API_KEY` or `VERTEX_PROJECT`) |
| `litellm`, `ll` | `litellm` | LiteLLM proxy (`LITELLM_BASE_URL` + `LITELLM_API_KEY`) |
| `poe` | `poe` | Poe API (`POE_API_KEY`) |

#### Local Providers (no API key required)

| Shortcut(s) | Provider | Default Endpoint |
|-------------|----------|-----------------|
| `ollama` | Ollama | `http://localhost:11434` |
| `lms`, `lmstudio`, `mlstudio` | LM Studio | `http://localhost:1234` |
| `vllm` | vLLM | `http://localhost:8000` |
| `mlx` | MLX | `http://127.0.0.1:8080` |

### 5.2.1 Claude: the Claude subscription and the Claude API

A Claude model has two routes:

| Route | Model specs | Billed to | Who signs each request |
|---|---|---|---|
| Claude subscription | a bare Claude name (`claude-haiku-5-5`, `opus`), or `claude@<id>` | your Claude Code login | Claude Code's login, never an API key |
| Claude API | `anthropic@<id>`, `a@<id>`, `api@<id>` | your `ANTHROPIC_API_KEY`, per token | claudish, with your key |

A bare Claude name always means the Claude subscription. The Claude API is used only when you
name it with `anthropic@`, `a@` or `api@`, or pick its row in the model picker.

**A request that names `anthropic@<id>` itself (#1855).** When a REQUEST spells that spec — a
client's setting, an agent's frontmatter `model:`, an SDK call — the id it names is served as
named, on Anthropic, and it carries no role: no tier mapping, no machine nominal, no cascade, no
config-arm, no failover notice. The id reaches Anthropic verbatim (it is the spelling's own wire
form, not a version pin). Errors and quota walls come back to the caller, and no substitute is
ever served for the model that was named. The credential is the one a native request takes: the
request's own, else the process's key; under proxy-key auth the stored key signs it, and a
keyless request is refused. A `+mode` / `#speed` marker or a `:N` suffix is REFUSED with the
reason, never dropped: the native lane forwards the request as it is, so claudish's markers cannot
apply to it.

This is the CLIENT's own spelling. A target the launch chose keeps the route described above (the
Claude API on your key): a /model row it lists, a slot id it maps, a `--model` or a tier, a
cascade step, a machine or fleet nominal — and a listed spelling keeps the base's role as well, so
an armed role still diverts it exactly as before. `a@<id>` and `api@<id>` are not this spelling:
they name the Claude API as always. `anthropic/<id>` is an OpenRouter vendor path, not this
spelling.

**A launch that signs with a Claude login only refuses `anthropic@<id>` without a login.** #1855
keeps the launch's rule for that request too. On the MCP server's proxies, the TUI's and `--probe`'s
probe proxies, `serve` without the API-billing opt-in and a launch that runs Claude on its login (a
Claude subscription launch, or a Claude model or tier without `--anthropic-api-billing`), native
requests are signed with a Claude Code login only. There a request that names `anthropic@<id>` is
served only when it carries that login — never on your API key — and is refused with HTTP 401
otherwise. The MCP server's `run_prompt` sends no login with the request it makes, so
`anthropic@<id>` always gets that 401 there. The refusal names the Claude API and a launch that
serves it on your key (`claudish --model anthropic@<id>`); it does not send you back to
`anthropic@<id>`, which the same launch refuses. Upstream's blind suite expects otherwise in two
titles, `runPromptViaProxy still signs an explicit anthropic@ spec with the API key` and
`ensureProbeProxy still signs an explicit anthropic@ spec with the API key`: against this fork they
fail, and this fork's copy of `proxy-caller-check.blind.test.ts` asserts the 401 instead.

**Launching.**

```bash
claudish --model claude@claude-haiku-5-5      # monitor session on your Claude Code login
claudish --model anthropic@claude-haiku-5-5   # monitor session billed to your Anthropic API key
```

Both start Claude Code in [monitor mode](usage/monitor-mode.md) and print one banner line naming
the route:

```
[claudish] Monitor mode · Claude subscription · Claude Code's own login
[claudish] Monitor mode · Claude API · ANTHROPIC_API_KEY from macOS Keychain · signed by claudish
```

On the Claude API launch Claude Code holds only a claudish placeholder token. claudish's proxy
adds your key to each request Claude Code sends, unchanged otherwise, so the key never reaches
Claude Code's environment, its tool shells, MCP servers or a claudish started inside the session.
The key is read from the environment, `~/.claudish/config.json`, the macOS Keychain (`claudish
keychain set ANTHROPIC_API_KEY`) or 1Password, in that order. Every request is recorded in
claudish's stats and cost line as metered; a subagent or background turn on another Claude model
is priced as that model. A Claude subscription session records no spend.

Both launches are monitor sessions: Claude Code's requests go to Anthropic as they are, so
claudish's [hooks](advanced/hooks.md) do not run in them, and claudish does not retry a failed
request or move it to another route. A bare Claude name launched without `--monitor` keeps its
usual launch, hooks included.

**Refused before Claude Code starts** (one line, exit 1):

- `claude@` before a name Claude Code does not serve (`claude@gpt-6`), with a speed or mode
  marker (`#fast`, `+pro`), with a `:N` suffix, or inside a `+` chain.
- `anthropic@<id>` with a marker or a `:N` suffix, on a top-level launch. Use `/fast` and
  `/effort` inside the session instead.
- A Claude subscription launch (`claude@<id>` as the model or any tier, or a bare Claude name
  as the model or any tier without `--anthropic-api-billing`) whose Claude Code settings would
  give it an API key: a real `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in a settings `env`
  block, an `apiKeyHelper`, an `ANTHROPIC_CUSTOM_HEADERS` that carries `x-api-key` or a non-login
  `authorization`, or a `--settings` file claudish cannot read. A settings file a passthrough
  `--setting-sources` turns off is not read. The message names the file, never the value. Remove
  the key, or use `anthropic@<id>`.
- A Claude subscription launch whose Claude Code has no Claude login: the message says so and
  names `/login` and `anthropic@<id>`. When Claude Code's own credential is a stored Console key
  (`primaryApiKey` in its config, or its Keychain item) and no claude.ai login exists, the message
  says it is an API key, not a Claude login, and names `anthropic@<id>` and, for a bare Claude
  name, `--anthropic-api-billing`. claudish checks presence only and never reads the key. A
  real `ANTHROPIC_AUTH_TOKEN` exported in your shell, other than a Claude login token, is refused
  like a settings one. A refusal caused by a tier (for example a profile's haiku model) names the
  tier and where it came from.
- A top-level `claude@<id>` or `anthropic@<id>` launch with any tier set (`--model-opus`,
  `--model-sonnet`, `--model-haiku`, `--model-subagent`, a `CLAUDISH_MODEL_*` or
  `ANTHROPIC_DEFAULT_*_MODEL` variable, or a profile, the default profile included). Such a launch
  is one Claude Code session that does not use role mappings; the message names each tier and its
  source. Remove the tier, or name a non-Claude main model to map roles.
- A Claude API launch with no key (the message lists where claudish looked), with a key a vault
  could not read, or under settings that set `forceLoginMethod: "claudeai"` (managed settings or
  a `--settings` value).

**Changed: a bare Claude name no longer bills an exported key.** Launching a bare Claude name with
no Claude Code login and an `ANTHROPIC_API_KEY` in your shell used to run, billed to that key. Each
request now gets HTTP 401: `Claude subscription session: this request carries no Claude Code login,
and claudish never signs a Claude subscription request with an API key. Sign in with /login, or use
anthropic@<id> for the Claude API.` Sign in with `/login`, launch `anthropic@<id>`, or pass
`--anthropic-api-billing` to bill the key on purpose. A request that carries an API key and no
login gets `Claude subscription session: this request carries an API key (x-api-key), not a
Claude Code login, ...`, naming `anthropic@<id>` and `--anthropic-api-billing`.

**Changed: a custom endpoint cannot be named `anthropic`, `a`, `api` or `claude`.** Those names
now belong to the builtin providers above. Such an endpoint is skipped with the warning
`customEndpoints['anthropic'] skipped: 'anthropic' is already claimed by builtin provider
'anthropic' (as its name, a shortcut, or a legacy prefix). The builtin wins. Rename your entry
(e.g. 'anthropic-custom') to use it.` Rename it in `customEndpoints`. Until you do, a model spec
on that name (`anthropic@<model>`, in `--model`, a tier, `--advisor`, a routing rule, `--probe` or
an MCP tool) is refused with the rename, so it never reaches the builtin. A running claudish MCP
server reads custom endpoints once: restart it after the rename.

**Elsewhere.**

- `--model-opus`, `--model-sonnet`, `--model-haiku`, `--model-subagent` and profile tiers map a
  role under a non-Claude main model (a top-level `claude@` or `anthropic@` launch refuses them),
  they do not start a monitor session: `claude@<id>` runs that role on your Claude Code
  login, and `anthropic@<id>` runs it through claudish's proxy, signed with your key and metered.
  A `claude@<id>` tier keeps the whole session on your login: `ANTHROPIC_API_KEY` is hidden from
  Claude Code and `--anthropic-api-billing` does not apply (a startup note says so).
- A `team` slot or `create_session`: `claude@<id>` runs as `<id>` on your Claude Code login;
  `anthropic@<id>` runs through claudish's proxy, signed with your key and metered.
- MCP tools remove an `anthropic@` you did not ask for from a Claude model, so it runs on the
  Claude subscription, unless `user_required_provider` is set. A `claude@` is kept: it already
  names the Claude subscription, and `run_prompt` keeps it on your login whatever
  `--anthropic-api-billing` setting the MCP server inherits. A `claude@` before a name Claude Code does not serve is refused,
  never routed.
- `claudish --probe claude-haiku-5-5` shows the Claude subscription row (not probed: it runs on
  Claude Code's login, which `--probe` cannot use), then every other route the catalog publishes
  for the model and you hold a credential for (the Claude API, OpenRouter, Devin, …), each
  probed. Every route that answers is its own Leaderboard row, fastest first. These rows are for
  comparison; a launch of the bare name still takes the Claude subscription. Without an Anthropic
  key the Claude API row says so and lists where claudish looked. A tier alias (`opus`) lists no
  other routes; probe a concrete id. `claudish --probe anthropic@claude-haiku-5-5` probes the
  Claude API alone.
- MCP `preflight` reports a Claude model as the Claude subscription, not probed, and adds one note
  line below its table naming the Claude API route and its key, or why it is absent.

### 5.2.2 Listing providers' models in Claude Code's `/model`

A `--model` value that is a provider shortcut followed by `@` and no model is a **listing
entry**. claudish puts the models that provider serves into Claude Code's own `/model` list,
after Claude's own rows. Picking one of those rows sends the next request to that model through
claudish, in the same session, with no restart.

```bash
claudish --model devin@                              # list Devin's models; start on Claude's default model
claudish --model devin@ --model ag@ --model ollama@  # list three providers
claudish --model 'or@*'                              # every chat model OpenRouter serves
claudish --model devin@swe-1.7 --model ag@           # start on devin@swe-1.7; list Devin and Antigravity
```

Quote a `*` entry (`'or@*'`): zsh and bash otherwise read `*` as a file glob. claudish prints it
quoted in every hint.

**Which models a listing entry lists.**

| Entry | Provider | Rows |
|---|---|---|
| `<provider>@` | a vendor's own API, a subscription, a local server | every chat model it serves |
| `<provider>@` | a gateway (OpenRouter, Together, Fireworks, Poe, Vertex) | only the cloud models catalog's recommended models it serves, in recommendation order |
| `'<provider>@*'` | a gateway | every chat model it serves |
| `<name>@` or `'<name>@*'` | a custom endpoint that declares `models` | the declared ids |
| `'<name>@*'` | a custom endpoint with no declared `models` | every chat model its `/models` route returns |

A custom endpoint with no declared `models` lists nothing for `<name>@`; the report says
`declare models for <name>, or use '<name>@*'`. A model the provider marks as not supporting tools
is dropped. Rows come from the account's stored model list when claudish has one (a fresh copy is
fetched in the background for the next launch), else from the provider's live list, else from the
cloud models catalog. When a provider's live list fails, its rows are missing: the catalog does not
stand in for what your account may call.

A local server (Ollama, LM Studio, vLLM, MLX) is listed only when it is enabled in
`~/.claudish/config.json`, for example `"localProviders": ["ollama"]` (see [`localProviders`](#localproviders)). Otherwise the launch reports
`Provider "ollama" is a LOCAL server and is not enabled`, names that line, and starts with Claude's
own rows.

**Repeated `--model` and the start model.**

- Repeat `--model` to list several providers. Providers appear in flag order, the start model's
  provider first. Giving one provider as both `x@` and `'x@*'` lists every model.
- The **last** full model spec (`provider@model`) starts the session. Every earlier full spec is a
  row of its provider, first in that provider's group, and the start model's provider is listed
  too: `--model devin@swe-1.7 --model ag@` lists Devin and Antigravity.
- With only listing entries, the session starts on Claude's default model on your Claude
  subscription (your Claude Code login): your `ANTHROPIC_API_KEY` is hidden from Claude Code, as
  for any Claude subscription launch ([§5.2.1](#521-claude-the-claude-subscription-and-the-claude-api)),
  unless you pass `--anthropic-api-billing`. A launch whose Claude Code has no Claude login is
  refused, naming the cause: `because --model devin@ names no start model, so the session starts
  on Claude's default model`.
- The last full spec may also be a Claude model (`--model opus --model devin@`, or
  `claude@<id>`): the session starts on it, on your login, and lists nothing for it. A bare
  foreign name starts the session the same way and lists nothing.
- With no listing entry, repeated `--model` flags behave as they always have: the last one wins and
  nothing is listed.
- With listing entries, no full spec and profile tiers (`--model-opus` and the rest), the tiers
  decide the session as on any profile launch.

**Which model a Claude row runs.**

| Launch | A Claude row in `/model` runs |
|---|---|
| Only listing entries, or a Claude start model | the Claude model you picked, on your Claude Code login |
| A foreign start model (`--model or@x --model devin@`) | the start model. The launch says: `/model: this session starts on a foreign model, so a Claude row runs that start model` |
| Profile tiers, no full spec, not on your login | your mapped tier. The launch says: `/model: Claude rows run your mapped tiers; an unmapped Claude row is not served on this launch` |

**Refused before Claude Code starts** (one line, exit 1):

- A listing entry claudish does not know, worded as for any unknown shortcut.
- `claude@` as a listing entry: Claude Code lists Claude's own models already.
- `custom-url@`: a raw URL has no model list. Declare the endpoint under `customEndpoints` and
  list it by name.
- A `+` routing chain together with a listing entry. Give one model per `--model`.
- An earlier full spec that cannot be a row: a Claude model (`claude@sonnet`, `sonnet`), a bare
  name, a raw URL. Drop it, or give it as the last `--model` to start on it.
- `--monitor` with a listing entry, and an `anthropic@<id>` (`a@`, `api@`) start with one: both
  send every request to Anthropic, so no listed model could be routed.
- A passthrough `--settings` value claudish cannot read: `claudish cannot read --settings
  (occurrence N); a /model lineup merges every --settings into one file. Fix or remove it.` The
  message names the occurrence, never the value.
- A launch that keeps your Claude login while a settings layer sets `env.ANTHROPIC_BASE_URL`:
  `<file> sets ANTHROPIC_BASE_URL, so /model picks would bypass claudish. Remove it, or start on a
  foreign model (--model <provider>@<id>), whose launch claudish routes.` Under classifier
  passthrough the remedy reads `launch without classifier passthrough.` A foreign start on
  claudish's proxy auth is not refused: Claude Code ignores a settings base URL on a launch
  claudish routes.

**The launch report.** Before Claude Code takes the screen, in quiet mode too, claudish prints
what it listed and why any provider is missing. The lines stay in the scrollback. From a run with
one local model:

```
[claudish] /model lists 1 model after Claude's own: Ollama (local) 1
[claudish] /model: Enter saves a pick as Claude Code's default; claudish puts your setting back at exit ("s" picks for this session only)
```

Other lines, each printed only when it applies:

| Line | Means |
|---|---|
| `/model lists N models after Claude's own: Devin 31 · OpenRouter 10 (recommended; 'or@*' lists 312)` | the count per provider; a gateway's `x@` names how many `'x@*'` would list |
| `/model lists no claudish models this session; Claude's own models only` | no provider gave a row |
| `/model: <provider> not listed — <reason>` | the provider's rows are missing, and why: not signed in (with the `claudish login` command), no credential (where claudish looked), the list's error, or the 6 s limit |
| `/model: <provider> list is partial (the cloud models catalog was unreachable; it lists recommended models only)` | the rows came from the bundled recommended list shipped inside claudish |
| `/model: N listed models have a smaller context window than this session assumes (200K; smallest: <model> <window>)` | see the context window note below |
| `/model: <file> sets modelPicker.replaceBuiltInOptions; claudish keeps Claude's own rows in /model for this session` | your setting is overridden for this session |
| `/model: <file> sets modelPicker, which Claude Code applies over claudish's rows; listed models may be missing from /model` | a managed settings file outranks claudish |
| `/model: <file> sets availableModels, which may hide listed models from /model` | that filter applies to listed rows too |
| `starts on <model> from ANTHROPIC_MODEL in your environment` | your own `ANTHROPIC_MODEL` still picks the start model |
| `<NAME>=<value> from your environment still applies` | your own `ANTHROPIC_SMALL_FAST_MODEL` or `ANTHROPIC_DEFAULT_HAIKU_MODEL` still applies |
| `/model: removed <NAME>, set by a parent claudish session, from this session` | a variable a claudish outside this one set is not passed on |
| `<file> … so claudish will not put back your Claude Code default model after this session` | printed instead of the "puts your setting back" line: the settings file or claudish's restore record could not be read or locked |
| `<ledger> … so claudish cannot put back your Claude Code default model; delete that file` | claudish's restore record is unreadable or from another claudish version; delete the named file |

**The 6 s limit.** Every listed provider and the recommended list are fetched in parallel, for at
most 6 s in total, beside the rest of startup. A provider still waiting at 6 s is reported as
`no answer within 6 s while resolving its credential (a 1Password unlock may be waiting)`, `… while
fetching its model list` or `… while reading the recommended list`, and the session starts without
its rows. A list that arrives later is stored for the next launch; it is never added to the
running session. The list is fixed for the session.

**Picking in `/model`.** Measured on Claude Code 2.1.325.

- Each claudish row shows the model's name and `<provider> · <context> context · <SUB | price |
  local>`. Rows from your own `modelPicker` setting (the highest settings layer that sets one) come
  before claudish's.
- **Enter** (or the row's number) switches the model and saves it as Claude Code's default in your
  user `settings.json`. **`s`** switches for this session only and saves nothing.
- On a switch after the first turn Claude Code asks `Switch model?` (the conversation is cached for
  the current model). Text you type while that dialog is open is dropped: answer it first.
- Background requests (titles and similar) follow the pick. Your own `ANTHROPIC_SMALL_FAST_MODEL`
  or `ANTHROPIC_DEFAULT_HAIKU_MODEL` still takes them, and the report names it.
- A long list shows 10 rows; PageDown moves 10 at a time. Typing does not filter.
- The session's context window is set once, at start. A pick with a smaller window can run out
  before Claude Code compacts; the report counts those rows.
- The status line's model, provider and window follow the model that answered last; its session
  cost and token totals sum every model of the session. A Claude row writes nothing to it, so after
  a Claude pick it keeps showing the last claudish model.
- `cx@` rows: until a later fix lands, a `cx@` row in `/model` can fail on its first request. Its
  rows come from the cloud models catalog's OpenAI models, not from your Codex account's own list.

**Your default model is put back at exit.** Before Claude Code starts, claudish records the `model`
value in your user `settings.json` (or that it has none). When the last claudish session using
that file exits, and `model` still holds one of the specs claudish listed, claudish puts the old
value back (or removes the key) and prints `[claudish] Put back your Claude Code default model in
<path>`. Any other value, a Claude model you picked included, is yours and is left alone.

- Only the `model` value changes. The file's indentation, its other keys and their values, its
  mode and a symlinked `settings.json` are kept. The file is written back as standard JSON, so
  spellings can change while values stay the same: `1.0` becomes `1`, and an escape such as
  `é` becomes the character it stands for.
- The write is checked against the file's content: if the file changed since claudish read it,
  claudish decides again from the new content, up to 3 times, then tries at the next launch. A
  `model` you set in the meantime is left alone while it is still there.
- Limit: if you set a new default in another `claude` during the session and then press Enter on
  a listed row in the claudish session, the file holds a listed spec again at exit, and claudish
  puts back the value from launch time, not the one you set in between.
- A file that is not valid JSON or cannot be written gets one line: `<path> is not valid JSON, so
  claudish did not put back your default model; set or remove "model" in <path> by hand`. claudish
  retries only after the file changes, and gives up after 14 days.
- Limit: a second Claude Code process that writes `settings.json` in the same millisecond as the
  restore can lose its write, or put the listed spec back.

**After a crash.** If claudish is killed (`kill -9`, a power loss, or a shutdown that runs past its
time limit), the record can stay in `~/.claudish/model-setting-restore.json`. The next interactive
claudish launch of any kind puts the value back, once both the killed claudish and its Claude
Code are gone: a Claude Code that outlived its claudish can still save a pick, so claudish waits
for it. Until then plain `claude` may start on a claudish spec it cannot serve; start claudish
once, or set `model` by hand.

**Print mode.** With a prompt (`-p` or a positional prompt), listing entries are accepted, no list
is fetched and no setting is recorded. The refusals above still apply.

**`GET /v1/models`.** On a launch with listing entries the proxy's own `/v1/models` returns exactly
the listed rows, each with a `display_name`. Claude Code's `/model` does not read it; other clients
of the proxy can.

### 5.3 Native Auto-Detection (no provider prefix)

When no `provider@` prefix is given, Claudish detects the provider from the model name pattern. Resolution is by the first matching pattern:

| Pattern | Routes To | Notes |
|---------|-----------|-------|
| `google/*` or `gemini-*` | Google Gemini | |
| `openai/*` or `gpt-*` or `o1-*` or `o3-*` or `chatgpt-*` | OpenAI | |
| `minimax/*` or `minimax-*` or `abab-*` | MiniMax | |
| `kimi-for-coding` (exact) | Kimi Coding Plan | Must match exactly; checked before `kimi-*` |
| `moonshot/*` or `moonshot-*` or `kimi-*` | Kimi | |
| `zhipu/*` or `glm-*` or `chatglm-*` | GLM | |
| `z-ai/*` or `zai/*` | Z.AI | |
| `ollamacloud/*` or `meta-llama/*` or `llama-*` or `llama3*` | OllamaCloud | |
| `qwen*` | Auto-routed (no direct API) | Falls to OpenRouter or LiteLLM |
| `poe:*` | Poe | Literal `poe:` prefix |
| `anthropic/*` or `claude-*` | Native Anthropic | The Claude subscription: Claude Code's own login, never an API key ([5.2.1](#521-claude-the-claude-subscription-and-the-claude-api)) |
| `vendor/model` (unknown vendor) | Error | Must use explicit `openrouter@vendor/model` |
| bare name (no `/`) | Native Anthropic | Treated as Claude model; no proxy |

### 5.4 Legacy Prefix Syntax (deprecated, still supported)

The old `prefix/model` format works but emits a deprecation warning suggesting the `@` syntax.

| Legacy Prefix | Provider | New Equivalent |
|---------------|----------|----------------|
| `g/` | Google Gemini | `g@` |
| `gemini/` | Google Gemini | `gemini@` |
| `oai/` | OpenAI | `oai@` |
| `or/` | OpenRouter | `or@` |
| `mmax/`, `mm/` | MiniMax | `mm@` |
| `mmc/` | MiniMax Coding | `mmc@` |
| `kimi/`, `moonshot/` | Kimi | `kimi@` |
| `kc/` | Kimi Coding | `kc@` |
| `glm/`, `zhipu/` | GLM | `glm@` |
| `gc/` | GLM Coding | `gc@` |
| `zai/` | Z.AI | `zai@` |
| `oc/` | OllamaCloud | `oc@` |
| `zen/` | OpenCode Zen | `zen@` |
| `zengo/`, `zgo/` | OpenCode Zen Go | `zengo@` |
| `v/`, `vertex/` | Vertex AI | `v@` |
| `litellm/`, `ll/` | LiteLLM | `ll@` |
| `ollama/`, `ollama:` | Ollama (local) | `ollama@` |
| `lmstudio/`, `lmstudio:`, `mlstudio/`, `mlstudio:` | LM Studio (local) | `lms@` |
| `vllm/`, `vllm:` | vLLM (local) | `vllm@` |
| `mlx/`, `mlx:` | MLX (local) | `mlx@` |

### 5.5 Custom URL Syntax

A web address is accepted directly as a model spec. The server must speak OpenAI Chat Completions
(Ollama, vLLM, llama.cpp, LM Studio). The `custom-url@` prefix is optional:

| Model spec | Requests go to | Model |
|---|---|---|
| `http://localhost:11434/llama3.2` | `http://localhost:11434/v1/chat/completions` | `llama3.2` |
| `http://localhost:11434/v1/llama3.2:3b` | `http://localhost:11434/v1/chat/completions` | `llama3.2:3b` |
| `http://192.168.1.100:8000/Qwen/Qwen3-8B` | `http://192.168.1.100:8000/v1/chat/completions` | `Qwen/Qwen3-8B` |
| `https://host/gateway/v1/mistral` | `https://host/gateway/v1/chat/completions` | `mistral` |

- Everything after the API version (`v1`) is the model. Without a version the whole path is the
  model, so write the version for a server behind a path prefix.
- claudish sends no key to the address, and shows no price for it. An address with a user name, a
  password or a query is refused: declare a server that needs a key under `customEndpoints`.
- An address that names no model is refused.
- A `:N` at the end is part of the model name, not a concurrency limit.
- Known limit: Claude Code is not told the context window of a local server, because an exact
  small one makes it compact until it stops.
- Only your launch can choose an address: `--model`, `--model-<tier>`, your environment, your own
  `~/.claudish/config.json`, or a slot in the `--models` file of `claudish serve`. A project's
  `.claudish.json` (a profile or a routing rule), its `.env` and the `env` of its
  `.claude/settings.json` cannot.
- Inside Claude Code (its Bash tool, a hook, an MCP server) claudish ignores a model variable that
  names an address, and says so, because a project's settings can set one. Pass the address with
  `--model` there. In a terminal `CLAUDISH_MODEL=http://…` works.
- A request that names another address is refused and nothing is sent there. A project's
  `.claude/settings.json`, agent, command or skill can name a model, and so can a client of
  `claudish serve`. An address you type in `/model` looks the same to claudish, so it is refused
  too: start claudish with `--model`.
- An address stands alone: a `+` is refused, so write a `+` in a model's name as `%2B` and a `%` as
  `%25`. `--advisor` takes no address: declare the server under `customEndpoints`.
- claudish shows an address as `http://host:port/<model>`, without a path before the model. It
  follows a redirect inside the same server only.

---

## 6. Auto-Routing Priority Chain

When a model name has no explicit provider prefix and does not match a native pattern that maps to a provider with credentials, Claudish builds a fallback chain (implemented in `auto-route.ts` / `getFallbackChain()`).

### 6.1 Default Provider (v7.0.0+)

The fallback chain is **configurable** via the `defaultProvider` setting. Set it in any of these locations:

| Method | Example |
|--------|---------|
| Config file | `"defaultProvider": "litellm"` in `~/.claudish/config.json` |
| Env var | `CLAUDISH_DEFAULT_PROVIDER=openrouter` |
| CLI flag | `claudish --default-provider google "task"` |

**Precedence** (highest to lowest):
1. CLI flag `--default-provider`
2. `CLAUDISH_DEFAULT_PROVIDER` env var
3. `defaultProvider` in config file
4. `OPENROUTER_API_KEY` present → OpenRouter
5. Hardcoded `"openrouter"`

Valid values: any built-in provider name (`"openrouter"`, `"litellm"`, `"openai"`, `"anthropic"`, `"google"`) or a custom endpoint name from `customEndpoints`.

**Where it applies (proxy side, #468):** the proxy server resolves the effective default once at startup and passes it to `route()`, so **every bare-name chain served through the proxy** gets the default appended as a final fallback hop (deduped — `or` ≡ `openrouter`; explicit `provider@model` targets are never affected). Before #468 the proxy routed bare names with **no** fallback hop at all, whatever `defaultProvider` said — the setting only governed the CLI-side chain.

**Strict no-fallback mode takes TWO settings**: `routing["*"] = []` in user config AND a present-empty default — **in the env form only** (`CLAUDISH_DEFAULT_PROVIDER=""`). The resolver is asymmetric here (pinned): an env value that is present but empty is an explicit opt-out, but a config-file `defaultProvider: ""` is **not** — the truthiness guard in `resolveDefaultProvider()` (`default-provider.ts`) drops it and falls through to `OPENROUTER_API_KEY`/the hardcoded `openrouter` (precedence steps 4–5). An absent default is not an empty one either: with nothing set, the fallback hop resolves to the hardcoded `openrouter` and lands on every bare-name chain, an empty one included. Compose-deployed containers pass `CLAUDISH_DEFAULT_PROVIDER` empty by default (`docker-compose.yml`), which keeps them opt-out; a non-empty value there would add an OpenRouter (PAYG) hop to every bare-name chain.

### 6.2 Default chain (no `defaultProvider` set)

When `defaultProvider` is absent and only `OPENROUTER_API_KEY` is present:

1. **OpenCode Zen** — if `OPENCODE_API_KEY` is set.
2. **Provider subscription/coding plan** — if the native provider has a subscription alternative and credentials exist:
   - `kimi` → Kimi Coding Plan (`kc@kimi-for-coding`) if `KIMI_CODING_API_KEY` or OAuth present.
   - `minimax` → MiniMax Coding Plan (`mmc@`) if `MINIMAX_CODING_API_KEY` present.
   - `glm` → GLM Coding Plan at Z.AI (`gc@`) if `GLM_CODING_API_KEY` or `ZAI_CODING_API_KEY` present.
3. **Native provider API** — if the detected native provider has an API key or OAuth credentials.
4. **OpenRouter** — if `OPENROUTER_API_KEY` is set (universal fallback).

### 6.3 LiteLLM is never promoted automatically

Setting `LITELLM_BASE_URL` + `LITELLM_API_KEY` does **not** make LiteLLM the default. It once did, and the stderr hint that used to suggest making it explicit is gone too — `buildLegacyHint()` is a stub returning `null`, and `resolveDefaultProvider()` has no LiteLLM branch at all (`default-provider.ts`). Both were removed in commit 5 of the model-catalog/routing redesign.

To route through LiteLLM by default, say so explicitly:

```jsonc
{ "defaultProvider": "litellm" }      // ~/.claudish/config.json
```

or `CLAUDISH_DEFAULT_PROVIDER=litellm`. Explicit `litellm@model` targets are unaffected and always were.

If none of the chain entries have valid credentials, Claudish returns an error with instructions on how to authenticate.

---

## 7. Custom Routing Rules

Custom routing rules are defined in the `routing` key of `config.json` or `.claudish.json`. Local rules **entirely replace** global rules (no merge).

```json
{
  "routing": {
    "kimi-for-coding": ["kc", "kimi", "or"],
    "kimi-*": ["kimi", "or@moonshot/kimi-k2"],
    "glm-*": ["gc", "glm"],
    "*": ["litellm", "openrouter"]
  }
}
```

### Pattern Matching (priority order)

1. **Exact match** — e.g., `"kimi-for-coding"`: checked first.
2. **Glob patterns** — single `*` wildcard, e.g., `"kimi-*"`. Multiple patterns are sorted longest-first (most specific wins).
3. **Catch-all** — `"*"`: matches any model not matched above.

### Entry Format

Each entry in the routing chain array is a string. Format options:

- **`"provider"`** — Use the original model name on the specified provider (e.g., `"kimi"` uses `kimi@{originalModelName}`).
- **`"provider@model"`** — Use a specific model on the provider (e.g., `"or@moonshot/kimi-k2"` uses OpenRouter with the given model ID).

Provider shortcuts (same as `@` syntax) are resolved in entries. LiteLLM entries automatically use the model catalog resolver to find the vendor-prefixed model name.

### Catch-All Synthesis from `defaultProvider` (v7.0.0+)

When `defaultProvider` is set and no explicit `routing["*"]` catch-all exists in the config, Claudish synthesizes `routing["*"] = [<defaultProvider>]` at config load time. An explicit `routing["*"]` always takes precedence over the synthesized one.

```json
{
  "defaultProvider": "litellm",
  "routing": {
    "kimi-*": ["kc", "kimi", "or"]
  }
}
```

The above is equivalent to:

```json
{
  "routing": {
    "kimi-*": ["kc", "kimi", "or"],
    "*": ["litellm"]
  }
}
```

### Validation

Claudish warns at load time if:
- A pattern has multiple `*` wildcards (only single `*` is supported).
- A rule's entry list is empty (the pattern would have no fallback).

---

## 7.5 Custom Endpoints (v7.0.0+)

Define named custom endpoints in `~/.claudish/config.json` (or `.claudish.json`) under the `customEndpoints` key. Each endpoint becomes a provider prefix usable with `@` syntax.

### Simple endpoint

For OpenAI- or Anthropic-compatible servers:

```json
{
  "customEndpoints": {
    "my-vllm": {
      "kind": "simple",
      "url": "http://gpu-box:8000",
      "format": "openai",
      "apiKey": "${VLLM_API_KEY}",
      "modelPrefix": "my-org/",
      "models": ["llama3.1-70b", "qwen2.5-72b"]
    }
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `kind` | `"simple"` | yes | Discriminator |
| `url` | string | yes | Base URL of the server |
| `format` | `"openai"` or `"anthropic"` | yes | Wire format |
| `apiKey` | string | no | API key; supports `${VAR}` env expansion |
| `modelPrefix` | string | no | Prepended to model name before sending to API |
| `models` | string[] | no | Restrict to listed models; omit to allow any |

Usage: `claudish --model my-vllm@llama3.1-70b "task"`

### Complex endpoint

Full control over transport, auth, headers, and stream format:

```json
{
  "customEndpoints": {
    "corp-proxy": {
      "kind": "complex",
      "displayName": "Corporate LLM Proxy",
      "transport": "openai",
      "baseUrl": "https://llm.corp.internal",
      "apiPath": "/api/v2/chat/completions",
      "apiKey": "${CORP_LLM_KEY}",
      "authScheme": "X-Api-Key",
      "headers": { "X-Team": "platform" },
      "streamFormat": "openai-sse",
      "modelPrefix": "",
      "models": ["gpt-4o", "claude-sonnet"]
    }
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `kind` | `"complex"` | yes | Discriminator |
| `displayName` | string | yes | Human-readable name (shown in logs). Without it the entry fails validation and is skipped with a warning |
| `transport` | string | yes | Transport type (e.g., `"openai"`, `"anthropic"`) |
| `baseUrl` | string | yes | Server base URL |
| `apiPath` | string | no | Custom API path (overrides default for transport) |
| `apiKey` | string | no | API key; supports `${VAR}` env expansion |
| `authScheme` | string | no | Auth header scheme (default: `Bearer`; use `X-Api-Key` for header-name auth) |
| `headers` | object | no | Additional HTTP headers |
| `streamFormat` | string | no | Stream parser override (e.g., `"openai-sse"`, `"anthropic-sse"`) |
| `modelPrefix` | string | no | Prepended to model name |
| `models` | string[] | no | Restrict to listed models |

### Fork-only endpoint fields (this fork)

Fleet capacity and privacy fields, valid on both `simple` and `complex` kinds (validated by the same Zod schema):

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `maxConcurrency` | integer 0–32 | no | Max concurrent in-flight requests (0 = unlimited, 1 = sequential; omit = unbounded). For capacity-limited backends (single-GPU vLLM). An out-of-range value **fails validation and skips the whole entry** — the endpoint leaves the routing table. **#1487 — a slot is held to the end of the response body**: a streaming request keeps its slot until its body is read to the last byte, errors or is cancelled, so a cap of N means N concurrent generations, not N admissions per header round-trip. A body that nobody reads cannot park the lane: the slot is released 30 minutes after its headers, with a forced `[Concurrency] <name>: a slot was held … (#1487)` line that names a consumer which abandoned a body. The cap is read by the `openai` and `anthropic` transports only, and `CLAUDISH_LOCAL_QUEUE_ENABLED=0` disables it — the transport then logs `[<name>] Concurrency: N declared, NOT applied` instead of a cap line that reads as enforced. Kill switch `CLAUDISH_CONCURRENCY_HOLD=0` gives the slot back at the headers (the behavior before #1487); read when the transport is built, so a flip needs a recreate. **#1973 — on the plain route** (the bare-name `FallbackHandler` chain: local engine → GLM → DeepSeek), a NON-LAST candidate whose endpoint has reached `maxConcurrency` waits at most a bounded time for a slot (`CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS`, default 2 s — the #431 bound), then the route tries the next candidate; the bounded-busy 529 and its skip header never reach the client, and the busy advance does NOT move the route's sticky preference, so the next request tries the local engine first again (#1982: when that preference is a detour whose period has expired, one probe per period finds the engine full and the preferred candidate serves for the restarted period). The LAST candidate keeps today's unbounded FIFO and the kill switch `CLAUDISH_FAILOVER_STEP_SKIP=0` restores the unbounded wait on every candidate — **except under an outer caller's bound** (a bare-name cascade step marks its own on the request): the last attempt keeps that bound, and the route puts it back before returning, whatever happened inside. |
| `maxOutputTokens` | integer ≥ 1 | no | #431 — clamps `max_tokens` DOWN to this before the request leaves (never up; unset = verbatim). vLLM counts `prompt + max_tokens` against `--max-model-len` and refuses rather than trims: a ~240k prompt with the fleet-standard `max_tokens: 32000` against a 262144 window is a refusal; with the cap at 8192 the same prompt is served. Same field on simple and complex kinds. |
| `contextLimit` | integer ≥ 1 | no | #441 — the endpoint's TOTAL window (`--max-model-len` on vLLM: prompt + output counted together, refusal never trim). When set, `max_tokens` is clamped per request to `contextLimit − promptEstimate − max(2048, est/64)` (the proportional margin tracks the /4→/3.5 estimator drift on code-dense prompts — pre-review #442). The clamp estimate replaces each image/document base64 block with a fixed **1600-token allocation** (`estimateClampTokens`) — a 1 MB screenshot scores ~1.6k tokens, not ~750k (#442 review: without this, a screenshot turn clamped 16384 → 558). Below a useful floor of `min(max_tokens asked, 4096)` the clamp **stands down** (max_tokens verbatim) so the upstream refusal stays recoverable (#431 SKIP). This is the dynamic complement of `maxOutputTokens`: a compaction turn at the RX95 window (~250k prompt) with the fleet-standard `max_tokens: 32000` ships ~8.4k against a 262144 window instead of 400ing. Smallest cap wins when both fields are set. Unset = verbatim passthrough. Zero-code alternative (#441 option A): a plain `maxOutputTokens: 12000` also fits the RX95 window, but caps EVERY request — `contextLimit` only caps the ones near the window. Same field on simple and complex kinds. |
| `omitReasoningContent` | boolean | no | Drops `reasoning_content` from outbound assistant messages (strict-schema backends) |
| `clientAttribution` | boolean | no | #686/#718 — opt-in: outbound requests carry `x-claudish-client: <machine>:<workspace>` (composed from the inbound `x-claudish-machine`/`x-claudish-workspace` on **either ingress**, a missing part reading `unknown` — never absent) plus the client's machine header verbatim. For YOUR OWN engine fronts where one credential covers ~all traffic and the header is the only client discriminant. Never default-on: a custom endpoint can point at a third party (Aliyun, Mistral) and internal names must not leak there. Kill switch `CLAUDISH_CLIENT_ATTRIBUTION=0` (read per request). Both wires (openai + anthropic); pinned at the route level by `proxy-server-client-attribution.test.ts` (#682) |

With `transport: "openai"`, the picker asks this endpoint for its models at the `/models` path
beside the `apiPath` it declares — `/api/v2/chat/completions` above is asked at `/api/v2/models`.

### Environment variable expansion

The `apiKey` field supports `${VAR_NAME}` syntax. Claudish expands it from `process.env` at startup. This avoids hardcoding secrets in config files:

```json
"apiKey": "${MY_CUSTOM_API_KEY}"
```

### Validation

Claudish validates all `customEndpoints` entries with Zod at proxy startup. Invalid entries:
- Emit a warning to stderr with the validation error
- Are skipped (not registered)
- Do not prevent the proxy from starting

An entry whose name is a builtin provider's name, shortcut or legacy prefix is skipped the same
way, with the warning `customEndpoints['<name>'] skipped: '<name>' is already claimed by builtin
provider '<owner>' (as its name, a shortcut, or a legacy prefix). The builtin wins. Rename your
entry (e.g. '<name>-custom') to use it.` That includes `anthropic`, `a`, `api` and `claude`, which name the
Claude API and the Claude subscription ([5.2.1](#521-claude-the-claude-subscription-and-the-claude-api)).

### Runtime registration

Each valid custom endpoint calls `registerRuntimeProvider()` (injects into the provider resolver) and `registerRuntimeProfile()` (injects into the transport layer). The endpoint name becomes a valid provider shortcut immediately.

---

## 7.6 Scoped Inbound Keys (#400)

For external consumers (a shared GPU lane, a friend testing the fleet): a key that authenticates exactly like the proxy key but reaches **only** the models its allowlist names. Subscriptions stay fleet-internal; revoking the external is deleting one config entry, never rotating `CLAUDISH_PROXY_KEY` fleet-wide.

```json
{
  "apiKeys": {
    "INBOUND_EXTERNAL_KEY": "ck-xxxxxxxx"
  },
  "inboundKeys": {
    "external-jamin": {
      "key": "${INBOUND_EXTERNAL_KEY}",
      "allowModels": ["swift-1.5-27b", "qwen3.6-35b-a3b", "frognano-4b"]
    }
  }
}
```

| Field         | Type     | Required | Description                                                        |
|---------------|----------|----------|--------------------------------------------------------------------|
| `key`         | string   | yes      | Secret; supports `${VAR}` expansion from `apiKeys` first, then env |
| `allowModels` | string[] | yes      | Model ids this key may serve. Non-empty.                           |

Semantics (resolved in `handlers/shared/inbound-keys.ts`):

- **Bare names** pass iff the **client-sent model string** is allowlisted. For a bare name that string *is* the parsed id (`parseModelSpec` returns it unchanged) — the `routing` / `customEndpoints` resolution that picks the serving target runs **later**, inside the route handler, so it never feeds this gate. A name that exists only as a routing **alias** is therefore refused unless the alias is listed **as the client spells it**. Measured 2026-10-08 on the hub: `swift-1.5-27b` → `403`, which listed only `qwen3.6-35b-a3b`; both spellings name the same routing target (`vllm-myia@qwen3.6-35b-a3b`), so the two are independent allowlist entries, not one name in two forms.
- **Explicit provider forms** (`provider@model`) pass only on an **exact raw allowlist hit** — `or@swift-1.5-27b` is refused, an allowlisted id must not ride onto a different transport's wire.
- **An allowlisted explicit `provider@model` is served AS NAMED** (#1427): the allowlist is the operator's decision about the MODEL, so the request is not put on a role lane — neither the role mapping (`modelMap[role]`, §8) nor the role's config-arm (`CLAUDISH_FAILOVER_ACTIVE`) rewrites it, and the request writes no fleet state (no arm, no wall, no per-session dwell pin). It is served by the model it names or fails there: the role's cascade is not walked, because its steps are models this key's allowlist does not name. A client **without** a scoped key is unaffected — a bare role name still maps to `modelMap[role]`. Only the `@` spelling pins: a bare id an allowlist names is read as the role it spells, like any bare role name.
- Anything else is a labeled `403 permission_error` (`[InboundKey] key '<name>' is not permitted to use model '<model>'…`) + one `[InboundKey] refused key=<name> model=<model>` marker per refusal. Wording deliberately free of quota-class words (#296 doctrine: `isQuotaExhaustion` must never arm on it).
- The gate runs **before** the Anthropic passthrough exemption — a scoped key never rides the native lane either.
- Applies to every ingress this auth covers: `/v1/messages`, `/v1/chat/completions`, `/v1/messages/count_tokens`.
- **A relayed request is scoped too (#1445)** — the scope decision reads **every credential presented**, not only the one that authenticated the hop: `x-proxy-key` (the sidecar's cluster key), `x-api-key`, `authorization`, and `x-claudish-consumer-key` (where the relay re-homes a client `x-api-key` or `x-proxy-key` it must delete or overwrite — one comma-joined list once two values rode the hop; see `docs/reference/relay-internals.md`). A scoped hit governs whatever the cluster key says; a valued header that is not a scoped key authenticates nothing on its own. **Two different scoped keys presented together are refused**: a labeled `403 permission_error` (`[InboundKey] conflicting keys (<name>, <name>) — present one scoped key per request`) naming both keys and never a value, plus one `[InboundKey] refused conflicting keys=<names> model=<model>` marker. A scope can only narrow what a request reaches, and taking one of the two by header order would let the wider key win; the same key in two carriers is one credential. So a consumer pointed at a sidecar keeps its allowlist and its #1427 pin — unless the relay's own ingress refuses the key first, which it does only when **that relay** carries the key's `inboundKeys` entry.
- **Attribution**: requests authed by a scoped key carry `inbound_key: "<name>"` in the capture envelope (`req-*.json`) — key-based, stable where external IPs are dynamic. The stdout `[Request]` line is unchanged (pinned consumer contract).

Validation doctrine (same as `customEndpoints`): an entry failing validation — missing/empty key, unresolvable `${VAR}`, empty `allowModels`, a key value equal to a full-access proxy key or duplicated across entries — is **skipped with one stderr warning, never a crash**. Inert with no `inboundKeys` config: zero behavior change. An entry may also carry a `maxConcurrency` (#406) capping that key's concurrent in-flight requests: acquired at authentication, released on the response lifecycle (immediately for a non-SSE response, on stream close/cancel for SSE); at the cap the refusal is a labeled `429` whose wording deliberately never arms `isQuotaExhaustion`. An unreadable cap (`0`, negative, non-integer, `null`) **skips the entry** — never "unlimited".

Requires a proxy restart to take effect (config read once per proxy lifetime — same lifecycle as `customEndpoints`).

---

## 7.7 Per-Machine Nominal (#1490)

`CLAUDISH_MACHINE_NOMINAL` gives ONE machine its own **nominal** for a role, on a shared proxy (typically the hub), without an arm and without touching the role's fleet resolution:

```bash
CLAUDISH_MACHINE_NOMINAL=sonnet@myia-po-2025=cx@gpt-6.1-terra
```

Comma-separated pieces, each `<role>@<machine>=<target>`; role is one of `opus|sonnet|haiku|fable` (case-insensitive), target any spec the proxy accepts (`provider@model` included, so `@` is legal inside the target).

Resolution for a request of that role carrying `X-Claudish-Machine: <machine>` (no header → never matches; header value is trimmed and lower-cased):

1. the machine's override target (served as the nominal — **not announced**);
2. the fleet nominal (`modelMap[role]` / `--model`, announcement rules as before) when the override's bucket is walled;
3. the role's cascade `CLAUDISH_FAILOVER_<ROLE>` when an arm holds or both buckets are walled.

Rules:

- **Not an arm.** Nothing is armed by configuring it, and an explicit `CLAUDISH_FAILOVER_ACTIVE` (role-wide or `role@machine`) still wins over the override: while an arm holds, the cascade serves and the override is not offered.
- **The fleet nominal IS a failover** — when it serves in place of an exhausted override it is announced like any substitution ("the fleet `sonnet` nominal …, in place of this machine's own nominal X"), and its wall is counted on its OWN bucket (#275), so a fleet-metric wall never diverts the override machine.
- **Phase is derived from walls, re-read every attempt**: when the override's bucket wall lifts, the machine returns to its own nominal by itself — no gesture, no timer.
- **Malformed piece / unknown role → one stderr warning and the piece is skipped** (`[Nominal] Ignoring malformed CLAUDISH_MACHINE_NOMINAL piece …`); the others still apply. One `[Nominal] machine override <role>@<machine> = <target>` line per accepted piece at startup.
- **An unroutable override is skipped, not fatal** (#769 class): one `[Nominal] SKIP machine override …` line, and that machine is served by the fleet nominal (announced) for the request.
- **An Anthropic target is written bare** (`sonnet@myia-po-2025=claude-sonnet-5-6`, #1916), never `anthropic@…`: the native lane then receives exactly that id, whatever the client spelled. It is served with the CLIENT's own Anthropic login. A request without one (a script or an SDK client on a claudish key) keeps the fleet nominal, unannounced, with one `[Nominal] SKIP machine nominal … (#1916)` line.
- Order of precedence with the other mechanisms: a scoped inbound key's explicit pin (#1427) and an alias-only explicit `provider@model` (#1150 b) are untouched — the override applies to a role request, not to a model the client named as a model. The `#1916` line above is not emitted for a scoped key's pinned request either: that marker says the fleet nominal serves, and a pin is served by the model it names.
- Read at proxy **startup** (like every failover knob): a flip needs a recreate (#310). Compose passes it through (`CLAUDISH_MACHINE_NOMINAL=${CLAUDISH_MACHINE_NOMINAL:-}`).

Narrative, design and measurements: `docs/reference/budget-failover.md` §Per-machine nominal (#1490).

---

## 8. Model Mapping Priority

For each role slot (opus, sonnet, haiku, fable, subagent), resolution from highest to lowest priority:

1. CLI flag: `--model-opus`, `--model-sonnet`, `--model-haiku`, `--model-fable`, `--model-subagent`
2. `CLAUDISH_MODEL_OPUS`, `CLAUDISH_MODEL_SONNET`, `CLAUDISH_MODEL_HAIKU`, `CLAUDISH_MODEL_FABLE`, `CLAUDISH_MODEL_SUBAGENT`
3. `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_FABLE_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`
4. Profile `models` fields from active profile (local `.claudish.json` first, then global `~/.claudish/config.json`)
5. No mapping set: Claude Code uses its own internal defaults for that role

The **primary model** (`--model` / `CLAUDISH_MODEL` / `ANTHROPIC_MODEL`) is separate from role mappings and determines what provider/model handles the main conversation. Role mappings tell Claude Code which models to use internally for different task types.

---

## 9. Local Model Support

Claudish provides specialized support for local inference servers with these behaviors:

### Context Window

- Detected automatically via Ollama's `/api/show` endpoint or LM Studio's `/v1/models` endpoint.
- Override with `CLAUDISH_CONTEXT_WINDOW=<integer>`.
- For Ollama, Claudish explicitly sets `options.num_ctx` to at least 32768 to prevent Ollama's default 2048-token silent truncation.

### Request Queue

The `LocalModelQueue` (in `handlers/shared/local-queue.ts`) serializes requests to prevent GPU out-of-memory errors:
- Default: sequential (1 at a time), controlled by `CLAUDISH_LOCAL_MAX_PARALLEL`.
- Range: 1–8 (values above 8 are capped at 8).
- Disable entirely: `CLAUDISH_LOCAL_QUEUE_ENABLED=false`.
- Per-model override via concurrency suffix: `ollama@llama3.2:3` allows 3 concurrent requests for that model spec.
- `ollama@model:0` means no concurrency limit (bypasses the queue).

### Timeouts

Local provider requests use extended timeouts (10 minutes for headers + body) to accommodate slow local inference. Default undici headersTimeout of 30s is too short.

### Tool Description Summarization

For small local models with limited context, `--summarize-tools` (or `CLAUDISH_SUMMARIZE_TOOLS=1`) compresses Claude Code's tool descriptions to reduce prompt token usage.

### Qwen No-Think Mode

For local Qwen models, setting `CLAUDISH_QWEN_NO_THINK=1` prepends `/no_think` to the system prompt to disable the model's chain-of-thought reasoning mode, reducing latency.

---

## 10. Cache and Data Files

| Path | Purpose | Auto-update Trigger |
|------|---------|---------------------|
| `~/.claudish/config.json` | Global settings, profiles, telemetry, routing | Profile/telemetry commands |
| `~/.claudish/all-models.json` | Full OpenRouter model catalog | Every 2 days; or `--force-update` |
| `~/.claudish/litellm-models-{hash}.json` | LiteLLM model list (one file per unique `LITELLM_BASE_URL`) | On each LiteLLM model list fetch |
| `~/.claudish/kimi-oauth.json` | Kimi OAuth access + refresh tokens | `claudish --kimi-login` |
| `.claudish.json` | Local/project config | Profile commands with `--local` |
| `.env` | Environment variables (auto-loaded at startup) | Manual |

Cache files can be force-refreshed with `claudish --models --force-update` or `claudish --top-models --force-update`. The `--force-update` flag deletes `all-models.json`, `pricing-cache.json`, and all `litellm-models-*.json` files before fetching fresh data.

---

## 11. MCP (Model Context Protocol) Server Mode

Running `claudish --mcp` starts Claudish as an MCP server. In this mode, Claudish exposes itself as a tool provider to MCP-compatible clients rather than launching Claude Code.

---

## 12. Vendor Prefix Auto-Resolution (ModelCatalogResolver)

When routing through aggregators like OpenRouter or LiteLLM, models require vendor-prefixed names (e.g., `qwen/qwen3-coder-next`) that users should not need to know. The `ModelCatalogResolver` interface in `providers/model-catalog-resolver.ts` automatically finds the correct prefix.

**How it works**:
1. User specifies bare model name (e.g., `or@qwen3-coder-next`).
2. Resolver searches the provider's cached model catalog for an exact suffix match.
3. If found, uses the vendor-prefixed ID (e.g., `qwen/qwen3-coder-next`).
4. If the in-memory cache is cold, falls back to the disk cache (`~/.claudish/all-models.json`, persisted by the last successful refresh); if that is absent too, the bare name is passed through unchanged — there is no static fallback map (removed upstream `ba650d5`).

**Rules**:
- Exact match only; no fuzzy or normalized matching.
- Dynamic catalogs (from provider APIs) are primary; disk cache next; passthrough unchanged otherwise.
- Resolution is synchronous (`resolveModelNameSync()`) using in-memory cache + `readFileSync`.

**Current resolvers**:
- **OpenRouter**: Searches the slim in-memory catalog + `all-models.json` by exact suffix (modelId → aliases → externalId → suffix).
- **LiteLLM**: Searches `litellm-models-{hash}.json` by exact match and prefix-stripping.

---

## 13. Limitations

This reference does NOT cover:

1. **Claude Code flags**: The full list of flags that can be passed through to Claude Code (use `claude --help`). Claudish forwards any unrecognized flag automatically.
2. **Cost tracking internals**: The detailed algorithm for cost accumulation and the format of cost data files.
3. **MCP server protocol**: The specific MCP tool definitions and protocol details when running in `--mcp` mode.
4. **Smoke test configuration**: The `packages/cli/scripts/smoke/` configuration for provider smoke tests.
5. **Token file format**: The internal token counting files used by `writeTokenFile` for the status line display.

---

## Appendix: Quick Reference Card

```
# Install / verify
npm install -g claudish
claudish --version

# Interactive mode (model selector appears)
claudish
claudish --free          # only free models
claudish -p myprofile    # with specific profile

# Single-shot (no model selector)
claudish --model g@gemini-2.0-flash "task"
claudish --model oai@gpt-4o "task"
claudish --model ollama@llama3.2 "task"

# List providers' models in Claude Code's /model (switch there, no restart)
claudish --model devin@ --model 'or@*'
claudish --model devin@swe-1.7 --model ag@     # starts on devin@swe-1.7

# Model role mapping
claudish --model-opus g@gemini-3-pro --model-sonnet oai@gpt-5.3

# Auto-approve + disable sandbox (CI/automation)
claudish -y --dangerous --model g@gemini-2.0-flash "task"

# Debug
claudish --debug --model g@gemini-2.0-flash "task"

# Profile management
claudish init
claudish profile list
claudish profile add --global
claudish profile use myprofile --global

# Model discovery
claudish --models               # all models
claudish --models gemini        # search
claudish --top-models           # curated list
claudish --models --json        # JSON output

# OAuth login
claudish --kimi-login

# Telemetry
claudish telemetry status
claudish telemetry off
```

---

*This document was generated from direct codebase analysis of Claudish source at `packages/cli/src/`. Last updated for v7.0.0 (default provider, custom endpoints, routing rules catch-all synthesis). Key files: `cli.ts`, `config.ts`, `model-parser.ts`, `provider-resolver.ts`, `auto-route.ts`, `remote-provider-registry.ts`, `profile-config.ts`, `routing-rules.ts`.*
