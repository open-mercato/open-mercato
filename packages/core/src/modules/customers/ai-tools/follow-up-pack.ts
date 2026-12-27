import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import { canonicalCalendarTimezone } from '@open-mercato/core/helpers/calendar/timezone'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { resolveAiToolUserId } from '@open-mercato/shared/lib/ai/session-user'
import { CrudHttpError, badRequest } from '@open-mercato/shared/lib/crud/errors'
import { instantToWallTime } from '@open-mercato/shared/lib/time/wall-time'
import { E } from '#generated/entities.ids.generated'
import type { CalendarEventTypeBehavior } from '../calendar-event-types'
import { resolveCustomerInteractionFeatureFlags } from '../lib/interactionFeatureFlags'
import { INTERACTION_STATUS_CANCELED, INTERACTION_STATUS_COMPLETED, INTERACTION_STATUS_PLANNED } from '../lib/interactionStatus'
import { requireInteractionUsersInScope } from '../lib/interactionUsers'
import { resolveEm } from './_shared'
import { runCustomerApi } from './api-operation'
import {
  getInteractionTool, instantSchema, interactionQueryAccess, interactionReadFeatures, interactionWriteFeatures, loadOpenInteraction, overdueTool, timezoneSchema,
} from './follow-up-read'
import { resolveFollowUpTarget } from './follow-up-target'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

const scheduleFields = {
  scheduledAt: instantSchema.describe('ISO 8601 instant with Z or the local UTC offset, for example 2027-01-08T10:00:00+01:00.'),
  timezone: timezoneSchema.describe('IANA time zone for this appointment, for example Europe/Warsaw.'),
  durationMinutes: z.number().int().min(1).max(1440).optional(),
}

async function schedule(input: { scheduledAt: string; timezone: string; durationMinutes?: number }) {
  const instant = new Date(input.scheduledAt)
  const timezone = canonicalCalendarTimezone(input.timezone)
  if (!timezone) throw badRequest(await translateCustomerToolMessage('customers.calendar.editor.validation.timezoneInvalid', 'Invalid time zone'))
  const { date, time } = instantToWallTime(instant, timezone)
  if (!input.scheduledAt.endsWith('Z') && input.scheduledAt.slice(0, 16) !== `${date}T${time}`) {
    throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.timezoneOffsetMismatch', 'UTC offset does not match the appointment time zone'))
  }
  return {
    scheduledAt: instant.toISOString(), timezone,
    ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : {}),
  }
}

type ActivityCatalog = {
  items: Array<{ key: string; label: string; selectable: boolean; behavior: CalendarEventTypeBehavior }>
}

const settingsTool: CustomersAiToolDefinition = {
  name: 'customers.get_interaction_settings',
  displayName: 'Read interaction settings',
  description: 'Read the active organization’s selectable interaction types, supported fields and CRM compatibility settings before scheduling.',
  inputSchema: z.object({}).strict(),
  requiredFeatures: interactionReadFeatures,
  tags: ['read', 'customers'],
  handler: async (raw, ctx) => {
    settingsTool.inputSchema.parse(raw)
    const [catalog, settings] = await Promise.all([
      runCustomerApi<ActivityCatalog>(ctx, { method: 'GET', path: '/customers/activity-types' }, settingsTool),
      resolveCustomerInteractionFeatureFlags(ctx.container, ctx.tenantId),
    ])
    return {
      settings,
      types: catalog.items.filter((item) => item.selectable && item.key !== 'email').map(({ key, label, behavior }) => ({
        key, label, baseKind: behavior.baseKind, fields: behavior.fields,
      })),
    }
  },
}

const conflictsInput = z.object({
  ...scheduleFields,
  durationMinutes: scheduleFields.durationMinutes.unwrap().default(30),
  ownerUserId: z.string().uuid().optional(),
  excludeId: z.string().uuid().optional(),
}).strict()

type Conflict = { id: string; title: string | null; startsAt: string; endsAt: string; type: string }

const conflictsTool: CustomersAiToolDefinition = {
  name: 'customers.check_interaction_conflicts',
  displayName: 'Check calendar conflicts',
  description: 'Check visible conflicts for a proposed interaction, using its local date, time and offset. Omit ownerUserId for yourself. Exclude the current interaction when rescheduling.',
  inputSchema: conflictsInput,
  requiredFeatures: interactionReadFeatures,
  tags: ['read', 'customers'],
  handler: async (raw, ctx) => {
    const input = conflictsInput.parse(raw)
    if (!input.ownerUserId && !resolveAiToolUserId(ctx)) {
      throw new CrudHttpError(400, { error: await translateCustomerToolMessage('customers.aiTools.errors.ownerRequired', 'Provide ownerUserId when there is no verified staff session.') })
    }
    const access = await interactionQueryAccess(ctx, ['owner_user_id', 'author_user_id', 'duration_minutes'])
    const { scheduledAt, timezone } = await schedule(input)
    const instant = new Date(scheduledAt)
    if (instant.getUTCSeconds() || instant.getUTCMilliseconds()) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.wholeMinuteRequired', 'Conflict checks require a whole minute'))
    const { date, time: startTime } = instantToWallTime(instant, timezone)
    const timezoneOffsetMinutes = (Date.parse(`${date}T${startTime}:00Z`) - instant.getTime()) / 60_000
    const { result } = await runCustomerApi<{ result: { conflicts: Conflict[] } }>(ctx, {
      method: 'GET',
      path: '/customers/interactions/conflicts',
      query: {
        date, startTime, duration: input.durationMinutes, timezoneOffsetMinutes,
        userId: input.ownerUserId, excludeId: input.excludeId,
      },
    }, conflictsTool)
    const conflicts = await access.readRows(E.customers.customer_interaction, result.conflicts.map((item) => ({
      id: item.id, title: item.title, interactionType: item.type, scheduledAt: item.startsAt, endsAt: item.endsAt,
    })), (row) => row.id)
    return { scheduledAt, timezone, hasConflicts: conflicts.length > 0, conflicts }
  },
}

const scheduleInput = z.object({
  ...scheduleFields,
  personId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  dealId: z.string().uuid().optional(),
  requiredDealState: z.enum(['open', 'won']).optional().describe('Keep qualification work on open deals and handoffs on verified wins through approval. Requires dealId and customers.deals.view.'),
  interactionType: z.string().trim().min(1).max(100).refine((value) => value.toLowerCase() !== 'email')
    .describe('Use a selectable type from customers.get_interaction_settings, such as task, call or meeting.'),
  ownerUserId: z.string().uuid(),
  title: z.string().trim().min(1).max(500),
  body: z.string().trim().min(1).max(10000).optional(),
  priority: z.number().int().min(0).max(100).optional(),
}).strict().refine((input) => !(input.personId && input.companyId))
  .refine((input) => !input.requiredDealState || !!input.dealId, { message: 'A deal state check requires dealId.', params: { i18nKey: 'customers.aiTools.errors.dealStateTargetRequired', i18nFallback: 'A deal state check requires dealId.' } })

async function prepareSchedule(raw: unknown, ctx: CustomersToolContext) {
  const input = scheduleInput.parse(raw)
  const target = await resolveFollowUpTarget(ctx, input, interactionWriteFeatures)
  await requireInteractionUsersInScope(resolveEm(ctx), target, input)
  const { entityId, dealId, tenantId, organizationId } = target
  const { interactionType, ownerUserId, title, body, priority } = input
  const after = {
    interactionType, title, ownerUserId, status: INTERACTION_STATUS_PLANNED, ...await schedule(input),
    ...(body ? { body } : {}), ...(entityId ? { entityId } : {}), ...(dealId ? { dealId } : {}),
    ...(priority !== undefined ? { priority } : {}),
  }
  return {
    target,
    after: input.requiredDealState ? { ...after, requiredDealState: input.requiredDealState } : after,
    body: { ...after, tenantId, organizationId, enforceSelectableType: true },
  }
}

const scheduleTool: CustomersAiToolDefinition = {
  name: 'customers.schedule_interaction',
  displayName: 'Schedule CRM work',
  description: 'Create a dated, assigned interaction. Link a person or company and optionally a deal, or provide a deal alone. Check conflicts first. Use a configured type and an explicit time zone.',
  inputSchema: scheduleInput,
  requiredFeatures: interactionWriteFeatures,
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: false,
  loadBeforeRecord: async (raw, ctx) => {
    const { target: { recordId, recordVersion, entityType }, after } = await prepareSchedule(raw, ctx)
    return { recordId, recordVersion, entityType, before: {}, after }
  },
  handler: async (raw, ctx) => {
    const { after, body } = await prepareSchedule(raw, ctx)
    const { id } = await runCustomerApi<{ id: string }>(ctx, { method: 'POST', path: '/customers/interactions', body }, scheduleTool)
    return { recordId: id, commandName: 'customers.interactions.create', interactionId: id, after }
  },
}

const interactionTarget = {
  interactionId: z.string().uuid(),
  updatedAt: instantSchema.optional().describe('Version from the last read. A changed record requires a new review.'),
}

type InteractionChange = { body: Record<string, unknown>; status?: string }

function changeTool<T extends { interactionId: string; updatedAt?: string }>(
  operation: 'assign' | 'reschedule' | 'complete' | 'cancel',
  description: string,
  schema: z.ZodType<T>,
  changes: (input: T) => InteractionChange | Promise<InteractionChange>,
): CustomersAiToolDefinition {
  async function prepare(raw: unknown, ctx: CustomersToolContext) {
    const input = schema.parse(raw)
    const before = await loadOpenInteraction(ctx, input.interactionId)
    const expected = expectedRecordVersionFor(ctx, before.id)
    if ((input.updatedAt && new Date(input.updatedAt).toISOString() !== before.updatedAt)
      || (expected && expected !== before.updatedAt)) throw new CrudHttpError(409, { error: 'stale_version' })
    const { body, status } = await changes(input)
    if (typeof body.ownerUserId === 'string') {
      await requireInteractionUsersInScope(resolveEm(ctx), ctx, { ownerUserId: body.ownerUserId })
    }
    const after = { ...before, ...body, ...(status ? { status } : {}) }
    return { before, after, body: { id: before.id, ...body }, expectedUpdatedAt: expected ?? before.updatedAt }
  }
  const action = operation === 'complete' || operation === 'cancel'
  const tool: CustomersAiToolDefinition = {
    name: `customers.${operation}_interaction`,
    displayName: `${operation[0].toUpperCase()}${operation.slice(1)} interaction`,
    description,
    inputSchema: schema,
    requiredFeatures: interactionWriteFeatures,
    tags: ['write', 'customers'],
    isMutation: true,
    isDestructive: action,
    loadBeforeRecord: async (raw, ctx) => {
      const { before, after } = await prepare(raw, ctx)
      return { recordId: before.id, entityType: 'customers.customer_interaction', recordVersion: before.updatedAt, before, after }
    },
    handler: async (raw, ctx) => {
      const { body, expectedUpdatedAt } = await prepare(raw, ctx)
      await runCustomerApi(ctx, {
        method: action ? 'POST' : 'PUT',
        path: action ? `/customers/interactions/${operation}` : '/customers/interactions',
        body, expectedUpdatedAt,
      }, tool)
      return {
        recordId: body.id, commandName: `customers.interactions.${action ? operation : 'update'}`,
        interactionId: body.id, operation, ok: true,
      }
    },
  }
  return tool
}

export const followUpAiTools: CustomersAiToolDefinition[] = [
  settingsTool, getInteractionTool, overdueTool, conflictsTool, scheduleTool,
  changeTool('assign', 'Change only the staff owner of an open interaction.',
    z.object({ ...interactionTarget, ownerUserId: z.string().uuid() }).strict(),
    ({ ownerUserId }) => ({ body: { ownerUserId } })),
  changeTool('reschedule', 'Move an open interaction to a new date and time. Check conflicts first. Existing duration is preserved unless supplied.',
    z.object({ ...interactionTarget, ...scheduleFields }).strict(),
    async (input) => ({ body: await schedule(input) })),
  changeTool('complete', 'Mark an open interaction done. Omit occurredAt to record the confirmation time.',
    z.object({ ...interactionTarget, occurredAt: instantSchema.optional() }).strict(),
    ({ occurredAt }) => ({ body: occurredAt ? { occurredAt } : {}, status: INTERACTION_STATUS_COMPLETED })),
  changeTool('cancel', 'Cancel an open interaction while retaining its history.',
    z.object(interactionTarget).strict(),
    () => ({ body: {}, status: INTERACTION_STATUS_CANCELED })),
]

export default followUpAiTools
