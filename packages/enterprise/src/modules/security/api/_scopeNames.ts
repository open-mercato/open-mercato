import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

type ScopeNamedItem = {
  tenantId: string | null
  organizationId: string | null
  tenantName: string | null
  organizationName: string | null
}

function normalizeDisplayName(value: unknown, fallbackId: string): string {
  if (typeof value !== 'string') return fallbackId
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : fallbackId
}

function readOrganizationTenantId(organization: Organization): string | null {
  const tenant = (organization as { tenant?: unknown }).tenant
  if (typeof tenant === 'string' && tenant.trim().length > 0) return tenant.trim()
  if (tenant && typeof tenant === 'object' && 'id' in tenant) {
    const id = (tenant as { id?: unknown }).id
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
  }
  return null
}

function organizationScopeKey(tenantId: string, organizationId: string): string {
  return `${tenantId}:${organizationId}`
}

export async function attachTenantAndOrganizationNames<T extends ScopeNamedItem>(
  container: RequestContainer,
  items: T[],
): Promise<T[]> {
  if (items.length === 0) return items

  const tenantIds = new Set<string>()
  const organizationPairMap = new Map<string, { tenantId: string; organizationId: string }>()
  for (const item of items) {
    if (typeof item.tenantId === 'string' && item.tenantId.length > 0) {
      tenantIds.add(item.tenantId)
      if (typeof item.organizationId === 'string' && item.organizationId.length > 0) {
        const key = organizationScopeKey(item.tenantId, item.organizationId)
        if (!organizationPairMap.has(key)) {
          organizationPairMap.set(key, { tenantId: item.tenantId, organizationId: item.organizationId })
        }
      }
    }
  }

  const tenantIdList = [...tenantIds]
  const organizationPairs = [...organizationPairMap.values()]
  const organizationTenantIds = new Set(organizationPairs.map((pair) => pair.tenantId))
  const em = container.resolve<EntityManager>('em')

  const [tenants, organizations] = await Promise.all([
    tenantIdList.length > 0
      ? findWithDecryption(
          em,
          Tenant,
          { id: { $in: tenantIdList }, deletedAt: null } as FilterQuery<Tenant>,
          undefined,
          { tenantId: tenantIdList.length === 1 ? tenantIdList[0] : null, organizationId: null },
        )
      : Promise.resolve([]),
    organizationPairs.length > 0
      ? findWithDecryption(
          em,
          Organization,
          {
            deletedAt: null,
            $or: organizationPairs.map(({ tenantId, organizationId }) => ({
              id: organizationId,
              tenant: { id: tenantId, deletedAt: null },
            })),
          } as FilterQuery<Organization>,
          undefined,
          {
            tenantId: organizationTenantIds.size === 1 ? [...organizationTenantIds][0] : null,
            organizationId: null,
          },
        )
      : Promise.resolve([]),
  ])

  const tenantNames = new Map<string, string>()
  for (const tenant of tenants) {
    const id = tenant?.id ? String(tenant.id) : null
    if (!id) continue
    tenantNames.set(id, normalizeDisplayName(tenant.name, id))
  }

  const organizationNames = new Map<string, string>()
  for (const organization of organizations) {
    const organizationId = organization?.id ? String(organization.id) : null
    const organizationTenantId = readOrganizationTenantId(organization)
    if (!organizationId || !organizationTenantId) continue
    if (!tenantNames.has(organizationTenantId)) continue
    organizationNames.set(
      organizationScopeKey(organizationTenantId, organizationId),
      normalizeDisplayName(organization.name, organizationId),
    )
  }

  return items.map((item) => ({
    ...item,
    tenantName: item.tenantId ? tenantNames.get(item.tenantId) ?? item.tenantId : null,
    organizationName: item.organizationId
      ? (item.tenantId
          ? organizationNames.get(organizationScopeKey(item.tenantId, item.organizationId))
          : undefined) ?? item.organizationId
      : null,
  }))
}
