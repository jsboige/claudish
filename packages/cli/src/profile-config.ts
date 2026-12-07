/**
 * Claudish Profile Configuration
 *
 * Manages user profiles for model mapping.
 * Supports two scopes:
 *   - Global: ~/.claudish/config.json (shared across all projects)
 *   - Local:  .claudish.json in project root (project-specific overrides)
 *
 * Resolution order: local config takes priority over global config.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { profileFailureReason } from "./profile-shape.js";

// Config directory and file paths.
// CLAUDISH_CONFIG_PATH overrides the file location (#791). It is read per
// call, never latched at module load, so a test can point the whole process
// at a scratch file in beforeAll. Unset — the only fleet state — the
// resolved value is exactly what it was before the override existed.
const CONFIG_DIR = join(homedir(), ".claudish");
const DEFAULT_CONFIG_FILE = join(CONFIG_DIR, "config.json");
const LOCAL_CONFIG_FILENAME = ".claudish.json";

/** Resolved config path: CLAUDISH_CONFIG_PATH when set, ~/.claudish/config.json otherwise. */
export function configFilePath(): string {
  return process.env.CLAUDISH_CONFIG_PATH ?? DEFAULT_CONFIG_FILE;
}

export type ProfileScope = "local" | "global";

/**
 * Model mapping for a profile
 * Maps Claude model types to OpenRouter model IDs
 */
export interface ModelMapping {
  opus?: string; // Model for opus (claude-opus-*)
  sonnet?: string; // Model for sonnet (claude-sonnet-*)
  haiku?: string; // Model for haiku (claude-haiku-*)
  fable?: string; // Model for fable (claude-fable-*)
  subagent?: string; // Model for subagents (CLAUDE_CODE_SUBAGENT_MODEL)
}

/**
 * A named profile with model mappings
 */
export interface Profile {
  name: string;
  description?: string;
  models: ModelMapping;
  createdAt: string;
  updatedAt: string;
}

/**
 * Profile with scope metadata for display
 */
export interface ProfileWithScope extends Profile {
  scope: ProfileScope;
  isDefault: boolean;
  shadowed?: boolean; // global profile hidden by same-name local profile
}

/**
 * A single routing destination: either "provider" (uses the original model name)
 * or "provider@model" (uses a specific model on that provider).
 */
export type RoutingEntry = string;

/**
 * Custom routing rules: maps a model name pattern to an ordered list of routing
 * destinations to try. Patterns can be exact names, globs ("kimi-*"), or "*"
 * catch-all. Local .claudish.json rules replace global rules entirely.
 */
export type RoutingRules = Record<string, RoutingEntry[]>;

/**
 * Telemetry consent state. Persisted to ~/.claudish/config.json under the
 * "telemetry" key. Absence of the "telemetry" key means the user has never
 * been prompted (equivalent to enabled: false, askedAt: undefined).
 */
export interface TelemetryConsent {
  /** Explicit opt-in. Default is false (disabled until user says yes). */
  enabled: boolean;
  /**
   * ISO 8601 UTC timestamp of when the user was asked. Absent means the user
   * has never seen the consent prompt. This is the gate for re-prompting.
   */
  askedAt?: string;
  /**
   * Claudish version string when the user was first prompted. Stored for
   * future re-consent logic (e.g., if schema changes significantly).
   */
  promptedVersion?: string;
}

/**
 * Anonymous usage stats consent state. Persisted to ~/.claudish/config.json
 * under the "stats" key. Stats are OFF by default — user must explicitly enable.
 */
export interface StatsConsent {
  /** Explicit opt-in. Default: false (disabled until user says yes). */
  enabled: boolean;
  /** ISO 8601 UTC of when the user first enabled stats. */
  enabledAt?: string;
  /** ISO 8601 UTC of last monthly banner shown. */
  lastMonthlyPrompt?: string;
  /** ISO 8601 UTC of last successful batch send. */
  lastSentAt?: string;
  /** Claudish version when first prompted. */
  promptedVersion?: string;
}

/**
 * Root configuration structure
 */
export interface ClaudishProfileConfig {
  version: string;
  defaultProfile: string;
  profiles: Record<string, Profile>;
  /** Telemetry consent state. Absent = never prompted. */
  telemetry?: TelemetryConsent;
  /** Anonymous usage stats consent state. Absent = never configured (defaults to disabled). */
  stats?: StatsConsent;
  /**
   * Custom routing rules. Local .claudish.json rules replace global rules entirely.
   * Maps model name patterns (exact, glob, or "*") to ordered lists of routing entries.
   */
  routing?: RoutingRules;
  /** API keys stored in config (NOT env files). Env vars take precedence at runtime. */
  apiKeys?: Record<string, string>;
  /** Custom provider endpoints (env var name → URL) */
  endpoints?: Record<string, string>;
  /** ISO timestamp when user confirmed auto-approve behavior. Absent = never confirmed. */
  autoApproveConfirmedAt?: string;
  /** Diagnostic output mode: auto (default), logfile, off */
  diagMode?: "auto" | "logfile" | "off";

  /**
   * Default provider for bare model names. One of the builtin names
   * (openrouter, litellm, openai, anthropic, google) or a key from `customEndpoints`.
   * Precedence: --default-provider flag > CLAUDISH_DEFAULT_PROVIDER env > this field.
   * Phase 2 wires this into the routing fallback chain.
   */
  defaultProvider?: string;

  /**
   * Named custom endpoints. Each entry is either a "simple" config
   * (URL + format + key) or a "complex" config (full provider profile).
   * NOTE: This is distinct from the legacy `endpoints?: Record<string, string>` field
   * which is just an env-var → URL map for builtin providers.
   * Validation of entries happens at the consumption site (Phase 3) via Zod, not here.
   */
  customEndpoints?: Record<string, unknown>;
  /**
   * Per-provider concurrency caps for BUILTIN providers (custom endpoints use
   * per-endpoint `maxConcurrency` instead). Keyed by provider name
   * (e.g. "glm-coding" for gc@). The transport runs at most N requests in flight
   * to that provider, queuing the rest (never rejects). Bounds pile-up during
   * slow-provider periods so a single slow backend can't starve the event loop
   * and cascade into gateway timeouts. See ConcurrencyLimiter.
   */
  providerConcurrency?: Record<string, number>;
  /** Proxy authentication key — clients must send x-proxy-key matching this value */
  proxyKey?: string;
  /** Retiring proxy key, still accepted during a rotation window (env: CLAUDISH_PROXY_KEY_PREVIOUS) */
  proxyKeyPrevious?: string;
  /**
   * Scoped inbound keys (#400): authenticate like `proxyKey` but reach ONLY the
   * models their allowModels names (subscriptions stay fleet-internal — external
   * consumers get their own revocable key). Keyed by entry NAME (what markers
   * and captures log — never the value); `key` may be a `${VAR}` reference into
   * `apiKeys` or env. Entries failing validation are skipped with one stderr
   * warning at load, never a crash. Semantics resolved in
   * handlers/shared/inbound-keys.ts.
   */
  inboundKeys?: Record<string, { key: string; allowModels: string[] }>;
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG: ClaudishProfileConfig = {
  version: "1.0.0",
  defaultProfile: "default",
  profiles: {
    default: {
      name: "default",
      description: "Default profile - shows model selector when no model specified",
      models: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  },
};

// ─── Global Config ───────────────────────────────────────

/**
 * Ensure global config directory exists
 */
function ensureConfigDir(): void {
  // With CLAUDISH_CONFIG_PATH set, the directory to guarantee is the one the
  // overridden file lives in (a scratch dir may not exist yet).
  const dir = dirname(configFilePath());
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/**
 * Merge a parsed config.json onto the defaults, preserving every field the
 * proxy reads. Extracted from loadConfig (#410) so the copy list is testable
 * without the filesystem seam — a field present in the interface but missing
 * here is silently dropped from every running proxy (that is exactly how
 * `inboundKeys` shipped dead: #402 wired the resolver, the loader dropped it,
 * and the unit tests built configs directly, bypassing this function).
 */
export function mergeLoadedConfig(
  config: Partial<ClaudishProfileConfig>
): ClaudishProfileConfig {
  // Validate and merge with defaults
  const merged: ClaudishProfileConfig = {
    version: config.version || DEFAULT_CONFIG.version,
    defaultProfile: config.defaultProfile || DEFAULT_CONFIG.defaultProfile,
    profiles: config.profiles || DEFAULT_CONFIG.profiles,
  };
  // Preserve telemetry consent state if present
  if (config.telemetry !== undefined) {
    merged.telemetry = config.telemetry;
  }
  // Preserve stats consent state if present
  if (config.stats !== undefined) {
    merged.stats = config.stats;
  }
  // Preserve custom routing rules if present
  if (config.routing !== undefined) {
    merged.routing = config.routing;
  }
  if (config.apiKeys !== undefined) {
    merged.apiKeys = config.apiKeys;
  }
  if (config.endpoints !== undefined) {
    merged.endpoints = config.endpoints;
  }
  if (config.autoApproveConfirmedAt !== undefined) {
    merged.autoApproveConfirmedAt = config.autoApproveConfirmedAt;
  }
  if (config.defaultProvider !== undefined) {
    merged.defaultProvider = config.defaultProvider;
  }
  if (config.customEndpoints !== undefined) {
    merged.customEndpoints = config.customEndpoints;
  }
  if (config.providerConcurrency !== undefined) {
    merged.providerConcurrency = config.providerConcurrency;
  }
  if (config.proxyKey !== undefined) {
    merged.proxyKey = config.proxyKey;
  }
  if (config.proxyKeyPrevious !== undefined) {
    merged.proxyKeyPrevious = config.proxyKeyPrevious;
  }
  // #410 — scoped inbound keys (#400) live in config.json; forgetting them
  // here made every deployed proxy resolve zero inbound keys, silently.
  if (config.inboundKeys !== undefined) {
    merged.inboundKeys = config.inboundKeys;
  }
  return merged;
}

/**
 * Load global configuration from ~/.claudish/config.json
 * Returns default config if file doesn't exist
 */
export function loadConfig(): ClaudishProfileConfig {
  ensureConfigDir();

  if (!existsSync(configFilePath())) {
    return { ...DEFAULT_CONFIG };
  }

  // #1525 — `content` is kept for the warning. The reason comes from the
  // file's shape, never from the error's message: a JSON error quotes the text
  // around the fault, and on an unquoted value Bun prints the whole token.
  let content: string | undefined;
  try {
    content = readFileSync(configFilePath(), "utf-8");
    const config = JSON.parse(content) as ClaudishProfileConfig;
    return mergeLoadedConfig(config);
  } catch (error) {
    console.error(
      `Warning: Failed to load config, using defaults: ${profileFailureReason(content, error)}`
    );
    return { ...DEFAULT_CONFIG };
  }
}

/**
 * Save global configuration to file
 */
export function saveConfig(config: ClaudishProfileConfig): void {
  ensureConfigDir();
  writeFileSync(configFilePath(), JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Check if global config file exists
 */
export function configExists(): boolean {
  return existsSync(configFilePath());
}

/**
 * Get global config file path
 */
export function getConfigPath(): string {
  return configFilePath();
}

// ─── Local Config ────────────────────────────────────────

/**
 * Get path to local config file (.claudish.json in CWD)
 */
export function getLocalConfigPath(): string {
  return join(process.cwd(), LOCAL_CONFIG_FILENAME);
}

/**
 * Check if local config file exists
 */
export function localConfigExists(): boolean {
  return existsSync(getLocalConfigPath());
}

/**
 * Detect if CWD looks like a project directory
 */
export function isProjectDirectory(): boolean {
  const cwd = process.cwd();
  return [".git", "package.json", "Cargo.toml", "go.mod", "pyproject.toml", ".claudish.json"].some(
    (f) => existsSync(join(cwd, f))
  );
}

/**
 * Load local configuration from .claudish.json in CWD
 * Returns null if file doesn't exist
 */
export function loadLocalConfig(): ClaudishProfileConfig | null {
  const localPath = getLocalConfigPath();

  if (!existsSync(localPath)) {
    return null;
  }

  // #1525 — same file family, same warning rule as loadConfig().
  let content: string | undefined;
  try {
    content = readFileSync(localPath, "utf-8");
    const config = JSON.parse(content) as ClaudishProfileConfig;

    const local: ClaudishProfileConfig = {
      version: config.version || DEFAULT_CONFIG.version,
      defaultProfile: config.defaultProfile || "",
      profiles: config.profiles || {},
    };
    // Preserve custom routing rules if present
    if (config.routing !== undefined) {
      local.routing = config.routing;
    }
    return local;
  } catch (error) {
    console.error(`Warning: Failed to load local config: ${profileFailureReason(content, error)}`);
    return null;
  }
}

/**
 * Save local configuration to .claudish.json in CWD
 */
export function saveLocalConfig(config: ClaudishProfileConfig): void {
  writeFileSync(getLocalConfigPath(), JSON.stringify(config, null, 2), "utf-8");
}

// ─── Scope-Aware Operations ─────────────────────────────

function loadConfigForScope(scope: ProfileScope): ClaudishProfileConfig {
  if (scope === "local") {
    return loadLocalConfig() || { version: "1.0.0", defaultProfile: "", profiles: {} };
  }
  return loadConfig();
}

function saveConfigForScope(config: ClaudishProfileConfig, scope: ProfileScope): void {
  if (scope === "local") {
    saveLocalConfig(config);
  } else {
    saveConfig(config);
  }
}

/**
 * Check if config exists for a given scope
 */
export function configExistsForScope(scope: ProfileScope): boolean {
  if (scope === "local") {
    return localConfigExists();
  }
  return configExists();
}

/**
 * Get config file path for a given scope
 */
export function getConfigPathForScope(scope: ProfileScope): string {
  if (scope === "local") {
    return getLocalConfigPath();
  }
  return getConfigPath();
}

/**
 * Get a profile by name with optional scope
 * - scope="local": only local config
 * - scope="global": only global config
 * - scope=undefined: local first, then global
 */
export function getProfile(name: string, scope?: ProfileScope): Profile | undefined {
  if (scope === "local") {
    const local = loadLocalConfig();
    return local?.profiles[name];
  }
  if (scope === "global") {
    const config = loadConfig();
    return config.profiles[name];
  }

  // No scope: local first, then global
  const local = loadLocalConfig();
  if (local?.profiles[name]) {
    return local.profiles[name];
  }
  const config = loadConfig();
  return config.profiles[name];
}

/**
 * Get the default profile with optional scope
 * - scope="local": only local config's default
 * - scope="global": only global config's default
 * - scope=undefined: local default first (if local config exists and has a non-empty defaultProfile),
 *   otherwise fall through to global
 */
export function getDefaultProfile(scope?: ProfileScope): Profile {
  if (scope === "local") {
    const local = loadLocalConfig();
    if (local && local.defaultProfile && local.profiles[local.defaultProfile]) {
      return local.profiles[local.defaultProfile];
    }
    // Local config exists but no valid default — return empty
    return DEFAULT_CONFIG.profiles.default;
  }

  if (scope === "global") {
    const config = loadConfig();
    const profile = config.profiles[config.defaultProfile];
    if (profile) return profile;
    const firstProfile = Object.values(config.profiles)[0];
    if (firstProfile) return firstProfile;
    return DEFAULT_CONFIG.profiles.default;
  }

  // No scope: local-first resolution
  const local = loadLocalConfig();
  if (local && local.defaultProfile) {
    // Resolve the name local-first, then global
    const profile = getProfile(local.defaultProfile);
    if (profile) return profile;
  }

  // Fall through to global
  const config = loadConfig();
  const profile = config.profiles[config.defaultProfile];
  if (profile) return profile;
  const firstProfile = Object.values(config.profiles)[0];
  if (firstProfile) return firstProfile;
  return DEFAULT_CONFIG.profiles.default;
}

/**
 * Get all profile names with optional scope
 * - scope="local"/"global": names from that scope only
 * - scope=undefined: merged set from both
 */
export function getProfileNames(scope?: ProfileScope): string[] {
  if (scope === "local") {
    const local = loadLocalConfig();
    return local ? Object.keys(local.profiles) : [];
  }
  if (scope === "global") {
    const config = loadConfig();
    return Object.keys(config.profiles);
  }

  // Merged set
  const local = loadLocalConfig();
  const config = loadConfig();
  const names = new Set<string>([
    ...(local ? Object.keys(local.profiles) : []),
    ...Object.keys(config.profiles),
  ]);
  return [...names];
}

/**
 * Add or update a profile in the specified scope
 */
export function setProfile(profile: Profile, scope: ProfileScope = "global"): void {
  const config = loadConfigForScope(scope);

  const existingProfile = config.profiles[profile.name];
  if (existingProfile) {
    profile.createdAt = existingProfile.createdAt;
  } else {
    profile.createdAt = new Date().toISOString();
  }
  profile.updatedAt = new Date().toISOString();

  config.profiles[profile.name] = profile;
  saveConfigForScope(config, scope);
}

/**
 * Delete a profile from the specified scope
 * For global scope: cannot delete the last profile
 * For local scope: can delete any profile (local config can be empty)
 */
export function deleteProfile(name: string, scope: ProfileScope = "global"): boolean {
  const config = loadConfigForScope(scope);

  if (!config.profiles[name]) {
    return false;
  }

  // Only enforce "last profile" constraint on global scope
  if (scope === "global") {
    const profileCount = Object.keys(config.profiles).length;
    if (profileCount <= 1) {
      throw new Error("Cannot delete the last global profile");
    }
  }

  delete config.profiles[name];

  // If we deleted the default profile, set a new default
  if (config.defaultProfile === name) {
    const remaining = Object.keys(config.profiles);
    config.defaultProfile = remaining.length > 0 ? remaining[0] : "";
  }

  saveConfigForScope(config, scope);
  return true;
}

/**
 * Set the default profile in the specified scope
 */
export function setDefaultProfile(name: string, scope: ProfileScope = "global"): void {
  const config = loadConfigForScope(scope);

  if (!config.profiles[name]) {
    // For setting default, the profile must exist in the target scope
    throw new Error(`Profile "${name}" does not exist in ${scope} config`);
  }

  config.defaultProfile = name;
  saveConfigForScope(config, scope);
}

/**
 * Get model mapping from a profile
 * Uses local-first resolution when no scope is given
 */
export function getModelMapping(profileName?: string): ModelMapping {
  const profile = profileName ? getProfile(profileName) : getDefaultProfile();

  if (!profile) {
    return {};
  }

  // #1246 — a profile PRESENT in config.json but written without the `models`
  // key used to yield `undefined` here, and the one production caller
  // (`startNativePinAutoWatch`) died on it 30 s after the boot. The type says
  // `models` is required; the file on disk does not always carry it.
  return profile.models ?? {};
}

/**
 * Create a new profile with the given models in the specified scope
 */
export function createProfile(
  name: string,
  models: ModelMapping,
  description?: string,
  scope: ProfileScope = "global"
): Profile {
  const now = new Date().toISOString();
  const profile: Profile = {
    name,
    description,
    models,
    createdAt: now,
    updatedAt: now,
  };

  setProfile(profile, scope);
  return profile;
}

/**
 * List profiles from a single scope (legacy behavior for global)
 */
export function listProfiles(): Profile[] {
  const config = loadConfig();
  return Object.values(config.profiles).map((profile) => ({
    ...profile,
    isDefault: profile.name === config.defaultProfile,
  })) as (Profile & { isDefault?: boolean })[];
}

/**
 * List all profiles from both scopes with scope metadata
 */
export function listAllProfiles(): ProfileWithScope[] {
  const globalConfig = loadConfig();
  const localConfig = loadLocalConfig();
  const result: ProfileWithScope[] = [];

  // Local profiles first
  if (localConfig) {
    for (const profile of Object.values(localConfig.profiles)) {
      result.push({
        ...profile,
        scope: "local",
        isDefault: profile.name === localConfig.defaultProfile,
      });
    }
  }

  // Global profiles (mark shadowed if local has same name)
  const localNames = localConfig ? new Set(Object.keys(localConfig.profiles)) : new Set<string>();

  for (const profile of Object.values(globalConfig.profiles)) {
    result.push({
      ...profile,
      scope: "global",
      isDefault: profile.name === globalConfig.defaultProfile,
      shadowed: localNames.has(profile.name),
    });
  }

  return result;
}

// ─── API Key Helpers ──────────────────────────────────────

/**
 * Get a stored API key from ~/.claudish/config.json
 */
export function getApiKey(envVar: string): string | undefined {
  const config = loadConfig();
  return config.apiKeys?.[envVar];
}

/**
 * Store an API key in ~/.claudish/config.json
 */
export function setApiKey(envVar: string, value: string): void {
  const config = loadConfig();
  if (!config.apiKeys) config.apiKeys = {};
  config.apiKeys[envVar] = value;
  saveConfig(config);
}

/**
 * Remove a stored API key from ~/.claudish/config.json
 */
export function removeApiKey(envVar: string): void {
  const config = loadConfig();
  if (config.apiKeys) {
    delete config.apiKeys[envVar];
    saveConfig(config);
  }
}

// ─── Endpoint Helpers ─────────────────────────────────────

/**
 * Get a stored custom endpoint URL from ~/.claudish/config.json
 */
export function getEndpoint(name: string): string | undefined {
  const config = loadConfig();
  return config.endpoints?.[name];
}

/**
 * Store a custom endpoint URL in ~/.claudish/config.json
 */
export function setEndpoint(name: string, value: string): void {
  const config = loadConfig();
  if (!config.endpoints) config.endpoints = {};
  config.endpoints[name] = value;
  saveConfig(config);
}

/**
 * Remove a stored custom endpoint from ~/.claudish/config.json
 */
export function removeEndpoint(name: string): void {
  const config = loadConfig();
  if (config.endpoints) {
    delete config.endpoints[name];
    saveConfig(config);
  }
}
