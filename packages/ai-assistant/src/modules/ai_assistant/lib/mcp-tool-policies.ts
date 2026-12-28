import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  isMcpMutationMode,
  resolveClampedDeploymentMutationMode,
  resolveMcpExposureConfig,
  resolveToolMutationMode,
  type McpEffectivePolicyContext,
  type McpExposableTool,
  type McpExposureConfig,
  type McpMutationMode,
  type McpToolMutationModeSource,
  type McpToolPolicyOverridesMap,
  type ResolvedToolMutationMode,
} from './mcp-exposure'
import { AiMcpToolPolicyRepository } from '../data/repositories/AiMcpToolPolicyRepository'
import type { AiToolDefinition } from './types'

const logger = createLogger('ai_assistant').child({ component: 'mcp-tool-policies' })

export const MCP_TOOL_POLICY_CACHE_TTL_MS = 30_000

let cacheWarningLogged = false

export function buildMcpToolPolicyCacheKey(tenantId: string, organizationId: string | null): string {
  return `ai_assistant:mcp_tool_policies:${tenantId}:${organizationId ?? 'null'}`
}

export function buildMcpToolPolicyTenantCacheTag(tenantId: string): string {
  return `ai_assistant:mcp_tool_policies:tenant:${tenantId}`
}

export function buildMcpToolPolicyOrgCacheTag(tenantId: string, organizationId: string): string {
  return `ai_assistant:mcp_tool_policies:org:${tenantId}:${organizationId}`
}

export function isToolStaticallyDestructive(tool: Pick<AiToolDefinition, 'isDestructive'>): boolean {
  return tool.isDestructive === true || typeof tool.isDestructive === 'function'
}

type ResolverLike = Pick<AwilixContainer, 'resolve'> & {
  hasRegistration?: (name: string) => boolean
}

function resolveOptional<T>(container: ResolverLike | null | undefined, name: string): T | null {
  if (!container) return null
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration(name)) {
    return null
  }
  try {
    return (container.resolve(name, { allowUnregistered: true }) as T | null | undefined) ?? null
  } catch {
    return null
  }
}

function resolveEmStrict(container: ResolverLike | null | undefined): EntityManager | null {
  if (!container) return null
  const canCheckRegistration = typeof container.hasRegistration === 'function'
  if (canCheckRegistration && !container.hasRegistration!('em')) {
    return null
  }
  try {
    return (container.resolve('em', { allowUnregistered: true }) as EntityManager | null | undefined) ?? null
  } catch (error) {
    // Real Awilix containers expose hasRegistration; rethrow so DI/pool errors fail closed to deny.
    // Minimal test stubs without hasRegistration throw "not registered" on unknown keys.
    if (canCheckRegistration) throw error
    return null
  }
}

function forkCleanEm(em: EntityManager): EntityManager {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    // Clear identity map so long-lived MCP sidecars and request paths always read fresh committed DB state.
    return em.fork({ clear: true })
  }
  return em
}

type CachedMcpPolicyPayload = {
  orgOverrides: McpToolPolicyOverridesMap
  tenantOverrides: McpToolPolicyOverridesMap
  updatedAt: string | null
}

function isValidOverridesRecord(value: unknown): value is McpToolPolicyOverridesMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (!isMcpMutationMode(entry)) return false
  }
  return true
}

function isValidCachedPayload(value: unknown): value is CachedMcpPolicyPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const updatedAtOk = record.updatedAt === null || typeof record.updatedAt === 'string'
  return (
    updatedAtOk &&
    isValidOverridesRecord(record.orgOverrides) &&
    isValidOverridesRecord(record.tenantOverrides)
  )
}

function warnCacheOnce(message: string, err: unknown): void {
  if (cacheWarningLogged) return
  cacheWarningLogged = true
  logger.warn(message, { err })
  reportTelemetryError(err, { module: 'ai_assistant', code: 'ai_assistant.mcp_tool_policy_cache_failed' })
}

export function resetMcpToolPolicyCacheWarningForTests(): void {
  cacheWarningLogged = false
}

export function buildFailClosedExposureConfig(envConfig: McpExposureConfig): McpExposureConfig {
  return {
    ...envConfig,
    maxMutationMode: 'deny',
    explicitDirectMode: undefined,
  }
}

export type LoadTenantMcpPolicySetResult =
  | {
      ok: true
      orgOverrides: McpToolPolicyOverridesMap
      tenantOverrides: McpToolPolicyOverridesMap
      updatedAt: string | null
    }
  | {
      ok: false
      error: unknown
      orgOverrides: McpToolPolicyOverridesMap
      tenantOverrides: McpToolPolicyOverridesMap
      updatedAt: null
    }

/**
 * Loads tenant/organization per-tool MCP mutation-mode overrides.
 *
 * - Discovery/listing surfaces call with `bypassCache: false` (default) to use
 *   the 30 s DI cache (wrapped in `runWithCacheTenant(tenantId, ...)` so standalone
 *   MCP sidecars share the exact Redis key/tag prefix with Next.js API routes).
 * - Mutation execution surfaces MUST call with `bypassCache: true` (or use
 *   {@link loadToolPolicyLive}), which forks a clean EntityManager (`clear: true`)
 *   and reads committed PostgreSQL state directly.
 * - Any PostgreSQL failure fails closed (`ok: false`) and reports telemetry.
 */
export async function loadTenantMcpPolicySet(
  container: ResolverLike | null | undefined,
  params: {
    tenantId: string | null | undefined
    organizationId?: string | null
    bypassCache?: boolean
    includeWatermark?: boolean
  },
): Promise<LoadTenantMcpPolicySetResult> {
  const tenantId = typeof params.tenantId === 'string' && params.tenantId.trim().length > 0
    ? params.tenantId.trim()
    : null
  const organizationId = typeof params.organizationId === 'string' && params.organizationId.trim().length > 0
    ? params.organizationId.trim()
    : null
  const bypassCache = params.bypassCache === true
  const includeWatermark = params.includeWatermark === true

  if (!tenantId) {
    return { ok: true, orgOverrides: {}, tenantOverrides: {}, updatedAt: null }
  }

  const cache = !bypassCache ? resolveOptional<CacheStrategy>(container, 'cache') : null
  const cacheKey = buildMcpToolPolicyCacheKey(tenantId, organizationId)

  if (cache && typeof cache.get === 'function' && !includeWatermark) {
    try {
      const cached = await runWithCacheTenant(tenantId, () => cache.get(cacheKey))
      if (isValidCachedPayload(cached)) {
        return {
          ok: true,
          orgOverrides: { ...cached.orgOverrides },
          tenantOverrides: { ...cached.tenantOverrides },
          updatedAt: cached.updatedAt,
        }
      }
    } catch (err) {
      warnCacheOnce('MCP tool policy cache read failed; falling back to PostgreSQL', err)
    }
  }

  try {
    const baseEm = resolveEmStrict(container)
    if (!baseEm) {
      throw new Error('[internal] MCP tool policy enforcement requires an EntityManager')
    }
    const cleanEm = forkCleanEm(baseEm)
    if (typeof (cleanEm as { find?: unknown }).find !== 'function') {
      throw new Error('[internal] MCP tool policy EntityManager cannot query persisted policies')
    }
    const repo = new AiMcpToolPolicyRepository(cleanEm)
    const snapshot = includeWatermark
      ? await repo.getScopeSnapshot({ tenantId, organizationId }, cleanEm)
      : { ...(await repo.loadScopeRows({ tenantId, organizationId }, cleanEm)), updatedAt: null }

    if (cache && typeof cache.set === 'function' && !bypassCache && !includeWatermark) {
      const tags = [
        buildMcpToolPolicyTenantCacheTag(tenantId),
        ...(organizationId ? [buildMcpToolPolicyOrgCacheTag(tenantId, organizationId)] : []),
      ]
      try {
        await runWithCacheTenant(tenantId, () =>
          cache.set(cacheKey, snapshot, {
            ttl: MCP_TOOL_POLICY_CACHE_TTL_MS,
            tags,
          }),
        )
      } catch (err) {
        warnCacheOnce('MCP tool policy cache write failed; continuing with PostgreSQL result', err)
      }
    }

    return {
      ok: true,
      orgOverrides: snapshot.orgOverrides,
      tenantOverrides: snapshot.tenantOverrides,
      updatedAt: snapshot.updatedAt,
    }
  } catch (error) {
    logger.error('Failed to load MCP tool policies from PostgreSQL; failing closed to deny for mutations', {
      err: error,
      tenantId,
      organizationId,
    })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.mcp_tool_policy_load_failed',
      attributes: {
        tenantId,
        organizationId: organizationId ?? 'null',
      },
    })
    return {
      ok: false,
      error,
      orgOverrides: {},
      tenantOverrides: {},
      updatedAt: null,
    }
  }
}

export type LoadToolPolicyLiveResult =
  | {
      ok: true
      orgOverrides: McpToolPolicyOverridesMap
      tenantOverrides: McpToolPolicyOverridesMap
    }
  | {
      ok: false
      error: unknown
      orgOverrides: McpToolPolicyOverridesMap
      tenantOverrides: McpToolPolicyOverridesMap
    }

/**
 * Mandatory live PostgreSQL policy lookup for a single mutation tool.
 * Always bypasses DI cache and forks a fresh EntityManager (`clear: true`)
 * so long-lived MCP sidecars and external-runtime workers observe revocations
 * immediately with a 0 ms stale-execution window.
 */
export async function loadToolPolicyLive(
  containerOrEm: ResolverLike | EntityManager | null | undefined,
  params: {
    tenantId: string | null | undefined
    organizationId?: string | null
    toolName: string
  },
): Promise<LoadToolPolicyLiveResult> {
  const tenantId = typeof params.tenantId === 'string' && params.tenantId.trim().length > 0
    ? params.tenantId.trim()
    : null
  const organizationId = typeof params.organizationId === 'string' && params.organizationId.trim().length > 0
    ? params.organizationId.trim()
    : null

  if (!tenantId || !params.toolName) {
    return { ok: true, orgOverrides: {}, tenantOverrides: {} }
  }

  try {
    const baseEm: EntityManager | null =
      containerOrEm && typeof (containerOrEm as ResolverLike).resolve === 'function'
        ? resolveEmStrict(containerOrEm as ResolverLike)
        : (containerOrEm as EntityManager | null | undefined) ?? null

    if (!baseEm) {
      throw new Error('[internal] MCP tool policy enforcement requires an EntityManager')
    }
    const cleanEm = forkCleanEm(baseEm)
    if (typeof (cleanEm as { find?: unknown }).find !== 'function') {
      throw new Error('[internal] MCP tool policy EntityManager cannot query persisted policies')
    }
    const repo = new AiMcpToolPolicyRepository(cleanEm)
    const rows = await repo.loadSingleToolScopeRows(
      { tenantId, organizationId, toolName: params.toolName },
      cleanEm,
    )
    return { ok: true, ...rows }
  } catch (error) {
    logger.error('Failed to load live MCP tool policy from PostgreSQL; failing closed to deny', {
      err: error,
      tenantId,
      organizationId,
      toolName: params.toolName,
    })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.mcp_tool_policy_live_load_failed',
      attributes: {
        tenantId,
        organizationId: organizationId ?? 'null',
        toolName: params.toolName,
      },
    })
    return {
      ok: false,
      error,
      orgOverrides: {},
      tenantOverrides: {},
    }
  }
}

/**
 * Invalidates policy-namespaced DI cache tags for a tenant-wide or org-scoped update,
 * wrapped in `runWithCacheTenant(tenantId, ...)` for cross-process Redis prefix parity.
 */
export async function invalidateMcpToolPolicyCache(
  container: ResolverLike | null | undefined,
  params: { tenantId: string; organizationId: string | null },
): Promise<void> {
  const cache = resolveOptional<CacheStrategy>(container, 'cache')
  if (!cache?.deleteByTags) return
  const tags =
    params.organizationId === null
      ? [buildMcpToolPolicyTenantCacheTag(params.tenantId)]
      : [buildMcpToolPolicyOrgCacheTag(params.tenantId, params.organizationId)]
  try {
    await runWithCacheTenant(params.tenantId, () => cache.deleteByTags(tags))
  } catch (err) {
    logger.warn('Failed to invalidate MCP tool policy cache', {
      err,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    })
    reportTelemetryError(err, {
      module: 'ai_assistant',
      code: 'ai_assistant.mcp_tool_policy_cache_invalidate_failed',
      attributes: {
        tenantId: params.tenantId,
        organizationId: params.organizationId ?? 'null',
      },
    })
  }
}

export async function loadEffectiveMcpPolicyContext(
  container: ResolverLike | null | undefined,
  params: {
    tenantId: string | null | undefined
    organizationId?: string | null
    envConfig: McpExposureConfig
    bypassCache?: boolean
    includeWatermark?: boolean
  },
): Promise<{
  ok: boolean
  policy: McpEffectivePolicyContext
  updatedAt: string | null
}> {
  const loaded = await loadTenantMcpPolicySet(container, {
    tenantId: params.tenantId,
    organizationId: params.organizationId ?? null,
    bypassCache: params.bypassCache,
    includeWatermark: params.includeWatermark,
  })
  if (!loaded.ok) {
    return {
      ok: false,
      policy: {
        envConfig: buildFailClosedExposureConfig(params.envConfig),
        orgOverrides: {},
        tenantOverrides: {},
      },
      updatedAt: null,
    }
  }
  return {
    ok: true,
    policy: {
      envConfig: params.envConfig,
      orgOverrides: loaded.orgOverrides,
      tenantOverrides: loaded.tenantOverrides,
    },
    updatedAt: loaded.updatedAt,
  }
}

export type LiveToolMutationModeResolution = {
  ok: boolean
  resolved: ResolvedToolMutationMode | null
  effectiveModeForExecutor: McpMutationMode
  explicitDirectMode: boolean
  policy: McpEffectivePolicyContext
}

/**
 * Resolves a single tool's mutation mode immediately before execution.
 * - For non-mutation tools (`isMutation !== true`, including `agentRef` wrappers),
 *   returns `resolved: null` and `effectiveModeForExecutor` equal to the
 *   ceiling-clamped deployment mode (never `undefined`).
 * - For mutation tools (`isMutation === true`), reads live PostgreSQL policy
 *   via {@link loadToolPolicyLive} (`bypassCache: true`, clean forked EM) and
 *   fails closed to `'deny'` on DB error.
 */
export async function resolveLiveToolMutationMode(
  containerOrEm: ResolverLike | EntityManager | null | undefined,
  tool: McpExposableTool,
  params: {
    tenantId: string | null | undefined
    organizationId?: string | null
    envConfig: McpExposureConfig
  },
): Promise<LiveToolMutationModeResolution> {
  if (tool.isMutation !== true) {
    const clamped = resolveClampedDeploymentMutationMode(params.envConfig)
    return {
      ok: true,
      resolved: null,
      effectiveModeForExecutor: clamped.mode,
      explicitDirectMode: clamped.explicitDirect,
      policy: { envConfig: params.envConfig },
    }
  }

  const live = await loadToolPolicyLive(containerOrEm, {
    tenantId: params.tenantId,
    organizationId: params.organizationId ?? null,
    toolName: tool.name,
  })
  if (!live.ok) {
    const failClosedConfig = buildFailClosedExposureConfig(params.envConfig)
    const policy: McpEffectivePolicyContext = {
      envConfig: failClosedConfig,
      orgOverrides: {},
      tenantOverrides: {},
    }
    const resolved = resolveToolMutationMode(tool, policy)!
    return {
      ok: false,
      resolved,
      effectiveModeForExecutor: 'deny',
      explicitDirectMode: false,
      policy,
    }
  }

  const policy: McpEffectivePolicyContext = {
    envConfig: params.envConfig,
    orgOverrides: live.orgOverrides,
    tenantOverrides: live.tenantOverrides,
  }
  const resolved = resolveToolMutationMode(tool, policy)!
  return {
    ok: true,
    resolved,
    effectiveModeForExecutor: resolved.effective,
    explicitDirectMode: resolved.explicitDirect,
    policy,
  }
}

export type ExternalRuntimeToolMutationModeResult = {
  ok: boolean
  effective: McpMutationMode | null
  explicitDirectMode: boolean
  cappedByCeiling: boolean
  source: McpToolMutationModeSource | null
  writeActive: boolean
}

/**
 * Unified helper consumed by `@open-mercato/enterprise` (`externalToolGateway`)
 * and `@open-mercato/enterprise-elevenlabs` (`tool-candidates`, `status`,
 * `provisioning`) to resolve per-tool write mode on the `external-runtime` channel.
 *
 * Defaults to `bypassCache: true` (live PostgreSQL recheck) so mutation execution
 * immediately honors revocations across runtime processes. Discovery callers pass
 * `bypassCache: false` (or batch-load via `loadEffectiveMcpPolicyContext`).
 */
export async function resolveExternalRuntimeToolMutationMode(
  container: ResolverLike | null | undefined,
  tool: Pick<AiToolDefinition, 'name' | 'isMutation' | 'isDestructive' | 'mcp' | 'external'>,
  params: {
    tenantId: string | null | undefined
    organizationId?: string | null
    env?: Record<string, string | undefined>
    bypassCache?: boolean
  },
): Promise<ExternalRuntimeToolMutationModeResult> {
  const envConfig = resolveMcpExposureConfig(params.env ?? process.env, {})
  if (tool.isMutation !== true) {
    return {
      ok: true,
      effective: null,
      explicitDirectMode: false,
      cappedByCeiling: false,
      source: null,
      writeActive: false,
    }
  }

  const bypassCache = params.bypassCache !== false
  let ok = true
  let resolved: ResolvedToolMutationMode | null = null

  if (bypassCache) {
    const live = await resolveLiveToolMutationMode(container, tool, {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      envConfig,
    })
    ok = live.ok
    resolved = live.resolved
  } else {
    const loaded = await loadEffectiveMcpPolicyContext(container, {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      envConfig,
      bypassCache: false,
    })
    ok = loaded.ok
    resolved = resolveToolMutationMode(tool, loaded.policy)
  }

  const effective = resolved?.effective ?? 'deny'
  const explicitDirectMode = resolved?.explicitDirect === true
  const externalEligible =
    tool.external?.expose === true &&
    tool.external?.allowMutation === true &&
    !isToolStaticallyDestructive(tool)
  const writeActive = ok && externalEligible && effective === 'direct' && explicitDirectMode

  return {
    ok,
    effective,
    explicitDirectMode,
    cappedByCeiling: resolved?.cappedByCeiling === true,
    source: resolved?.source ?? null,
    writeActive,
  }
}
