/**
 * Booking tools: `staff.check_availability` and `staff.book_appointment`.
 *
 * Both are API-backed. Availability is read through `GET /api/staff/availability/free-slots`
 * and the appointment is written through `POST /api/customers/interactions`, so the
 * customers command (`customers.interactions.create`) owns audit, undo, events, indexing and
 * mutation guards. Staff never imports the customers module: the routes are addressed by path
 * and the replay lookup goes through the customers-owned `customerInteractionReader` DI service
 * resolved softly. Without the customers module the booking tool fails closed.
 *
 * Mutation gating:
 * - agent channel: the runtime wraps the tool in `prepareMutation` (approval card) because it
 *   declares `isMutation: true`;
 * - MCP / tools-api: `OM_MCP_MUTATION_MODE=approval` queues a pending action (`approvalMode: 'queue'`),
 *   `deny` refuses it, `direct` runs it;
 * - external-runtime (voice agents): runs only when `external.allowMutation` is set (it is) AND the
 *   server runs with an explicit `OM_MCP_MUTATION_MODE=direct`; otherwise the call is refused.
 *   Because an approved execution can run later than the request, the handler always re-validates
 *   that the slot is still free.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  createAiApiOperationRunner,
  type AiApiOperationResponse,
  type AiToolExecutionContext,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import type { AiToolDefinition, McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { zonedWallTimeToInstant } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { ResourcesResource } from '@open-mercato/core/modules/resources/data/entities'
import { resolveBookingInteractionId } from '../lib/bookingIdempotency'
import { CALENDAR_BUSY_READER_DI_KEY, type StaffFreeSlotBusyKind } from '../lib/freeSlots'
import { assertTenantScope } from './types'

const AVAILABILITY_FEATURE = 'staff.availability.view'
const INTERACTIONS_MANAGE_FEATURE = 'customers.interactions.manage'
const FREE_SLOTS_PATH = '/staff/availability/free-slots'
const INTERACTIONS_PATH = '/customers/interactions'
const INTERACTION_CANCEL_PATH = '/customers/interactions/cancel'
const TERMINAL_STATUSES = new Set(['done', 'completed', 'canceled'])
const DAY_MS = 24 * 60 * 60 * 1000
const ALTERNATIVE_SEARCH_DAYS = 7
const ALTERNATIVES_LIMIT = 3

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a yyyy-mm-dd calendar date.')
const wallTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour HH:mm time.')
const timezoneSchema = z.string().trim().min(1).max(100).refine((value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}, 'Use an IANA timezone such as Europe/Warsaw.')
const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value

type FreeSlotsApiResponse = {
  slots?: Array<{ start: string; end: string }>
  busy?: Array<{ start: string; end: string; kind: StaffFreeSlotBusyKind }>
  hasStaffProfile?: boolean
  hasWorkingHours?: boolean
  calendarChecked?: boolean
  truncated?: boolean
}

type BusyReader = {
  findInteractionStatus: (
    em: EntityManager,
    scope: { tenantId: string; organizationId: string },
    interactionId: string,
  ) => Promise<{ id: string; status: string } | null>
}

function isBusyReader(value: unknown): value is BusyReader {
  return !!value && typeof value === 'object' && typeof (value as { findInteractionStatus?: unknown }).findInteractionStatus === 'function'
}

function formatLocal(instant: Date, timeZone: string): { localDate: string; localTime: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant)
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return { localDate: `${part('year')}-${part('month')}-${part('day')}`, localTime: `${part('hour')}:${part('minute')}` }
}

function toLocalSlots(slots: Array<{ start: string; end: string }>, timeZone: string) {
  return slots.map((slot) => ({ start: slot.start, end: slot.end, ...formatLocal(new Date(slot.start), timeZone) }))
}

function nextDateKey(dateKey: string): string {
  const next = new Date(`${dateKey}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

function toolContext(ctx: McpToolContext, tool: AiToolDefinition): AiToolExecutionContext {
  return { ...ctx, tool } as AiToolExecutionContext
}

async function fetchFreeSlots(
  ctx: AiToolExecutionContext,
  query: Record<string, string | number | boolean | undefined>,
): Promise<AiApiOperationResponse<FreeSlotsApiResponse>> {
  return createAiApiOperationRunner(ctx).run<FreeSlotsApiResponse>({ method: 'GET', path: FREE_SLOTS_PATH, query })
}

export function resolveAvailabilityRange(input: {
  from?: string
  to?: string
  date?: string
  startTime?: string
  endTime?: string
  timezone: string
}): { from: Date; to: Date } | null {
  if (input.from && input.to) {
    const from = new Date(input.from)
    const to = new Date(input.to)
    return Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from ? null : { from, to }
  }
  if (!input.date) return null
  const from = zonedWallTimeToInstant(input.date, input.startTime ?? '00:00', input.timezone)
  const to = input.endTime
    ? zonedWallTimeToInstant(input.date, input.endTime, input.timezone)
    : zonedWallTimeToInstant(nextDateKey(input.date), '00:00', input.timezone)
  return from && to && to > from ? { from, to } : null
}

const checkAvailabilityInput = z.object({
  userId: z.string().uuid().describe('User id of the staff member whose calendar is checked.'),
  date: z.preprocess(blankToUndefined, isoDate.optional()).describe('Calendar day (yyyy-mm-dd) in `timezone`. Use either `date` or `from`+`to`.'),
  startTime: z.preprocess(blankToUndefined, wallTime.optional()).describe('Earliest slot start on `date` (HH:mm, default 00:00).'),
  endTime: z.preprocess(blankToUndefined, wallTime.optional()).describe('Latest slot end on `date` (HH:mm, default end of day).'),
  from: z.preprocess(blankToUndefined, z.string().datetime({ offset: true }).optional()).describe('Range start as ISO 8601 with offset.'),
  to: z.preprocess(blankToUndefined, z.string().datetime({ offset: true }).optional()).describe('Range end as ISO 8601 with offset.'),
  timezone: z.preprocess(blankToUndefined, timezoneSchema.optional()).describe('IANA timezone used for `date` and for the local times in the answer (default UTC).'),
  slotMinutes: z.number().int().min(5).max(480).optional().describe('Appointment length in minutes (default 30).'),
  resourceId: z.preprocess(blankToUndefined, z.string().uuid().optional()).describe('Optional resource (room, device) that must also be free.'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum number of slots returned (default 10).'),
}).superRefine((value, ctx) => {
  if (!value.date && !(value.from && value.to)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['date'], message: 'Provide `date` or both `from` and `to`.' })
  }
})

type CheckAvailabilityInput = z.infer<typeof checkAvailabilityInput>

export type CheckAvailabilityOutput = {
  userId: string
  timezone: string
  from: string
  to: string
  slotMinutes: number
  slots: Array<{ start: string; end: string; localDate: string; localTime: string }>
  hasWorkingHours: boolean
  calendarChecked: boolean
  truncated: boolean
}

const checkAvailabilityTool: AiToolDefinition<CheckAvailabilityInput, CheckAvailabilityOutput> = {
  name: 'staff.check_availability',
  displayName: 'Check availability',
  description:
    'Lists free appointment slots for one staff member (and optionally a resource) on a day or within a range, '
    + 'after working hours, leave, unavailability and existing calendar appointments are subtracted. Read-only.',
  inputSchema: checkAvailabilityInput as z.ZodType<CheckAvailabilityInput>,
  requiredFeatures: [AVAILABILITY_FEATURE],
  tags: ['read', 'staff', 'calendar', 'booking'],
  isMutation: false,
  external: {
    expose: true,
    subjectFree: true,
    timeoutMs: 5000,
    description: 'Find free appointment times for a staff member. Pass `userId`, a `date` (yyyy-mm-dd) and the caller `timezone`; returns slots with local times.',
  },
  async handler(input, ctx) {
    const scope = assertTenantScope(ctx as AiToolExecutionContext)
    const timezone = input.timezone ?? 'UTC'
    const range = resolveAvailabilityRange({ ...input, timezone })
    if (!range) throw new Error('The requested availability range is invalid.')
    const slotMinutes = input.slotMinutes ?? 30
    const response = await fetchFreeSlots(toolContext(ctx, checkAvailabilityTool as unknown as AiToolDefinition), {
      userId: input.userId,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      slotMinutes,
      organizationId: scope.organizationId,
      limit: input.limit ?? 10,
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
    })
    if (!response.success || !response.data) {
      throw new Error(response.error ?? 'Failed to load availability.')
    }
    return {
      userId: input.userId,
      timezone,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      slotMinutes,
      slots: toLocalSlots(response.data.slots ?? [], timezone),
      hasWorkingHours: response.data.hasWorkingHours === true,
      calendarChecked: response.data.calendarChecked === true,
      truncated: response.data.truncated === true,
    }
  },
}

const bookAppointmentInput = z.object({
  personId: z.string().uuid().describe('Customer person (CRM entity id) the appointment is for. Pinned to the conversation subject on external runtimes.'),
  userId: z.string().uuid().describe('User id of the staff member who owns the appointment.'),
  start: z.string().datetime({ offset: true }).describe('Appointment start as ISO 8601 with offset; must be a free slot from staff.check_availability.'),
  durationMinutes: z.number().int().min(5).max(480).optional().describe('Appointment length in minutes (default 30).'),
  title: z.string().trim().min(1).max(200).describe('Calendar title shown to staff.'),
  source: z.string().trim().regex(/^[a-z0-9][a-z0-9_.:-]{0,99}$/i, 'Use a short machine-readable source such as voice_agent.')
    .describe('Machine-readable origin of the booking (e.g. voice_agent, web_widget). Shown as the source badge.'),
  interactionType: z.preprocess(blankToUndefined, z.string().trim().regex(/^[a-z0-9_-]{1,100}$/).optional())
    .describe('Calendar activity type key (default meeting).'),
  notes: z.preprocess(blankToUndefined, z.string().trim().max(4000).optional()).describe('Optional notes stored as the appointment body.'),
  location: z.preprocess(blankToUndefined, z.string().trim().max(500).optional()).describe('Optional location.'),
  timezone: z.preprocess(blankToUndefined, timezoneSchema.optional()).describe('IANA timezone of the appointment (used for local times in the answer).'),
  appearanceIcon: z.preprocess(blankToUndefined, z.string().trim().max(100).optional()).describe('Optional icon key, e.g. lucide:phone.'),
  appearanceColor: z.preprocess(blankToUndefined, z.string().trim().regex(/^#([0-9a-fA-F]{6})$/).optional()).describe('Optional #RRGGBB color.'),
  resourceId: z.preprocess(blankToUndefined, z.string().uuid().optional()).describe('Optional resource booked together with the staff member.'),
  idempotencyKey: z.preprocess(blankToUndefined, z.string().trim().min(8).max(200).optional())
    .describe('Stable key for this booking request. Retrying with the same key returns the original appointment instead of creating another.'),
})

type BookAppointmentInput = z.infer<typeof bookAppointmentInput>

type BookingConflict = { start: string; end: string; kind: StaffFreeSlotBusyKind }

export type BookAppointmentOutput =
  | {
      ok: true
      status: 'created' | 'replayed'
      interactionId: string
      interactionStatus: string
      start: string
      end: string
      localDate: string
      localTime: string
      personId: string
      userId: string
      source: string
      commandName: 'customers.interactions.create'
    }
  | {
      ok: false
      code: 'slot_unavailable' | 'slot_in_past' | 'calendar_unavailable' | 'booking_failed'
      message: string
      conflicts: BookingConflict[]
      alternatives: Array<{ start: string; end: string; localDate: string; localTime: string }>
    }

function overlapping(busy: FreeSlotsApiResponse['busy'], start: Date, end: Date): BookingConflict[] {
  return (busy ?? []).filter((entry) => new Date(entry.start) < end && new Date(entry.end) > start)
}

async function findAlternatives(
  ctx: AiToolExecutionContext,
  input: BookAppointmentInput,
  organizationId: string,
  start: Date,
  durationMinutes: number,
  timezone: string,
) {
  const from = new Date(Math.max(start.getTime(), Date.now()))
  const response = await fetchFreeSlots(ctx, {
    userId: input.userId,
    from: from.toISOString(),
    to: new Date(from.getTime() + ALTERNATIVE_SEARCH_DAYS * DAY_MS).toISOString(),
    slotMinutes: durationMinutes,
    stepMinutes: 30,
    organizationId,
    limit: ALTERNATIVES_LIMIT,
    ...(input.resourceId ? { resourceId: input.resourceId } : {}),
  })
  return response.success ? toLocalSlots(response.data?.slots ?? [], timezone) : []
}

async function checkSlot(
  ctx: AiToolExecutionContext,
  input: BookAppointmentInput,
  organizationId: string,
  start: Date,
  end: Date,
  durationMinutes: number,
  excludeInteractionIds: string[] = [],
): Promise<{ free: true } | { free: false; conflicts: BookingConflict[]; error?: string }> {
  const response = await fetchFreeSlots(ctx, {
    userId: input.userId,
    from: start.toISOString(),
    to: end.toISOString(),
    slotMinutes: durationMinutes,
    stepMinutes: durationMinutes,
    organizationId,
    includePast: true,
    limit: 1,
    ...(input.resourceId ? { resourceId: input.resourceId } : {}),
    ...(excludeInteractionIds.length ? { excludeInteractionIds: excludeInteractionIds.join(',') } : {}),
  })
  if (!response.success || !response.data) {
    return { free: false, conflicts: [], error: response.error ?? 'Failed to load availability.' }
  }
  const slot = response.data.slots?.[0]
  if (slot && new Date(slot.start).getTime() === start.getTime()) return { free: true }
  return { free: false, conflicts: overlapping(response.data.busy, start, end) }
}

async function resolveResourceLink(ctx: McpToolContext, scope: { tenantId: string; organizationId: string }, resourceId?: string) {
  if (!resourceId) return null
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const resource = await findOneWithDecryption(em, ResourcesResource, {
    ...scope,
    id: resourceId,
    deletedAt: null,
  }, { fields: ['id', 'name'] }, scope)
  return resource ? { id: resource.id, type: 'resource', label: resource.name } : null
}

const bookAppointmentTool: AiToolDefinition<BookAppointmentInput, BookAppointmentOutput> = {
  name: 'staff.book_appointment',
  displayName: 'Book appointment',
  description:
    'Books a calendar appointment for a customer person with a staff member at a free slot. Re-validates the slot, '
    + 'is idempotent (same idempotencyKey, or same person/staff/start/source, returns the original appointment) and '
    + 'returns a structured `slot_unavailable` result with alternatives instead of double-booking. Mutation tool.',
  inputSchema: bookAppointmentInput,
  requiredFeatures: [AVAILABILITY_FEATURE, INTERACTIONS_MANAGE_FEATURE],
  tags: ['write', 'staff', 'customers', 'calendar', 'booking'],
  isMutation: true,
  isDestructive: false,
  mcp: { expose: true, approvalMode: 'queue' },
  external: {
    expose: true,
    allowMutation: true,
    subjectArg: 'personId',
    timeoutMs: 10000,
    description: 'Book an appointment for the caller at a free time returned by staff.check_availability. Always pass a stable idempotencyKey per booking attempt.',
  },
  loadBeforeRecord: async (input, ctx) => {
    const scope = assertTenantScope(ctx as AiToolExecutionContext)
    const start = new Date(input.start)
    const durationMinutes = input.durationMinutes ?? 30
    const { id } = resolveBookingInteractionId({ ...scope, ...input, start })
    return {
      recordId: id,
      entityType: 'customers.interaction',
      recordVersion: null,
      before: {},
      after: {
        title: input.title,
        personId: input.personId,
        ownerUserId: input.userId,
        scheduledAt: start.toISOString(),
        durationMinutes,
        source: input.source,
        interactionType: input.interactionType ?? 'meeting',
      },
      display: {
        fieldLabels: {
          title: 'Title',
          personId: 'Person',
          ownerUserId: 'Staff member',
          scheduledAt: 'Start',
          durationMinutes: 'Minutes',
          source: 'Source',
          interactionType: 'Type',
        },
      },
    }
  },
  async handler(rawInput, ctx): Promise<BookAppointmentOutput> {
    const input = bookAppointmentInput.parse(rawInput)
    const execCtx = toolContext(ctx, bookAppointmentTool as unknown as AiToolDefinition)
    const scope = assertTenantScope(execCtx)
    const start = new Date(input.start)
    const durationMinutes = input.durationMinutes ?? 30
    const end = new Date(start.getTime() + durationMinutes * 60_000)
    const timezone = input.timezone ?? 'UTC'
    const local = formatLocal(start, timezone)
    const failure = (
      code: Extract<BookAppointmentOutput, { ok: false }>['code'],
      message: string,
      conflicts: BookingConflict[] = [],
      alternatives: Extract<BookAppointmentOutput, { ok: false }>['alternatives'] = [],
    ): BookAppointmentOutput => ({ ok: false, code, message, conflicts, alternatives })
    const success = (status: 'created' | 'replayed', interactionId: string, interactionStatus: string): BookAppointmentOutput => ({
      ok: true,
      status,
      interactionId,
      interactionStatus,
      start: start.toISOString(),
      end: end.toISOString(),
      ...local,
      personId: input.personId,
      userId: input.userId,
      source: input.source,
      commandName: 'customers.interactions.create',
    })

    const reader = tryResolve<unknown>(ctx.container, CALENDAR_BUSY_READER_DI_KEY)
    if (!isBusyReader(reader)) {
      return failure('calendar_unavailable', 'The customers calendar is not available in this deployment.')
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const identity = resolveBookingInteractionId({ ...scope, ...input, start })
    const existing = await reader.findInteractionStatus(em, scope, identity.id)
    if (existing && (identity.explicit || !TERMINAL_STATUSES.has(existing.status))) {
      return success('replayed', existing.id, existing.status)
    }
    const interactionId = existing ? randomUUID() : identity.id

    if (start.getTime() < Date.now()) {
      return failure('slot_in_past', 'The requested start time is in the past.', [],
        await findAlternatives(execCtx, input, scope.organizationId, start, durationMinutes, timezone))
    }
    const slot = await checkSlot(execCtx, input, scope.organizationId, start, end, durationMinutes)
    if (!slot.free) {
      if (slot.error) return failure('booking_failed', slot.error)
      return failure('slot_unavailable', 'The requested time is no longer free.', slot.conflicts,
        await findAlternatives(execCtx, input, scope.organizationId, start, durationMinutes, timezone))
    }

    const resourceLink = await resolveResourceLink(ctx, scope, input.resourceId)
    if (input.resourceId && !resourceLink) return failure('booking_failed', 'The requested resource was not found.')
    const runner = createAiApiOperationRunner(execCtx)
    const created = await runner.run<{ id?: string | null }>({
      method: 'POST',
      path: INTERACTIONS_PATH,
      body: {
        id: interactionId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        entityId: input.personId,
        interactionType: input.interactionType ?? 'meeting',
        title: input.title,
        status: 'planned',
        scheduledAt: start.toISOString(),
        durationMinutes,
        ownerUserId: input.userId,
        source: input.source,
        ...(input.notes ? { body: input.notes } : {}),
        ...(input.location ? { location: input.location } : {}),
        ...(input.timezone ? { timezone: input.timezone } : {}),
        ...(input.appearanceIcon ? { appearanceIcon: input.appearanceIcon } : {}),
        ...(input.appearanceColor ? { appearanceColor: input.appearanceColor } : {}),
        ...(resourceLink ? { linkedEntities: [resourceLink] } : {}),
      },
    })
    if (!created.success) {
      const concurrent = await reader.findInteractionStatus(em.fork(), scope, interactionId)
      if (concurrent) return success('replayed', concurrent.id, concurrent.status)
      return failure('booking_failed', created.error ?? 'Failed to create the appointment.')
    }
    const createdId = typeof created.data?.id === 'string' ? created.data.id : interactionId

    const recheck = await checkSlot(execCtx, input, scope.organizationId, start, end, durationMinutes, [createdId])
    if (!recheck.free && !recheck.error) {
      await runner.run({ method: 'POST', path: INTERACTION_CANCEL_PATH, body: { id: createdId } })
      return failure('slot_unavailable', 'The requested time was booked by someone else at the same moment.', recheck.conflicts,
        await findAlternatives(execCtx, input, scope.organizationId, start, durationMinutes, timezone))
    }
    return success('created', createdId, 'planned')
  },
}

export const bookingAiTools: AiToolDefinition[] = [
  checkAvailabilityTool as unknown as AiToolDefinition,
  bookAppointmentTool as unknown as AiToolDefinition,
]

export default bookingAiTools
