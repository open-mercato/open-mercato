import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isAccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { fieldHookAppliesTo, RECORD_ACCESS_META_KEY, type RecordAccessMeta } from '@open-mercato/shared/lib/access/types'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { assertFound, badRequest, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceRecordGoneIsConflict, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { asValue } from 'awilix'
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

type IdentifierScope = { tenantId: string; organizationId: string }
type AccessTarget = Pick<IdentifierTarget, 'companyEntityId' | 'id' | 'lockParent'> & { em: EntityManager }

function lookupScope(ctx: CommandRuntimeContext, message: string) {
  const { auth, organizationScope } = ctx
  if (!auth?.tenantId || !auth.sub || organizationScope?.selectionRejected ||
    (organizationScope && organizationScope.tenantId !== auth.tenantId) ||
    isExplicitlyEmptyOrganizationScope(organizationScope)) throw notFound(message)
  const { organizationIds } = resolveOrganizationScopeFilter(organizationScope, {
    orgId: ctx.selectedOrganizationId ?? auth.orgId,
  })
  const allowed = organizationScope?.allowedIds
  const ids = (organizationScope?.filterIds ?? organizationIds ?? ctx.organizationIds ?? allowed)?.filter((id) =>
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

async function checkIdentifierRecords(
  access: RecordReadGuard, scope: IdentifierScope, target: AccessTarget, mode: keyof typeof features, message: string,
) {
  const { companyEntityId, id, em } = target
  if (!companyEntityId) return
  if (!(await access.canRead(E.customers.customer_entity, companyEntityId, scope))) throw notFound(message)
  if (id && !(await access.canRead(E.customers.customer_company_identifier, id, scope))) throw notFound(message)
  const profileEntity = E.customers.customer_company_profile
  const profileDecision = await access.decision(profileEntity)
  const hook = access.access.fieldHook
  if (profileDecision.kind === 'terms' || (mode === 'manage' && hook && fieldHookAppliesTo(hook, profileEntity))) {
    const profile = await findOneWithDecryption(em, CustomerCompanyProfile,
      { ...scope, entity: companyEntityId }, { fields: ['id'] }, scope)
    if (!profile || !(await access.canRead(profileEntity, profile.id, scope))) throw notFound(message)
    return profile.id
  }
}

export async function requireCompanyIdentifierScopeAccess(
  ctx: CommandRuntimeContext,
  scope: IdentifierScope,
  mode: keyof typeof features = 'manage',
  target?: AccessTarget,
) {
  const { auth, container, request } = ctx
  const { translate } = await resolveTranslations()
  const message = translate('customers.identifiers.errors.notFound')
  const { ids } = lookupScope(ctx, message)
  if (!auth || auth.tenantId !== scope.tenantId || !scope.organizationId ||
    (ids && !ids.includes(scope.organizationId))) throw notFound(message)
  const requiredFeatures = features[mode]
  const rbac = container.resolve<RbacService>('rbacService')
  const actor = resolveAuthActorId(auth)
  const transaction = target && (target.lockParent || mode === 'preview') ? target.em : ctx.transactionalEm
  const permitted = transaction
    ? await rbac.userHasAllFeaturesWithEntityManager(transaction, actor, requiredFeatures, scope)
    : await rbac.userHasAllFeatures(actor, requiredFeatures, scope)
  if (!permitted) throw forbidden(translate('customers.errors.access_denied'))
  const accessContainer = transaction ? container.createScope().register({ em: asValue(transaction) }) : container
  const access = resolveRouteRecordReadGuard(accessContainer, {
    auth, requiredFeatures: getRouteFeatureContext(request)?.requireFeatures ?? requiredFeatures,
    effectiveOrganizationId: scope.organizationId,
  }, { organizationScope: { allowedOrganizationIds: [scope.organizationId] } })
  for (const entityId of [E.customers.customer_entity, E.customers.customer_company_profile, E.customers.customer_company_identifier]) {
    if ((await access.decision(entityId)).kind === 'deny') throw notFound(message)
  }
  const profileId = target && await checkIdentifierRecords(access, scope, target, mode, message)
  const hook = access.access.fieldHook
  if (hook) {
    if (!access.subject) throw notFound(message)
    const fields = [
      [E.customers.customer_entity, target?.companyEntityId, mode === 'preview' ? ['taxId', 'tax_id', 'displayName', 'display_name'] : ['taxId', 'tax_id']],
      [E.customers.customer_company_profile, profileId, ['taxId', 'tax_id']],
      [E.customers.customer_company_identifier, target?.id, mode === 'view'
        ? ['value', 'rawValue', 'raw_value']
        : ['category', 'type', 'country', 'value', 'rawValue', 'raw_value']],
    ] as const
    for (const [entityId, id, names] of fields) {
      if (!fieldHookAppliesTo(hook, entityId)) continue
      try {
        await hook.validateQuery(entityId, access.subject, {
          filter: [...names], sort: [], group: [], aggregate: [], search: [],
        })
      } catch (error) {
        if (isAccessFieldQueryDeniedError(error)) throw notFound(message)
        throw error
      }
      if (mode !== 'manage') continue
      const [row] = await access.projectRows<Record<string, unknown> & { [RECORD_ACCESS_META_KEY]?: RecordAccessMeta }>(
        entityId, [{ ...scope, id, ...Object.fromEntries(names.map((name) => [name, null])) }],
      )
      const meta = row?.[RECORD_ACCESS_META_KEY]
      if (!row || names.some((name) => meta?.fields?.[name] === 'hidden' || meta?.fields?.[name] === 'masked')) {
        throw notFound(message)
      }
      if (meta?.canEdit === false || names.some((name) => meta?.fields?.[name] === 'read_only')) {
        throw forbidden(translate('customers.errors.access_denied'))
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
  const versionedWrite = target.id && (target.mode ?? 'manage') === 'manage' && readOptimisticLockExpected(ctx.request)
  const active = target.includeDeleted || versionedWrite ? {} : { deletedAt: null }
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
    fields: ['id', 'tenantId', 'organizationId', 'updatedAt', 'kind'],
    ...(target.lockParent ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {}),
  }, owner ? { tenantId: owner.tenantId, organizationId: owner.organizationId } : decryption), message)
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const access = await requireCompanyIdentifierScopeAccess(ctx, scope, target.mode, {
    em, companyEntityId: company.id, id: owner?.id, lockParent: target.lockParent,
  })
  if (!owner) return { company, scope, access, identifier: null }
  const identifier = assertFound(await findOneWithDecryption(em, CustomerCompanyIdentifier,
    { ...scope, id: owner.id, companyEntityId: company.id, ...active },
    { refresh: true, ...(target.lockParent ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}) }, scope), message)
  if (identifier.deletedAt && !target.includeDeleted) {
    enforceRecordGoneIsConflict({ resourceKind: COMPANY_IDENTIFIER_RESOURCE_KIND, resourceId: identifier.id, request: ctx.request })
    throw notFound(message)
  }
  return { company, scope, access, identifier }
}

export async function requireIdentifierPreviewAccess(em: EntityManager, ctx: CommandRuntimeContext, companyEntityId?: string) {
  if (companyEntityId) return requireCompanyIdentifierAccess(em, ctx, { companyEntityId, mode: 'preview' })
  const { translate } = await resolveTranslations()
  const message = translate('customers.identifiers.errors.notFound')
  const { ids, decryption } = lookupScope(ctx, message)
  const organizationId = ctx.organizationScope?.selectedId
  if (!organizationId || (ids && !ids.includes(organizationId))) {
    throw badRequest(translate('customers.identifiers.errors.organization'))
  }
  const scope = { tenantId: decryption.tenantId, organizationId }
  const access = await requireCompanyIdentifierScopeAccess(ctx, scope, 'preview', { em })
  return { access, scope }
}
