import { translateCustomerToolMessage } from './translations'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { E } from '#generated/entities.ids.generated'
import { CustomerDeal, CustomerEntity } from '../data/entities'
import { canReadCustomerParents, resolveEm, toIso } from './_shared'
import type { CustomersToolContext } from './types'

export async function resolveFollowUpTarget(
  ctx: CustomersToolContext,
  input: { personId?: string; companyId?: string; dealId?: string; requiredDealState?: 'open' | 'won' },
  requiredFeatures: string[],
) {
  if (input.requiredDealState) {
    const readDeal = ['customers.deals.view']
    if (!authorizeFeatures(readDeal, { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })) {
      throw new CrudHttpError(403, { error: await translateCustomerToolMessage('customers.aiTools.errors.dealStateAccessRequired', 'Checking the deal state requires customers.deals.view.') })
    }
    requiredFeatures = [...requiredFeatures, ...readDeal]
  }
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  const { tenantId, organizationId } = scope
  if (scope.denyAll || !organizationId) throw new CrudHttpError(403, { error: await translateCustomerToolMessage('customers.aiTools.errors.organizationRequired', 'No active CRM organization.') })
  const entityId = input.personId ?? input.companyId
  const access = resolveAiToolRecordReadGuard(ctx, requiredFeatures)
  if (!await canReadCustomerParents(access, { entityId, dealId: input.dealId })) {
    throw new CrudHttpError(404, { error: await translateCustomerToolMessage('customers.aiTools.errors.targetUnavailable', 'CRM target unavailable.') })
  }
  const em = resolveEm(ctx)
  const kind = input.personId ? 'person' : 'company'
  const parent = entityId ? await findOneWithDecryption(
    em, CustomerEntity, { tenantId, organizationId, kind, id: entityId, deletedAt: null },
    { refresh: true, fields: ['id', 'updatedAt', 'tenantId', 'organizationId', 'kind'] }, scope,
  ) : null
  const deal = input.dealId ? await findOneWithDecryption(
    em, CustomerDeal, { tenantId, organizationId, id: input.dealId, deletedAt: null },
    { disableIdentityMap: true, fields: ['id', 'tenantId', 'organizationId', 'updatedAt', ...(input.requiredDealState ? ['closureOutcome' as const, 'status' as const, 'closedAt' as const] : [])] },
    scope,
  ) : null
  if ((entityId && (!parent || parent.organizationId !== organizationId || parent.tenantId !== tenantId || parent.kind !== kind))
    || (input.dealId && (!deal || deal.id !== input.dealId || deal.organizationId !== organizationId || deal.tenantId !== tenantId))) {
    throw new CrudHttpError(404, { error: await translateCustomerToolMessage('customers.aiTools.errors.targetUnavailable', 'CRM target unavailable.') })
  }
  if (input.requiredDealState) {
    if (!deal) throw new CrudHttpError(400, { error: await translateCustomerToolMessage('customers.aiTools.errors.dealRequired', 'Select a deal for this work.') })
    const current = await access.projectRecord(E.customers.customer_deal, {
      id: deal.id, closureOutcome: deal.closureOutcome, status: deal.status, closedAt: toIso(deal.closedAt), updatedAt: toIso(deal.updatedAt),
    })
    const expected = expectedRecordVersionFor(ctx, deal.id)
    const eligible = input.requiredDealState === 'won'
      ? deal.closureOutcome === 'won' && current.closureOutcome === 'won'
      : !deal.closedAt && !deal.closureOutcome && current.closureOutcome === null && current.closedAt === null
        && (current.status === 'open' || current.status === 'in_progress') && current.status === deal.status
    if (!eligible || !toIso(current.updatedAt)
      || (expected && expected !== current.updatedAt)) {
      throw new CrudHttpError(409, { error: await translateCustomerToolMessage('customers.aiTools.errors.dealChanged', 'The deal changed or no longer qualifies for this work.') })
    }
  }
  return {
    tenantId, organizationId, entityId, dealId: input.dealId,
    recordId: deal?.id ?? parent?.id ?? organizationId,
    entityType: deal ? 'customers.deal' : parent ? `customers.${kind}` : 'directory.organization',
    recordVersion: toIso(deal?.updatedAt ?? parent?.updatedAt),
  }
}
