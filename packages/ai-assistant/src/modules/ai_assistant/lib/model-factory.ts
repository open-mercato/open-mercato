/**
 * Shared AI model factory.
 *
 * Consolidates the previously-per-module model-creation plumbing (inbox_ops's
 * `llmProvider.ts`, the agent-runtime's inline `resolveAgentModel`) behind a
 * single DI-friendly port. Every AI-runtime caller (chat, object, inbox-ops
 * extraction, future agents) resolves the `LanguageModelV1` it hands to the
 * Vercel AI SDK through `createModelFactory(container).resolveModel(...)` so
 * all of them share one "most specific wins" resolution order (Option A):
 *
 *   1. `requestOverride` (HTTP query params / per-call override) — gated by
 *      `allowRuntimeOverride !== false`.
 *   2. `callerOverride` / `providerOverride` / `baseUrlOverride` — programmatic
 *      overrides (e.g. `runAiAgentText({ modelOverride })`).
 *      Accepts a slash-qualified `<provider>/<model>` shorthand (Phase 1).
 *   3. `agentOverride` — per-agent DB override (`AiAgentRuntimeOverride` with
 *      `agentId !== null`), gated by `allowRuntimeOverride !== false`.
 *   4. `agentDefaultModel` / `agentDefaultProvider` / `agentDefaultBaseUrl` —
 *      explicitly pinned on the agent definition (including UI-defined agents).
 *      Accepts a slash-qualified `<provider>/<model>` shorthand (Phase 1).
 *   5. `tenantOverride` — org/tenant DB default (`AiAgentRuntimeOverride` with
 *      `agentId: null`), gated by `allowRuntimeOverride !== false`.
 *   6. Env variable `OM_AI_<MODULE>_MODEL` / `OM_AI_<MODULE>_PROVIDER` /
 *      `<MODULE>_AI_BASE_URL` (uppercased `moduleId`) when `moduleId` is
 *      provided. Example: `OM_AI_INBOX_OPS_MODEL=claude-haiku-4-5`,
 *      `OM_AI_CATALOG_MODEL=gpt-4o-mini`. The legacy `<MODULE>_AI_MODEL` /
 *      `<MODULE>_AI_PROVIDER` forms are read as backward-compatibility
 *      fallbacks when the canonical names are unset.
 *   7. Global env `OM_AI_MODEL` / `OM_AI_PROVIDER`. Accepts either a plain
 *      model id (`gpt-5-mini`) or a slash-qualified id (`openai/gpt-5-mini`).
 *      Slash qualifiers consume the provider axis at the same step. When the
 *      selected model source carries a provider hint, the provider/model pair
 *      is atomic: an unconfigured hinted provider fails instead of sending
 *      the model id to a different configured provider.
 *   8. The configured provider's own default model id
 *      (`provider.defaultModel`).
 *
 * Every model-axis source is parsed through {@link parseTierModel} /
 * {@link parseSlashShorthand}. Resolution walks the chain top-down and takes
 * the first non-null hint as the registry-walk seed. If the winning model
 * source also supplies the winning provider hint — either through
 * `<provider>/<model>` or through the same-source provider field/env var —
 * that pair is resolved exactly and never mixed with a fallback provider.
 * When a higher tier pins a configured provider without a model, lower tiers
 * whose model is explicitly scoped to a different provider are skipped so
 * provider-specific model ids are never sent to the wrong provider.
 *
 *   Provider-axis seed order (highest priority first):
 *   1. Slash-prefix from `requestOverride.modelId` / `requestOverride.providerId` (gated by `allowRuntimeOverride`).
 *   2. Slash-prefix from `callerOverride` / `providerOverride`.
 *   3. Slash-prefix from `agentOverride.modelId` / `agentOverride.providerId` (gated by `allowRuntimeOverride`).
 *   4. Slash-prefix from `agentDefaultModel` / `agentDefaultProvider`.
 *   5. Slash-prefix from `tenantOverride.modelId` / `tenantOverride.providerId` (gated by `allowRuntimeOverride`).
 *   6. Slash-prefix from `OM_AI_<MODULE>_MODEL` / `OM_AI_<MODULE>_PROVIDER` (legacy `<MODULE>_AI_*`).
 *   7. Slash-prefix from `OM_AI_MODEL` / `OM_AI_PROVIDER`.
 *
 * The `OM_AI_*` env knobs are canonical across the runtime.
 *
 * The factory throws {@link AiModelFactoryError} when no provider is
 * configured — every current call site already expects the throw (see the
 * bare `throw new Error('No LLM provider is configured...')` in
 * `agent-runtime.ts` prior to the consolidation).
 *
 * @see packages/shared/src/lib/ai/llm-provider-registry.ts
 * @see packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts
 * @see packages/core/src/modules/inbox_ops/lib/llmProvider.ts
 */

import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AwilixContainer } from 'awilix'
import type { EnvLookup, LlmProvider } from '@open-mercato/shared/lib/ai/llm-provider'
import { llmProviderRegistry } from './llm-registry'
import { getModelFactoryOverride } from './model-factory-context'
import {
  assertRuntimeBaseurlAllowed,
  readBaseurlAllowlist,
  resolveAllowlistedBaseurl,
  RuntimeBaseurlNotAllowlistedError,
  StoredAiBaseUrlNotAllowlistedError,
} from './baseurl-allowlist'
import {
  intersectAllowlists,
  canonicalProviderId,
  isModelAllowedForProviderInEffective,
  isProviderAllowedInEffective,
  providerIdAliases,
  readAllowedProviders,
  type EffectiveAllowlist,
  type TenantAllowlistSnapshot,
} from './model-allowlist'

const logger = createLogger('ai_assistant')

/**
 * Minimal AI SDK LanguageModel shape — the factory exposes the protocol-
 * agnostic `unknown`-typed return from {@link LlmProvider.createModel} under a
 * dedicated alias so callers can document intent without importing the AI SDK
 * here. Call sites that hand the result to `generateText` / `streamText` /
 * `generateObject` / `streamObject` continue to cast to the SDK's
 * `LanguageModelV1` / `LanguageModel` union exactly as they already do.
 */
export type AiModelInstance = unknown

/**
 * Shape shared by runtime override tiers (`requestOverride`, `agentOverride`,
 * and `tenantOverride`). All axes are optional and nullable.
 */
export interface AiRuntimeModelOverride {
  providerId?: string | null
  modelId?: string | null
  baseURL?: string | null
}

/**
 * Input accepted by {@link AiModelFactory.resolveModel}. All fields are
 * optional — passing an empty input resolves the provider default.
 */
export interface AiModelFactoryInput {
  /**
   * Owning module id (matches `Module.id`). When set, the factory checks
   * `OM_AI_<MODULE>_MODEL` (uppercased) as the env-override source, with
   * the legacy `<MODULE>_AI_MODEL` form honored as a backward-compatibility
   * fallback. Example: `moduleId: 'inbox_ops'` → canonical env var
   * `OM_AI_INBOX_OPS_MODEL` (legacy `INBOX_OPS_AI_MODEL`).
   *
   * Also enables the `OM_AI_<MODULE>_PROVIDER` env axis (legacy
   * `<MODULE>_AI_PROVIDER` honored as a backward-compatibility fallback).
   */
  moduleId?: string
  /**
   * Agent-level default, typically `AiAgentDefinition.defaultModel`. Sits at
   * step 4 — below `requestOverride`, `callerOverride`, and per-agent DB
   * `agentOverride`, and above org/tenant DB `tenantOverride`, module env,
   * global env, and provider default. Accepts a slash-qualified
   * `<provider>/<model>` shorthand (Phase 1).
   */
  agentDefaultModel?: string
  /**
   * Agent-level default provider, typically `AiAgentDefinition.defaultProvider`.
   * Named provider id. When paired with an agent default model, the pair is
   * resolved exactly and fails if the provider is unconfigured. When used as
   * a provider preference without an agent default model, it can fall through
   * to the next configured provider. Sits at step 4 (below per-agent DB
   * `agentOverride` and above org/tenant DB `tenantOverride`).
   *
   * Phase 1 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  agentDefaultProvider?: string
  /**
   * Per-call override (e.g. `runAiAgentText({ modelOverride })`). Wins over
   * every other source when it is a non-empty trimmed string. Empty strings
   * are treated as "no override" so the next source in the chain wins —
   * callers MUST NOT need a separate "clear override" API.
   */
  callerOverride?: string
  /**
   * Request-time provider override — wins for the provider axis at the same
   * priority as `callerOverride` for the model axis. A non-empty string
   * that does not match any registered provider id is silently ignored and
   * the factory falls through to the next provider source.
   *
   * Phase 1 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  providerOverride?: string
  /**
   * Agent-level default base URL, typically `AiAgentDefinition.defaultBaseUrl`.
   * Sits at step 4 — below per-agent DB `agentOverride.baseURL` and above
   * org/tenant DB `tenantOverride.baseURL`, `<MODULE>_AI_BASE_URL`, and the
   * preset's own `baseURLEnvKeys`.
   *
   * Phase 2 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  agentDefaultBaseUrl?: string
  /**
   * Per-call base URL override that wins over every other source. Intended
   * for programmatic callers only — the HTTP query-param baseUrl and the
   * AI_RUNTIME_BASEURL_ALLOWLIST arrive in Phase 4a.
   *
   * Phase 2 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  baseUrlOverride?: string
  /** Reject a selected stored endpoint before dispatch if it is no longer permitted. */
  rejectDisallowedSavedBaseURL?: boolean
  /**
   * Per-agent DB override loaded from `ai_agent_runtime_overrides` (`agentId !== null`)
   * by the agent runtime or settings/picker routes. Sits at step 3 of the
   * resolution chain — below `requestOverride` (step 1) and `callerOverride`
   * (step 2), and above `agentDefaultModel` / `agentDefaultProvider` (step 4).
   *
   * Honored ONLY when `allowRuntimeOverride !== false` on the agent definition
   * (checked via `resolveAllowRuntimeOverride`).
   */
  agentOverride?: AiRuntimeModelOverride
  /**
   * Org/tenant default loaded from `ai_agent_runtime_overrides` (`agentId: null`).
   * Sits at step 5 of the resolution chain — below `agentDefaultModel` /
   * `agentDefaultProvider` (step 4) and above `module_env` (step 6),
   * `global_env` (step 7), and `provider_default` (step 8).
   *
   * Honored ONLY when `allowRuntimeOverride !== false` on the agent definition
   * (checked via `resolveAllowRuntimeOverride`). The agent runtime is
   * responsible for hydration — the factory does NOT load the row itself.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  tenantOverride?: AiRuntimeModelOverride
  /**
   * Per-request override forwarded from the HTTP dispatcher query params
   * (`?provider=`, `?model=`, `?baseUrl=`). Sits at step 1 of the resolution
   * chain — wins over everything else for that turn.
   *
   * Honored ONLY when `allowRuntimeOverride !== false` on the agent (checked
   * via `resolveAllowRuntimeOverride`). The dispatcher validates all three
   * values before setting this input.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  requestOverride?: AiRuntimeModelOverride
  /**
   * When false, steps 1 (`requestOverride`), 3 (`agentOverride`), and 5
   * (`tenantOverride`) of the resolution chain are skipped. Agents that pin a
   * specific model for correctness reasons set
   * `AiAgentDefinition.allowRuntimeOverride = false`. Default behavior
   * (omitted) is permissive (= true).
   *
   * Canonical field (renamed from `allowRuntimeModelOverride` in Phase 4 of
   * spec `2026-04-28-ai-agents-agentic-loop-controls`). The deprecated alias
   * `allowRuntimeModelOverride` is still accepted via the resolution helper
   * {@link resolveAllowRuntimeOverride}.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  allowRuntimeOverride?: boolean
  /**
   * @deprecated Use `allowRuntimeOverride` instead.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  allowRuntimeModelOverride?: boolean
  /**
   * Optional tenant allowlist snapshot (Phase 1780-6). When supplied, the
   * factory clips the resolved (provider, model) to the intersection of the
   * env allowlist (`OM_AI_AVAILABLE_*`) and this tenant allowlist. Pass `null`
   * or omit to fall back to env-only enforcement.
   *
   * The settings PUT route validates writes against the env allowlist before
   * persisting, so the snapshot here is trusted to be a subset of env. The
   * factory still defends against drift (env tightened after write) by
   * intersecting at resolution time.
   */
  tenantAllowlist?: TenantAllowlistSnapshot | null
  /**
   * Optional opaque end-user identifier (tenant-salted HMAC). When set and the
   * resolved provider implements {@link LlmProvider.mapEndUserIdentifier}, the
   * factory returns the provider-specific `providerOptions` fragment on the
   * resolution so the runtime can attach it to the model call. No-op for
   * providers without a mapping or when no identifier is supplied.
   *
   * @see .ai/specs/2026-06-04-ai-input-moderation-and-safety-identifiers.md
   */
  endUserIdentifier?: string
}

/**
 * Materialized output returned by {@link AiModelFactory.resolveModel}.
 */
export interface AiModelResolution {
  /**
   * Concrete AI SDK model instance ready to pass to
   * `generateText`/`streamText`/`generateObject`/`streamObject`. Typed as
   * {@link AiModelInstance} to avoid coupling this port to a specific SDK
   * major version.
   */
  model: AiModelInstance
  download?: import('ai').Experimental_DownloadFunction
  /** Resolved upstream model id (e.g. `claude-haiku-4-5-20251001`). */
  modelId: string
  /** Stable provider id from {@link LlmProvider.id}. */
  providerId: string
  /**
   * Which source won resolution. Useful for logs and tests; never exposed
   * as a public contract beyond these enum values.
   *
   * - `env_default` indicates global `OM_AI_MODEL` supplied the model id.
   */
  source:
    | 'request_override'
    | 'caller_override'
    | 'agent_override'
    | 'agent_default'
    | 'tenant_override'
    | 'module_env'
    | 'env_default'
    | 'provider_default'
    | 'allowlist_fallback'
  /**
   * Resolved base URL passed to the adapter (if any). Undefined when the
   * adapter will use its built-in default. Included for observability and
   * test assertions; never exposed over HTTP (Phase 4a adds the allowlist).
   */
  baseURL?: string
  /** A preview can report when a selected saved endpoint is blocked. */
  baseURLBlocked?: true
  /**
   * Populated when the env-driven OM_AI_AVAILABLE_PROVIDERS /
   * OM_AI_AVAILABLE_MODELS_<PROVIDER> allowlist rejected the originally
   * resolved (provider, model) and the factory fell back to a safe pair.
   * Includes the rejected ids and a human-readable reason so the UI / logs
   * can surface why the runtime did not honor the requested combination.
   */
  allowlistFallback?: {
    originalProviderId: string
    originalModelId: string
    reason: string
  }
  /**
   * Provider-specific `providerOptions` fragment produced by mapping the input
   * {@link AiModelFactoryInput.endUserIdentifier} through the resolved
   * provider's {@link LlmProvider.mapEndUserIdentifier}. Undefined when no
   * identifier was supplied or the provider has no mapping. The runtime merges
   * this into the AI SDK `providerOptions` for the model call.
   */
  providerOptions?: Record<string, unknown>
  /**
   * Mirror of the resolved provider's {@link LlmProvider.supportsInputModeration}
   * capability flag. The runtime uses this to decide whether to run the input
   * pre-moderation gate before the model call.
   */
  supportsInputModeration?: boolean
}

/**
 * Port exposed by {@link createModelFactory}. Stateless — the factory
 * re-reads the registry + env on every `resolveModel` call so hot-reload
 * and test overrides work without needing factory re-creation.
 */
export interface AiModelFactory {
  resolveModel(input: AiModelFactoryInput): AiModelResolution
}

/**
 * Typed error thrown by the factory when it cannot materialize a model.
 *
 * `code` is a stable string union so downstream callers can branch without
 * parsing error messages. `AiModelFactoryError`s bubble through
 * `runAiAgentText`/`runAiAgentObject` unchanged — the agent runtime does
 * NOT catch them, matching the pre-consolidation behavior of the inline
 * resolver.
 */
export type AiModelFactoryErrorCode =
  | 'no_provider_configured'
  | 'api_key_missing'
  | 'allowlist_no_allowed_model'

export class AiModelFactoryError extends Error {
  readonly code: AiModelFactoryErrorCode

  constructor(code: AiModelFactoryErrorCode, message: string) {
    super(message)
    this.name = 'AiModelFactoryError'
    this.code = code
  }
}

/**
 * Subset of {@link import('@open-mercato/shared/lib/ai/llm-provider-registry').LlmProviderRegistry}
 * the factory consumes. Defined locally so test doubles only need to mock
 * the methods the factory actually calls.
 */
export interface AiModelFactoryRegistry {
  resolveFirstConfigured(options?: {
    env?: EnvLookup
    order?: readonly string[]
  }): LlmProvider | null
  /**
   * Optional registry lookup used by the slash-shorthand parser to validate
   * a provider hint. When absent, slash parsing is disabled and the entire
   * model token is treated as a model id (mirrors the pre-Phase-0
   * behavior).
   */
  get?(id: string): LlmProvider | null
  /**
   * Optional registry enumeration used by the Phase 1780-6 allowlist
   * intersection so the env model lists are pre-loaded for every provider
   * (and not just the resolved one). Test doubles MAY omit this — the
   * factory still defends correctly by also seeding the resolved provider's
   * id directly into `intersectAllowlists(...)`.
   */
  list?(): readonly LlmProvider[]
}

/**
 * Internal dependencies of the factory. Exposed for tests only; production
 * callers rely on the defaults wired by {@link createModelFactory}.
 */
export interface CreateModelFactoryDependencies {
  /**
   * Registry used to resolve the first configured provider. Defaults to the
   * singleton `llmProviderRegistry`. Implementations MAY honor the optional
   * `order` argument to prefer the operator-selected provider.
   */
  registry?: AiModelFactoryRegistry
  /** Env lookup for `OM_AI_<MODULE>_MODEL` + provider credentials. */
  env?: EnvLookup
}

function normalizeOverride(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Reads the operator-selected provider id from `OM_AI_PROVIDER`.
 * Returns `null` when unset or not a known provider — in that case the
 * registry falls back to its default registration walk.
 */
function readGlobalProviderFromEnv(
  env: EnvLookup,
  registry: Pick<AiModelFactoryRegistry, 'get'>,
): string | null {
  const candidate = normalizeOverride(env.OM_AI_PROVIDER)
  if (!candidate) return null
  if (!registry.get) return providerIdAliases(candidate)[0] ?? candidate
  for (const alias of providerIdAliases(candidate)) {
    if (registry.get(alias)) return alias
  }
  return null
}

/**
 * Reads the global model hint from `OM_AI_MODEL`.
 */
function readGlobalModelFromEnv(env: EnvLookup): string | null {
  return normalizeOverride(env.OM_AI_MODEL)
}

/** Canonical per-module model env. Example: `OM_AI_INBOX_OPS_MODEL`. */
function moduleModelEnvVarName(moduleId: string): string {
  return `OM_AI_${moduleId.toUpperCase()}_MODEL`
}

/**
 * Legacy per-module model env (pre-OM_AI_* rename). Example:
 * `INBOX_OPS_AI_MODEL`. Read as a backward-compatibility fallback only.
 */
function legacyModuleModelEnvVarName(moduleId: string): string {
  return `${moduleId.toUpperCase()}_AI_MODEL`
}

function readModuleModelEnvOverride(env: EnvLookup, moduleId: string): string | null {
  return (
    normalizeOverride(env[moduleModelEnvVarName(moduleId)]) ??
    normalizeOverride(env[legacyModuleModelEnvVarName(moduleId)])
  )
}

/** Canonical per-module provider env. Example: `OM_AI_INBOX_OPS_PROVIDER`. */
function moduleProviderEnvVarName(moduleId: string): string {
  return `OM_AI_${moduleId.toUpperCase()}_PROVIDER`
}

/**
 * Legacy per-module provider env (pre-OM_AI_* rename). Example:
 * `INBOX_OPS_AI_PROVIDER`. Read as a backward-compatibility fallback only.
 */
function legacyModuleProviderEnvVarName(moduleId: string): string {
  return `${moduleId.toUpperCase()}_AI_PROVIDER`
}

function readModuleProviderEnvOverride(env: EnvLookup, moduleId: string): string | null {
  return (
    normalizeOverride(env[moduleProviderEnvVarName(moduleId)]) ??
    normalizeOverride(env[legacyModuleProviderEnvVarName(moduleId)])
  )
}

function normalizeProviderHint(
  providerId: string | null,
  registry: AiModelFactoryRegistry,
): string | null {
  if (!providerId) return null
  const knownProviderIds = registry.list?.().map((provider) => provider.id) ?? []
  if (knownProviderIds.length > 0) {
    return canonicalProviderId(providerId, knownProviderIds)
  }
  return providerIdAliases(providerId)[0] ?? providerId
}

function resolveRequiredProvider(
  providerId: string,
  registry: AiModelFactoryRegistry,
  env: EnvLookup,
): LlmProvider | null {
  const resolved = registry.resolveFirstConfigured({ env, order: [providerId] })
  if (resolved?.id === providerId) return resolved

  const direct = registry.get?.(providerId) ?? null
  if (direct) return direct.isConfigured(env) ? direct : null
  return null
}

function requiredProviderMessage(providerId: string, registry: AiModelFactoryRegistry, env: EnvLookup): string {
  const provider = registry.get?.(providerId) ?? null
  const envKey = provider?.getConfiguredEnvKey?.(env)
  const credentialHint = envKey
    ? ` Set ${envKey} to use this provider.`
    : ' Configure the matching provider API key to use this provider.'
  return `The resolved model is pinned to provider "${providerId}", but that provider is not configured.${credentialHint} The runtime refuses to send provider-specific model ids to a different provider.`
}

function moduleBaseUrlEnvVarName(moduleId: string): string {
  return `${moduleId.toUpperCase()}_AI_BASE_URL`
}

/**
 * Splits a slash-qualified model token (e.g. `openai/gpt-5-mini`) into
 * `{ providerHint, modelId }` when the prefix matches a registered provider
 * id, otherwise returns the entire token as the model id and a null hint.
 *
 * The registry-membership guard avoids mis-splitting model ids that already
 * contain slashes (DeepInfra: `meta-llama/Llama-3.3-70B-Instruct-Turbo`,
 * `zai-org/GLM-5.1`). When the registry does not expose `get`, slash
 * parsing is disabled — callers without a configured registry behave as if
 * the entire token were a plain model id.
 *
 * Exported for test coverage; production callers go through
 * {@link createModelFactory}.
 */
export function parseSlashShorthand(
  token: string,
  registry: Pick<AiModelFactoryRegistry, 'get'>,
): { providerHint: string | null; modelId: string } {
  const slashIndex = token.indexOf('/')
  if (slashIndex < 0) return { providerHint: null, modelId: token }
  const before = token.slice(0, slashIndex)
  const after = token.slice(slashIndex + 1)
  if (!before || !after) return { providerHint: null, modelId: token }
  if (!registry.get) return { providerHint: null, modelId: token }
  const provider = registry.get(before)
  if (!provider) return { providerHint: null, modelId: token }
  return { providerHint: before, modelId: after }
}

/** Drops one leading `${providerId}/` segment from `token` when present. */
function stripLeadingProviderPrefix(token: string, providerId: string): string {
  const prefix = `${providerId}/`
  return token.startsWith(prefix) ? token.slice(prefix.length) : token
}

/**
 * True when `providerId` names a registered provider that (a) is an
 * OpenAI-compatible gateway using `vendor/model` ids and (b) is configured in
 * `env`. Only a *configured* gateway suppresses slash-splitting — an
 * unconfigured gateway hint must not steal a model token from a native adapter
 * that could still serve it.
 */
function isConfiguredVendorPrefixGateway(
  providerId: string | null,
  registry: Pick<AiModelFactoryRegistry, 'get'>,
  env: EnvLookup,
): boolean {
  if (!providerId || !registry.get) return false
  const provider = registry.get(providerId)
  return provider?.usesVendorPrefixedModelIds === true && provider.isConfigured(env)
}

/**
 * Parses one resolution tier's model token, honoring a same-tier gateway
 * provider hint. When the tier explicitly selects a *configured* vendor-prefix
 * gateway, the token's leading `vendor/` is part of the gateway model id (not a
 * native-provider pin): the gateway becomes the provider hint and at most one
 * leading `${gateway}/` prefix is stripped (so the documented
 * `openrouter/anthropic/…` workaround still resolves without doubling).
 * Otherwise it falls back to {@link parseSlashShorthand}.
 *
 * Exported for test coverage; production callers go through
 * {@link createModelFactory}.
 */
export function parseTierModel(
  token: string,
  tierProviderHint: string | null,
  registry: Pick<AiModelFactoryRegistry, 'get'>,
  env: EnvLookup,
): { providerHint: string | null; modelId: string } {
  if (tierProviderHint && isConfiguredVendorPrefixGateway(tierProviderHint, registry, env)) {
    return {
      providerHint: tierProviderHint,
      modelId: stripLeadingProviderPrefix(token, tierProviderHint),
    }
  }
  return parseSlashShorthand(token, registry)
}

/**
 * Resolves the effective `allowRuntimeOverride` flag from an input that may
 * carry either the new canonical name (`allowRuntimeOverride`) or the
 * deprecated alias (`allowRuntimeModelOverride`). The canonical name wins
 * when both are present. Returns `true` (permissive) when neither is set.
 *
 * Exported for test coverage.
 */
export function resolveAllowRuntimeOverride(input: {
  allowRuntimeOverride?: boolean
  allowRuntimeModelOverride?: boolean
}): boolean {
  if (input.allowRuntimeOverride !== undefined) return input.allowRuntimeOverride !== false
  if (input.allowRuntimeModelOverride !== undefined) return input.allowRuntimeModelOverride !== false
  return true
}

export function resolveModelSelection(input: AiModelFactoryInput, registry: AiModelFactoryRegistry, env: EnvLookup) {
  const hasModule = typeof input.moduleId === 'string' && input.moduleId.length > 0
  // When allowRuntimeOverride (or its deprecated alias allowRuntimeModelOverride)
  // is explicitly false, skip steps 1 (requestOverride), 3 (agentOverride),
  // and 5 (tenantOverride).
  const runtimeOverridesAllowed = resolveAllowRuntimeOverride(input)

  // --- Step 1: requestOverride (HTTP query params) — gated by flag ---
  const requestModelRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.requestOverride?.modelId ?? undefined)
    : null
  const requestProviderRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.requestOverride?.providerId ?? undefined)
    : null

  // --- Step 2: callerOverride (programmatic) ---
  const callerRaw = normalizeOverride(input.callerOverride)
  const providerOverrideRaw = normalizeOverride(input.providerOverride)

  // --- Step 3: agentOverride (per-agent DB row, agentId !== null) — gated by flag ---
  const agentOverrideModelRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.agentOverride?.modelId ?? undefined)
    : null
  const agentOverrideProviderRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.agentOverride?.providerId ?? undefined)
    : null

  // --- Step 4: agentDefaultModel / agentDefaultProvider (agent definition) ---
  const agentModelRaw = normalizeOverride(input.agentDefaultModel)
  const agentDefaultProviderRaw = normalizeOverride(input.agentDefaultProvider)

  // --- Step 5: tenantOverride (org/tenant DB default, agentId: null) — gated by flag ---
  const tenantModelRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.tenantOverride?.modelId ?? undefined)
    : null
  const tenantProviderRaw = runtimeOverridesAllowed
    ? normalizeOverride(input.tenantOverride?.providerId ?? undefined)
    : null

  // --- Steps 6-7: module_env / global_env ---
  const moduleModelRaw = hasModule
    ? readModuleModelEnvOverride(env, input.moduleId!)
    : null
  const moduleProviderRaw = hasModule
    ? readModuleProviderEnvOverride(env, input.moduleId!)
    : null
  const globalModelRaw = readGlobalModelFromEnv(env)
  const globalProviderRaw = readGlobalProviderFromEnv(env, registry)

  const requestProviderHint = normalizeProviderHint(requestProviderRaw, registry)
  const providerOverrideHint = normalizeProviderHint(providerOverrideRaw, registry)
  const agentOverrideProviderHint = normalizeProviderHint(agentOverrideProviderRaw, registry)
  const agentDefaultProviderHint = normalizeProviderHint(agentDefaultProviderRaw, registry)
  const tenantProviderHint = normalizeProviderHint(tenantProviderRaw, registry)
  const moduleProviderHint = normalizeProviderHint(moduleProviderRaw, registry)

  // Parse each model-axis source with its same-tier provider hint so a
  // configured vendor-prefix gateway (OpenRouter, Requesty, LiteLLM) keeps
  // its `vendor/model` id intact instead of pinning the native `vendor`.
  const requestModelParsed = requestModelRaw ? parseTierModel(requestModelRaw, requestProviderHint, registry, env) : null
  const callerParsed = callerRaw ? parseTierModel(callerRaw, providerOverrideHint, registry, env) : null
  const agentOverrideModelParsed = agentOverrideModelRaw
    ? parseTierModel(agentOverrideModelRaw, agentOverrideProviderHint, registry, env)
    : null
  const agentModelParsed = agentModelRaw ? parseTierModel(agentModelRaw, agentDefaultProviderHint, registry, env) : null
  const tenantModelParsed = tenantModelRaw ? parseTierModel(tenantModelRaw, tenantProviderHint, registry, env) : null
  const moduleModelParsed = moduleModelRaw ? parseTierModel(moduleModelRaw, moduleProviderHint, registry, env) : null
  const globalModelParsed = globalModelRaw ? parseTierModel(globalModelRaw, globalProviderRaw, registry, env) : null

  // Walk the provider-axis seed list in "most specific wins" (Option A) order:
  // slash hint beats plain provider at the same step. Keep the first non-null hint.
  const providerHintCandidates: Array<string | null> = [
    requestModelParsed?.providerHint ?? null,
    requestProviderHint,
    callerParsed?.providerHint ?? null,
    providerOverrideHint,
    agentOverrideModelParsed?.providerHint ?? null,
    agentOverrideProviderHint,
    agentModelParsed?.providerHint ?? null,
    agentDefaultProviderHint,
    tenantModelParsed?.providerHint ?? null,
    tenantProviderHint,
    moduleModelParsed?.providerHint ?? null,
    moduleProviderHint,
    globalModelParsed?.providerHint ?? null,
    globalProviderRaw,
  ]
  const orderHint = providerHintCandidates.find((hint) => hint !== null) ?? null
  const order = orderHint ? [orderHint] : undefined
  let cachedOrderHintProvider: LlmProvider | null | undefined
  const isOrderHintConfigured = (): boolean => {
    if (orderHint === null) return false
    if (cachedOrderHintProvider === undefined) {
      cachedOrderHintProvider = resolveRequiredProvider(orderHint, registry, env)
    }
    return cachedOrderHintProvider !== null
  }

  const tiers: Array<{
    source: Exclude<AiModelResolution['source'], 'provider_default' | 'allowlist_fallback'>
    model: { providerHint: string | null; modelId: string } | null
    providerHint: string | null
  }> = [
    { source: 'request_override', model: requestModelParsed, providerHint: requestProviderHint },
    { source: 'caller_override', model: callerParsed, providerHint: providerOverrideHint },
    { source: 'agent_override', model: agentOverrideModelParsed, providerHint: agentOverrideProviderHint },
    { source: 'agent_default', model: agentModelParsed, providerHint: agentDefaultProviderHint },
    { source: 'tenant_override', model: tenantModelParsed, providerHint: tenantProviderHint },
    { source: 'module_env', model: moduleModelParsed, providerHint: moduleProviderHint },
    { source: 'env_default', model: globalModelParsed, providerHint: globalProviderRaw },
  ]

  let modelId = ''
  let source: AiModelResolution['source'] = 'provider_default'
  let pairedProviderHint: string | null = null

  for (const tier of tiers) {
    if (!tier.model) continue
    const tierProviderHint = tier.model.providerHint ?? tier.providerHint
    if (
      tierProviderHint !== null
      && orderHint !== null
      && tierProviderHint !== orderHint
      && isOrderHintConfigured()
    ) {
      // A higher tier explicitly selected a different configured provider;
      // skip this lower tier's provider-scoped model rather than sending it
      // to the wrong provider.
      continue
    }
    modelId = tier.model.modelId
    source = tier.source
    pairedProviderHint = tier.model.providerHint
      ?? (tier.providerHint && (tier.providerHint === orderHint || !isOrderHintConfigured()) ? tier.providerHint : null)
    break
  }

  // --- Provider-axis: walk from highest to lowest priority for the seed.
  // A slash-qualified hint from a model source wins over a plain provider
  // source at the same priority step. We walk top-down and take the first
  // non-null hint.
  const provider = pairedProviderHint
    ? (pairedProviderHint === orderHint && cachedOrderHintProvider !== undefined
        ? cachedOrderHintProvider
        : resolveRequiredProvider(pairedProviderHint, registry, env))
    : (cachedOrderHintProvider !== undefined && cachedOrderHintProvider !== null
        ? cachedOrderHintProvider
        : registry.resolveFirstConfigured({ env, order }))
  if (!provider) {
    if (pairedProviderHint) {
      throw new AiModelFactoryError(
        'no_provider_configured',
        requiredProviderMessage(pairedProviderHint, registry, env),
      )
    }
    throw new AiModelFactoryError(
      'no_provider_configured',
      'No LLM provider is configured. Set OM_AI_PROVIDER plus a matching API key such as OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY, then restart the app. See https://docs.openmercato.com/framework/ai-assistant/overview.',
    )
  }
  // --- Model-axis: use the post-parse model id from the winning source.
  if (source === 'provider_default') {
    modelId = provider.defaultModel
  }

  // --- Allowlist enforcement (Phase 1780-5 + 1780-6) -------------------
  // OM_AI_AVAILABLE_PROVIDERS / OM_AI_AVAILABLE_MODELS_<PROVIDER> clip
  // the resolution to an operator-approved set. The optional tenant
  // allowlist snapshot narrows the env outer constraint further. If the
  // resolved pair isn't allowed, fall back to a safe (provider, model)
  // — never throw, so a stale tenant override or chat picker can't take
  // the runtime down. The fallback is logged so the operator can see
  // what happened.
  const registryProviderIds = registry.list?.()?.map((p) => p.id) ?? []
  const envAllowedProviderIds = readAllowedProviders(env) ?? []
  const tenantProviderIds = input.tenantAllowlist
    ? [
        ...(input.tenantAllowlist.allowedProviders ?? []),
        ...Object.keys(input.tenantAllowlist.allowedModelsByProvider ?? {}),
      ]
    : []
  const knownProviderIds = Array.from(
    new Set([provider.id, ...registryProviderIds, ...envAllowedProviderIds, ...tenantProviderIds]),
  )
  const effectiveAllowlist = intersectAllowlists(
    env,
    knownProviderIds,
    input.tenantAllowlist ?? null,
  )
  const effectiveAgentDefaultProvider = agentModelParsed?.providerHint ?? agentDefaultProviderHint
  const allowlistResult = enforceAllowlist({
    env,
    registry,
    resolved: { provider, modelId },
    agentDefaultProvider: effectiveAgentDefaultProvider,
    agentDefaultModel: agentModelParsed?.modelId ?? agentModelRaw,
    effective: effectiveAllowlist,
  })

  return {
    provider,
    modelId,
    source,
    allowlistResult,
    registeredProviderIds: [...new Set([allowlistResult.provider.id, ...registryProviderIds])],
  }
}

/** Validates a proposed URL against the effective provider without constructing a model. */
export function resolveRequestedModel(input: AiModelFactoryInput) {
  // Check the requested pair before any fallback, without constructing a model.
  const { provider, modelId } = resolveModelSelection(input, llmProviderRegistry, process.env)
  return { providerId: provider.id, modelId }
}

export function assertRuntimeBaseurlForModelInput(baseUrl: string, allowlist: string[], input: AiModelFactoryInput): void {
  try {
    const { allowlistResult, registeredProviderIds } = resolveModelSelection(input, llmProviderRegistry, process.env)
    assertRuntimeBaseurlAllowed(baseUrl, allowlist, allowlistResult.provider.id, registeredProviderIds)
  } catch (error) {
    if (error instanceof AiModelFactoryError) throw new RuntimeBaseurlNotAllowlistedError()
    throw error
  }
}

function resolveModelBaseURL(
  input: AiModelFactoryInput,
  finalProvider: LlmProvider,
  knownProviderIds: readonly string[],
  env: EnvLookup,
): Pick<AiModelResolution, 'baseURL' | 'baseURLBlocked'> {
  const runtimeOverridesAllowed = resolveAllowRuntimeOverride(input)
  // --- BaseURL-axis resolution (Option A — "most specific wins") ---
  // 1. requestOverride.baseURL (HTTP dispatcher) — gated by allowRuntimeOverride
  // 2. baseUrlOverride (programmatic caller)
  // 3. agentOverride.baseURL (per-agent DB row) — gated by allowRuntimeOverride
  // 4. agentDefaultBaseUrl (agent definition)
  // 5. tenantOverride.baseURL (org/tenant DB default) — gated by allowRuntimeOverride
  // 6. <MODULE>_AI_BASE_URL env
  // Steps 7-8 (preset env + preset default) are handled inside the adapter's
  // createModel when no explicit baseURL is passed.
  const requestBaseUrl = runtimeOverridesAllowed
    ? normalizeOverride(input.requestOverride?.baseURL ?? undefined)
    : null
  if (requestBaseUrl) {
    assertRuntimeBaseurlAllowed(requestBaseUrl, readBaseurlAllowlist(env), finalProvider.id, knownProviderIds)
    return { baseURL: requestBaseUrl }
  }
  const callerBaseUrl = normalizeOverride(input.baseUrlOverride)
  if (callerBaseUrl) return { baseURL: callerBaseUrl }

  const moduleBaseUrl = input.moduleId
    ? normalizeOverride(env[moduleBaseUrlEnvVarName(input.moduleId)])
    : null
  const agentDefaultBaseUrl = normalizeOverride(input.agentDefaultBaseUrl)

  const agentOverrideBaseUrl = runtimeOverridesAllowed
    ? normalizeOverride(input.agentOverride?.baseURL ?? undefined)
    : null
  if (agentOverrideBaseUrl) {
    const storedBaseUrl = resolveAllowlistedBaseurl(agentOverrideBaseUrl, readBaseurlAllowlist(env), finalProvider.id, knownProviderIds)
    if (storedBaseUrl) return { baseURL: storedBaseUrl }
    if (input.rejectDisallowedSavedBaseURL) throw new StoredAiBaseUrlNotAllowlistedError()
    logger.warn('Stored per-agent AI runtime baseURL is not allowed by AI_RUNTIME_BASEURL_ALLOWLIST; ignoring it', {
      providerId: finalProvider.id,
      moduleId: input.moduleId,
    })
    const fallbackBaseURL = agentDefaultBaseUrl ?? moduleBaseUrl ?? undefined
    return {
      ...(fallbackBaseURL !== undefined ? { baseURL: fallbackBaseURL } : {}),
      baseURLBlocked: true as const,
    }
  }

  if (agentDefaultBaseUrl) {
    return { baseURL: agentDefaultBaseUrl }
  }

  const tenantBaseUrl = runtimeOverridesAllowed
    ? normalizeOverride(input.tenantOverride?.baseURL ?? undefined)
    : null
  if (tenantBaseUrl) {
    const storedBaseUrl = resolveAllowlistedBaseurl(tenantBaseUrl, readBaseurlAllowlist(env), finalProvider.id, knownProviderIds)
    if (storedBaseUrl) return { baseURL: storedBaseUrl }
    if (input.rejectDisallowedSavedBaseURL) throw new StoredAiBaseUrlNotAllowlistedError()
    logger.warn('Stored AI runtime baseURL is not allowed by AI_RUNTIME_BASEURL_ALLOWLIST; ignoring it', {
      providerId: finalProvider.id,
      moduleId: input.moduleId,
    })
  }
  const fallbackBaseURL = moduleBaseUrl ?? undefined
  return {
    ...(fallbackBaseURL !== undefined ? { baseURL: fallbackBaseURL } : {}),
    ...(tenantBaseUrl ? { baseURLBlocked: true as const } : {}),
  }
}

/**
 * Creates an {@link AiModelFactory} bound to the DI container. The container
 * reference is accepted for API symmetry with other runtime helpers (and so
 * future work can read provider overrides registered on the container); the
 * current implementation only needs the registry + env. No breaking change
 * when later implementations DO consult the container.
 */
function createBaseModelFactory(
  _container: AwilixContainer,
  deps: CreateModelFactoryDependencies = {},
): AiModelFactory {
  const registry: AiModelFactoryRegistry = deps.registry ?? llmProviderRegistry
  const env = deps.env ?? process.env

  return {
    resolveModel(input: AiModelFactoryInput): AiModelResolution {
      const {
        provider: originalProvider,
        modelId: originalModelId,
        source,
        allowlistResult,
        registeredProviderIds,
      } = resolveModelSelection(input, registry, env)
      const finalProvider = allowlistResult.provider
      const finalModelId = allowlistResult.modelId
      const finalSource = allowlistResult.fallback ? 'allowlist_fallback' : source
      const resolvedBaseURL = resolveModelBaseURL(input, finalProvider, registeredProviderIds, env)
      const apiKey = originalProvider.resolveApiKey(env)
      if (!apiKey) {
        throw new AiModelFactoryError(
          'api_key_missing',
          `LLM provider "${originalProvider.id}" is advertised as configured but resolveApiKey() returned empty.`,
        )
      }

      const finalApiKey = allowlistResult.fallback
        ? finalProvider.resolveApiKey(env)
        : apiKey
      if (!finalApiKey) {
        throw new AiModelFactoryError(
          'api_key_missing',
          `LLM provider "${finalProvider.id}" is advertised as configured but resolveApiKey() returned empty.`,
        )
      }

      const endUserIdentifier = normalizeOverride(input.endUserIdentifier)
      const providerOptions =
        endUserIdentifier && finalProvider.mapEndUserIdentifier
          ? finalProvider.mapEndUserIdentifier(endUserIdentifier)
          : undefined

      const model = finalProvider.createModel({
        modelId: finalModelId,
        apiKey: finalApiKey,
        baseURL: resolvedBaseURL.baseURL,
        ...(endUserIdentifier ? { endUserIdentifier } : {}),
      })
      return {
        model,
        modelId: finalModelId,
        providerId: finalProvider.id,
        source: finalSource,
        supportsInputModeration: finalProvider.supportsInputModeration === true,
        ...resolvedBaseURL,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
        ...(allowlistResult.fallback
          ? {
              allowlistFallback: {
                originalProviderId: originalProvider.id,
                originalModelId,
                reason: allowlistResult.fallback,
              },
            }
          : {}),
      }
    },
  }
}

interface EnforceAllowlistInput {
  env: EnvLookup
  registry: AiModelFactoryRegistry
  resolved: { provider: LlmProvider; modelId: string }
  agentDefaultProvider: string | null
  agentDefaultModel: string | null
  effective: EffectiveAllowlist
}

interface EnforceAllowlistResult {
  provider: LlmProvider
  modelId: string
  /** Populated only when the resolved pair was rejected. */
  fallback: string | null
}

function hasAnyAllowedModel(effective: EffectiveAllowlist, providerId: string): boolean {
  const allowed = effective.modelsByProvider[providerId]
  return allowed === undefined || allowed.length > 0
}

/**
 * Clips a resolved `(provider, model)` to what the effective allowlist
 * permits (env intersected with optional tenant allowlist).
 *
 * Order of fallback when the resolved provider is not allowed:
 *  1. The agent's `defaultProvider` (if allowed, configured, and has at least one allowed model).
 *  2. The first allowed provider that is also configured in the registry and has at least one allowed model.
 *
 * Order of fallback when the model is not allowed for the resolved provider:
 *  1. The agent's `defaultModel` (if allowed for that provider).
 *  2. The provider's `defaultModel` (if allowed).
 *  3. The first model from the effective allowlist for that provider.
 *
 * Fails closed with {@link AiModelFactoryError} (`allowlist_no_allowed_model`)
 * whenever no allowed configured provider or model exists (`AI-09`).
 */
function enforceAllowlist(input: EnforceAllowlistInput): EnforceAllowlistResult {
  const { env, registry, resolved, agentDefaultProvider, agentDefaultModel, effective } = input
  let provider = resolved.provider
  let modelId = resolved.modelId
  let fallback: string | null = null

  if (effective.providers !== null && !isProviderAllowedInEffective(effective, provider.id)) {
    const replacement = pickAllowedProvider({
      env,
      registry,
      agentDefaultProvider,
      effective,
    })
    if (!replacement) {
      throw new AiModelFactoryError(
        'allowlist_no_allowed_model',
        `Provider "${provider.id}" is not permitted by the effective AI allowlist and no allowed configured replacement provider is available.`,
      )
    }
    const agentModelMatchesReplacement = !agentDefaultProvider
      || agentDefaultProvider.toLowerCase() === replacement.id.toLowerCase()
    const replacementModel = pickAllowedModel({
      provider: replacement,
      preferred: agentModelMatchesReplacement ? agentDefaultModel : null,
      effective,
    })
    if (replacementModel === null) {
      throw new AiModelFactoryError(
        'allowlist_no_allowed_model',
        `No models are permitted by the effective AI allowlist for provider "${replacement.id}".`,
      )
    }
    const source = effective.tenantOverridesActive
      ? 'the effective allowlist (env ∩ tenant)'
      : 'OM_AI_AVAILABLE_PROVIDERS'
    fallback = `Provider "${provider.id}" is not in ${source}; using "${replacement.id}" instead.`
    logger.warn('Allowlist provider fallback', { reason: fallback })
    provider = replacement
    modelId = replacementModel
  }

  if (!isModelAllowedForProviderInEffective(effective, provider.id, modelId)) {
    const agentModelMatchesProvider = !agentDefaultProvider
      || agentDefaultProvider.toLowerCase() === provider.id.toLowerCase()
    const replacementModel = pickAllowedModel({
      provider,
      preferred: agentModelMatchesProvider ? agentDefaultModel : null,
      effective,
    })
    if (replacementModel === null) {
      throw new AiModelFactoryError(
        'allowlist_no_allowed_model',
        `No models are permitted by the effective AI allowlist for provider "${provider.id}".`,
      )
    }
    if (replacementModel !== modelId) {
      const source = effective.tenantOverridesActive
        ? `the effective allowlist (env ∩ tenant) for "${provider.id}"`
        : `OM_AI_AVAILABLE_MODELS_${provider.id.toUpperCase()}`
      const reason = `Model "${modelId}" is not in ${source}; using "${replacementModel}" instead.`
      logger.warn('Allowlist model fallback', { reason })
      fallback = fallback ? `${fallback} ${reason}` : reason
      modelId = replacementModel
    }
  }

  return { provider, modelId, fallback }
}

function pickAllowedProvider(input: {
  env: EnvLookup
  registry: AiModelFactoryRegistry
  agentDefaultProvider: string | null
  effective: EffectiveAllowlist
}): LlmProvider | null {
  const { env, registry, agentDefaultProvider, effective } = input
  if (agentDefaultProvider) {
    if (
      isProviderAllowedInEffective(effective, agentDefaultProvider)
      && hasAnyAllowedModel(effective, agentDefaultProvider)
    ) {
      const provider = registry.get?.(agentDefaultProvider)
      if (provider && provider.isConfigured(env)) return provider
    }
  }
  const allowed = effective.providers
  if (!allowed) return null
  for (const id of allowed) {
    if (!hasAnyAllowedModel(effective, id)) continue
    const provider = registry.get?.(id)
    if (provider && provider.isConfigured(env)) return provider
  }
  return null
}

function pickAllowedModel(input: {
  provider: LlmProvider
  preferred: string | null
  effective: EffectiveAllowlist
}): string | null {
  const { provider, preferred, effective } = input
  const allowed = effective.modelsByProvider[provider.id]
  if (allowed === undefined) {
    return preferred && preferred.length > 0 ? preferred : provider.defaultModel
  }
  if (allowed.length === 0) {
    return null
  }
  if (preferred && allowed.includes(preferred)) return preferred
  if (allowed.includes(provider.defaultModel)) return provider.defaultModel
  return allowed[0] ?? null
}

export function createModelFactory(
  container: AwilixContainer,
  deps: CreateModelFactoryDependencies = {},
): AiModelFactory {
  const factory = createBaseModelFactory(container, deps)
  return {
    resolveModel(input) {
      const override = getModelFactoryOverride()
      return override ? override(input, () => factory.resolveModel(input)) : factory.resolveModel(input)
    },
  }
}
