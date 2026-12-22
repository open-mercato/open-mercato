import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { agentPrincipalToolAclModeSchema, type AgentPrincipalToolAclMode } from '../../data/validators'
import type { AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveCallerAcl, type AgentRunCtx } from '../runtime/persistence'
import { AgentPrincipalMissingError } from '../runtime/errors'
import { intersectToolAclGrants, type FeatureGrantSet } from './toolAclGrantIntersection'

const logger = createLogger('agent_orchestrator').child({ component: 'tool-acl' })

export const TOOL_ACL_MODE_ENV = 'OM_AGENT_TOOL_ACL_MODE'

export type ToolAclFallbackReason = 'no_principal'

export type EffectiveToolAcl = {
  features: string[]
  isSuperAdmin: boolean
  mode: AgentPrincipalToolAclMode
  effectiveMode?: AgentPrincipalToolAclMode
  fallbackReason?: ToolAclFallbackReason
  callerAcl?: FeatureGrantSet
}

type RbacAclLoader = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[] }>
}

let warnedMalformedEnvValue: string | null = null
const warnedFallbackAgents = new Set<string>()

export function resetToolAclModeWarning(): void {
  warnedMalformedEnvValue = null
  warnedFallbackAgents.clear()
}

function readEnvToolAclMode(): AgentPrincipalToolAclMode {
  const raw = process.env[TOOL_ACL_MODE_ENV]
  if (raw === undefined || raw.trim() === '') return 'intersect'
  const parsed = agentPrincipalToolAclModeSchema.safeParse(raw.trim().toLowerCase())
  if (parsed.success) return parsed.data
  if (warnedMalformedEnvValue !== raw) {
    warnedMalformedEnvValue = raw
    logger.warn(`${TOOL_ACL_MODE_ENV} has an unknown value; using intersect`, { value: raw })
  }
  return 'intersect'
}

/**
 * The tool ACL mode of an agent: its declared `principal.toolAcl`, else the
 * deployment default from `OM_AGENT_TOOL_ACL_MODE`, else `intersect`.
 */
export function resolveToolAclMode(entry: Pick<AgentRegistryEntry, 'principal'> | null | undefined): AgentPrincipalToolAclMode {
  return entry?.principal?.toolAcl ?? readEnvToolAclMode()
}

export async function loadPrincipalAcl(
  container: AwilixContainer,
  agentId: string,
  principalUserId: string,
  ctx: Pick<AgentRunCtx, 'tenantId' | 'organizationId'>,
): Promise<FeatureGrantSet> {
  try {
    const rbac = container.resolve('rbacService') as RbacAclLoader
    const loaded = await rbac.loadAcl(principalUserId, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
    return { features: loaded.features ?? [], isSuperAdmin: !!loaded.isSuperAdmin }
  } catch (error) {
    logger.warn('agent principal ACL could not be loaded; tools fail closed', {
      agentId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.principal_acl_load_failed',
      attributes: { agentId },
    })
    return { features: [], isSuperAdmin: false }
  }
}

/**
 * The ACL an agent's tools run under (identity spec Phase 3). `caller` is the
 * caller's own ACL, unchanged. `intersect` keeps only what both the bound agent
 * principal (`ctx.runAs`) and the caller hold; a super-admin caller collapses to
 * the principal's grants. Without a bound principal in `intersect` mode:
 * - if the agent declares a `principal` (regardless of `principal.required`),
 *   refuses fail-closed with {@link AgentPrincipalMissingError} so a missing or
 *   disabled principal never escalates to the caller's grants;
 * - if the agent declares no `principal`, falls back to the caller's ACL and
 *   marks `effectiveMode: 'caller'` + `fallbackReason: 'no_principal'` (with a
 *   per-agent warning) so the fallback is explicit in the run manifest.
 * When the principal narrowed the ACL, `callerAcl` carries the caller's own
 * grants so principal-denied tools can be recorded.
 */
export async function resolveEffectiveToolAcl(
  container: AwilixContainer,
  agentId: string,
  entry: Pick<AgentRegistryEntry, 'principal'> | null | undefined,
  ctx: AgentRunCtx,
): Promise<EffectiveToolAcl> {
  const mode = resolveToolAclMode(entry)
  const callerAcl = await resolveCallerAcl(container, ctx)
  if (mode === 'caller') return { ...callerAcl, mode, effectiveMode: 'caller' }
  if (!ctx.runAs) {
    if (entry?.principal) throw new AgentPrincipalMissingError(agentId)
    if (!warnedFallbackAgents.has(agentId)) {
      warnedFallbackAgents.add(agentId)
      logger.warn('agent has no bound principal in intersect mode; falling back to caller ACL', {
        agentId,
        mode,
        effectiveMode: 'caller',
        fallbackReason: 'no_principal',
      })
    }
    return {
      ...callerAcl,
      mode,
      effectiveMode: 'caller',
      fallbackReason: 'no_principal',
    }
  }
  const principalAcl = await loadPrincipalAcl(container, agentId, ctx.runAs.agentUserId, ctx)
  const effective = intersectToolAclGrants(principalAcl, callerAcl)
  return {
    features: [...effective.features],
    isSuperAdmin: effective.isSuperAdmin,
    mode,
    effectiveMode: 'intersect',
    callerAcl,
  }
}
