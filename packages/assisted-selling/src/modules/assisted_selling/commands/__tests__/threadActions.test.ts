const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('../../lib/settings', () => ({ resolveEffectiveAssistedSellingSettings: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options?: unknown) =>
    em.findOne(entity, where, options),
  ),
}))

import { LockMode } from '@mikro-orm/core'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AssistedSellingParticipant, AssistedSellingThread } from '../../data/entities'
import { resolveEffectiveAssistedSellingSettings } from '../../lib/settings'
import { ORG_A, ORG_B, STORE, TENANT_A, TENANT_B, participant, thread } from '../../lib/__tests__/conversationStore'
import { assignThreadCommand, joinThreadCommand, leaveThreadCommand } from '../threads'
import {
  OTHER_REP_ID,
  REP_ID,
  THREAD_ID,
  createActionStore,
  makeActionCtx,
  makeRbac,
  participantUniqueViolation,
  settings,
  withApiKeyAuth,
} from './actionStore'

const resolveSettingsMock = resolveEffectiveAssistedSellingSettings as jest.MockedFunction<typeof resolveEffectiveAssistedSellingSettings>

const VERSION = '2026-12-01T10:00:00.000Z'
const repUser = { id: REP_ID, tenantId: TENANT_A, deletedAt: null, name: 'Rep One' }
const otherRepUser = { id: OTHER_REP_ID, tenantId: TENANT_A, deletedAt: null, name: 'Rep Two' }
const input = { tenantId: TENANT_A, organizationIds: [ORG_A], threadId: THREAD_ID }

function repParticipant(extra: Record<string, unknown> = {}) {
  return participant('66666666-6666-4666-8666-666666666666', THREAD_ID, { actorType: 'rep', actorId: REP_ID, displayName: 'Rep One', ...extra })
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.catch((err: unknown) => err)
  expect(isCrudHttpError(error)).toBe(true)
  return error as { status: number; body: Record<string, unknown> }
}

beforeEach(() => {
  mockEmit.mockClear()
  resolveSettingsMock.mockReset()
  resolveSettingsMock.mockResolvedValue(settings('rep'))
})

describe('thread lookup shared by every action', () => {
  it.each([
    ['joinThreadCommand', () => joinThreadCommand],
    ['leaveThreadCommand', () => leaveThreadCommand],
  ])('%s answers 404 for an erased, foreign-organization or unknown thread', async (_name, command) => {
    for (const row of [thread(THREAD_ID, { deletedAt: new Date() }), thread(THREAD_ID, { organizationId: ORG_B }), thread('00000000-0000-4000-8000-000000000000')]) {
      const store = createActionStore({ threads: [row], users: [repUser] })
      const error = await rejection(command().execute(input, makeActionCtx({ em: store.em })))
      expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found', error: 'assisted_selling.errors.thread_not_found' } })
    }
  })

  it('answers 404 without reading when the caller has no organization', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const error = await rejection(joinThreadCommand.execute({ ...input, organizationIds: [] }, makeActionCtx({ em: store.em })))
    expect(error.status).toBe(404)
    expect(store.em.findOne).not.toHaveBeenCalled()
  })

  it('refuses a cross-tenant input', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const error = await rejection(joinThreadCommand.execute({ ...input, tenantId: TENANT_B }, makeActionCtx({ em: store.em })))
    expect(error.status).toBe(404)
  })

  it('checks the feature in the thread organization, not the caller selected one, and accepts wildcards', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { organizationId: ORG_B })], users: [repUser] })
    const rbac = makeRbac(['assisted_selling.*'])
    await joinThreadCommand.execute({ ...input, organizationIds: [ORG_A, ORG_B] }, makeActionCtx({ em: store.em, rbac }))
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(REP_ID, ['assisted_selling.threads.participate'], { tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('answers 404 before 403 and 403 without the feature, writing nothing', async () => {
    const missing = createActionStore({ threads: [] })
    expect((await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: missing.em, rbac: makeRbac([]) })))).status).toBe(404)

    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const error = await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: store.em, rbac: makeRbac(['assisted_selling.threads.view']) })))
    expect(error.status).toBe(403)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
  })
})

describe('assisted_selling.thread.join', () => {
  it('joins a rep for the first time, assigns the unassigned thread and emits after commit', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })

    const result = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toEqual({ threadId: THREAD_ID, participantId: expect.any(String), alreadyJoined: false, assignedActorId: REP_ID })
    expect(store.rows(AssistedSellingParticipant)).toEqual([
      expect.objectContaining({ actorType: 'rep', actorId: REP_ID, displayName: 'Rep One', organizationId: ORG_A, leftAt: null }),
    ])
    const [row] = store.rows(AssistedSellingThread)
    expect(row.assignedActorId).toBe(REP_ID)
    expect((row.updatedAt as Date).getTime()).toBeGreaterThan(new Date(VERSION).getTime())
    expect(store.em.commit).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledWith(
      'assisted_selling.participant.joined',
      { threadId: THREAD_ID, participantId: result.participantId, tenantId: TENANT_A, organizationId: ORG_A },
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
    expect(resolveSettingsMock).toHaveBeenCalledWith(store.em, { tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE })
  })

  it('locks the thread row before it reads the participant', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })

    await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    const calls = store.em.findOne.mock.calls
    const lockIndex = calls.findIndex((call) => (call[2] as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE)
    const participantIndex = calls.findIndex((call) => call[0] === AssistedSellingParticipant)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(calls[lockIndex][1]).toEqual({ id: THREAD_ID, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null })
    expect(calls[lockIndex][2]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(participantIndex).toBeGreaterThan(lockIndex)
  })

  it('keeps an existing assignee', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { assignedActorId: OTHER_REP_ID })], users: [repUser] })
    const result = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))
    expect(result.assignedActorId).toBe(OTHER_REP_ID)
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBe(OTHER_REP_ID)
  })

  it('answers alreadyJoined for a present rep and writes and emits nothing', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [repParticipant()], users: [repUser] })

    const result = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toMatchObject({ alreadyJoined: true, participantId: '66666666-6666-4666-8666-666666666666', assignedActorId: null })
    expect(store.rows(AssistedSellingThread)[0].updatedAt).toEqual(new Date(VERSION))
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBeNull()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('rejoins a rep who left: clears leftAt and emits participant.joined again', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [repParticipant({ leftAt: new Date(VERSION) })], users: [repUser] })

    const result = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toMatchObject({ alreadyJoined: false, participantId: '66666666-6666-4666-8666-666666666666' })
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(1)
    expect(store.rows(AssistedSellingParticipant)[0].leftAt).toBeNull()
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.participant.joined'])
  })

  it('answers 409 assisted_selling_unavailable under mode off', async () => {
    resolveSettingsMock.mockResolvedValue(settings('off'))
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const error = await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'assisted_selling_unavailable' } })
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 409 thread_closed on a closed thread', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed', closedAt: new Date() })], users: [repUser] })
    const error = await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_closed', error: 'assisted_selling.errors.thread_closed' } })
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
  })

  it('answers 404 and writes nothing when the thread is erased between the lookup and the lock', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    store.beforeNextLock(() => {
      store.rows(AssistedSellingThread)[0].deletedAt = new Date()
    })
    const error = await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error.status).toBe(404)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(store.em.rollback).toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 409 thread_closed when the sweeper closed the thread before the lock', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    store.beforeNextLock(() => {
      store.rows(AssistedSellingThread)[0].status = 'closed'
    })
    const error = await rejection(joinThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_closed' } })
  })

  it('answers a lost first-join race with the winner as alreadyJoined, reading it with the organization predicate', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const violation = participantUniqueViolation()
    store.em.flush.mockImplementationOnce(async () => {
      throw violation
    })
    store.afterNextRollback(() => {
      store.rows(AssistedSellingParticipant).splice(0, store.rows(AssistedSellingParticipant).length, repParticipant({ id: 'winner-participant' }))
      store.rows(AssistedSellingThread)[0].assignedActorId = REP_ID
    })

    const result = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toEqual({ threadId: THREAD_ID, participantId: 'winner-participant', alreadyJoined: true, assignedActorId: REP_ID })
    const winnerRead = store.em.findOne.mock.calls.filter((call) => call[0] === AssistedSellingParticipant).at(-1)
    expect(winnerRead?.[1]).toMatchObject({ tenantId: TENANT_A, organizationId: ORG_A, threadId: THREAD_ID, actorType: 'rep', actorId: REP_ID })
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('rethrows any other flush error', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const other = Object.assign(new Error('duplicate key value violates unique constraint "something_else"'), { code: '23505', constraint: 'something_else' })
    store.failNextFlush(other)
    const error = await joinThreadCommand.execute(input, makeActionCtx({ em: store.em })).catch((err: unknown) => err)
    expect(error).toBe(other)
  })
})

describe('assisted_selling.thread.leave', () => {
  it('sets leftAt, bumps the thread updatedAt in the same transaction and emits participant.left', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [repParticipant()] })

    const result = await leaveThreadCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toEqual({ threadId: THREAD_ID, alreadyLeft: false })
    expect(store.rows(AssistedSellingParticipant)[0].leftAt).toEqual(expect.any(Date))
    expect(store.rows(AssistedSellingThread)[0].updatedAt).toEqual(store.rows(AssistedSellingParticipant)[0].leftAt)
    expect(store.em.commit).toHaveBeenCalledTimes(1)
    expect(store.lockCalls()).toHaveLength(1)
    expect(mockEmit).toHaveBeenCalledWith(
      'assisted_selling.participant.left',
      { threadId: THREAD_ID, participantId: '66666666-6666-4666-8666-666666666666', tenantId: TENANT_A, organizationId: ORG_A },
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
  })

  it('never changes the assignee', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { assignedActorId: REP_ID })], participants: [repParticipant()] })
    await leaveThreadCommand.execute(input, makeActionCtx({ em: store.em }))
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBe(REP_ID)
  })

  it.each([
    ['a caller who never joined', []],
    ['a caller who already left', [repParticipant({ leftAt: new Date(VERSION) })]],
    ['a participant in another organization', [repParticipant({ organizationId: ORG_B })]],
  ])('answers alreadyLeft for %s', async (_label, participants) => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants })
    const result = await leaveThreadCommand.execute(input, makeActionCtx({ em: store.em }))
    expect(result).toEqual({ threadId: THREAD_ID, alreadyLeft: true })
    expect(store.rows(AssistedSellingThread)[0].updatedAt).toEqual(new Date(VERSION))
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('works on a closed thread', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed' })], participants: [repParticipant()] })
    expect(await leaveThreadCommand.execute(input, makeActionCtx({ em: store.em }))).toEqual({ threadId: THREAD_ID, alreadyLeft: false })
  })
})

describe('assisted_selling.thread.assign', () => {
  it('requires a version and answers 400 version_required before the lock or any write', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const error = await rejection(assignThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 400, body: { code: 'version_required', error: 'assisted_selling.errors.version_required' } })
    expect(store.lockCalls()).toHaveLength(0)
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('answers 404 for an erased thread even without a version', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { deletedAt: new Date() })] })
    const error = await rejection(assignThreadCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found' } })
  })

  it('assigns the caller when actorId is omitted, re-locks and re-checks the version', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })

    const result = await assignThreadCommand.execute({ ...input, updatedAt: VERSION }, makeActionCtx({ em: store.em }))

    expect(result).toEqual({ threadId: THREAD_ID, organizationId: ORG_A, assignedActorId: REP_ID, updatedAt: expect.any(String) })
    expect(store.rows(AssistedSellingThread)[0]).toMatchObject({ assignedActorId: REP_ID, updatedAt: new Date(result.updatedAt) })
    expect(store.lockCalls()).toHaveLength(1)
  })

  it('returns the version the flush stored, so the next assign with it succeeds', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const flushed = new Date('2026-12-01T10:05:00.000Z')
    store.em.flush.mockImplementationOnce(async () => {
      store.rows(AssistedSellingThread)[0].updatedAt = flushed
    })

    const first = await assignThreadCommand.execute({ ...input, updatedAt: VERSION }, makeActionCtx({ em: store.em }))
    expect(first.updatedAt).toBe(flushed.toISOString())

    const second = await assignThreadCommand.execute({ ...input, updatedAt: first.updatedAt }, makeActionCtx({ em: store.em }))
    expect(second.assignedActorId).toBe(REP_ID)
  })

  it('reads the version from the optimistic-lock header when the body has none', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const request = new Request('http://localhost', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': VERSION } })
    const result = await assignThreadCommand.execute(input, makeActionCtx({ em: store.em, request }))
    expect(result.assignedActorId).toBe(REP_ID)
  })

  it('answers 409 for a stale version and writes nothing', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const error = await rejection(assignThreadCommand.execute({ ...input, updatedAt: '2026-11-30T10:00:00.000Z' }, makeActionCtx({ em: store.em })))
    expect(error.status).toBe(409)
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBeNull()
  })

  it('re-checks the version under the row lock: an assign that committed in between wins', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    store.beforeNextLock(() => {
      Object.assign(store.rows(AssistedSellingThread)[0], { assignedActorId: OTHER_REP_ID, updatedAt: new Date('2026-12-01T10:00:01.000Z') })
    })

    const error = await rejection(assignThreadCommand.execute({ ...input, updatedAt: VERSION }, makeActionCtx({ em: store.em })))

    expect(error.status).toBe(409)
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).not.toBe(REP_ID)
    expect(store.em.rollback).toHaveBeenCalled()
  })

  it('assigns another granted staff user, checked in the thread organization', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { organizationId: ORG_B })], users: [otherRepUser] })
    const rbac = makeRbac(['assisted_selling.*'])

    const result = await assignThreadCommand.execute(
      { ...input, organizationIds: [ORG_A, ORG_B], actorId: OTHER_REP_ID, updatedAt: VERSION },
      makeActionCtx({ em: store.em, rbac }),
    )

    expect(result.assignedActorId).toBe(OTHER_REP_ID)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(OTHER_REP_ID, ['assisted_selling.threads.participate'], { tenantId: TENANT_A, organizationId: ORG_B })
    const userRead = store.em.findOne.mock.calls.find((call) => call[0] === User)
    expect(userRead?.[1]).toEqual({ id: OTHER_REP_ID, tenantId: TENANT_A, deletedAt: null })
  })

  it.each([
    ['an unknown user', [], ['assisted_selling.*']],
    ['a user of another tenant', [{ ...otherRepUser, tenantId: TENANT_B }], ['assisted_selling.*']],
    ['a deleted user', [{ ...otherRepUser, deletedAt: new Date() }], ['assisted_selling.*']],
  ])('answers 400 invalid_assignee for %s', async (_label, users, grants) => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users })
    const error = await rejection(
      assignThreadCommand.execute({ ...input, actorId: OTHER_REP_ID, updatedAt: VERSION }, makeActionCtx({ em: store.em, rbac: makeRbac(grants) })),
    )
    expect(error).toMatchObject({ status: 400, body: { code: 'invalid_assignee', error: 'assisted_selling.errors.invalid_assignee' } })
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBeNull()
  })

  it('answers the same 400 invalid_assignee for a user without the participate grant', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [otherRepUser] })
    const rbac = {
      userHasAllFeatures: jest.fn(async (userId: string) => userId === REP_ID),
    }
    const error = await rejection(
      assignThreadCommand.execute({ ...input, actorId: OTHER_REP_ID, updatedAt: VERSION }, makeActionCtx({ em: store.em, rbac: rbac as never })),
    )
    expect(error).toMatchObject({ status: 400, body: { code: 'invalid_assignee' } })
  })

  it('works on a closed thread', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed' })] })
    const result = await assignThreadCommand.execute({ ...input, updatedAt: VERSION }, makeActionCtx({ em: store.em }))
    expect(result.assignedActorId).toBe(REP_ID)
  })

  it('builds an audit log with the assignee', async () => {
    const log = await assignThreadCommand.buildLog!({
      input: { ...input, updatedAt: VERSION },
      result: { threadId: THREAD_ID, organizationId: ORG_A, assignedActorId: OTHER_REP_ID, updatedAt: VERSION },
      ctx: makeActionCtx({ em: {} }),
    } as never)
    expect(log).toMatchObject({
      actionLabel: 'Assign conversation',
      resourceKind: 'assisted_selling.thread',
      resourceId: THREAD_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      changes: { assignedActorId: OTHER_REP_ID },
    })
  })
})

describe('API-key principals (D-AS3-2)', () => {
  it('joins as the user the key acts for, never the api_key subject', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })

    const result = await joinThreadCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: store.em }), REP_ID))

    expect(result.assignedActorId).toBe(REP_ID)
    expect(store.rows(AssistedSellingParticipant)).toEqual([expect.objectContaining({ actorType: 'rep', actorId: REP_ID })])
  })

  it('leaves as the user the key acts for', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [repParticipant()] })

    const result = await leaveThreadCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: store.em }), REP_ID))

    expect(result).toEqual({ threadId: THREAD_ID, alreadyLeft: false })
  })

  it('assigns the user the key acts for when actorId is omitted', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })

    const result = await assignThreadCommand.execute({ ...input, updatedAt: VERSION }, withApiKeyAuth(makeActionCtx({ em: store.em }), REP_ID))

    expect(result.assignedActorId).toBe(REP_ID)
  })

  it.each([
    ['join', () => joinThreadCommand, input],
    ['leave', () => leaveThreadCommand, input],
    ['assign', () => assignThreadCommand, { ...input, updatedAt: VERSION }],
  ] as const)('refuses %s by a key without a user with 403 and writes nothing', async (_name, command, commandInput) => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [repParticipant()], users: [repUser] })

    const error = await rejection(command().execute(commandInput, withApiKeyAuth(makeActionCtx({ em: store.em }), null)))

    expect(error.status).toBe(403)
    expect(error.body.code).toBe('forbidden')
    expect(store.em.begin).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
