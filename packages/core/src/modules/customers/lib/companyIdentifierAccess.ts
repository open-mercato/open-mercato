import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isAccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { assertFound, badRequest, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../data/entities'
import { resolveAuthActorId } from './interactionRequestContext'

export const COMPANY_IDENTIFIER_RESOURCE_KIND = 'customers.company.identifier'

const features = {
  view: ['customers.companies.view'],
  manage: ['customers.companies.manage'],
  preview: ['customers.companies.view', 'customers.companies.manage'],
}

type IdentifierTarget = {
  companyEntityId?: string
  id?: string
  mode?: keyof typeof features
  includeDeleted?: boolean
  lockParent?: boolean
}

function lookupScope(ctx: CommandRuntimeContext, message: string) {
  const { auth, organizationScope } = ctx
  if (!auth?.tenantId || !auth.sub || organizationScope?.selectionRejected ||
    (organizationScope && organizationScope.tenantId !== auth.tenantId) ||
    isExplicitlyEmptyOrganizationScope(organizationScope)) throw notFound(message)
  const { organizationIds } = resolveOrganizationScopeFilter(organizationScope, {
    orgId: ctx.selectedOrganizationId ?? auth.orgId,
  })
  const allowed = organizationScope?.allowedIds
  const ids = (organizationIds ?? ctx.organizationIds ?? allowed)?.filter((id) =>
    (!allowed || allowed.includes(id)) &&
    (!organizationScope?.filterIds || organizationScope.filterIds.includes(id)) &&
    (!ctx.organizationIds || ctx.organizationIds.includes(id)))
  if (ids?.length === 0 || (!ids && !organizationScope)) throw notFound(message)
  const tenantId = auth.tenantId
  const organizationId = ids?.length === 1 ? ids[0] : null
  return {
    ids,
    where: { tenantId, ...(ids ? { organizationId: organizationId ?? { $in: ids } } : {}) },
    decryption: { tenantId, organizationId },
  }
}

export async function requireCompanyIdentifierScopeAccess(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  mode: keyof typeof features = 'manage',
) {
  const { auth, container, request } = ctx
  const { translate } = await resolveTranslations()
  const message = translate('customers.identifiers.errors.notFound')
  const { ids } = lookupScope(ctx, message)
  if (!auth || auth.tenantId !== scope.tenantId || !scope.organizationId ||
    (ids && !ids.includes(scope.organizationId))) throw notFound(message)
  const requiredFeatures = features[mode]
  const rbac = container.resolve<RbacService>('rbacService')
  if (!(await rbac.userHasAllFeatures(resolveAuthActorId(auth), requiredFeatures, scope))) {
    throw forbidden(translate('customers.errors.access_denied'))
  }
  const access = resolveRouteRecordReadGuard(container, {
    auth, request, requiredFeatures, effectiveOrganizationId: scope.organizationId,
  })
  for (const entityId of [E.customers.customer_entity, E.customers.customer_company_profile, E.customers.customer_company_identifier]) {
    if ((await access.decision(entityId)).kind === 'deny') throw notFound(message)
  }
  const hook = access.access.fieldHook
  if (hook) {
    if (!access.subject) throw notFound(message)
    const fields = [
      [E.customers.customer_entity, mode === 'preview' ? ['taxId', 'tax_id', 'displayName', 'display_name'] : ['taxId', 'tax_id']],
      [E.customers.customer_company_profile, ['taxId', 'tax_id']],
      [E.customers.customer_company_identifier, mode === 'preview'
        ? ['category', 'type', 'country', 'value', 'rawValue', 'raw_value']
        : ['value', 'rawValue', 'raw_value']],
    ] as const
    for (const [entityId, names] of fields) {
      if (!fieldHookAppliesTo(hook, entityId)) continue
      try {
        await hook.validateQuery(entityId, access.subject, {
          filter: [...names], sort: [], group: [], aggregate: [], search: [],
        })
      } catch (error) {
        if (isAccessFieldQueryDeniedError(error)) throw notFound(message)
        throw error
      }
    }
  }
  return access
}

export async function requireCompanyIdentifierAccess(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  target: IdentifierTarget,
) {
  const { translate } = await resolveTranslations()
  const message = translate('customers.identifiers.errors.notFound')
  const { where, decryption } = lookupScope(ctx, message)
  const active = target.includeDeleted ? {} : { deletedAt: null }
  const owner = target.id ? assertFound(await findOneWithDecryption(em, CustomerCompanyIdentifier, {
    id: target.id, ...where, ...active,
    ...(target.companyEntityId ? { companyEntityId: target.companyEntityId } : {}),
  }, { fields: ['id', 'tenantId', 'organizationId', 'companyEntityId'] }, decryption), message) : null
  const companyEntityId = owner?.companyEntityId ?? target.companyEntityId
  if (!companyEntityId) throw notFound(message)
  const company = assertFound(await findOneWithDecryption(em, CustomerEntity, {
    ...where, id: companyEntityId, kind: 'company', deletedAt: null,
    ...(owner ? { organizationId: owner.organizationId } : {}),
  }, {
    fields: ['id', 'tenantId', 'organizationId', 'updatedAt'],
    ...(target.lockParent ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {}),
  }, owner ? { tenantId: owner.tenantId, organizationId: owner.organizationId } : decryption), message)
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const access = await requireCompanyIdentifierScopeAccess(ctx, scope, target.mode)
  if (!(await access.canRead(E.customers.customer_entity, company.id))) throw notFound(message)
  const profileDecision = await access.decision(E.customers.customer_company_profile)
  if (profileDecision.kind === 'terms') {
    const profile = await findOneWithDecryption(em, CustomerCompanyProfile,
      { ...scope, entity: company.id }, { fields: ['id'] }, scope)
    if (!profile || !(await access.canRead(E.customers.customer_company_profile, profile.id))) throw notFound(message)
  }
  if (!owner) return { company, scope, access, identifier: null }
  if (!(await access.canRead(E.customers.customer_company_identifier, owner.id))) throw notFound(message)
  const identifier = assertFound(await findOneWithDecryption(em, CustomerCompanyIdentifier,
    { ...scope, id: owner.id, companyEntityId: company.id, ...active },
    { refresh: true, ...(target.lockParent ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}) }, scope), message)
  return { company, scope, access, identifier }
}

export async function requireIdentifierPreviewAccess(em: EntityManager, ctx: CommandRuntimeContext, companyEntityId?: string) {
  if (companyEntityId) return requireCompanyIdentifierAccess(em, ctx, { companyEntityId, mode: 'preview' })
  const { translate } = await resolveTranslations()
  const message = translate('customers.identifiers.errors.notFound')
  const { decryption } = lookupScope(ctx, message)
  const organizationId = ctx.organizationScope?.selectedId
  if (!organizationId || organizationId !== decryption.organizationId) {
    throw badRequest(translate('customers.identifiers.errors.organization'))
  }
  const scope = { tenantId: decryption.tenantId, organizationId }
  const access = await requireCompanyIdentifierScopeAccess(ctx, scope, 'preview')
  return { access, scope }
}
