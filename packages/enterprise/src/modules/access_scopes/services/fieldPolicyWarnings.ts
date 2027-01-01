import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { matchAnyWebhookEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getDeclaredEvents } from '@open-mercato/shared/modules/events'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { AccessScopeFieldPolicyWarning, AccessScopeFieldPolicyWarningsResponse } from '../data/validators'
import { compareCodeUnits } from '../lib/resolution'
import { findFieldPolicies, listEligibleFields } from './fieldPolicies'

const logger = createLogger('access_scopes.field_policy_warnings')

export type WebhookSubscription = {
  id: string
  name: string
  organizationId: string | null
  subscribedEvents: string[]
}

export type DeclaredEventRef = { id: string; module?: string; entity?: string }

export type FieldPolicyWarningDeps = {
  loadPolicies: (container: AwilixContainer, tenantId: string, entityIds: readonly string[]) => Promise<Array<{ entityId: string; field: string }>>
  loadWebhooks: (container: AwilixContainer, tenantId: string) => Promise<WebhookSubscription[] | null>
  declaredEvents: () => DeclaredEventRef[]
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  if (typeof value === 'string') {
    try {
      return readStringList(JSON.parse(value))
    } catch {
      return []
    }
  }
  return []
}

function isWebhooksAvailable(): boolean {
  return !hasEnabledModulesRegistry() || isModuleEnabled('webhooks')
}

const defaultLoadWebhooks: FieldPolicyWarningDeps['loadWebhooks'] = async (container, tenantId) => {
  if (!isWebhooksAvailable()) return null
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') return null
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  try {
    const rows = await database
      .selectFrom('webhooks')
      .select(['id', 'name', 'organization_id', 'subscribed_events'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .execute()
    return rows.map((row) => ({
      id: String(row.id),
      name: typeof row.name === 'string' && row.name.length > 0 ? row.name : String(row.id),
      organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
      subscribedEvents: readStringList(row.subscribed_events),
    }))
  } catch (error) {
    logger.warn('Could not read webhook subscriptions for field policy warnings', { err: error })
    return null
  }
}

export const defaultFieldPolicyWarningDeps: FieldPolicyWarningDeps = {
  loadPolicies: async (container, tenantId, entityIds) => {
    const em = tryResolve<EntityManager>(container, 'em')
    if (!em) return []
    return findFieldPolicies(em.fork(), tenantId, entityIds)
  },
  loadWebhooks: defaultLoadWebhooks,
  declaredEvents: () => getDeclaredEvents(),
}

/** Declared events about records of `entityId` (`<module>:<slug>`): same module, and the event entity is the slug or its suffix. */
export function eventsOfEntity(entityId: string, events: readonly DeclaredEventRef[]): string[] {
  const [moduleId, slug] = entityId.split(':')
  if (!moduleId || !slug) return []
  return events
    .filter((event) => {
      const eventModule = event.module ?? event.id.split('.')[0]
      if (eventModule !== moduleId || !event.entity) return false
      return slug === event.entity || slug.endsWith(`_${event.entity}`)
    })
    .map((event) => event.id)
    .sort(compareCodeUnits)
}

/**
 * Admin warnings for channels that field policies do not filter (spec: documented, not filtered): active webhook
 * subscriptions whose events carry a record type with a stored field policy. The webhooks module is read
 * soft-optionally; without it the list is empty and `sources.webhooks` is false. No module stores admin-configured
 * notification templates, so `sources.notificationTemplates` is always false. `callerOrganizationIds` (null = every
 * company) hides webhooks of companies outside the caller's scope; tenant-wide webhooks stay listed.
 */
export async function listFieldPolicyWarnings(
  container: AwilixContainer,
  tenantId: string,
  deps: FieldPolicyWarningDeps = defaultFieldPolicyWarningDeps,
  callerOrganizationIds: readonly string[] | null = null,
): Promise<AccessScopeFieldPolicyWarningsResponse> {
  const entityIds = Array.from(new Set(listEligibleFields().map((item) => item.entityId))).sort(compareCodeUnits)
  const loaded = await deps.loadWebhooks(container, tenantId)
  const webhooks = loaded && callerOrganizationIds
    ? loaded.filter(({ organizationId }) => organizationId === null || callerOrganizationIds.includes(organizationId))
    : loaded
  const sources = { webhooks: webhooks !== null, notificationTemplates: false }
  if (entityIds.length === 0 || !webhooks || webhooks.length === 0) return { items: [], sources }
  const policies = await deps.loadPolicies(container, tenantId, entityIds)
  if (policies.length === 0) return { items: [], sources }
  const fieldsByEntity = new Map<string, string[]>()
  for (const policy of policies) fieldsByEntity.set(policy.entityId, [...(fieldsByEntity.get(policy.entityId) ?? []), policy.field])
  const declared = deps.declaredEvents()
  const items: AccessScopeFieldPolicyWarning[] = []
  for (const [entityId, fields] of fieldsByEntity) {
    const events = eventsOfEntity(entityId, declared)
    if (events.length === 0) continue
    for (const webhook of webhooks) {
      const matched = events.filter((eventId) => matchAnyWebhookEventPattern(eventId, webhook.subscribedEvents))
      if (matched.length === 0) continue
      items.push({
        kind: 'webhook',
        id: webhook.id,
        name: webhook.name,
        organizationId: webhook.organizationId,
        entityId,
        fields: [...fields].sort(compareCodeUnits),
        events: matched,
      })
    }
  }
  items.sort((left, right) => compareCodeUnits(left.entityId, right.entityId) || compareCodeUnits(left.name, right.name) || compareCodeUnits(left.id, right.id))
  return { items, sources }
}
