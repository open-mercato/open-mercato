import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import { badRequest, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { DEAL_LOSS_REASON_DICTIONARY_KEY } from '../lib/dealLossReasons'
import { runCustomerApi } from './api-operation'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

const listInput = z.strictObject({
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
})
type Reason = { id: string; label: string | null; value: string }
type ReasonPage = { items: Reason[]; total: number; hasMore: boolean }
type DictionaryList = { items: Array<{ key: string; id: string; organizationId: string }> }

async function reasonDictionary(ctx: CustomersToolContext) {
  if (!ctx.organizationId) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.lossReasonOrganizationRequired', 'Select the organization for the deal loss reason.'))
  const list = await runCustomerApi<DictionaryList>(ctx, { method: 'GET', path: '/dictionaries' }, listDealLossReasons)
  return list.items.find((row) => row.key === DEAL_LOSS_REASON_DICTIONARY_KEY && row.organizationId === ctx.organizationId)
}

async function reasons(ctx: CustomersToolContext, dictionaryId: string, query: z.infer<typeof listInput>) {
  const page = await runCustomerApi<ReasonPage>(ctx, {
    method: 'GET', path: '/dictionaries/' + z.string().uuid().parse(dictionaryId) + '/entries', query,
  }, listDealLossReasons)
  return {
    items: page.items.map(({ id, label, value }) => ({ id, label: label || value, value })),
    total: page.total,
    hasMore: page.hasMore,
    ...query,
  }
}

export const listDealLossReasons: CustomersAiToolDefinition = {
  name: 'customers.list_deal_loss_reasons',
  displayName: 'List deal loss reasons',
  description: 'List the active organization’s configured loss reasons. Use the exact matching ID as lossReasonId. Ask when the reason is ambiguous.',
  inputSchema: listInput,
  requiredFeatures: ['dictionaries.view'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const query = listInput.parse(raw)
    const dictionary = await reasonDictionary(ctx)
    if (!dictionary) return { items: [], total: 0, hasMore: false, ...query }
    return reasons(ctx, dictionary.id, query)
  },
}

export async function resolveDealLossReason(ctx: CustomersToolContext, organizationId: string, reasonId: string) {
  if (ctx.organizationId !== organizationId || !authorizeFeatures(['dictionaries.view'], {
    grantedFeatures: ctx.userFeatures,
    unrestricted: ctx.isSuperAdmin,
  })) throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.lossReasonAccessRequired', 'Access to the deal loss reasons in this organization is required.'))
  const context = { ...ctx, tool: listDealLossReasons }
  const dictionary = await reasonDictionary(context)
  if (dictionary) {
    let offset = 0
    for (;;) {
      const page = await reasons(context, dictionary.id, { limit: 100, offset })
      const reason = page.items.find((row) => row.id === reasonId)
      if (reason) return reason
      if (!page.hasMore || page.items.length === 0) break
      offset += page.items.length
    }
  }
  throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.lossReasonRequired', 'Choose a configured reason returned by customers.list_deal_loss_reasons.'))
}
