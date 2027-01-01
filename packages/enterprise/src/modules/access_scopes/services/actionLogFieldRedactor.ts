import type { AwilixContainer } from 'awilix'
import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import { deriveResourceFromCommandId } from '@open-mercato/shared/lib/crud/cache'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogRedactor, ActionLogRedactorContext } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import type { AccessScopeCommandDeclaration } from '../lib/declarations'
import { maskActionLogEntry } from '../lib/fieldResponses'
import { getAccessScopeRegistry } from '../lib/registry'
import type { FieldAccessResolver } from './accessScopeFieldHook'
import { defaultResolveFieldAccess, type FieldAccessResolverFactory } from './fieldWrites'

const API_KEY_PREFIX = 'api_key:'

export type ActionLogFieldRedactorDeps = {
  commands: () => ReadonlyMap<string, AccessScopeCommandDeclaration & { moduleId: string }>
  resolveFieldAccess: FieldAccessResolverFactory
}

const defaultDeps: ActionLogFieldRedactorDeps = {
  commands: () => getAccessScopeRegistry().commands,
  resolveFieldAccess: defaultResolveFieldAccess,
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** The viewer as a field-access subject; null (no unlock anywhere) without a viewer or a tenant. */
export function redactorSubject(ctx: Pick<ActionLogRedactorContext, 'viewerUserId' | 'tenantId' | 'organizationId'>): PrincipalAccessSubject | null {
  const userId = nonEmpty(ctx.viewerUserId)
  const tenantId = nonEmpty(ctx.tenantId)
  if (!userId || !tenantId) return null
  return {
    kind: 'principal',
    userId,
    tenantId,
    apiKeyId: userId.startsWith(API_KEY_PREFIX) ? userId.slice(API_KEY_PREFIX.length) : null,
    requiredFeatures: [],
    effectiveOrganizationId: ctx.organizationId ?? null,
  }
}

/**
 * Action-log redactor for field policies, run by the audit-log list, its export and every other reader of
 * `redactActionLogEntries`. Governed fields in `snapshotBefore`, `snapshotAfter` and `changesJson` are dropped
 * when hidden and masked when masked, with the viewer's decision in the entry's organization (an entry without
 * one is unlocked only by a tenant-wide grant). An entry is tied to a record type through its declared command,
 * or through a resource kind another entry of the page ties. Entries of untied or ungoverned record types are
 * returned as they are, and the input array itself when nothing is governed. Errors propagate, so the audit-log
 * routes fail closed with `ACTION_LOG_REDACTION_FAILED`.
 */
export function createActionLogFieldRedactor(deps: ActionLogFieldRedactorDeps = defaultDeps): ActionLogRedactor {
  return {
    async redact(entries: ActionLog[], ctx: ActionLogRedactorContext): Promise<ActionLog[]> {
      if (entries.length === 0) return entries
      const commands = deps.commands()
      const entityOfCommand = (commandId: unknown) => (typeof commandId === 'string' ? commands.get(commandId)?.entityId ?? null : null)
      const kindEntities = new Map<string, string>()
      for (const [commandId, declaration] of commands) {
        const derivedKind = deriveResourceFromCommandId(commandId)
        if (derivedKind && !kindEntities.has(derivedKind)) kindEntities.set(derivedKind, declaration.entityId)
      }
      for (const entry of entries) {
        const entityId = entityOfCommand(entry.commandId)
        const kind = nonEmpty(entry.resourceKind)
        if (entityId && kind && !kindEntities.has(kind)) kindEntities.set(kind, entityId)
      }
      if (!entries.some((entry) => entityOfCommand(entry.commandId) || kindEntities.has(nonEmpty(entry.resourceKind) ?? ''))) {
        return entries
      }
      const subject = redactorSubject(ctx)
      const container = ctx.container as unknown as AwilixContainer
      const resolvers = new Map<string, Promise<FieldAccessResolver | null>>()
      const resolverFor = (entityId: string, tenantId: string) => {
        const key = `${entityId}\u0000${tenantId}`
        let pending = resolvers.get(key)
        if (!pending) {
          pending = deps.resolveFieldAccess(container, entityId, tenantId, subject)
          resolvers.set(key, pending)
        }
        return pending
      }
      const redacted = await Promise.all(entries.map(async (entry) => {
        const entityId = entityOfCommand(entry.commandId) ?? kindEntities.get(nonEmpty(entry.resourceKind) ?? '') ?? null
        const tenantId = nonEmpty(entry.tenantId) ?? subject?.tenantId ?? nonEmpty(ctx.tenantId)
        if (!entityId || !tenantId) return entry
        const access = await resolverFor(entityId, tenantId)
        if (!access) return entry
        return maskActionLogEntry(entry as unknown as Record<string, unknown>, access) as unknown as ActionLog
      }))
      return redacted.every((entry, index) => entry === entries[index]) ? entries : redacted
    },
  }
}

export const actionLogFieldRedactor = createActionLogFieldRedactor()
