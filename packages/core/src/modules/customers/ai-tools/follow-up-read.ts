import { translateCustomerToolMessage } from './translations'
import type { FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import { resolveAiToolUserId } from '@open-mercato/shared/lib/ai/session-user'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { instantToWallTime, isValidTimezone } from '@open-mercato/shared/lib/time/wall-time'
import { E } from '#generated/entities.ids.generated'
import { CustomerInteraction } from '../data/entities'
import { TERMINAL_INTERACTION_STATUS_LIST, isTerminalInteractionStatus } from '../lib/interactionStatus'
import { canReadCustomerParents, filterRowsByCustomerParents, resolveEm, toIso } from './_shared'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

export const interactionReadFeatures = ['customers.interactions.view']
export const interactionWriteFeatures = [...interactionReadFeatures, 'customers.interactions.manage']
export const timezoneSchema = z.string().trim().min(1).max(120).refine(isValidTimezone, {
  message: 'Invalid time zone',
  params: { i18nKey: 'customers.calendar.editor.validation.timezoneInvalid' },
})
export const instantSchema = z.string().datetime({ offset: true })

export async function interactionQueryAccess(ctx: CustomersToolContext, filters: string[]) {
  const access = resolveAiToolRecordReadGuard(ctx, interactionReadFeatures)
  const entity = E.customers.customer_interaction
  const hook = access.access.fieldHook
  if (hook && fieldHookAppliesTo(hook, entity)) {
    if (!access.subject) throw new CrudHttpError(403, { error: await translateCustomerToolMessage('customers.aiTools.errors.interactionAccessRequired', 'Missing interaction access scope.') })
    await hook.validateQuery(entity, access.subject, {
      filter: ['status', 'scheduled_at', 'interaction_type', ...filters],
      sort: ['scheduled_at'], group: [], aggregate: [], search: [],
    })
  }
  return access
}

function parents(row: CustomerInteraction) {
  return {
    entityId: typeof row.entity === 'string' ? row.entity : row.entity?.id ?? null,
    dealId: row.dealId ?? null,
  }
}

function snapshot(row: CustomerInteraction) {
  return {
    id: row.id,
    ...parents(row),
    title: row.title ?? null,
    interactionType: row.interactionType,
    status: row.status,
    scheduledAt: toIso(row.scheduledAt),
    occurredAt: toIso(row.occurredAt),
    ownerUserId: row.ownerUserId ?? null,
    durationMinutes: row.durationMinutes ?? null,
    timezone: row.timezone ?? null,
    priority: row.priority ?? null,
    updatedAt: toIso(row.updatedAt),
  }
}

async function loadInteraction(ctx: CustomersToolContext, id: string, requiredFeatures: string[]) {
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  if (scope.denyAll || !scope.organizationId) throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.organizationRequired', 'No active CRM organization'))
  const access = resolveAiToolRecordReadGuard(ctx, requiredFeatures)
  const row = await findOneWithDecryption(resolveEm(ctx), CustomerInteraction, {
    tenantId: scope.tenantId, organizationId: scope.organizationId, id, deletedAt: null, interactionType: { $ne: 'email' },
  }, { refresh: true }, scope)
  if (!row || row.id !== id || row.deletedAt || row.interactionType === 'email' || !isInAiToolScope(row, scope)
    || row.organizationId !== scope.organizationId || !await access.canRead(E.customers.customer_interaction, id)
    || !await canReadCustomerParents(access, parents(row))) {
    throw new CrudHttpError(404, { error: await translateCustomerToolMessage('customers.aiTools.errors.interactionUnavailable', 'Interaction unavailable.') })
  }
  const record = await access.projectRecord(E.customers.customer_interaction, snapshot(row))
  return { record, status: row.status }
}

const interactionInput = z.strictObject({ interactionId: z.string().uuid() })

export const getInteractionTool: CustomersAiToolDefinition = {
  name: 'customers.get_interaction',
  displayName: 'Check CRM work',
  description: 'Check a scheduled, completed or cancelled non-email interaction by ID. Verify its current status, links, owner and due date before continuing a workflow.',
  inputSchema: interactionInput,
  requiredFeatures: interactionReadFeatures,
  tags: ['read', 'customers'],
  isMutation: false,
  handler: async (raw, ctx) => {
    const { interactionId } = interactionInput.parse(raw)
    const { record } = await loadInteraction(ctx, interactionId, interactionReadFeatures)
    return record
  },
}

export async function loadOpenInteraction(ctx: CustomersToolContext, id: string) {
  const { record, status } = await loadInteraction(ctx, id, interactionWriteFeatures)
  if (!toIso(record.updatedAt) || record.status !== status || !record.status || isTerminalInteractionStatus(status)) {
    throw new CrudHttpError(409, { error: await translateCustomerToolMessage('customers.aiTools.errors.interactionClosed', 'Interaction is no longer open or its version is unavailable.') })
  }
  return record
}

const overdueInput = z.object({
  asOf: instantSchema.optional().describe('Exclusive cutoff instant with UTC offset. Defaults to now. Reuse this value when paging.'),
  timezone: timezoneSchema.default('UTC').describe('IANA time zone for displaying due dates.'),
  ownerUserId: z.union([z.literal('me'), z.string().uuid()]).optional(),
  entityId: z.string().uuid().optional(),
  dealId: z.string().uuid().optional(),
  interactionType: z.string().trim().min(1).max(100).refine((value) => value !== 'email').optional(),
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).default(0),
}).strict()

export const overdueTool: CustomersAiToolDefinition = {
  name: 'customers.list_overdue_interactions',
  displayName: 'Find overdue CRM work',
  description: 'List open, dated, non-email interactions due before the cutoff, oldest first. Includes tasks, calls, meetings and configured types. Use ownerUserId="me" for your own work.',
  inputSchema: overdueInput,
  requiredFeatures: interactionReadFeatures,
  tags: ['read', 'customers'],
  handler: async (raw, ctx) => {
    const input = overdueInput.parse(raw)
    const { limit, offset, timezone, entityId, dealId, interactionType } = input
    const asOf = input.asOf ? new Date(input.asOf) : new Date()
    const page = { limit, offset, timezone, asOf: asOf.toISOString() }
    const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures: interactionReadFeatures } })
    const ownerUserId = input.ownerUserId === 'me' ? resolveAiToolUserId(ctx) : input.ownerUserId
    const access = await interactionQueryAccess(ctx, [
      ...(ownerUserId ? ['owner_user_id'] : []), ...(entityId ? ['entity_id'] : []), ...(dealId ? ['deal_id'] : []),
    ])
    if (scope.denyAll || (input.ownerUserId === 'me' && !z.string().uuid().safeParse(ownerUserId).success)
      || !await canReadCustomerParents(access, input)) return { ...page, items: [], total: 0, hasMore: false }
    const where: FilterQuery<CustomerInteraction> = {
      ...scope.where,
      deletedAt: null,
      scheduledAt: { $lt: asOf },
      status: { $nin: [...TERMINAL_INTERACTION_STATUS_LIST] },
      interactionType: interactionType ?? { $ne: 'email' },
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(entityId ? { entity: entityId } : {}),
      ...(dealId ? { dealId } : {}),
    }
    const em = resolveEm(ctx)
    const load = (start: number, size: number) => findWithDecryption(
      em, CustomerInteraction, where, {
        fields: ['id', 'tenantId', 'organizationId', 'entity', 'dealId', 'title', 'interactionType', 'status', 'scheduledAt',
          'occurredAt', 'ownerUserId', 'durationMinutes', 'timezone', 'priority', 'updatedAt'],
        orderBy: { scheduledAt: 'ASC', id: 'ASC' }, offset: start, limit: size, disableIdentityMap: true,
      }, scope,
    )
    let total = 0
    const rows: ReturnType<typeof snapshot>[] = []
    if (!access.isActive) {
      const [batch, count] = await Promise.all([load(offset, limit), em.count(CustomerInteraction, where)])
      rows.push(...batch.filter((row) => isInAiToolScope(row, scope)).map(snapshot))
      total = count
    } else {
      for (let start = 0; ; start += 100) {
        const batch = await load(start, 100)
        const readable = await access.filterRows(
          E.customers.customer_interaction, batch.filter((row) => isInAiToolScope(row, scope)), (row) => row.id,
        )
        const visible = await filterRowsByCustomerParents(access, readable, parents)
        const projected = await access.projectRows(E.customers.customer_interaction, visible.map(snapshot))
        for (const row of projected) {
          if (!toIso(row.scheduledAt) || !row.status || (ownerUserId && row.ownerUserId !== ownerUserId)) continue
          if (total >= offset && rows.length < limit) rows.push(row)
          total += 1
        }
        if (batch.length < 100) break
      }
    }
    const items = rows.map((row) => ({
      ...row,
      localDue: row.scheduledAt ? instantToWallTime(new Date(row.scheduledAt), timezone) : null,
    }))
    return { ...page, items, total, hasMore: offset + items.length < total }
  },
}
