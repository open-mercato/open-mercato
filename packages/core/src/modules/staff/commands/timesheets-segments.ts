import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isDeepStrictEqual } from 'node:util'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { z } from 'zod'
import { StaffTimeEntry, StaffTimeEntrySegment } from '../data/entities'
import { staffTimeEntrySegmentCreateSchema, staffTimeEntrySegmentUpdateSchema } from '../data/validators'
import { staffTimeEntryCrudEvents } from '../lib/crud'
import { getOwnStaffMemberIds } from '../lib/staffMemberResolver'
import { lockStaffMemberTimers, type StaffTimerLockScope } from '../lib/timesheets/staffTimerLock'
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

const timestampSchema = z.string().datetime()
const entryStateSchema = z.object({
  startedAt: timestampSchema.nullable(),
  endedAt: timestampSchema.nullable(),
  durationMinutes: z.number().int(),
  roundedMinutes: z.number().int().nullable(),
})
const segmentStateSchema = z.object({
  startedAt: timestampSchema,
  endedAt: timestampSchema.nullable(),
  segmentType: z.enum(['work', 'break']),
})
const segmentUndoSchema = z.object({
  timeEntryId: z.string().uuid(),
  segmentId: z.string().uuid(),
  staffMemberId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  before: z.object({ entry: entryStateSchema, segment: segmentStateSchema.nullable() }),
  after: z.object({
    entry: entryStateSchema.extend({ updatedAt: timestampSchema }),
    segment: segmentStateSchema.extend({ updatedAt: timestampSchema }),
  }),
})

const lockedSnapshots = new WeakMap<StaffTimeEntrySegment, z.infer<typeof segmentUndoSchema>>()
const segmentResourceKind = 'staff.timesheets.time_entry_segment'

function entryState(entry: StaffTimeEntry) {
  return {
    startedAt: entry.startedAt?.toISOString() ?? null,
    endedAt: entry.endedAt?.toISOString() ?? null,
    durationMinutes: entry.durationMinutes,
    roundedMinutes: entry.roundedMinutes ?? null,
  }
}

function segmentState(segment: StaffTimeEntrySegment) {
  return {
    startedAt: segment.startedAt.toISOString(),
    endedAt: segment.endedAt?.toISOString() ?? null,
    segmentType: segment.segmentType,
  }
}

async function lockWritableTimeEntry(
  trx: EntityManager,
  ctx: CommandRuntimeContext,
  scope: StaffTimerLockScope,
  timeEntryId: string,
  members: string[],
  settings: Awaited<ReturnType<typeof resolveTimeEntrySettings>>,
  translate: TranslateWithFallbackFn,
): Promise<StaffTimeEntry> {
  const { tenantId, organizationId } = scope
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
  return entry
}

async function hasOtherRunningTimer(trx: EntityManager, scope: StaffTimerLockScope, entry: StaffTimeEntry) {
  return Boolean(await findOneWithDecryption(trx, StaffTimeEntry, {
    ...scope, staffMemberId: entry.staffMemberId, id: { $ne: entry.id }, deletedAt: null,
    startedAt: { $ne: null }, endedAt: null,
  }, { fields: ['id'] }, scope))
}

export const saveTimeEntrySegment: CommandHandler<SegmentInput, StaffTimeEntrySegment> = {
  id: 'staff.timesheets.time_entry_segments.save',
  replayAuthorization: { features: ['staff.timesheets.manage_own'] },
  async execute(raw, ctx) {
    const input = inputSchema.parse(raw)
    const { tenantId, organizationId, timeEntryId } = input
    commandInputScope(ctx, tenantId, organizationId)
    const scope = { tenantId, organizationId }
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const members = ctx.auth?.sub ? await getOwnStaffMemberIds(em, ctx.auth.sub, tenantId, organizationId) : []
    const settings = await resolveTimeEntrySettings(ctx.container, tenantId)
    const { entry, segment, snapshot } = await em.transactional(async (trx) => {
      const entry = await lockWritableTimeEntry(trx, ctx, scope, timeEntryId, members, settings, translate)
      const before: z.infer<typeof segmentUndoSchema>['before'] = { entry: entryState(entry), segment: null }
      const segmentScope = { ...scope, timeEntryId, deletedAt: null }
      const segments = await findWithDecryption(trx, StaffTimeEntrySegment, segmentScope, { refresh: true }, scope)
      let segment: StaffTimeEntrySegment
      if (input.operation === 'update') {
        const current = segments.find((row) => row.id === input.id)
        if (!current) throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
        before.segment = segmentState(current)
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
      if (active.length > 1 || (active.length && await hasOtherRunningTimer(trx, scope, entry))) {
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
      const snapshot = {
        ...scope, timeEntryId, segmentId: segment.id, staffMemberId: entry.staffMemberId, before,
        after: {
          entry: { ...entryState(entry), updatedAt: entry.updatedAt.toISOString() },
          segment: { ...segmentState(segment), updatedAt: segment.updatedAt.toISOString() },
        },
      }
      return { entry, segment, snapshot }
    })
    lockedSnapshots.set(segment, snapshot)
    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'), action: 'updated', entity: entry,
      identifiers: { id: timeEntryId, tenantId, organizationId }, events: staffTimeEntryCrudEvents, indexer: timeEntryCrudIndexer,
    })
    return segment
  },
  async buildLog({ input, result }) {
    const snapshot = lockedSnapshots.get(result)
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.time_entries.update', 'Update time entry'),
      resourceKind: segmentResourceKind, resourceId: result.id,
      tenantId: input.tenantId, organizationId: input.organizationId,
      parentResourceKind: 'staff.timesheets.time_entry', parentResourceId: input.timeEntryId,
      snapshotBefore: snapshot?.before,
      snapshotAfter: {
        timeEntryId: input.timeEntryId, startedAt: result.startedAt, endedAt: result.endedAt,
        segmentType: result.segmentType, entry: snapshot?.after.entry,
      },
      payload: snapshot ? { undo: snapshot } : undefined,
      replayable: Boolean(snapshot),
    }
  },
  async undo({ logEntry, ctx }) {
    const snapshot = segmentUndoSchema.parse(extractUndoPayload(logEntry))
    const { timeEntryId, segmentId, staffMemberId, tenantId, organizationId, before, after } = snapshot
    commandInputScope(ctx, tenantId, organizationId)
    const scope = { tenantId, organizationId }
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const members = ctx.auth?.sub ? await getOwnStaffMemberIds(em, ctx.auth.sub, tenantId, organizationId) : []
    const settings = await resolveTimeEntrySettings(ctx.container, tenantId)
    const { entry, segment } = await em.transactional(async (trx) => {
      const entry = await lockWritableTimeEntry(trx, ctx, scope, timeEntryId, members, settings, translate)
      const currentEntry = { ...entryState(entry), updatedAt: entry.updatedAt.toISOString() }
      if (entry.staffMemberId !== staffMemberId || !isDeepStrictEqual(currentEntry, after.entry)) {
        throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentEntry.updatedAt, after.entry.updatedAt))
      }
      const segment = await findOneWithDecryption(trx, StaffTimeEntrySegment,
        { id: segmentId, timeEntryId, ...scope, deletedAt: null }, { refresh: true }, scope)
      const currentSegment = segment && { ...segmentState(segment), updatedAt: segment.updatedAt.toISOString() }
      if (!segment || !isDeepStrictEqual(currentSegment, after.segment)) {
        throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentSegment?.updatedAt ?? after.segment.updatedAt, after.segment.updatedAt))
      }
      if (before.entry.startedAt && !before.entry.endedAt && await hasOtherRunningTimer(trx, scope, entry)) {
        throw new CrudHttpError(409, { error: translate('staff.timesheets.errors.timerAlreadyRunning', 'Another timer is already running. Stop it before starting a new one.') })
      }
      const updatedAt = new Date()
      if (before.segment) {
        segment.startedAt = new Date(before.segment.startedAt)
        segment.endedAt = before.segment.endedAt ? new Date(before.segment.endedAt) : null
        segment.segmentType = before.segment.segmentType
      } else {
        segment.deletedAt = updatedAt
      }
      segment.updatedAt = updatedAt
      entry.startedAt = before.entry.startedAt ? new Date(before.entry.startedAt) : null
      entry.endedAt = before.entry.endedAt ? new Date(before.entry.endedAt) : null
      entry.durationMinutes = before.entry.durationMinutes
      entry.roundedMinutes = before.entry.roundedMinutes
      entry.updatedAt = updatedAt
      await trx.flush()
      return { entry, segment }
    })
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await emitCrudUndoSideEffects({
      dataEngine, action: 'updated', entity: entry, identifiers: { id: timeEntryId, ...scope },
      events: staffTimeEntryCrudEvents, indexer: timeEntryCrudIndexer,
    })
    await emitCrudUndoSideEffects({
      dataEngine, action: before.segment ? 'updated' : 'deleted', entity: segment,
      identifiers: { id: segmentId, ...scope },
      events: {
        module: 'staff', entity: 'timesheets.time_entry_segment', persistent: true,
        buildPayload: ({ identifiers }) => ({ ...identifiers, timeEntryId }),
      },
    })
  },
}

registerCommand(saveTimeEntrySegment)
