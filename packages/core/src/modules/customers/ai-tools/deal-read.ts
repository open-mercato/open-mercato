import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import { DEAL_TYPE_MAX_LENGTH } from '../lib/dealTypeConstants'
import { readProjectedString, toIso } from './_shared'

export const dealFilters = {
  q: z.string().trim().optional().describe('Search deal title or description.'),
  personId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  pipelineId: z.string().uuid().optional(),
  pipelineStageId: z.string().uuid().optional(),
  ownerUserId: z.string().uuid().optional(),
  status: z.string().trim().min(1).max(50).optional().describe('Deal status, e.g. open, in_progress, won, lost or closed.'),
  dealType: z.string().trim().min(1).max(DEAL_TYPE_MAX_LENGTH).optional().describe(
    'Exact, case-sensitive stored deal-type token, usually a configured value. Use the dealType returned by customers.list_deals or customers.get_deal.',
  ),
  valueCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  expectedCloseAtFrom: z.string().datetime({ offset: true }).optional().describe('Inclusive forecast close timestamp.'),
  expectedCloseAtTo: z.string().datetime({ offset: true }).optional().describe('Inclusive forecast close timestamp.'),
  closedAtFrom: z.string().datetime({ offset: true }).optional().describe('Inclusive actual close timestamp.'),
  closedAtTo: z.string().datetime({ offset: true }).optional().describe('Inclusive actual close timestamp.'),
  isOverdue: z.boolean().optional(),
  isStuck: z.boolean().optional().describe('CRM stage-age threshold, independent of last contact.'),
  needsAttention: z.boolean().optional().describe('CRM overdue-or-stuck predicate, overriding individual flags.'),
}

export const dealFilterSchema = z.object(dealFilters)

export async function dealListQuery(input: z.infer<typeof dealFilterSchema>) {
  const { q, ...filters } = dealFilterSchema.parse(input)
  for (const [from, to] of [[filters.expectedCloseAtFrom, filters.expectedCloseAtTo], [filters.closedAtFrom, filters.closedAtTo]]) {
    if (from && to && Date.parse(from) > Date.parse(to)) throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.invalidCloseRange', 'The start of a close-date range must precede its end.'))
  }
  return { ...filters, ...(q ? { search: q } : {}) }
}

export type DealListPage = { items: Array<Record<string, unknown>>; total?: number; totalIsCapped?: boolean }

export function readDealRow(row: Record<string, unknown>) {
  const lastContactedAt = 'last_contacted_at' in row ? row.last_contacted_at : row.lastContactedAt
  return {
    id: readProjectedString(row.id),
    title: readProjectedString(row.title),
    description: readProjectedString(row.description),
    status: readProjectedString(row.status),
    dealType: readProjectedString(row.deal_type ?? row.dealType),
    pipelineId: readProjectedString(row.pipeline_id ?? row.pipelineId),
    pipelineStageId: readProjectedString(row.pipeline_stage_id ?? row.pipelineStageId),
    pipelineStage: readProjectedString(row.pipeline_stage ?? row.pipelineStage),
    valueAmount: row.value_amount ?? row.valueAmount ?? null,
    valueCurrency: readProjectedString(row.value_currency ?? row.valueCurrency),
    valueMode: row.value_mode ?? row.valueMode ?? null,
    probability: row.probability ?? null,
    ownerUserId: readProjectedString(row.owner_user_id ?? row.ownerUserId),
    expectedCloseAt: toIso(row.expected_close_at ?? row.expectedCloseAt),
    closedAt: toIso(row.closed_at ?? row.closedAt),
    closureOutcome: readProjectedString(row.closure_outcome ?? row.closureOutcome),
    lossReasonId: readProjectedString(row.loss_reason_id ?? row.lossReasonId),
    lossNotes: readProjectedString(row.loss_notes ?? row.lossNotes),
    ...(lastContactedAt !== undefined ? { lastContactedAt: toIso(lastContactedAt) } : {}),
    source: readProjectedString(row.source),
    organizationId: readProjectedString(row.organization_id ?? row.organizationId),
    tenantId: readProjectedString(row.tenant_id ?? row.tenantId),
    createdAt: toIso(row.created_at ?? row.createdAt),
    updatedAt: toIso(row.updated_at ?? row.updatedAt),
  }
}
