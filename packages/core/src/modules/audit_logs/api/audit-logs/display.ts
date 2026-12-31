import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant, Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY,
  canonicalizeActorSubject,
  resolveActionLogActorSubject,
} from '@open-mercato/shared/lib/commands/actor-subject'
import type { AccessLog } from '../../data/entities'

type DisplayEntry = Pick<AccessLog, 'id' | 'actorUserId' | 'contextJson' | 'tenantId' | 'organizationId'>
type DisplayActor = { entry: DisplayEntry; actorId: string; kind: 'user' | 'api_key' | 'legacy' }

type DisplayMaps = {
  actors: Record<string, string>
  tenants: Record<string, string>
  organizations: Record<string, string>
  organizationsByEntry?: Record<string, string>
}

function toUniqueArray(values: Iterable<string>): string[] {
  const set = new Set<string>()
  for (const value of values) {
    const trimmed = value?.trim?.() ?? value
    if (trimmed) set.add(trimmed)
  }
  return Array.from(set)
}

export async function loadAuditLogActorNames(
  em: EntityManager,
  entries: readonly DisplayEntry[],
  options?: { translate?: TranslateWithFallbackFn },
): Promise<Record<string, string>> {
  const translate = options?.translate
  const actors = entries.flatMap((entry): DisplayActor[] => {
    if (!entry.actorUserId) return []
    if (entry.contextJson?.[ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY] === undefined) {
      return [{ entry, actorId: entry.actorUserId, kind: 'legacy' }]
    }
    const subject = canonicalizeActorSubject(resolveActionLogActorSubject(entry))
    return subject ? [{ entry, actorId: subject.storageId, kind: subject.kind }] : []
  })
  const userIds = toUniqueArray(actors.filter(({ kind }) => kind !== 'api_key').map(({ actorId }) => actorId))
  const users = userIds.length
    ? await findWithDecryption(em, User, { id: { $in: userIds } }, {
        fields: ['id', 'name', 'email', 'deletedAt', 'tenantId', 'organizationId'],
      })
    : []
  const usersById = new Map(users.map((user) => [String(user.id), user]))

  const seenKeyFilterKeys = new Set<string>()
  const keyFilters = actors.flatMap(({ entry, actorId, kind }): FilterQuery<ApiKey>[] => {
    if (kind !== 'api_key' && (kind !== 'legacy' || usersById.has(actorId))) return []
    const entryTenantId = entry.tenantId ?? null
    const entryOrganizationId = entry.organizationId ?? null
    const filterKey = `${actorId}|${entryTenantId ?? ''}|${entryOrganizationId ?? ''}`
    if (seenKeyFilterKeys.has(filterKey)) return []
    seenKeyFilterKeys.add(filterKey)
    return [{
      id: actorId,
      tenantId: entryTenantId,
      $or: entryOrganizationId ? [{ organizationId: null }, { organizationId: entryOrganizationId }] : [{ organizationId: null }],
    }]
  })
  const keys = keyFilters.length && getEntityIds(false).api_keys?.api_key
    ? await findWithDecryption(em, ApiKey, { $or: keyFilters }, {
        fields: ['id', 'name', 'deletedAt', 'tenantId', 'organizationId'],
      })
    : []
  const keysById = new Map(keys.map((key) => [String(key.id), key]))
  const actorNames: Record<string, string> = {}
  for (const { entry, actorId, kind } of actors) {
    const user = kind === 'api_key' ? undefined : usersById.get(actorId)
    if (user) {
      if (!user.deletedAt) actorNames[entry.id] = (user.name || user.email) ?? actorId
      continue
    }
    if (kind === 'user') continue
    const key = keysById.get(actorId)
    const entryTenantId = entry.tenantId ?? null
    const entryOrganizationId = entry.organizationId ?? null
    if (!key || (key.tenantId ?? null) !== entryTenantId || (key.organizationId && key.organizationId !== entryOrganizationId)) continue
    actorNames[entry.id] = key.deletedAt
      ? translate?.('audit_logs.actor.api_key_revoked', 'API key: {name} (revoked)', { name: key.name }) ?? `API key: ${key.name} (revoked)`
      : translate?.('audit_logs.actor.api_key', 'API key: {name}', { name: key.name }) ?? `API key: ${key.name}`
  }
  return actorNames
}

function readOrganizationTenantId(
  organization: Organization & { tenantId?: string | null },
): string | null {
  const direct = organization.tenantId
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim()
  const tenantRef = organization.tenant as unknown
  if (typeof tenantRef === 'string' && tenantRef.trim().length > 0) return tenantRef.trim()
  if (tenantRef && typeof tenantRef === 'object' && 'id' in tenantRef) {
    const id = (tenantRef as { id?: unknown }).id
    if (typeof id === 'string' && id.trim().length > 0) return id.trim()
  }
  return null
}

export async function loadAuditLogDisplayMaps(
  em: EntityManager,
  entries: readonly DisplayEntry[],
  options?: { translate?: TranslateWithFallbackFn },
): Promise<DisplayMaps> {
  const tenantIds = toUniqueArray(entries.flatMap(({ tenantId }) => tenantId ? [tenantId] : []))
  const orgIdsByTenant = new Map<string, Set<string>>()
  for (const entry of entries) {
    const tenantId = typeof entry.tenantId === 'string' ? entry.tenantId.trim() : ''
    const organizationId = typeof entry.organizationId === 'string' ? entry.organizationId.trim() : ''
    if (!tenantId || !organizationId) continue
    let ids = orgIdsByTenant.get(tenantId)
    if (!ids) {
      ids = new Set<string>()
      orgIdsByTenant.set(tenantId, ids)
    }
    ids.add(organizationId)
  }
  let organizationWhere: FilterQuery<Organization> | null = null
  let organizationDecryptScope: { tenantId: string | null; organizationId: string | null } | undefined
  if (orgIdsByTenant.size === 1) {
    const [[tenantId, ids]] = orgIdsByTenant.entries()
    const idList = Array.from(ids)
    organizationWhere = { tenant: tenantId, id: { $in: idList }, deletedAt: null }
    organizationDecryptScope = {
      tenantId,
      organizationId: idList.length === 1 ? idList[0] : null,
    }
  } else if (orgIdsByTenant.size > 1) {
    organizationWhere = {
      $or: Array.from(orgIdsByTenant.entries()).map(([tenantId, ids]) => ({
        tenant: tenantId,
        id: { $in: Array.from(ids) },
        deletedAt: null,
      })),
    }
  }

  const [actors, tenants, organizations] = await Promise.all([
    loadAuditLogActorNames(em, entries, options),
    tenantIds.length
      ? findWithDecryption(em, Tenant, { id: { $in: tenantIds }, deletedAt: null })
      : Promise.resolve([]),
    organizationWhere
      ? findWithDecryption(em, Organization, organizationWhere, undefined, organizationDecryptScope)
      : Promise.resolve([]),
  ])

  const tenantsMap = tenants.reduce<Record<string, string>>((acc, tenant) => {
    const id = String(tenant.id)
    acc[id] = typeof tenant.name === 'string' && tenant.name.length ? tenant.name : id
    return acc
  }, {})

  const organizationNamesByTenantPair = new Map<string, string>()
  const organizationsMap = organizations.reduce<Record<string, string>>((acc, organization) => {
    if (organization.deletedAt) return acc
    const id = String(organization.id)
    const orgTenantId = readOrganizationTenantId(organization)
    if (!orgTenantId || !orgIdsByTenant.get(orgTenantId)?.has(id)) return acc
    const displayName = typeof organization.name === 'string' && organization.name.length ? organization.name : id
    organizationNamesByTenantPair.set(`${orgTenantId}|${id}`, displayName)
    acc[id] = displayName
    return acc
  }, {})

  const organizationsByEntry: Record<string, string> = {}
  for (const entry of entries) {
    const tenantId = typeof entry.tenantId === 'string' ? entry.tenantId.trim() : ''
    const organizationId = typeof entry.organizationId === 'string' ? entry.organizationId.trim() : ''
    if (!tenantId || !organizationId) continue
    const name = organizationNamesByTenantPair.get(`${tenantId}|${organizationId}`)
    if (name !== undefined) {
      organizationsByEntry[entry.id] = name
    }
  }

  return {
    actors,
    tenants: tenantsMap,
    organizations: organizationsMap,
    organizationsByEntry,
  }
}
