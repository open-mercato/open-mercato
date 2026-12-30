import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogRedactor, ActionLogRedactorContext } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AGENT_DEFINITION_RESOURCE_KIND, AGENTS_AUTHOR_FEATURE } from './agentDefinitionValidation'

const REDACTED_PLACEHOLDER = '[REDACTED]'
const SENSITIVE_FIELD_KEYS = new Set(['instructions', 'sampleInput', 'sample_input'])
const SENSITIVE_FIELD_PREFIXES = ['instructions.', 'sampleInput.', 'sample_input.'] as const

function isSensitiveFieldKey(key: string): boolean {
  if (SENSITIVE_FIELD_KEYS.has(key)) return true
  if (SENSITIVE_FIELD_PREFIXES.some((prefix) => key.startsWith(prefix))) return true
  if (key.includes('.')) {
    return key.split('.').some((segment) => SENSITIVE_FIELD_KEYS.has(segment))
  }
  return false
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function redactSensitiveKeysDeep(
  value: unknown,
  mode: 'snapshot' | 'changes' = 'snapshot',
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object' || value instanceof Date) {
    return value
  }
  if (seen.has(value)) return REDACTED_PLACEHOLDER
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSensitiveKeysDeep(item, mode, seen))
    }
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveFieldKey(key)) {
        if (
          mode === 'changes' &&
          isPlainRecord(child) &&
          ('from' in child || 'to' in child) &&
          Object.keys(child).every((field) => field === 'from' || field === 'to')
        ) {
          out[key] = {
            ...child,
            ...('from' in child ? { from: child.from == null ? child.from : REDACTED_PLACEHOLDER } : {}),
            ...('to' in child ? { to: child.to == null ? child.to : REDACTED_PLACEHOLDER } : {}),
          }
        } else {
          out[key] = child == null ? child : REDACTED_PLACEHOLDER
        }
        continue
      }
      out[key] = redactSensitiveKeysDeep(child, mode, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function reportRedactorFallbackError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code })
  } catch {
    // Telemetry failure must not break fail-closed audit redaction.
  }
}

function resolveRbacService(ctx: ActionLogRedactorContext): RbacServiceLike | null {
  try {
    if (
      typeof ctx.container.hasRegistration === 'function' &&
      !ctx.container.hasRegistration('rbacService')
    ) {
      return null
    }
    const resolved = ctx.container.resolve<RbacServiceLike>('rbacService')
    return resolved && typeof resolved.userHasAllFeatures === 'function' ? resolved : null
  } catch (error) {
    reportRedactorFallbackError(error, 'agent_orchestrator.action_log_redactor_rbac_resolve_failed')
    return null
  }
}

/**
 * Redacts `instructions`, `sampleInput`, and `sample_input` from
 * `agent_orchestrator.agent_definition` action-log entries (list responses and
 * CSV/JSON exports) whenever the viewer lacks `agent_orchestrator.agents.author`.
 * Fails closed when `viewerUserId`, `tenantId`, or `rbacService` is absent.
 */
export const agentDefinitionActionLogRedactor: ActionLogRedactor = {
  async redact(entries: ActionLog[], ctx: ActionLogRedactorContext): Promise<ActionLog[]> {
    const hasMatchingEntry = entries.some((entry) => entry.resourceKind === AGENT_DEFINITION_RESOURCE_KIND)
    if (!hasMatchingEntry) return entries

    const rbac = resolveRbacService(ctx)
    const authorAccessByOrg = new Map<string, boolean>()

    async function canViewSensitive(entryOrgId: string | null | undefined): Promise<boolean> {
      if (!ctx.viewerUserId || !ctx.tenantId || !rbac) return false
      const effectiveOrgId = entryOrgId ?? ctx.organizationId ?? null
      const cacheKey = effectiveOrgId ?? '__null__'
      const cached = authorAccessByOrg.get(cacheKey)
      if (cached !== undefined) return cached
      try {
        const allowed = await rbac.userHasAllFeatures(
          ctx.viewerUserId,
          [AGENTS_AUTHOR_FEATURE],
          { tenantId: ctx.tenantId, organizationId: effectiveOrgId },
        )
        authorAccessByOrg.set(cacheKey, allowed === true)
        return allowed === true
      } catch (error) {
        reportRedactorFallbackError(error, 'agent_orchestrator.action_log_redactor_rbac_check_failed')
        authorAccessByOrg.set(cacheKey, false)
        return false
      }
    }

    const result: ActionLog[] = []
    for (const entry of entries) {
      if (entry.resourceKind !== AGENT_DEFINITION_RESOURCE_KIND) {
        result.push(entry)
        continue
      }
      const allowed = await canViewSensitive(entry.organizationId)
      if (allowed) {
        result.push(entry)
        continue
      }
      result.push({
        ...entry,
        snapshotBefore: redactSensitiveKeysDeep(entry.snapshotBefore) as ActionLog['snapshotBefore'],
        snapshotAfter: redactSensitiveKeysDeep(entry.snapshotAfter) as ActionLog['snapshotAfter'],
        changesJson: redactSensitiveKeysDeep(entry.changesJson, 'changes') as ActionLog['changesJson'],
      })
    }
    return result
  },
}
