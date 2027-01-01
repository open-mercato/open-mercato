jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
  setCustomFieldsIfAny: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(
    async (
      em: { findOne: (entity: unknown, filters: Record<string, unknown>) => Promise<unknown> },
      entity: unknown,
      filters: Record<string, unknown>,
    ) => em.findOne(entity, filters),
  ),
}))

import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  StaffTeamMember,
  StaffTeamMemberActivity,
  StaffTeamMemberComment,
} from '../../data/entities'
import { requireAuthorUserInScope } from '../shared'
import '../activities'
import '../comments'

type Kind = 'activity' | 'comment'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '88888888-8888-4888-8888-888888888888'
const memberId = '33333333-3333-4333-8333-333333333333'
const recordId = '44444444-4444-4444-8444-444444444444'
const authorId = '55555555-5555-4555-8555-555555555555'
const actorId = '66666666-6666-4666-8666-666666666666'
const targetId = '77777777-7777-4777-8777-777777777777'

const commandIds: Record<Kind, { create: string; update: string }> = {
  activity: {
    create: 'staff.team-member-activities.create',
    update: 'staff.team-member-activities.update',
  },
  comment: {
    create: 'staff.team-member-comments.create',
    update: 'staff.team-member-comments.update',
  },
}

type MockUser = {
  id: string
  tenantId: string | null
  organizationId: string | null
  deletedAt: Date | null
}

function harness(kind: Kind, auth: Record<string, unknown> = {}, users: MockUser[] = []) {
  const member = Object.assign(new StaffTeamMember(), {
    id: memberId,
    tenantId,
    organizationId,
    deletedAt: null,
  })
  const record =
    kind === 'activity'
      ? Object.assign(new StaffTeamMemberActivity(), {
          id: recordId,
          tenantId,
          organizationId,
          member,
          activityType: 'note',
          body: 'Original',
          authorUserId: authorId,
        })
      : Object.assign(new StaffTeamMemberComment(), {
          id: recordId,
          tenantId,
          organizationId,
          member,
          body: 'Original',
          authorUserId: authorId,
        })
  const created: Record<string, unknown>[] = []
  const entityType = kind === 'activity' ? StaffTeamMemberActivity : StaffTeamMemberComment
  const em = {
    findOne: jest.fn(async (type: unknown, filters: Record<string, unknown>) => {
      if (type === StaffTeamMember) return member
      if (type === entityType) return record
      if (type === User) {
        return (
          users.find((user) =>
            Object.entries(filters).every(([key, value]) => user[key as keyof MockUser] === value),
          ) ?? null
        )
      }
      return null
    }),
    create: jest.fn((_type: unknown, data: Record<string, unknown>) => {
      const entity = { id: recordId, ...data }
      created.push(entity)
      return entity
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: () => em,
  }
  const ctx = {
    auth: { sub: actorId, tenantId, orgId: organizationId, ...auth },
    selectedOrganizationId: organizationId,
    container: { resolve: (key: string) => (key === 'em' ? em : {}) },
  } as unknown as CommandRuntimeContext
  return { em, ctx, record, created }
}

function getCommand(kind: Kind, op: 'create' | 'update'): CommandHandler {
  return commandRegistry.get(commandIds[kind][op]) as CommandHandler
}

function createInput(kind: Kind, extra: Record<string, unknown> = {}) {
  return {
    tenantId,
    organizationId,
    entityId: memberId,
    ...(kind === 'activity' ? { activityType: 'note' } : {}),
    body: 'Hello',
    ...extra,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('requireAuthorUserInScope', () => {
  it('fails closed when tenantId or organizationId is missing', async () => {
    const em = { findOne: jest.fn() }
    await expect(
      requireAuthorUserInScope(em as never, targetId, { tenantId: null, organizationId }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      requireAuthorUserInScope(em as never, targetId, { tenantId, organizationId: null }),
    ).rejects.toMatchObject({ status: 400 })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })
})

describe.each<Kind>(['activity', 'comment'])('staff team-member %s authorUserId scope (#13690)', (kind) => {
  describe('create', () => {
    it('accepts an in-scope user for a super-admin', async () => {
      const { em, ctx, created } = harness(kind, { isSuperAdmin: true }, [
        { id: targetId, tenantId, organizationId, deletedAt: null },
      ])
      await getCommand(kind, 'create').execute(createInput(kind, { authorUserId: targetId }), ctx)
      expect(created[0]).toMatchObject({ authorUserId: targetId })
      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        User,
        { id: targetId, tenantId, deletedAt: null },
        undefined,
        { tenantId, organizationId },
      )
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('accepts a same-tenant user with another home organization (tenant-wide attribution)', async () => {
      const { ctx, created } = harness(kind, { isSuperAdmin: true }, [
        { id: targetId, tenantId, organizationId: otherOrganizationId, deletedAt: null },
      ])
      await getCommand(kind, 'create').execute(createInput(kind, { authorUserId: targetId }), ctx)
      expect(created[0]).toMatchObject({ authorUserId: targetId })
    })

    it.each<[string, MockUser[]]>([
      ['other tenant', [{ id: targetId, tenantId: otherTenantId, organizationId: otherOrganizationId, deletedAt: null }]],
      ['null tenant', [{ id: targetId, tenantId: null, organizationId: null, deletedAt: null }]],
      ['soft-deleted user', [{ id: targetId, tenantId, organizationId, deletedAt: new Date() }]],
      ['missing user', []],
    ])('rejects super-admin create with %s authorUserId before persisting', async (_label, users) => {
      const { em, ctx } = harness(kind, { isSuperAdmin: true }, users)
      await expect(
        getCommand(kind, 'create').execute(createInput(kind, { authorUserId: targetId }), ctx),
      ).rejects.toMatchObject({ status: 400 })
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it.each<[string, Record<string, unknown>, string | null]>([
      ['non-super-admin user', {}, actorId],
      ['API key', { isApiKey: true }, null],
      ['super-admin API key', { isSuperAdmin: true, isApiKey: true }, null],
    ])('ignores supplied out-of-scope authorUserId for %s', async (_label, auth, expectedAuthor) => {
      const { em, ctx, created } = harness(kind, auth, [])
      await getCommand(kind, 'create').execute(createInput(kind, { authorUserId: targetId }), ctx)
      expect(created[0]).toMatchObject({ authorUserId: expectedAuthor })
      expect(jest.mocked(findOneWithDecryption).mock.calls.some(([, entity]) => entity === User)).toBe(false)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })
  })

  describe('update', () => {
    it('accepts an in-scope user on super-admin reassignment', async () => {
      const { em, ctx, record } = harness(kind, { isSuperAdmin: true }, [
        { id: targetId, tenantId, organizationId, deletedAt: null },
      ])
      await getCommand(kind, 'update').execute({ id: recordId, authorUserId: targetId }, ctx)
      expect(record.authorUserId).toBe(targetId)
      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        User,
        { id: targetId, tenantId, deletedAt: null },
        undefined,
        { tenantId, organizationId },
      )
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('accepts a same-tenant user with another home organization on update', async () => {
      const { ctx, record } = harness(kind, { isSuperAdmin: true }, [
        { id: targetId, tenantId, organizationId: otherOrganizationId, deletedAt: null },
      ])
      await getCommand(kind, 'update').execute({ id: recordId, authorUserId: targetId }, ctx)
      expect(record.authorUserId).toBe(targetId)
    })

    it.each<[string, MockUser[]]>([
      ['other tenant', [{ id: targetId, tenantId: otherTenantId, organizationId: otherOrganizationId, deletedAt: null }]],
      ['null tenant', [{ id: targetId, tenantId: null, organizationId: null, deletedAt: null }]],
      ['soft-deleted user', [{ id: targetId, tenantId, organizationId, deletedAt: new Date() }]],
      ['missing user', []],
    ])('rejects update with %s authorUserId before mutation', async (_label, users) => {
      const { em, ctx, record } = harness(kind, { isSuperAdmin: true }, users)
      await expect(
        getCommand(kind, 'update').execute({ id: recordId, body: 'Must not persist', authorUserId: targetId }, ctx),
      ).rejects.toMatchObject({ status: 400 })
      expect(record).toMatchObject({ body: 'Original', authorUserId: authorId })
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('preserves an unchanged historical author without querying User', async () => {
      const { em, ctx, record } = harness(kind, { isSuperAdmin: true }, [])
      await getCommand(kind, 'update').execute({ id: recordId, body: 'Edited', authorUserId: authorId }, ctx)
      expect(record).toMatchObject({ body: 'Edited', authorUserId: authorId })
      expect(jest.mocked(findOneWithDecryption).mock.calls.some(([, entity]) => entity === User)).toBe(false)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('rejects out-of-scope authorUserId for non-super-admin caller until #13212 lands', async () => {
      const { em, ctx, record } = harness(kind, {}, [
        { id: targetId, tenantId: otherTenantId, organizationId: otherOrganizationId, deletedAt: null },
      ])
      await expect(
        getCommand(kind, 'update').execute({ id: recordId, body: 'Denied', authorUserId: targetId }, ctx),
      ).rejects.toMatchObject({ status: 400 })
      expect(record).toMatchObject({ body: 'Original', authorUserId: authorId })
      expect(em.flush).not.toHaveBeenCalled()
    })
  })
})
