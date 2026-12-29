/** @jest-environment node */

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  setCustomFieldsIfAny: jest.fn(async () => undefined),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceRecordGoneIsConflict: jest.fn(),
  enforceCommandOptimisticLockWithGuards: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../lib/interactionProjection', () => ({
  recomputeNextInteraction: jest.fn(async () => ({ nextInteractionId: null })),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  requireTimelineParentEntity: jest.fn(async () => ({
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'person',
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  })),
  requireDealInScope: jest.fn(async () => undefined),
  emitQueryIndexUpsertEvents: jest.fn(async () => undefined),
  resolveParentResourceKind: jest.fn(() => 'customers.person'),
}))

import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CustomerInteraction } from '../../data/entities'
import '../interactions'
import '../activities'
import '../todos'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const ENTITY_ID = '33333333-3333-4333-8333-333333333333'
const INTERACTION_ID = '44444444-4444-4444-8444-444444444444'

const SCHEDULED_AT_ISO = '2026-09-01T09:00:00.000Z'
const OCCURRED_AT_ISO = '2026-09-01T10:30:00.000Z'
const RECURRENCE_END_ISO = '2026-10-01T09:00:00.000Z'

type InteractionDateValues = {
  scheduledAt?: string | null
  occurredAt?: string | null
  recurrenceEnd?: string | null
}

function buildSnapshotJson(dates: InteractionDateValues = {
  scheduledAt: SCHEDULED_AT_ISO,
  occurredAt: OCCURRED_AT_ISO,
  recurrenceEnd: RECURRENCE_END_ISO,
}) {
  const interaction: Record<string, unknown> = {
    id: INTERACTION_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    entityId: ENTITY_ID,
    entityKind: 'person',
    dealId: null,
    interactionType: 'meeting',
    title: 'Quarterly sync',
    body: 'Agenda notes',
    bodyFormat: 'text',
    status: 'planned',
    priority: null,
    authorUserId: null,
    ownerUserId: null,
    appearanceIcon: null,
    appearanceColor: null,
    source: null,
    durationMinutes: 45,
    timezone: 'UTC',
    location: 'Room 1',
    meetingUrl: null,
    meetingProvider: null,
    meetingDetails: null,
    allDay: false,
    recurrenceRule: 'FREQ=WEEKLY;COUNT=4',
    participants: null,
    reminderMinutes: 15,
    visibility: null,
    linkedEntities: null,
    guestPermissions: null,
  }
  if ('scheduledAt' in dates) interaction.scheduledAt = dates.scheduledAt
  if ('occurredAt' in dates) interaction.occurredAt = dates.occurredAt
  if ('recurrenceEnd' in dates) interaction.recurrenceEnd = dates.recurrenceEnd
  return { interaction }
}

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function buildCreateLogEntry(
  after: ReturnType<typeof buildSnapshotJson>,
  source: 'commandPayload' | 'snapshotAfter' = 'commandPayload',
) {
  return roundTrip({
    resourceId: INTERACTION_ID,
    ...(source === 'commandPayload'
      ? { commandPayload: { undo: { after } } }
      : { snapshotAfter: after }),
  })
}

function buildUndoLogEntry(
  before: ReturnType<typeof buildSnapshotJson>,
  after: ReturnType<typeof buildSnapshotJson> | null = null,
) {
  return roundTrip({
    resourceId: INTERACTION_ID,
    commandPayload: { undo: { before, after } },
  })
}

function buildFakeEm(existingInteraction: Record<string, unknown> | null) {
  findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === CustomerInteraction) return existingInteraction
    return null
  })
  const em = {
    fork: () => em,
    isInTransaction: () => false,
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
    remove: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
  }
  return em
}

function buildCtx(em: ReturnType<typeof buildFakeEm>) {
  const eventBus = { emitEvent: jest.fn(async () => undefined) }
  const dataEngine = { flushOrmEntityChanges: jest.fn(async () => undefined) }
  const ctx: CommandRuntimeContext = {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return dataEngine
        if (name === 'eventBus') return eventBus
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID, isSuperAdmin: false },
    organizationScope: null,
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
  }
  return { ctx, eventBus }
}

function getHandler(id: string): CommandHandler {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Missing command handler: ${id}`)
  return handler
}

function expectRevivedDates(record: Record<string, unknown>) {
  expect(record.scheduledAt).toBeInstanceOf(Date)
  expect((record.scheduledAt as Date).toISOString()).toBe(SCHEDULED_AT_ISO)
  expect(record.occurredAt).toBeInstanceOf(Date)
  expect((record.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
  expect(record.recurrenceEnd).toBeInstanceOf(Date)
  expect((record.recurrenceEnd as Date).toISOString()).toBe(RECURRENCE_END_ISO)
}

describe('customers interaction undo/redo snapshot date revival (#6473)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('customers.interactions.create redo', () => {
    it.each(['commandPayload', 'snapshotAfter'] as const)(
      're-creates a missing interaction with scheduledAt, occurredAt, and recurrenceEnd revived to Date from %s',
      async (source) => {
        const em = buildFakeEm(null)
        const { ctx } = buildCtx(em)
        const handler = getHandler('customers.interactions.create')
        const logEntry = buildCreateLogEntry(buildSnapshotJson(), source)

        await handler.redo!({ logEntry, ctx } as never)

        expect(em.create).toHaveBeenCalledTimes(1)
        const createdData = em.create.mock.calls[0][1]
        expectRevivedDates(createdData)
        expect(em.flush).toHaveBeenCalledTimes(1)

        const rawSnapshot =
          source === 'commandPayload'
            ? (logEntry as { commandPayload: { undo: { after: { interaction: Record<string, unknown> } } } }).commandPayload.undo.after.interaction
            : (logEntry as { snapshotAfter: { interaction: Record<string, unknown> } }).snapshotAfter.interaction
        expect(rawSnapshot.scheduledAt).toBe(SCHEDULED_AT_ISO)
        expect(rawSnapshot.occurredAt).toBe(OCCURRED_AT_ISO)
        expect(rawSnapshot.recurrenceEnd).toBe(RECURRENCE_END_ISO)
      },
    )

    it('updates an existing interaction with scheduledAt, occurredAt, and recurrenceEnd revived to Date', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        interactionType: 'meeting',
        visibility: null,
        authorUserId: null,
        scheduledAt: new Date('2026-01-01T00:00:00.000Z'),
        occurredAt: null,
        recurrenceEnd: null,
        deletedAt: new Date('2026-09-02T00:00:00.000Z'),
      }
      const em = buildFakeEm(existing)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.create')

      await handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson()), ctx } as never)

      expect(em.create).not.toHaveBeenCalled()
      expect(existing.deletedAt).toBeNull()
      expectRevivedDates(existing)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('keeps null and omitted historical date fields as null on create redo', async () => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.create')

      await handler.redo!({
        logEntry: buildCreateLogEntry(buildSnapshotJson({ scheduledAt: null, occurredAt: null })),
        ctx,
      } as never)

      const createdData = em.create.mock.calls[0][1]
      expect(createdData.scheduledAt).toBeNull()
      expect(createdData.occurredAt).toBeNull()
      expect(createdData.recurrenceEnd).toBeNull()
    })

    it.each(['scheduledAt', 'occurredAt', 'recurrenceEnd'] as const)(
      'throws on an unparsable %s string during create redo before flushing',
      async (field) => {
        const em = buildFakeEm(null)
        const { ctx } = buildCtx(em)
        const handler = getHandler('customers.interactions.create')
        const snapshot = buildSnapshotJson({
          scheduledAt: SCHEDULED_AT_ISO,
          occurredAt: OCCURRED_AT_ISO,
          recurrenceEnd: RECURRENCE_END_ISO,
          [field]: 'not-a-valid-date',
        })

        await expect(
          handler.redo!({ logEntry: buildCreateLogEntry(snapshot), ctx } as never),
        ).rejects.toThrow(`[internal] Invalid ${field} snapshot date: not-a-valid-date`)
        expect(em.flush).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['empty object', { resourceId: INTERACTION_ID, commandPayload: { undo: { after: {} } } }],
      ['array interaction payload', { resourceId: INTERACTION_ID, commandPayload: { undo: { after: { interaction: [] } } } }],
    ])('throws 400 CrudHttpError when redo snapshot is malformed (%s)', async (_label, logEntry) => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.create')

      const promise = handler.redo!({ logEntry, ctx } as never)
      await expect(promise).rejects.toBeInstanceOf(CrudHttpError)
      await expect(promise).rejects.toMatchObject({ status: 400 })
      expect(em.flush).not.toHaveBeenCalled()
    })
  })

  describe('legacy create redo adapters', () => {
    it('customers.activities.create redo delegates to interaction create redo and revives serialized dates', async () => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.activities.create')

      const result = await handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson()), ctx } as never)

      expect(result).toEqual({ activityId: INTERACTION_ID })
      expect(em.create).toHaveBeenCalledTimes(1)
      expectRevivedDates(em.create.mock.calls[0][1])
    })

    it('customers.todos.create redo delegates to interaction create redo and revives serialized dates', async () => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.todos.create')

      const result = await handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson()), ctx } as never)

      expect(result).toEqual({ linkId: INTERACTION_ID, todoId: INTERACTION_ID })
      expect(em.create).toHaveBeenCalledTimes(1)
      expectRevivedDates(em.create.mock.calls[0][1])
    })
  })

  describe('customers.interactions.update undo', () => {
    it('assigns revived Date values on an existing interaction', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        visibility: null,
        authorUserId: null,
        scheduledAt: new Date('2026-09-02T00:00:00.000Z'),
        occurredAt: null,
        recurrenceEnd: null,
      }
      const em = buildFakeEm(existing)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.update')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(em.create).not.toHaveBeenCalled()
      expectRevivedDates(existing)
    })

    it('re-creates a missing interaction with revived Date values', async () => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.update')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(em.create).toHaveBeenCalledTimes(1)
      expectRevivedDates(em.create.mock.calls[0][1])
    })

    it('clears recurrenceEnd to null when a historical update snapshot omits recurrenceEnd', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        visibility: null,
        authorUserId: null,
        scheduledAt: new Date('2026-09-02T00:00:00.000Z'),
        occurredAt: new Date('2026-09-02T01:00:00.000Z'),
        recurrenceEnd: new Date(RECURRENCE_END_ISO),
      }
      const em = buildFakeEm(existing)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.update')

      await handler.undo!({
        logEntry: buildUndoLogEntry(buildSnapshotJson({ scheduledAt: SCHEDULED_AT_ISO, occurredAt: null })),
        ctx,
      } as never)

      expect(existing.scheduledAt).toBeInstanceOf(Date)
      expect((existing.scheduledAt as Date).toISOString()).toBe(SCHEDULED_AT_ISO)
      expect(existing.occurredAt).toBeNull()
      expect(existing.recurrenceEnd).toBeNull()
    })
  })

  describe('customers.interactions.complete undo', () => {
    it('restores occurredAt as a Date and emits reverted lifecycle event', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        status: 'done',
        visibility: null,
        authorUserId: null,
        occurredAt: new Date('2026-09-05T12:00:00.000Z'),
      }
      const em = buildFakeEm(existing)
      const { ctx, eventBus } = buildCtx(em)
      const handler = getHandler('customers.interactions.complete')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(existing.status).toBe('planned')
      expect(existing.occurredAt).toBeInstanceOf(Date)
      expect((existing.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
      expect(eventBus.emitEvent).toHaveBeenCalledWith(
        'customers.interaction.reverted',
        expect.objectContaining({ id: INTERACTION_ID, occurredAt: OCCURRED_AT_ISO }),
        expect.anything(),
      )
    })
  })

  describe('customers.interactions.cancel undo', () => {
    it('restores status and emits reverted lifecycle event with ISO occurredAt from revived Date', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        status: 'canceled',
        visibility: null,
        authorUserId: null,
        occurredAt: new Date(OCCURRED_AT_ISO),
      }
      const em = buildFakeEm(existing)
      const { ctx, eventBus } = buildCtx(em)
      const handler = getHandler('customers.interactions.cancel')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(existing.status).toBe('planned')
      expect(eventBus.emitEvent).toHaveBeenCalledWith(
        'customers.interaction.reverted',
        expect.objectContaining({ id: INTERACTION_ID, occurredAt: OCCURRED_AT_ISO }),
        expect.anything(),
      )
    })
  })

  describe('customers.interactions.delete undo', () => {
    it('re-creates a deleted interaction with revived Date values', async () => {
      const em = buildFakeEm(null)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.delete')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(em.create).toHaveBeenCalledTimes(1)
      expectRevivedDates(em.create.mock.calls[0][1])
    })

    it('restores a soft-deleted interaction row in place with revived Date values', async () => {
      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        visibility: null,
        authorUserId: null,
        scheduledAt: new Date('2026-01-01T00:00:00.000Z'),
        occurredAt: null,
        recurrenceEnd: null,
        deletedAt: new Date('2026-09-02T00:00:00.000Z'),
      }
      const em = buildFakeEm(existing)
      const { ctx } = buildCtx(em)
      const handler = getHandler('customers.interactions.delete')

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson()), ctx } as never)

      expect(em.create).not.toHaveBeenCalled()
      expect(existing.deletedAt).toBeNull()
      expectRevivedDates(existing)
    })

    it('normalizes null and omitted date fields to null on delete undo (re-create and in-place restore)', async () => {
      const recreateEm = buildFakeEm(null)
      const { ctx: recreateCtx } = buildCtx(recreateEm)
      const handler = getHandler('customers.interactions.delete')

      await handler.undo!({
        logEntry: buildUndoLogEntry(buildSnapshotJson({})),
        ctx: recreateCtx,
      } as never)

      const createdData = recreateEm.create.mock.calls[0][1]
      expect(createdData.scheduledAt).toBeNull()
      expect(createdData.occurredAt).toBeNull()
      expect(createdData.recurrenceEnd).toBeNull()

      const existing: Record<string, unknown> = {
        id: INTERACTION_ID,
        organizationId: ORGANIZATION_ID,
        tenantId: TENANT_ID,
        entity: { id: ENTITY_ID },
        interactionType: 'meeting',
        visibility: null,
        authorUserId: null,
        scheduledAt: new Date(SCHEDULED_AT_ISO),
        occurredAt: new Date(OCCURRED_AT_ISO),
        recurrenceEnd: new Date(RECURRENCE_END_ISO),
        deletedAt: new Date('2026-09-02T00:00:00.000Z'),
      }
      const restoreEm = buildFakeEm(existing)
      const { ctx: restoreCtx } = buildCtx(restoreEm)

      await handler.undo!({
        logEntry: buildUndoLogEntry(buildSnapshotJson({})),
        ctx: restoreCtx,
      } as never)

      expect(restoreEm.create).not.toHaveBeenCalled()
      expect(existing.deletedAt).toBeNull()
      expect(existing.scheduledAt).toBeNull()
      expect(existing.occurredAt).toBeNull()
      expect(existing.recurrenceEnd).toBeNull()
    })
  })
})
