import type { EntityManager } from '@mikro-orm/postgresql'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'

type SoftResolver = {
  resolve: <R = unknown>(name: string) => R
  hasRegistration?: (name: string) => boolean
}

/**
 * Per-module local soft-resolve helper — see `packages/core/AGENTS.md` §
 * Cross-Module Coupling. A module simply not registering `name` (its
 * provider is absent, e.g. the owning module is disabled) is expected and
 * not reported. A registered token that fails to resolve — a broken
 * provider — is NOT indistinguishable from absence: it is reported, since
 * silently treating it as "absent" would hide a real initialization failure
 * behind the same fail-closed suppression.
 */
function tryResolve<T>(resolver: SoftResolver, name: string): T | undefined {
  if (typeof resolver.hasRegistration === 'function' && !resolver.hasRegistration(name)) return undefined
  try {
    return resolver.resolve<T>(name)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'audit_logs',
      code: 'audit_logs.redaction_provider_resolve_failed',
    })
    return undefined
  }
}

export type ActionLogRedactionContext = unknown

export type ActionLogRedactionProvider<Context = ActionLogRedactionContext> = {
  loadContext: (
    em: EntityManager,
    scope: { tenantId: string; organizationId: string | null },
    viewerUserId: string | null,
    entries: ReadonlyArray<{
      resourceKind?: string | null
      resourceId?: string | null
      tenantId?: string | null
      organizationId?: string | null
      snapshotBefore?: unknown
      snapshotAfter?: unknown
      changesJson?: unknown
    }>,
  ) => Promise<Context>
  redactEntry: (entry: ActionLog, ctx: Context) => ActionLog
}

// Keep the protected prefix here so historical rows remain protected when
// the owning module is disabled. Note: release/v0.9.x does not register the
// CRM `customers.` provider (#8978), so only `messages.` is listed here to
// avoid suppressing unrelated CRM audit payloads.
const VIEWER_RESTRICTED_PREFIX = 'messages.'
const VIEWER_RESTRICTED_EXACT = 'messages'

function matchesResourcePrefix(resourceKind: string | null | undefined, prefix: string): boolean {
  if (!resourceKind) return false
  if (resourceKind.startsWith(prefix)) return true
  return prefix === VIEWER_RESTRICTED_PREFIX && resourceKind === VIEWER_RESTRICTED_EXACT
}

const protectedResourceProviders = [
  [VIEWER_RESTRICTED_PREFIX, 'actionLogRedactionProvider.messages'],
] as const

export function requiresAuditPayloadViewer(resourceKind: string): boolean {
  return matchesResourcePrefix(resourceKind, VIEWER_RESTRICTED_PREFIX)
}

export function suppressActionLogPayload(entry: ActionLog): ActionLog {
  return {
    ...entry,
    snapshotBefore: null,
    snapshotAfter: null,
    changesJson: null,
  }
}

export async function redactActionLogEntries(
  container: SoftResolver,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  viewerUserId: string | null,
  entries: ActionLog[],
): Promise<ActionLog[]> {
  const result = entries.slice()
  for (const [prefix, providerKey] of protectedResourceProviders) {
    const matching = entries.flatMap((entry, index) => matchesResourcePrefix(entry.resourceKind, prefix) ? [index] : [])
    if (matching.length === 0) continue
    const provider = tryResolve<ActionLogRedactionProvider>(container, providerKey)
    if (!provider) {
      for (const index of matching) result[index] = suppressActionLogPayload(entries[index])
      continue
    }
    try {
      const context = await provider.loadContext(em, scope, viewerUserId, matching.map((index) => entries[index]))
      for (const index of matching) result[index] = provider.redactEntry(entries[index], context)
    } catch (err) {
      getTelemetryRuntime()?.reportError(err, {
        module: 'audit_logs',
        code: 'audit_logs.redaction_provider_failed',
      })
      for (const index of matching) result[index] = suppressActionLogPayload(entries[index])
    }
  }
  return result
}
