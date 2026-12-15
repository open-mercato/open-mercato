import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, type AwilixContainer } from 'awilix'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve as tryResolveRegistered } from '@open-mercato/shared/lib/di/tryResolve'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'

export type ActionLogRedactionResolver = {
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
function tryResolve<T>(resolver: ActionLogRedactionResolver, name: string): T | undefined {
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

// Keep the protected prefixes here so historical rows remain protected when
// the owning module is disabled. Preserve the existing CRM registration key.
const VIEWER_RESTRICTED_PREFIX = 'messages.'
const VIEWER_RESTRICTED_EXACT = 'messages'

function matchesResourcePrefix(resourceKind: string | null | undefined, prefix: string): boolean {
  if (!resourceKind) return false
  if (resourceKind.startsWith(prefix)) return true
  return prefix === VIEWER_RESTRICTED_PREFIX && resourceKind === VIEWER_RESTRICTED_EXACT
}

const protectedResourceProviders = [
  ['customers.', 'actionLogRedactionProvider'],
  [VIEWER_RESTRICTED_PREFIX, 'actionLogRedactionProvider.messages'],
] as const

const ADDRESS_VALUE_RESOURCE_KINDS = new Set([
  'customers.address', 'customers.person', 'customers.company',
  'sales.document_address', 'sales.order', 'sales.quote',
])

function omitAddressValueBags(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitAddressValueBags)
  if (value == null || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value)
    .filter(([path]) => !path.split('.').some((segment) => segment === 'addressCustomValues'))
    .map(([key, child]) => [key, omitAddressValueBags(child)]))
}

export function omitAuditAddressValues<T extends Pick<ActionLog, 'snapshotBefore' | 'snapshotAfter' | 'changesJson'>>(
  resourceKind: string | null | undefined,
  entry: T,
): T {
  if (!resourceKind || !ADDRESS_VALUE_RESOURCE_KINDS.has(resourceKind)) return entry
  return {
    ...entry,
    snapshotBefore: omitAddressValueBags(entry.snapshotBefore) as ActionLog['snapshotBefore'],
    snapshotAfter: omitAddressValueBags(entry.snapshotAfter) as ActionLog['snapshotAfter'],
    changesJson: omitAddressValueBags(entry.changesJson) as ActionLog['changesJson'],
  }
}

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

export const ACTION_LOG_REDACTORS_DI_KEY = 'actionLogRedactors'

export const ACTION_LOG_REDACTION_FAILED_CODE = 'ACTION_LOG_REDACTION_FAILED'

export type ActionLogRedactorContext = {
  container: ActionLogRedactionResolver
  em: EntityManager
  tenantId: string | null
  organizationId: string | null
  viewerUserId: string | null
}

/**
 * Masks action-log entries for a viewer after the built-in redaction, on every read path that
 * calls `redactActionLogEntries` (audit-log list, CSV/JSON export, sales document history).
 * Return the entries to show, in the same order; never return an entry the viewer may not see.
 * A redactor that throws (or returns a non-array) fails the whole page closed with a 500.
 */
export type ActionLogRedactor = {
  redact: (entries: ActionLog[], ctx: ActionLogRedactorContext) => Promise<ActionLog[]>
}

function isActionLogRedactor(value: unknown): value is ActionLogRedactor {
  return Boolean(value) && typeof (value as Partial<ActionLogRedactor>).redact === 'function'
}

/**
 * Redactors registered under `ACTION_LOG_REDACTORS_DI_KEY`, as an array or a single redactor.
 * Entries that do not implement the contract are ignored. A registration that fails to resolve
 * throws, so a broken redactor is never mistaken for an absent one.
 */
export function resolveActionLogRedactors(container: ActionLogRedactionResolver): ActionLogRedactor[] {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration(ACTION_LOG_REDACTORS_DI_KEY)) return []
  const registered = tryResolveRegistered<unknown>(container, ACTION_LOG_REDACTORS_DI_KEY)
  const candidates = Array.isArray(registered) ? registered : registered ? [registered] : []
  return candidates.filter(isActionLogRedactor)
}

/** Appends `redactor` to the registered redactors, so several modules can contribute. */
export function registerActionLogRedactor(container: AwilixContainer, redactor: ActionLogRedactor): void {
  const existing = resolveActionLogRedactors(container)
  if (existing.includes(redactor)) return
  container.register(ACTION_LOG_REDACTORS_DI_KEY, asValue([...existing, redactor]))
}

async function redactionFailedError(): Promise<CrudHttpError> {
  const { resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
  const { translate } = await resolveTranslations()
  return new CrudHttpError(500, {
    error: translate('api.errors.internal', 'Internal server error'),
    code: ACTION_LOG_REDACTION_FAILED_CODE,
  })
}

async function runActionLogRedactors(
  container: ActionLogRedactionResolver,
  ctx: ActionLogRedactorContext,
  entries: ActionLog[],
): Promise<ActionLog[]> {
  if (entries.length === 0) return entries
  let current = entries
  try {
    for (const redactor of resolveActionLogRedactors(container)) {
      const next = await redactor.redact(current, ctx)
      if (!Array.isArray(next)) throw new Error('[internal] action log redactor returned a non-array result')
      current = next
    }
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'audit_logs',
      code: 'audit_logs.action_log_redactor_failed',
    })
    throw await redactionFailedError()
  }
  return current
}

export async function redactActionLogEntries(
  container: ActionLogRedactionResolver,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  viewerUserId: string | null,
  entries: ActionLog[],
): Promise<ActionLog[]> {
  const result = entries.map((entry) => omitAuditAddressValues(entry.resourceKind, entry))
  for (const [prefix, providerKey] of protectedResourceProviders) {
    const matching = result.flatMap((entry, index) => matchesResourcePrefix(entry.resourceKind, prefix) ? [index] : [])
    if (matching.length === 0) continue
    const provider = tryResolve<ActionLogRedactionProvider>(container, providerKey)
    if (!provider) {
      for (const index of matching) result[index] = suppressActionLogPayload(result[index])
      continue
    }
    const context = await provider.loadContext(em, scope, viewerUserId, matching.map((index) => result[index]))
    for (const index of matching) result[index] = provider.redactEntry(result[index], context)
  }
  return runActionLogRedactors(container, {
    container,
    em,
    tenantId: scope.tenantId || null,
    organizationId: scope.organizationId ?? null,
    viewerUserId,
  }, result)
}
