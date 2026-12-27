/** @jest-environment node */

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { StaffTeamMember, StaffTeamMemberActivity } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
    setCustomFieldsIfAny: jest.fn().mockResolvedValue(undefined),
  }
})

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORGANIZATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ACTIVITY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const OCCURRED_AT_ISO = '2026-09-01T10:00:00.000Z'

const member = { id: MEMBER_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }

function buildSnapshotJson(occurredAt: string | null) {
  return {
    activity: {
      id: ACTIVITY_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      memberId: MEMBER_ID,
      activityType: 'training',
      subject: 'Safety briefing',
      body: null,
      occurredAt,
      authorUserId: null,
      appearanceIcon: null,
      appearanceColor: null,
    },
  }
}

function buildFakeEm(existingActivity: Record<string, unknown> | null) {
  return {
    flush: jest.fn().mockResolvedValue(undefined),
    persist: jest.fn(),
    remove: jest.fn(),
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === StaffTeamMember) return member
      if (entity === StaffTeamMemberActivity) return existingActivity
      return null
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
  }
}

function buildCtx(em: ReturnType<typeof buildFakeEm>): CommandRuntimeContext {
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return { fork: () => em }
        return {}
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID, isSuperAdmin: false },
    organizationScope: null,
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
  }
}

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function buildUndoLogEntry(before: ReturnType<typeof buildSnapshotJson>, after: ReturnType<typeof buildSnapshotJson> | null = null) {
  return roundTrip({
    resourceId: ACTIVITY_ID,
    commandPayload: { undo: { before, after } },
  })
}

function buildCreateLogEntry(
  after: ReturnType<typeof buildSnapshotJson>,
  source: 'commandPayload' | 'snapshotAfter' = 'commandPayload',
) {
  return roundTrip({
    resourceId: ACTIVITY_ID,
    ...(source === 'commandPayload'
      ? { commandPayload: { undo: { after } } }
      : { snapshotAfter: after }),
  })
}

describe('staff activity undo/redo snapshot date revival (#6473)', () => {
  beforeAll(async () => {
    commandRegistry.clear()
    await import('../activities')
  })

  describe('create redo', () => {
    it.each(['commandPayload', 'snapshotAfter'] as const)(
      're-creates a missing activity with occurredAt revived to Date from %s',
      async (source) => {
        const em = buildFakeEm(null)
        const handler = commandRegistry.get('staff.team-member-activities.create')!
        const logEntry = buildCreateLogEntry(buildSnapshotJson(OCCURRED_AT_ISO), source)
        const originalOccurredAt =
          source === 'commandPayload'
            ? (logEntry as { commandPayload: { undo: { after: { activity: { occurredAt: unknown } } } } }).commandPayload.undo.after.activity.occurredAt
            : (logEntry as { snapshotAfter: { activity: { occurredAt: unknown } } }).snapshotAfter.activity.occurredAt

        await handler.redo!({ logEntry, ctx: buildCtx(em) } as never)

        expect(em.create).toHaveBeenCalledTimes(1)
        const createdData = em.create.mock.calls[0][1]
        expect(createdData.occurredAt).toBeInstanceOf(Date)
        expect((createdData.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
        expect(originalOccurredAt).toBe(OCCURRED_AT_ISO)
      },
    )

    it('updates an existing activity with occurredAt revived to Date', async () => {
      const existing: Record<string, unknown> = { id: ACTIVITY_ID, occurredAt: new Date('2026-01-01T00:00:00.000Z') }
      const em = buildFakeEm(existing)
      const handler = commandRegistry.get('staff.team-member-activities.create')!

      await handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      expect(em.create).not.toHaveBeenCalled()
      expect(existing.occurredAt).toBeInstanceOf(Date)
      expect((existing.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
    })

    it('keeps a null occurredAt null on create redo', async () => {
      const em = buildFakeEm(null)
      const handler = commandRegistry.get('staff.team-member-activities.create')!

      await handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson(null)), ctx: buildCtx(em) } as never)

      expect(em.create.mock.calls[0][1].occurredAt).toBeNull()
    })

    it('throws on an unparsable occurredAt string during create redo', async () => {
      const em = buildFakeEm(null)
      const handler = commandRegistry.get('staff.team-member-activities.create')!

      await expect(
        handler.redo!({ logEntry: buildCreateLogEntry(buildSnapshotJson('not-a-valid-date')), ctx: buildCtx(em) } as never),
      ).rejects.toThrow('[internal] Invalid occurredAt snapshot date: not-a-valid-date')
      expect(em.flush).not.toHaveBeenCalled()
    })
  })

  describe('create undo', () => {
    it('removes an existing activity when after snapshot carries an ISO occurredAt string', async () => {
      const existing: Record<string, unknown> = { id: ACTIVITY_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }
      const em = buildFakeEm(existing)
      const handler = commandRegistry.get('staff.team-member-activities.create')!

      await handler.undo!({ logEntry: buildCreateLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      expect(em.remove).toHaveBeenCalledWith(existing)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })
  })

  describe('update undo', () => {
    it('assigns occurredAt as a Date when undoing an update on an existing activity', async () => {
      const existing: Record<string, unknown> = { id: ACTIVITY_ID, occurredAt: new Date('2026-09-02T00:00:00.000Z') }
      const em = buildFakeEm(existing)
      const handler = commandRegistry.get('staff.team-member-activities.update')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      expect(existing.occurredAt).toBeInstanceOf(Date)
      expect((existing.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
    })

    it('re-creates a missing activity with occurredAt as a Date when undoing an update', async () => {
      const em = buildFakeEm(null)
      const handler = commandRegistry.get('staff.team-member-activities.update')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      const createdData = em.create.mock.calls[0][1]
      expect(createdData.occurredAt).toBeInstanceOf(Date)
      expect((createdData.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
    })

    it('keeps a null occurredAt null when undoing an update', async () => {
      const existing: Record<string, unknown> = { id: ACTIVITY_ID, occurredAt: new Date() }
      const em = buildFakeEm(existing)
      const handler = commandRegistry.get('staff.team-member-activities.update')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(null)), ctx: buildCtx(em) } as never)

      expect(existing.occurredAt).toBeNull()
    })
  })

  describe('delete undo', () => {
    it('re-creates a deleted activity with occurredAt as a Date', async () => {
      const em = buildFakeEm(null)
      const handler = commandRegistry.get('staff.team-member-activities.delete')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      const createdData = em.create.mock.calls[0][1]
      expect(createdData.occurredAt).toBeInstanceOf(Date)
      expect((createdData.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
    })

    it('updates an existing activity with occurredAt as a Date when undoing a delete', async () => {
      const existing: Record<string, unknown> = { id: ACTIVITY_ID, occurredAt: new Date('2026-09-02T00:00:00.000Z') }
      const em = buildFakeEm(existing)
      const handler = commandRegistry.get('staff.team-member-activities.delete')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(OCCURRED_AT_ISO)), ctx: buildCtx(em) } as never)

      expect(em.create).not.toHaveBeenCalled()
      expect(existing.occurredAt).toBeInstanceOf(Date)
      expect((existing.occurredAt as Date).toISOString()).toBe(OCCURRED_AT_ISO)
    })

    it('keeps a null occurredAt null when undoing a delete', async () => {
      const em = buildFakeEm(null)
      const handler = commandRegistry.get('staff.team-member-activities.delete')!

      await handler.undo!({ logEntry: buildUndoLogEntry(buildSnapshotJson(null)), ctx: buildCtx(em) } as never)

      expect(em.create.mock.calls[0][1].occurredAt).toBeNull()
    })
  })
})
