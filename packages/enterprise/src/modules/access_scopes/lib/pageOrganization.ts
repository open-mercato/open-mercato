import type { AwilixContainer } from 'awilix'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  findRouteManifestMatch,
  getBackendRouteManifests,
  type BackendRouteManifestEntry,
} from '@open-mercato/shared/modules/registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { AccessScopePageOrganization } from '../data/validators'

type Translate = (key: string, fallback?: string) => string

export type ResolvePageOrganizationInput = {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  pathname: string
  cookieOrganizationId: string | null
  translate: Translate
  routes?: BackendRouteManifestEntry[]
}

export const UNADJUSTED_PAGE_ORGANIZATION: AccessScopePageOrganization = {
  adjusted: false,
  effectiveOrganizationId: null,
  effectiveOrganizationName: null,
  preferredOrganizationId: null,
  preferredOrganizationName: null,
  areaLabel: null,
  requiredFeatures: [],
}

function readAreaLabel(route: BackendRouteManifestEntry, translate: Translate): string | null {
  const fallback = typeof route.title === 'string' && route.title.trim().length ? route.title.trim() : null
  if (route.titleKey) {
    const translated = translate(route.titleKey, fallback ?? undefined)
    if (translated && translated !== route.titleKey) return translated
  }
  return fallback
}

async function loadOrganizationNames(
  container: AwilixContainer,
  tenantId: string,
  organizationIds: string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (!organizationIds.length) return names
  const em = container.resolve<EntityManager>('em').fork()
  const organizations = await findWithDecryption(
    em,
    Organization,
    { tenant: tenantId, deletedAt: null, id: { $in: organizationIds } } as FilterQuery<Organization>,
    { fields: ['id', 'name'] },
    { tenantId, organizationId: null },
  )
  for (const organization of Array.isArray(organizations) ? organizations : []) {
    if (typeof organization.name === 'string' && organization.name.length) {
      names.set(String(organization.id), organization.name)
    }
  }
  return names
}

export async function resolvePageOrganization(input: ResolvePageOrganizationInput): Promise<AccessScopePageOrganization> {
  const match = findRouteManifestMatch(input.routes ?? getBackendRouteManifests(), input.pathname)
  const requiredFeatures = match?.route.requireFeatures ?? []
  if (!match || !requiredFeatures.length) return UNADJUSTED_PAGE_ORGANIZATION
  const context = await resolveFeatureCheckContext({
    container: input.container,
    auth: input.auth,
    selectedId: input.cookieOrganizationId,
    requiredFeatures,
    method: 'GET',
  })
  const effectiveOrganizationId = context.organizationId ?? null
  if (!context.adjusted || context.outsideScope || !effectiveOrganizationId) return UNADJUSTED_PAGE_ORGANIZATION
  const tenantId = context.scope.tenantId ?? input.auth.tenantId ?? null
  const preferredOrganizationId = input.cookieOrganizationId
  const preferredIsAll = preferredOrganizationId === ALL_ORGANIZATIONS_COOKIE_VALUE
  const lookupIds = [effectiveOrganizationId]
  if (preferredOrganizationId && !preferredIsAll) lookupIds.push(preferredOrganizationId)
  const names = tenantId ? await loadOrganizationNames(input.container, tenantId, lookupIds) : new Map<string, string>()
  const preferredOrganizationName = preferredIsAll
    ? input.translate('access_scopes.switcher.allOrganizations', 'All organizations')
    : (preferredOrganizationId ? names.get(preferredOrganizationId) ?? null : null)
  return {
    adjusted: true,
    effectiveOrganizationId,
    effectiveOrganizationName: names.get(effectiveOrganizationId) ?? null,
    preferredOrganizationId,
    preferredOrganizationName,
    areaLabel: readAreaLabel(match.route, input.translate),
    requiredFeatures: [...requiredFeatures],
  }
}
