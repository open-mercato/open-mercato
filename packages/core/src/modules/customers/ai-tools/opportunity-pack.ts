import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { CrudHttpError, badRequest, conflict, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isNegativeMoney, moneyInputSchema, resolveCurrency, resolveMoney, serializeMoney } from '@open-mercato/shared/lib/money'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { E } from '#generated/entities.ids.generated'
import { CustomerEntity, CustomerPipeline, CustomerPipelineStage } from '../data/entities'
import { dealCreateSchema, dealUpdateSchema } from '../data/validators'
import { isTerminalPipelineOutcomeLabel } from '../components/detail/pipelineStageUtils'
import { dealReopenFeatures, dealReopenValues, isDealClosedForReopen } from '../lib/dealReopen'
import { staleDealStageApproval } from '../lib/dealStageApproval'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'
import { resolveEffectivePipelineStage } from '../lib/effectiveDealPipelineStage'
import { requireInteractionUsersInScope } from '../lib/interactionUsers'
import { loadDealForScope, projectDealStageSnapshot, resolveEm, toIso } from './_shared'
import { runCustomerApi } from './api-operation'
import { prepareDealStageApproval } from './deal-stage-approval'
import dealLines from './deal-lines'
import { listDealLossReasons } from './deal-loss-reasons'
import dealReporting from './deal-reporting'
import { customFields, previewFields } from './intake-records'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

const dealPath = '/customers/deals'
const uuid = z.string().uuid()
const dealFields = dealCreateSchema.pick({
  title: true, description: true, source: true, dealType: true, probability: true,
  valueMode: true, primaryPersonEntityId: true,
}).extend({
  title: z.string().trim().min(1).max(200),
  ownerUserId: uuid.nullish().describe('Eligible auth user ID from customers.list_assignable_owners. Null explicitly unassigns.'),
  pipelineId: uuid.optional(),
  pipelineStageId: uuid.optional().describe('Canonical stage ID from customers.list_pipeline_stages. Entering a stage can set its default probability unless you specify probability.'),
  expectedCloseAt: z.string().datetime({ offset: true }).nullish().describe('Forecast close timestamp with offset. Actual close is recorded by the CRM.'),
  value: moneyInputSchema.nullish().describe('Manual amount as an exact decimal string and currencyCode. Null explicitly clears the amount.'),
  valueCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional().describe('Currency-only changes, including setting a currency before adding lines.'),
  customFields,
}).strict()

const createInput = dealFields.extend({
  personIds: z.array(uuid).max(100).optional(),
  companyIds: z.array(uuid).max(100).optional(),
}).refine((input) => Boolean(input.personIds?.length || input.companyIds?.length), { message: 'Link a person or company to the deal.', params: { i18nKey: 'customers.aiTools.errors.linkDealRequired', i18nFallback: 'Link a person or company to the deal.' } })
  .refine((input) => !input.primaryPersonEntityId || input.personIds?.includes(input.primaryPersonEntityId), { message: 'The primary person must be linked.', params: { i18nKey: 'customers.aiTools.errors.primaryPersonMustBeLinked', i18nFallback: 'The primary person must be linked.' } })

const updateInput = dealFields.partial().extend({
  dealId: uuid,
  linkChange: dealUpdateSchema.shape.linkChange.describe('Link or unlink one person or company without replacing the other participants.'),
}).refine(({ dealId: _dealId, ...changes }) => Object.keys(changes).length > 0, { message: 'Specify at least one change.', params: { i18nKey: 'customers.aiTools.errors.changeRequired', i18nFallback: 'Specify at least one change.' } })
  .refine((input) => !(input.linkChange && input.primaryPersonEntityId !== undefined), { message: 'Set the primary person after linking.', params: { i18nKey: 'customers.aiTools.errors.linkBeforePrimary', i18nFallback: 'Set the primary person after linking.' } })

type Scope = { tenantId: string; organizationId: string }
type DealInput = z.infer<typeof createInput> | z.infer<typeof updateInput>
type Detail = {
  deal: Record<string, unknown> & { id: string; tenantId: string; organizationId: string; pipelineId?: string | null }
  customFields?: Record<string, unknown>
  people?: Array<{ id: string; isPrimary: boolean }>
  linkedPersonIds?: string[]
  linkedCompanyIds?: string[]
  stageTransitions?: Array<{ stageId: string; stageLabel: string; stageOrder: number; transitionedAt: string }>
}

async function activeScope(ctx: CustomersToolContext, tool: CustomersAiToolDefinition): Promise<Scope> {
  const scope = await resolveAiToolScope({ ...ctx, tool })
  if (scope.denyAll || !ctx.organizationId || ctx.organizationId !== scope.organizationId) {
    throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.dealOrganizationRequired', 'Select an authorized organization for this deal.'))
  }
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

async function pipelineStage(ctx: CustomersToolContext, scope: Scope, pipelineId?: string | null, stageId?: string | null) {
  const em = resolveEm(ctx)
  if (stageId) {
    const stage = await findOneWithDecryption(em, CustomerPipelineStage, { ...scope, id: stageId }, undefined, scope)
    if (!stage || (pipelineId && stage.pipelineId !== pipelineId)) throw new CrudHttpError(422, await translateCustomerToolMessage('customers.aiTools.errors.pipelineStageRequired', 'Choose a stage in this deal’s pipeline.'))
    return stage
  }
  if (pipelineId && !await findOneWithDecryption(em, CustomerPipeline, { ...scope, id: pipelineId }, undefined, scope)) {
    throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.pipelineRequired', 'Choose a pipeline in the active organization.'))
  }
  return null
}

// The detail route can display a fallback stage. The command compares the stored stage ID.
async function loadStageDeal(ctx: CustomersToolContext, scope: Scope, id: string, access: ReturnType<typeof resolveAiToolRecordReadGuard>) {
  const deal = await loadDealForScope(resolveEm(ctx), {
    ...scope, where: { tenantId: scope.tenantId, organizationId: { $in: [scope.organizationId] } },
    organizationIds: [scope.organizationId], denyAll: false,
  }, id, access)
  if (!deal) throw new CrudHttpError(404, await translateCustomerToolMessage('customers.aiTools.errors.dealUnavailable', 'The deal is unavailable in this organization.'))
  return deal
}

async function checkLinks(ctx: CustomersToolContext, scope: Scope, input: DealInput) {
  const update = 'dealId' in input
  const link = update ? input.linkChange : undefined
  const people = new Set(update ? [] : input.personIds)
  const companies = new Set(update ? [] : input.companyIds)
  if (input.primaryPersonEntityId) people.add(input.primaryPersonEntityId)
  if (link) (link.kind === 'person' ? people : companies).add(link.entityId)
  for (const [kind, ids, feature] of [
    ['person', people, 'customers.people.view'], ['company', companies, 'customers.companies.view'],
  ] as const) {
    if (!ids.size) continue
    const access = resolveAiToolRecordReadGuard(ctx, [feature])
    const allowed = authorizeFeatures([feature], { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })
    const rows = allowed ? await findWithDecryption(resolveEm(ctx), CustomerEntity, {
      ...scope, kind, id: { $in: [...ids] }, deletedAt: null,
    }, { fields: ['id'] }, scope) : []
    const visible = new Set(await access.filterIds(E.customers.customer_entity, rows.map((row) => row.id)))
    if ([...ids].some((id) => !visible.has(id))) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.linkedCustomerUnavailable', 'A linked customer is unavailable in this organization.'))
  }
}

async function prepareDeal(raw: unknown, ctx: CustomersToolContext, tool: CustomersAiToolDefinition, create: boolean) {
  const input = create ? createInput.parse(raw) : updateInput.parse(raw)
  const scope = await activeScope(ctx, tool)
  if (input.value !== undefined && (input.valueMode === 'line_items' || input.valueCurrency !== undefined)) {
    throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.manualValueConflict', 'A manual value includes its currency and cannot be combined with a calculated amount.'))
  }
  const { value, ...fields } = input
  const changes: Record<string, unknown> = { ...fields }
  const id = 'dealId' in input ? input.dealId : null
  delete changes.dealId
  if (value) {
    const money = await resolveMoney(ctx.container, scope, value)
    if (isNegativeMoney(money)) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.negativeValue', 'Deal value cannot be negative.'))
    const { amount, currencyCode } = serializeMoney(money)
    Object.assign(changes, { valueAmount: amount, valueCurrency: currencyCode, valueMode: 'manual' })
  } else if (value === null) {
    Object.assign(changes, { valueAmount: null, valueMode: 'manual' })
  } else if (input.valueCurrency) {
    await resolveCurrency(ctx.container, { ...scope, code: input.valueCurrency })
  }
  await requireInteractionUsersInScope(resolveEm(ctx), scope, { ownerUserId: input.ownerUserId })
  await checkLinks(ctx, scope, input)
  const detail = id ? await runCustomerApi<Detail>(ctx, { method: 'GET', path: dealPath + '/' + id }, tool) : null
  const current = detail?.deal
  const recordVersion = toIso(current?.updatedAt)
  if (id && (!current || current.id !== id || current.tenantId !== scope.tenantId || current.organizationId !== scope.organizationId || !recordVersion)) {
    throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.dealUnavailable', 'The deal is unavailable in this organization.'))
  }
  const stage = await pipelineStage(ctx, scope, input.pipelineId ?? (input.pipelineStageId ? current?.pipelineId : undefined), input.pipelineStageId)
  if (stage && !input.pipelineId && !current?.pipelineId) changes.pipelineId = stage.pipelineId
  let approval: Awaited<ReturnType<typeof prepareDealStageApproval>> | undefined
  if (stage) {
    const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, scope.tenantId)
    if (isTerminalPipelineOutcomeLabel(stage.label, vocabulary)) {
      throw new CrudHttpError(422, await translateCustomerToolMessage('customers.aiTools.errors.closureReviewRequired', 'Use customers.update_deal_stage to review the closure and any loss details.'))
    }
    const access = resolveAiToolRecordReadGuard(ctx, tool.requiredFeatures)
    const deal = id ? await loadStageDeal(ctx, scope, id, access) : null
    if (deal && toIso(deal.updatedAt) !== recordVersion) throw await staleDealStageApproval()
    if (deal && isDealClosedForReopen(deal, vocabulary)) {
      throw new CrudHttpError(422, await translateCustomerToolMessage('customers.aiTools.errors.reopenRequired', 'Use customers.reopen_deal to move a closed deal to an open stage.'))
    }
    approval = await prepareDealStageApproval(ctx, access, { scope, deal, vocabulary, stage, probability: input.probability })
  }
  const before = current ? previewFields(current, changes) : {}
  if (detail && input.customFields) before.customFields = previewFields(detail.customFields ?? {}, input.customFields)
  if (detail && input.primaryPersonEntityId !== undefined) before.primaryPersonEntityId = detail.people?.find((person) => person.isPrimary)?.id ?? null
  if (detail && 'linkChange' in input && input.linkChange) {
    const { action, entityId, kind } = input.linkChange
    const people = detail.linkedPersonIds ?? []
    const companies = detail.linkedCompanyIds ?? []
    const linked = (kind === 'person' ? people : companies).includes(entityId)
    if (action === 'unlink' && linked && people.length + companies.length <= 1) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.linkedCustomerRequired', 'Keep at least one person or company linked to this deal.'))
    before.linkChange = { kind, entityId, linked }
  }
  const change = approval?.change
  const { translate } = await resolveTranslations()
  return {
    id, scope, changes,
    before: { ...before, ...change?.before },
    after: { ...changes, ...change?.after },
    display: {
      fieldLabels: {
        pipelineStageId: translate('customers.deals.list.columns.pipelineStage', 'Pipeline stage'),
        ownerUserId: translate('customers.deals.fields.owner', 'Owner'),
        expectedCloseAt: translate('customers.deals.detail.fields.expectedClose', 'Expected close'),
        ...change?.display.fieldLabels,
      },
      ...(change && id ? { before: change.display.before } : {}),
      after: { ...(stage ? { pipelineStageId: stage.label } : {}), ...change?.display.after },
    },
    recordVersion: approval?.recordVersion ?? recordVersion,
    writeOptions: approval?.writeOptions ?? (id ? { expectedUpdatedAt: expectedRecordVersionFor(ctx, id) ?? recordVersion } : {}),
  }
}

function dealWriter(action: 'create' | 'update'): CustomersAiToolDefinition {
  const create = action === 'create'
  const tool: CustomersAiToolDefinition = {
    name: 'customers.' + action + '_deal',
    displayName: create ? 'Create deal' : 'Update deal',
    description: create
      ? 'Open one deal linked to personIds or companyIds in the active organization. Use an eligible owner, source, canonical pipeline and stage IDs, forecast close, probability as a percent, value with currency, and provided custom fields.'
      : 'Change specified deal fields or one person/company link. A stage move may apply its default probability. A manual value changes the value source. Use update_deal_stage for closure and reopen_deal for recovery.',
    inputSchema: create ? createInput : updateInput,
    requiredFeatures: create ? ['customers.deals.manage'] : ['customers.deals.view', 'customers.deals.manage'],
    tags: ['write', 'customers'],
    isMutation: true,
    approvalInput: 'parsed',
    async loadBeforeRecord(raw, ctx) {
      const { id, scope, before, after, recordVersion, display } = await prepareDeal(raw, ctx, tool, create)
      return {
        recordId: id ?? 'new', entityType: 'customers.deal', recordVersion, before, display,
        after: create ? { ...after, organizationId: scope.organizationId } : after,
      }
    },
    async handler(raw, ctx) {
      const { id, scope, changes, after, writeOptions } = await prepareDeal(raw, ctx, tool, create)
      const result = await runCustomerApi<{ id?: string; ignoredFields?: unknown[] }>(ctx, {
        method: create ? 'POST' : 'PUT', path: dealPath,
        body: { ...scope, ...changes, ...(id ? { id } : {}) },
        ...writeOptions,
      }, tool)
      const recordId = id ?? result.id
      if (!recordId) throw new Error('[internal] Missing created deal ID')
      return {
        commandName: 'customers.deals.' + action, recordId,
        after: result.ignoredFields?.length ? { id: recordId, ignoredFields: result.ignoredFields } : { id: recordId, ...after },
      }
    },
  }
  return tool
}

const reopenInput = z.strictObject({
  dealId: uuid,
  pipelineStageId: uuid.nullable().describe('An open stage in the current pipeline. Use null only if there is no pipeline.'),
})

async function prepareReopen(raw: unknown, ctx: CustomersToolContext) {
  const { dealId, pipelineStageId } = reopenInput.parse(raw)
  if (!authorizeFeatures(dealReopenFeatures, { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })) {
    throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.reopenAccessRequired', 'Reopening this deal requires customers.deals.manage and sales.reopen.'))
  }
  const scope = await activeScope(ctx, reopenDeal)
  const access = resolveAiToolRecordReadGuard(ctx, reopenDeal.requiredFeatures)
  const deal = await loadStageDeal(ctx, scope, dealId, access)
  const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, scope.tenantId)
  if (!isDealClosedForReopen(deal, vocabulary)) throw conflict(await translateCustomerToolMessage('customers.aiTools.errors.dealAlreadyOpen', 'The deal is already open.'))
  const pipelineId = deal.pipelineId ?? (await resolveEffectivePipelineStage(resolveEm(ctx), deal, scope))?.pipelineId
  if (Boolean(pipelineId) !== Boolean(pipelineStageId)) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.openStageRequired', 'Choose an open stage in the current pipeline.'))
  const stage = await pipelineStage(ctx, scope, pipelineId, pipelineStageId)
  if (stage && isTerminalPipelineOutcomeLabel(stage.label, vocabulary)) throw new CrudHttpError(422, await translateCustomerToolMessage('customers.aiTools.errors.openStageRequired', 'Choose an open stage in the current pipeline.'))
  const recordVersion = toIso(deal.updatedAt)
  if (!recordVersion) throw new Error('[internal] Missing deal version')
  const approval = stage ? await prepareDealStageApproval(ctx, access, { scope, deal, vocabulary, stage }) : null
  const change = approval?.change
  const visible = await projectDealStageSnapshot(access, deal)
  const { closedAt } = await access.projectRecord(E.customers.customer_deal, { id: deal.id, closedAt: toIso(deal.closedAt) })
  return {
    preview: {
      recordId: dealId,
      entityType: 'customers.deal',
      recordVersion: approval?.recordVersion ?? recordVersion,
      before: { ...visible, closedAt: closedAt ?? null, ...change?.before },
      after: { ...dealReopenValues, closedAt: null, pipelineStageId, pipelineStage: stage?.label ?? null, ...change?.after },
      ...(change ? { display: change.display } : {}),
    },
    writeOptions: approval?.writeOptions ?? { expectedUpdatedAt: expectedRecordVersionFor(ctx, dealId) ?? recordVersion },
  }
}

const reopenDeal: CustomersAiToolDefinition = {
  name: 'customers.reopen_deal',
  displayName: 'Reopen deal',
  description: 'Reopen a closed deal in its existing pipeline. Clears closure, actual close date, loss reason and notes. Preserves forecast close. A stage move may apply its default probability. Requires sales.reopen. Check get_deal_history afterward.',
  inputSchema: reopenInput,
  requiredFeatures: [...dealReopenFeatures],
  tags: ['write', 'customers'],
  isMutation: true,
  async loadBeforeRecord(raw, ctx) {
    return (await prepareReopen(raw, ctx)).preview
  },
  async handler(raw, ctx) {
    const { dealId, pipelineStageId } = reopenInput.parse(raw)
    const { preview, writeOptions } = await prepareReopen(raw, ctx)
    await runCustomerApi(ctx, {
      method: 'POST', path: dealPath + '/reopen',
      body: { id: dealId, pipelineStageId },
      ...writeOptions,
    }, reopenDeal)
    return { commandName: 'customers.deals.reopen', recordId: dealId, after: preview.after }
  },
}

const historyInput = z.strictObject({ dealId: uuid })
const dealHistory: CustomersAiToolDefinition = {
  name: 'customers.get_deal_history',
  displayName: 'Review deal stage history',
  description: 'Verify current status, closure and loss details against the deal page and its stage timeline. The CRM may reconstruct missing transitions and show one occurrence per stage. This is not a full audit log.',
  inputSchema: historyInput,
  requiredFeatures: ['customers.deals.view', 'customers.pipelines.view'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const { dealId } = historyInput.parse(raw)
    const { deal, stageTransitions } = await runCustomerApi<Detail>(ctx, {
      method: 'GET', path: dealPath + '/' + dealId, query: { include: 'stages' },
    }, dealHistory)
    if (deal?.id !== dealId) throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.dealUnavailable', 'Deal unavailable.'))
    const { status, pipelineId, pipelineStageId, closureOutcome, lossReasonId, lossNotes, closedAt, expectedCloseAt, updatedAt } = deal
    return { dealId, status, pipelineId, pipelineStageId, closureOutcome, lossReasonId, lossNotes, closedAt, expectedCloseAt, updatedAt, stageTransitions }
  },
}

export const opportunityAiTools: CustomersAiToolDefinition[] = [
  dealWriter('create'), dealWriter('update'), reopenDeal, dealHistory, listDealLossReasons, ...dealLines, ...dealReporting,
]

export default opportunityAiTools
