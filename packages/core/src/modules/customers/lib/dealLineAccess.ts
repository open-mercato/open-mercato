import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { isAccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { assertFound, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceRecordGoneIsConflict, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { findScopedCustomerCommandTarget } from '../commands/shared'
import { CustomerDeal, CustomerDealLineItem } from '../data/entities'

export const DEAL_RESOURCE_KIND = 'customers.deal'
export const DEAL_LINE_RESOURCE_KIND = 'customers.deal.line.item'

const features = { view: ['customers.deals.view'], manage: ['customers.deals.manage'] }

type DealLineTarget = {
  dealId?: string
  id?: string
  mode: keyof typeof features
  includeDeleted?: boolean
  lock?: boolean
}

export async function canReadDealAmount({ access: { fieldHook }, subject }: RecordReadGuard): Promise<boolean> {
  if (!fieldHook || !fieldHookAppliesTo(fieldHook, E.customers.customer_deal)) return true
  if (!subject) return false
  try {
    await fieldHook.validateQuery(E.customers.customer_deal, subject, {
      filter: ['valueAmount', 'value_amount'], sort: [], group: [], aggregate: [], search: [],
    })
    return true
  } catch (error) {
    if (isAccessFieldQueryDeniedError(error)) return false
    throw error
  }
}

async function requireRecordAccess(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  deal: CustomerDeal,
  target: DealLineTarget,
  message: string,
  denied: string,
) {
  const { auth, container } = ctx
  if (!auth && ctx.systemActor === true) return
  if (!auth?.sub) throw notFound(message)
  if (target.mode === 'view' && !isOrganizationReadAccessAllowed({
    scope: ctx.organizationScope, auth, organizationId: deal.organizationId,
  })) throw notFound(message)
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const requiredFeatures = features[target.mode]
  const rbac = container.resolve<RbacService>('rbacService')
  const permitted = target.lock
    ? await rbac.userHasAllFeaturesWithEntityManager(em, auth.sub, requiredFeatures, scope)
    : await rbac.userHasAllFeatures(auth.sub, requiredFeatures, scope)
  if (!permitted) throw forbidden(denied)

  const accessContainer = target.lock ? container.createScope().register({ em: asValue(em) }) : container
  const guard = resolveRouteRecordReadGuard(accessContainer, {
    auth, requiredFeatures, effectiveOrganizationId: deal.organizationId,
  })
  if (!(await guard.canRead(E.customers.customer_deal, deal.id))) throw notFound(message)
  if (target.id && !(await guard.canRead(E.customers.customer_deal_line_item, target.id))) throw notFound(message)
  if (!(await canReadDealAmount(guard))) throw notFound(message)
}

export async function requireDealLineAccess(em: EntityManager, ctx: CommandRuntimeContext, target: DealLineTarget) {
  const { translate } = await resolveTranslations()
  const message = translate('customers.deals.lineItems.errors.notFound')
  const systemTenantId = ctx.auth ? null : ctx.organizationScope?.tenantId ?? ctx.tenantId
  if (!ctx.auth && !systemTenantId) throw notFound(message)
  const tenant = systemTenantId ? { tenantId: systemTenantId } : {}
  const versionedWrite = target.mode === 'manage' && Boolean(readOptimisticLockExpected(ctx.request))
  const active = target.includeDeleted || versionedWrite ? {} : { deletedAt: null }
  const owner = target.id
    ? assertFound(await findScopedCustomerCommandTarget(em, CustomerDealLineItem, {
      id: target.id, ...tenant, ...active, ...(target.dealId ? { dealId: target.dealId } : {}),
    }, { fields: ['id', 'tenantId', 'organizationId', 'dealId'] }, ctx), message)
    : null
  const dealId = owner?.dealId ?? target.dealId
  if (!dealId) throw notFound(message)
  const deal = assertFound(await findScopedCustomerCommandTarget(em, CustomerDeal, {
    id: dealId, ...tenant, deletedAt: null,
  }, target.lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {}, ctx), message)
  await requireRecordAccess(em, ctx, deal, target, message, translate('customers.errors.access_denied'))
  if (!owner) return { deal, line: null }
  const line = assertFound(await findScopedCustomerCommandTarget(em, CustomerDealLineItem, {
    id: owner.id, ...tenant, dealId: deal.id, ...active,
  }, { refresh: true, ...(target.lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}) }, ctx), message)
  if (line.deletedAt && !target.includeDeleted) {
    enforceRecordGoneIsConflict({ resourceKind: DEAL_LINE_RESOURCE_KIND, resourceId: line.id, request: ctx.request })
    throw notFound(message)
  }
  return { deal, line }
}
