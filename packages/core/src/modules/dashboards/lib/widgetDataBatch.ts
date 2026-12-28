import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { WidgetDataRequest, WidgetDataResponse } from '../services/widgetDataService'
import { checkFeatureSetsWithLegacy } from '@open-mercato/shared/security/featurePolicy'

export type EntityOrganizationAccessResult =
  | { allowed: false; organizationIds: string[] }
  | { allowed: true; organizationIds: string[] | undefined }

export async function resolveEntityApprovedOrganizationScope(params: {
  em: EntityManager
  rbacService: Pick<RbacService, 'userHasAllFeatures'> & Partial<Pick<RbacService, 'resolveFeatureOrganizationAccess'>>
  subject: string
  tenantId: string
  organizationIds: string[] | undefined
  rbacOrganizationId: string | null
  requiredFeatures: string[] | null | undefined
  legacyFeatureSets?: string[][] | undefined
}): Promise<EntityOrganizationAccessResult> {
  const {
    em,
    rbacService,
    subject,
    tenantId,
    organizationIds,
    rbacOrganizationId,
    requiredFeatures,
    legacyFeatureSets,
  } = params

  if (!requiredFeatures?.length) {
    return { allowed: true, organizationIds }
  }

  const isSingleMatchingOrg =
    Array.isArray(organizationIds) &&
    organizationIds.length === 1 &&
    organizationIds[0] === rbacOrganizationId

  if (isSingleMatchingOrg) {
    const allowed = await checkFeatureSetsWithLegacy(
      requiredFeatures,
      legacyFeatureSets,
      (features) => rbacService.userHasAllFeatures(subject, features, { tenantId, organizationId: rbacOrganizationId }),
    )
    return allowed
      ? { allowed: true, organizationIds }
      : { allowed: false, organizationIds: [] }
  }

  if (
    typeof resolveFeatureScopedOrganizationIds === 'function' &&
    typeof rbacService.resolveFeatureOrganizationAccess === 'function'
  ) {
    const approved = await resolveFeatureScopedOrganizationIds({
      em,
      rbac: { resolveFeatureOrganizationAccess: rbacService.resolveFeatureOrganizationAccess.bind(rbacService) },
      subject,
      tenantId,
      organizationIds: organizationIds ?? null,
      requiredFeatures,
      legacyFeatureSets,
    })
    if (approved === null) {
      return { allowed: true, organizationIds }
    }
    if (approved.length === 0) {
      return { allowed: false, organizationIds: [] }
    }
    return { allowed: true, organizationIds: approved }
  }

  if (Array.isArray(organizationIds)) {
    const approved: string[] = []
    for (const orgId of organizationIds) {
      const allowed = await checkFeatureSetsWithLegacy(
        requiredFeatures,
        legacyFeatureSets,
        (features) => rbacService.userHasAllFeatures(subject, features, { tenantId, organizationId: orgId }),
      )
      if (allowed) approved.push(orgId)
    }
    return approved.length > 0
      ? { allowed: true, organizationIds: approved }
      : { allowed: false, organizationIds: [] }
  }

  const allowedTenantWide = await checkFeatureSetsWithLegacy(
    requiredFeatures,
    legacyFeatureSets,
    (features) => rbacService.userHasAllFeatures(subject, features, { tenantId, organizationId: null }),
  )
  return allowedTenantWide
    ? { allowed: true, organizationIds: undefined }
    : { allowed: false, organizationIds: [] }
}

export type WidgetDataBatchEntry = {
  id: string
  request: WidgetDataRequest
}

export type WidgetDataBatchResult =
  | { id: string; ok: true; data: WidgetDataResponse }
  | { id: string; ok: false; error: string }

export type WidgetDataBatchDeps = {
  getRequiredFeatures: (entityType: string) => string[] | null
  /** @deprecated Scoped alternatives for existing grants. Migrate to getRequiredFeatures. earliest-removal=0.13.0 */
  getLegacyRequiredFeatures?: (entityType: string) => string[][] | undefined
  checkFeatures: (features: string[]) => Promise<boolean>
  resolveEntityAccess?: (entityType: string) => Promise<boolean>
  fetchOne: (request: WidgetDataRequest) => Promise<WidgetDataResponse>
  describeError: (error: unknown) => string
}

/**
 * Resolves per-entity-type feature access for a batch of widget requests while
 * collapsing the common case to a single RBAC resolution. The happy path checks
 * the union of all required features once; only when the union check fails do we
 * fall back to per-entity-type checks so a single privileged entity type does
 * not reject widgets the caller is allowed to see.
 */
export async function resolveEntityFeatureAccess(
  entityTypes: string[],
  getRequiredFeatures: (entityType: string) => string[] | null,
  checkFeatures: (features: string[]) => Promise<boolean>,
  getLegacyRequiredFeatures?: WidgetDataBatchDeps['getLegacyRequiredFeatures'],
): Promise<Map<string, boolean>> {
  const access = new Map<string, boolean>()
  const featuresByEntity = new Map<string, string[]>()
  const unionFeatures = new Set<string>()

  for (const entityType of new Set(entityTypes)) {
    const features = getRequiredFeatures(entityType) ?? []
    featuresByEntity.set(entityType, features)
    if (features.length === 0) {
      access.set(entityType, true)
    } else {
      for (const feature of features) unionFeatures.add(feature)
    }
  }

  const gated = [...featuresByEntity.entries()].filter(([, features]) => features.length > 0)
  if (gated.length === 0) return access

  if (await checkFeatures([...unionFeatures])) {
    for (const [entityType] of gated) access.set(entityType, true)
    return access
  }

  for (const [entityType, features] of gated) {
    access.set(entityType, await checkFeatureSetsWithLegacy(features, getLegacyRequiredFeatures?.(entityType), checkFeatures))
  }
  return access
}

/**
 * Runs a batch of widget-data requests against shared request-scoped
 * dependencies (a single container, RBAC resolution, org-scope, and EM fork).
 * Feature access is resolved once up front; each request is then executed
 * concurrently with per-widget error isolation so one bad request never fails
 * the whole batch.
 */
export async function runWidgetDataBatch(
  entries: WidgetDataBatchEntry[],
  deps: WidgetDataBatchDeps,
): Promise<WidgetDataBatchResult[]> {
  let access: Map<string, boolean>
  if (deps.resolveEntityAccess) {
    access = new Map<string, boolean>()
    const uniqueEntityTypes = [...new Set(entries.map((entry) => entry.request.entityType))]
    const resolved = await Promise.all(
      uniqueEntityTypes.map(async (entityType) => [entityType, await deps.resolveEntityAccess!(entityType)] as const),
    )
    for (const [entityType, allowed] of resolved) {
      access.set(entityType, allowed)
    }
  } else {
    access = await resolveEntityFeatureAccess(
      entries.map((entry) => entry.request.entityType),
      deps.getRequiredFeatures,
      deps.checkFeatures,
      deps.getLegacyRequiredFeatures,
    )
  }

  return Promise.all(
    entries.map(async (entry): Promise<WidgetDataBatchResult> => {
      if (access.get(entry.request.entityType) === false) {
        return { id: entry.id, ok: false, error: 'Forbidden' }
      }
      try {
        const data = await deps.fetchOne(entry.request)
        return { id: entry.id, ok: true, data }
      } catch (error) {
        return { id: entry.id, ok: false, error: deps.describeError(error) }
      }
    }),
  )
}
