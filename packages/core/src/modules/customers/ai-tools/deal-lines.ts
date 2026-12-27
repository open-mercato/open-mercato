import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { translateCustomerToolMessage } from './translations'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { badRequest, notFound } from '@open-mercato/shared/lib/crud/errors'
import { expectedRecordVersionFor, type AiApiOperationRequest } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { moneyInputSchema } from '@open-mercato/shared/lib/money'
import { dealLineCreateSchema, dealLineUpdateSchema } from '../data/validators'
import type { DealLineResult } from '../commands/dealLineItems'
import { previewFields } from './intake-records'
import { runCustomerApi } from './api-operation'
import { toIso } from './_shared'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

const path = '/customers/deal-line-items'
const listInput = z.strictObject({
  dealId: z.string().uuid(),
  lineId: z.string().uuid().optional(),
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
})

type LinesPage = {
  items: Array<Record<string, unknown> & { id: string; dealId: string; updatedAt: string }>
  total: number
  dealUpdatedAt: string
}

const listLines: CustomersAiToolDefinition = {
  name: 'customers.list_deal_line_items',
  displayName: 'Review deal line items',
  description: 'Read one deal’s visible lines, net totals and discounts in the deal currency, including line and parent versions. Use page and pageSize to review every line.',
  inputSchema: listInput,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const { dealId, lineId, page, pageSize } = listInput.parse(raw)
    return runCustomerApi<LinesPage>(ctx, {
      method: 'GET', path, query: { dealId, ...(lineId ? { id: lineId } : {}), page, pageSize },
    }, listLines)
  },
}

const lineFields = dealLineCreateSchema.omit({
  clientMutationId: true, dealId: true, expectedDealUpdatedAt: true, valueMode: true,
})

const manageInput = z.strictObject({
  action: z.enum(['create', 'update', 'delete']),
  dealId: z.string().uuid(),
  lineId: z.string().uuid().optional().describe('Required for update and delete. Verify it belongs to dealId.'),
  line: lineFields.partial().optional().describe('For create supply name, decimal quantity, unitPrice { amount, currencyCode }. For update supply changed fields only.'),
  valueMode: z.literal('line_items').optional().describe('Only on create, and only if asked to replace the manual deal amount with the total of all lines.'),
}).refine(({ action, lineId, line, valueMode }) => {
  if (action === 'create') return !lineId && lineFields.safeParse(line).success
  if (!lineId || valueMode !== undefined) return false
  if (action === 'delete') return line === undefined
  return Boolean(line && Object.keys(line).length)
}, { message: 'Create requires a complete new line. Update requires a line ID and changes. Delete requires a line ID only.', params: { i18nKey: 'customers.aiTools.errors.lineInput', i18nFallback: 'Create requires a complete new line. Update requires a line ID and changes. Delete requires a line ID only.' } })

type LineInput = z.infer<typeof manageInput>

async function readLine(input: LineInput, ctx: CustomersToolContext) {
  if (!ctx.organizationId) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.lineOrganizationRequired', 'Select an organization before changing a deal line.'))
  const { dealId, lineId } = input
  const page = await runCustomerApi<LinesPage>(ctx, {
    method: 'GET', path, query: { dealId, ...(lineId ? { id: lineId } : {}), page: 1, pageSize: 1 },
  }, manageLine)
  const existing = lineId ? page.items.find((row) => row.id === lineId && row.dealId === dealId) : undefined
  const parentVersion = toIso(page.dealUpdatedAt)
  const lineVersion = toIso(existing?.updatedAt)
  if (!parentVersion || (lineId && !lineVersion)) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.lineUnavailable', 'The deal or line is unavailable. Reload the deal before continuing.'))
  return { existing, version: lineVersion ? lineVersion + '|' + parentVersion : parentVersion }
}

const manageLine: CustomersAiToolDefinition = {
  name: 'customers.manage_deal_line_item',
  displayName: 'Change a deal line item',
  description: 'Propose one line creation, partial edit or deletion. Review lines first. Use exact decimal strings in the deal currency. The CRM recalculates net values. Only switch a manual deal to line_items when explicitly requested.',
  inputSchema: manageInput,
  requiredFeatures: ['customers.deals.view', 'customers.deals.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  approvalInput: 'parsed',
  isDestructive: (raw) => manageInput.parse(raw).action === 'delete',
  async loadBeforeRecord(raw, ctx) {
    const input = manageInput.parse(raw)
    const { existing, version } = await readLine(input, ctx)
    const { action, dealId, lineId, line, valueMode } = input
    const changes = { ...line, ...(valueMode ? { valueMode } : {}) }
    const { translate, locale } = await resolveTranslations()
    const before = action === 'delete' ? { ...existing } : previewFields(existing ?? {}, changes)
    const after = action === 'delete' ? { action, dealId, name: existing?.name } : { action, dealId, ...changes }
    const decimalSeparator = new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.'
    const actionLabels = {
      create: translate('customers.changelog.actions.create', 'Create'),
      update: translate('customers.changelog.actions.edit', 'Edit'),
      delete: translate('customers.changelog.actions.delete', 'Delete'),
    }
    const discountLabels = {
      none: translate('customers.deals.lineItems.discountTypes.none', 'No discount'),
      percent: translate('customers.deals.lineItems.discountTypes.percent', 'Percent'),
      fixed: translate('customers.deals.lineItems.discountTypes.fixed', 'Fixed amount'),
    }
    const displayValues = (values: Record<string, unknown>) => {
      const displayed = { ...values }
      for (const field of ['unitPrice', 'discountAmount', 'lineTotal']) {
        const money = moneyInputSchema.safeParse(values[field])
        if (money.success) displayed[field] = `${money.data.amount.replace('.', decimalSeparator)} ${money.data.currencyCode}`
      }
      for (const field of ['quantity', 'discountPercent']) {
        if (typeof values[field] === 'string') displayed[field] = values[field].replace('.', decimalSeparator)
      }
      if (values.discountType === 'none' || values.discountType === 'percent' || values.discountType === 'fixed') {
        displayed.discountType = discountLabels[values.discountType]
      }
      if (values.valueMode === 'line_items') displayed.valueMode = translate('customers.deals.lineItems.mode.lines', 'Calculated from lines')
      if (values.valueMode === 'manual') displayed.valueMode = translate('customers.deals.lineItems.mode.manual', 'Entered manually')
      if (values.action === 'create' || values.action === 'update' || values.action === 'delete') displayed.action = actionLabels[values.action]
      return displayed
    }
    return {
      recordId: lineId ?? dealId,
      entityType: lineId ? 'customers.deal.line.item' : 'customers.deal',
      recordVersion: version,
      before,
      after,
      display: {
        fieldLabels: {
          action: translate('customers.aiTools.fields.lineAction', 'Line item action'),
          dealId: translate('customers.aiTools.fields.deal', 'Deal'),
          valueMode: translate('customers.aiTools.fields.valueMode', 'Deal value source'),
          name: translate('customers.deals.lineItems.fields.name', 'Name'),
          sku: translate('customers.deals.lineItems.fields.sku', 'SKU'),
          quantity: translate('customers.deals.lineItems.fields.quantity', 'Quantity'),
          unitPrice: translate('customers.deals.lineItems.fields.unitPrice', 'Unit price'),
          discountType: translate('customers.deals.lineItems.fields.discount', 'Discount'),
          discountPercent: translate('customers.deals.lineItems.fields.discountPercent', 'Discount (%)'),
          discountAmount: translate('customers.deals.lineItems.fields.discountAmount', 'Discount amount'),
          lineTotal: translate('customers.deals.lineItems.fields.lineTotal', 'Net total'),
          source: translate('customers.companies.detail.fields.source', 'Source'),
          createdAt: translate('customers.deals.list.columns.createdAt', 'Created'),
          updatedAt: translate('customers.deals.list.columns.updatedAt', 'Updated'),
          id: translate('customers.aiTools.fields.lineId', 'Line ID'),
          position: translate('customers.aiTools.fields.position', 'Position'),
          productId: translate('customers.aiTools.fields.product', 'Product'),
          variantId: translate('customers.aiTools.fields.variant', 'Variant'),
        },
        before: displayValues(before),
        after: displayValues(after),
      },
    }
  },
  async handler(raw, ctx) {
    const input = manageInput.parse(raw)
    const { action, dealId, lineId, line, valueMode } = input
    const version = expectedRecordVersionFor(ctx, lineId ?? dealId) ?? (await readLine(input, ctx)).version
    const [first, second] = version.split('|')
    const expectedDealUpdatedAt = toIso(lineId ? second : first)
    const expectedUpdatedAt = lineId ? toIso(first) : null
    if (!expectedDealUpdatedAt || (lineId && !expectedUpdatedAt)) throw new Error('[internal] Missing deal or line version')
    let request: AiApiOperationRequest
    if (action === 'create') {
      const body = dealLineCreateSchema.parse({
        ...line, dealId, valueMode, expectedDealUpdatedAt,
        clientMutationId: ctx.approvedPendingActionId ?? randomUUID(),
      })
      request = { method: 'POST', path, body }
    } else if (action === 'update') {
      const body = dealLineUpdateSchema.parse({ ...line, id: lineId, expectedDealUpdatedAt })
      request = { method: 'PUT', path, expectedUpdatedAt, body }
    } else {
      request = { method: 'DELETE', path, expectedUpdatedAt, query: { id: lineId, expectedDealUpdatedAt } }
    }
    const result = await runCustomerApi<DealLineResult>(ctx, request, manageLine)
    return { commandName: 'customers.deal_line_items.' + action, recordId: result.id, dealId, after: result }
  },
}

const dealLineTools: CustomersAiToolDefinition[] = [listLines, manageLine]
export default dealLineTools
