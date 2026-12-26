import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import { StaffTimeEntry, StaffTimeEntrySegment } from '../data/entities'
import { staffTimeEntrySegmentCreateSchema, staffTimeEntrySegmentUpdateSchema } from '../data/validators'
import { staffTimeEntryCrudEvents } from '../lib/crud'
import { getOwnStaffMemberIds } from '../lib/staffMemberResolver'
import { lockStaffMemberTimers } from '../lib/timesheets/staffTimerLock'
import { assertTimeEntrySegmentRangeOrdered } from '../lib/timesheets/timeEntrySegmentRange'
import { commandInputScope } from './shared'
import {
  assertTimeEntryUnlocked, resolveTimeEntrySettings, resolveTimeEntryWriteAccess, resolveTimeEntryWriteDenial,
  roundedMinutesFor, timeEntryCrudIndexer, translateTimeEntryWriteDenial,
} from './timesheets-entries'

const inputSchema = z.discriminatedUnion('operation', [
  staffTimeEntrySegmentCreateSchema.extend({ operation: z.literal('create') }),
  staffTimeEntrySegmentUpdateSchema.extend({
    operation: z.literal('update'),
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid(),
    timeEntryId: z.string().uuid(),
  }),
])

type SegmentInput = z.infer<typeof inputSchema>

// Keep the same lock order as starting an existing timer. A report close also
// locks the parent, so neither the segment nor its aggregate can change midway.
export const saveTimeEntrySegment: CommandHandler<SegmentInput, StaffTimeEntrySegment> = {
  id: 'staff.timesheets.time_entry_segments.save',
  async execute(raw, ctx) {
    const input = inputSchema.parse(raw)
    const { tenantId, organizationId, timeEntryId } = input
    commandInputScope(ctx, tenantId, organizationId)
    const scope = { tenantId, organizationId }
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const members = ctx.auth?.sub ? await getOwnStaffMemberIds(em, ctx.auth.sub, tenantId, organizationId) : []
    const settings = await resolveTimeEntrySettings(ctx.container, tenantId)
    const { entry, segment } = await em.transactional(async (trx) => {
      const where = { id: timeEntryId, ...scope, deletedAt: null }
      const owner = await findOneWithDecryption(trx, StaffTimeEntry, where, { fields: ['staffMemberId'] }, scope)
      if (!owner) throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
      const memberId = owner.staffMemberId
      if (!members.includes(memberId)) throw new CrudHttpError(403, { error: translate('staff.errors.forbidden', 'Forbidden') })
      await lockStaffMemberTimers(trx, scope, memberId)
      const entry = await findOneWithDecryption(trx, StaffTimeEntry, { ...where, staffMemberId: memberId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
      if (!entry) throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
      assertTimeEntryUnlocked(entry, translate)
      if (entry.timeProjectId) {
        const access = await resolveTimeEntryWriteAccess(trx, ctx, tenantId, organizationId, settings)
        const denial = resolveTimeEntryWriteDenial(access, {
          projectId: entry.timeProjectId, entryStaffMemberId: memberId, date: entry.date,
        })
        if (denial) throw new CrudHttpError(403, { error: translateTimeEntryWriteDenial(denial, translate) })
      }

      const segmentScope = { ...scope, timeEntryId, deletedAt: null }
      const segments = await findWithDecryption(trx, StaffTimeEntrySegment, segmentScope, { refresh: true }, scope)
      let segment: StaffTimeEntrySegment
      if (input.operation === 'update') {
        const current = segments.find((row) => row.id === input.id)
        if (!current) throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
        if (input.startedAt !== undefined || input.endedAt !== undefined) {
          assertTimeEntrySegmentRangeOrdered(input.startedAt ?? current.startedAt,
            input.endedAt !== undefined ? input.endedAt : current.endedAt,
            input.endedAt === undefined ? 'startedAt' : 'endedAt', translate)
        }
        if (input.startedAt !== undefined) current.startedAt = input.startedAt
        if (input.endedAt !== undefined) current.endedAt = input.endedAt
        if (input.segmentType !== undefined) current.segmentType = input.segmentType
        current.updatedAt = new Date()
        segment = current
      } else {
        assertTimeEntrySegmentRangeOrdered(input.startedAt, input.endedAt, 'endedAt', translate)
        segment = trx.create(StaffTimeEntrySegment, {
          ...scope, timeEntryId, startedAt: input.startedAt, endedAt: input.endedAt ?? null, segmentType: input.segmentType,
          createdAt: new Date(), updatedAt: new Date(),
        })
        segments.push(segment)
      }

      const active = segments.filter((row) => !row.endedAt)
      if (active.length > 1 || (active.length && await findOneWithDecryption(trx, StaffTimeEntry, {
        ...scope, staffMemberId: memberId, id: { $ne: timeEntryId }, deletedAt: null,
        startedAt: { $ne: null }, endedAt: null,
      }, { fields: ['id'] }, scope))) {
        throw new CrudHttpError(409, { error: translate('staff.timesheets.errors.timerAlreadyRunning', 'Another timer is already running. Stop it before starting a new one.') })
      }

      let milliseconds = 0
      let first = segment.startedAt
      let last = segment.endedAt
      for (const row of segments) {
        if (row.startedAt < first) first = row.startedAt
        if (!row.endedAt) continue
        if (!last || row.endedAt > last) last = row.endedAt
        if (row.segmentType === 'work') milliseconds += Math.max(0, row.endedAt.getTime() - row.startedAt.getTime())
      }
      entry.startedAt = active[0]?.startedAt ?? first
      entry.endedAt = active.length ? null : last
      entry.durationMinutes = Math.round(milliseconds / 60_000)
      entry.roundedMinutes = roundedMinutesFor(entry.durationMinutes, settings, scope)
      entry.updatedAt = new Date()
      await trx.flush()
      return { entry, segment }
    })
    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'), action: 'updated', entity: entry,
      identifiers: { id: timeEntryId, tenantId, organizationId }, events: staffTimeEntryCrudEvents, indexer: timeEntryCrudIndexer,
    })
    return segment
  },
  buildLog: async ({ input, result }) => ({
    actionLabel: (await resolveTranslations()).translate('staff.audit.timesheets.time_entries.update', 'Update time entry'),
    resourceKind: 'staff.timesheets.time_entry_segment', resourceId: result.id,
    tenantId: input.tenantId, organizationId: input.organizationId,
    snapshotAfter: { timeEntryId: input.timeEntryId, startedAt: result.startedAt, endedAt: result.endedAt, segmentType: result.segmentType },
  }),
}

registerCommand(saveTimeEntrySegment)
