import { E } from '#generated/entities.ids.generated'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext, type OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerContactPoint, CustomerEntity, type CustomerEntityKind } from '../../data/entities'
import { CONTACT_POINT_RESOURCE_KIND } from './constants'
import { contactPointNotFound, contactPointVersionConflict, reportContactPointAuthorizationFailure } from './errors'
import { resolveTrustedTenantId } from './lock'

export function parentKindFeatures(parentKind: CustomerEntityKind) {
  return parentKind === 'person'
    ? { view: 'customers.people.view', manage: 'customers.people.manage' }
    : { view: 'customers.companies.view', manage: 'customers.companies.manage' }
}

export async function callerFeatureGate(
  rbac: Pick<RbacService, 'userHasAllFeatures'> | null | undefined,
  auth: AuthContext,
  mode: 'read' | 'write',
  organizationId: string | null,
): Promise<boolean> {
  if (!rbac || !auth?.sub) return false
  const scope = { tenantId: auth.tenantId, organizationId }
  try {
    for (const kind of ['person', 'company'] as const) {
      const { view, manage } = parentKindFeatures(kind)
      if (await rbac.userHasAllFeatures(auth.sub, mode === 'read' ? [view] : [view, manage], scope)) return true
    }
    return false
  } catch (error) {
    reportContactPointAuthorizationFailure(error, { tenantId: auth.tenantId ?? undefined, organizationId: organizationId ?? undefined })
    return false
  }
}

export async function assertContactPointOrganizationScope(
  ctx: CommandRuntimeContext,
  target: { tenantId: string | null | undefined; organizationId: string | null | undefined },
): Promise<string> {
  const tenantId = resolveTrustedTenantId(ctx)
  const scope = ctx.organizationScope
  if (!tenantId || target.tenantId !== tenantId || !target.organizationId
    || (scope && (scope.tenantId !== tenantId || isExplicitlyEmptyOrganizationScope(scope)))
    || (!scope && ctx.auth?.isSuperAdmin !== true && (ctx.selectedOrganizationId ?? ctx.auth?.orgId) !== target.organizationId)) {
    throw await contactPointNotFound()
  }
  try {
    if (scope) ensureOrganizationScope(ctx, target.organizationId)
  } catch {
    throw await contactPointNotFound()
  }
  return tenantId
}

export async function authorizeContactPointParent(
  em: EntityManager,
  parent: Pick<CustomerEntity, 'tenantId' | 'organizationId' | 'kind' | 'deletedAt'> | null,
  ctx: CommandRuntimeContext,
): Promise<void> {
  if (!parent || parent.deletedAt || (parent.kind !== 'person' && parent.kind !== 'company')) throw await contactPointNotFound()
  const tenantId = await assertContactPointOrganizationScope(ctx, parent)

  try {
    if (!ctx.auth && ctx.systemActor === true) return
    if (ctx.auth?.sub) {
      const rbac = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
      const { view, manage } = parentKindFeatures(parent.kind)
      if (await rbac?.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, [view, manage], {
        tenantId, organizationId: parent.organizationId,
      })) return
    }
  } catch (error) {
    reportContactPointAuthorizationFailure(error, { tenantId, organizationId: parent.organizationId })
    throw await contactPointNotFound()
  }
  throw await contactPointNotFound()
}

type RouteAccessMode = 'read' | 'write'
type RouteAccess = {
  auth: AuthContext
  filterIds: string[] | null
  mode: RouteAccessMode
  readGuard?: RecordReadGuard
}

export async function requireContactPointFeatureGate(
  rbac: Pick<RbacService, 'userHasAllFeatures'> | null | undefined,
  auth: AuthContext,
  mode: RouteAccessMode,
  organizationId: string | null,
): Promise<void> {
  if (await callerFeatureGate(rbac, auth, mode, organizationId)) return
  const { translate } = await resolveTranslations()
  if (!auth?.sub) throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized') })
  throw forbidden(translate('customers.errors.access_denied'))
}

export async function resolveContactPointRequestScope(container: AwilixContainer, auth: AuthContext, req: Request, mode: RouteAccessMode) {
  const { organizationId, scope } = await resolveFeatureCheckContext({ container, auth, request: req })
  await requireContactPointFeatureGate(container.resolve<RbacService>('rbacService', { allowUnregistered: true }), auth, mode, organizationId)
  if (!auth?.tenantId || scope.tenantId !== auth.tenantId || isExplicitlyEmptyOrganizationScope(scope)) {
    throw await contactPointNotFound()
  }
  return { scope, filterIds: scope.filterIds }
}

function lookupScope(tenantId: string, filterIds: string[] | null) {
  return filterIds === null ? { tenantId } : { tenantId, organizationId: { $in: filterIds } }
}

function isInLookupScope(row: { tenantId: string; organizationId: string }, access: RouteAccess): boolean {
  return row.tenantId === access.auth?.tenantId && !!row.organizationId
    && (access.filterIds === null || access.filterIds.includes(row.organizationId))
}

export async function resolveContactPointParent(
  em: EntityManager, container: AwilixContainer, access: RouteAccess & { entityId: string },
): Promise<CustomerEntity> {
  const { auth, entityId, filterIds, mode } = access
  if (!auth?.tenantId || filterIds?.length === 0) throw await contactPointNotFound()
  const identity = await findOneWithDecryption(
    em, CustomerEntity,
    { ...lookupScope(auth.tenantId, filterIds), id: entityId, deletedAt: null, kind: { $in: ['person', 'company'] } },
    { fields: ['id', 'tenantId', 'organizationId', 'kind', 'deletedAt'] },
    { tenantId: auth.tenantId, organizationId: filterIds?.length === 1 ? filterIds[0] : null },
  )
  if (!identity || identity.id !== entityId || !isInLookupScope(identity, access) || identity.deletedAt
    || (identity.kind !== 'person' && identity.kind !== 'company')) throw await contactPointNotFound()

  const { view, manage } = parentKindFeatures(identity.kind)
  let allowed = false
  try {
    const rbac = container.resolve<RbacService>('rbacService', { allowUnregistered: true })
    allowed = !!await rbac?.userHasAllFeatures(auth.sub, mode === 'read' ? [view] : [view, manage], {
      tenantId: auth.tenantId, organizationId: identity.organizationId,
    })
  } catch (error) {
    reportContactPointAuthorizationFailure(error, { tenantId: auth.tenantId, organizationId: identity.organizationId, entityId })
    throw await contactPointNotFound()
  }
  if (!allowed) throw await contactPointNotFound()

  if (mode === 'read') {
    const guard = access.readGuard ?? resolveRouteRecordReadGuard(container, { auth, requiredFeatures: [view], effectiveOrganizationId: identity.organizationId })
    if (!await guard.canRead(E.customers.customer_entity, identity.id, identity)) throw await contactPointNotFound()
  }

  const parentScope = { tenantId: identity.tenantId, organizationId: identity.organizationId }
  const parent = await findOneWithDecryption(
    em, CustomerEntity,
    { ...parentScope, id: identity.id, kind: identity.kind, deletedAt: null },
    { fields: ['id', 'tenantId', 'organizationId', 'kind', 'deletedAt', 'updatedAt', 'primaryEmail', 'primaryPhone'], refresh: true },
    parentScope,
  )
  if (!parent || parent.id !== identity.id || parent.organizationId !== identity.organizationId) throw await contactPointNotFound()
  return parent
}

export async function resolveContactPointTarget(
  em: EntityManager, container: AwilixContainer, access: RouteAccess & { id: string },
) {
  const { auth, id, filterIds } = access
  if (!auth?.tenantId || filterIds?.length === 0) throw await contactPointNotFound()
  const target = await findOneWithDecryption(
    em, CustomerContactPoint, { ...lookupScope(auth.tenantId, filterIds), id },
    { fields: ['id', 'tenantId', 'organizationId', 'entity', 'kind', 'updatedAt', 'deletedAt'] },
    { tenantId: auth.tenantId, organizationId: filterIds?.length === 1 ? filterIds[0] : null },
  )
  if (!target || target.id !== id || !target.entity?.id || !isInLookupScope(target, access)) throw await contactPointNotFound()
  const parent = await resolveContactPointParent(em, container, { ...access, entityId: target.entity.id })
  if (target.organizationId !== parent.organizationId) throw await contactPointNotFound()
  return { parent, target }
}

export async function assertTargetLive(
  target: Pick<CustomerContactPoint, 'id' | 'deletedAt' | 'updatedAt'>,
  req: Request,
): Promise<void> {
  if (!target.deletedAt) return
  try {
    enforceRecordGoneIsConflict({ resourceKind: CONTACT_POINT_RESOURCE_KIND, resourceId: target.id, request: req })
  } catch (error) {
    if (!(error instanceof CrudHttpError) || typeof error.body.expectedUpdatedAt !== 'string') throw error
    throw contactPointVersionConflict(target.updatedAt, error.body.expectedUpdatedAt)
  }
  throw await contactPointNotFound()
}

export function buildContactPointCommandContext(
  req: Request, auth: AuthContext, container: AwilixContainer, scope: OrganizationScope,
): CommandRuntimeContext {
  return {
    container, auth, request: req, organizationScope: scope,
    selectedOrganizationId: scope.selectedId ?? auth?.orgId ?? null,
    organizationIds: scope.filterIds,
  }
}
