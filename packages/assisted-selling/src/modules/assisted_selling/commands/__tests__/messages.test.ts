const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('../../lib/settings', () => ({ resolveEffectiveAssistedSellingSettings: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options?: unknown) =>
    em.findOne(entity, where, options),
  ),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingThread } from '../../data/entities'
import { resolveEffectiveAssistedSellingSettings } from '../../lib/settings'
import { ORG_A, ORG_B, TENANT_A, participant, thread } from '../../lib/__tests__/conversationStore'
import { postMessageCommand } from '../messages'
import { REP_ID, THREAD_ID, createActionStore, makeActionCtx, makeRbac, participantUniqueViolation, settings, withApiKeyAuth } from './actionStore'

const resolveSettingsMock = resolveEffectiveAssistedSellingSettings as jest.MockedFunction<typeof resolveEffectiveAssistedSellingSettings>

const VERSION = '2026-12-01T10:00:00.000Z'
const PARTICIPANT_ID = '66666666-6666-4666-8666-666666666666'
const repUser = { id: REP_ID, tenantId: TENANT_A, deletedAt: null, name: 'Rep One' }
const input = { tenantId: TENANT_A, organizationIds: [ORG_A], threadId: THREAD_ID, body: 'Four more units get the tier price' }

function joinedRep(extra: Record<string, unknown> = {}) {
  return participant(PARTICIPANT_ID, THREAD_ID, { actorType: 'rep', actorId: REP_ID, displayName: 'Rep One', ...extra })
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

describe('assisted_selling.message.post', () => {
  it('posts as a joined rep, bumps the thread and emits message.posted with the scope options', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })

    const result = await postMessageCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toEqual({ threadId: THREAD_ID, messageId: expect.any(String), participantId: PARTICIPANT_ID, joined: false })
    expect(store.rows(AssistedSellingMessage)).toEqual([
      expect.objectContaining({ id: result.messageId, participantId: PARTICIPANT_ID, body: input.body, bodyFormat: 'text', organizationId: ORG_A }),
    ])
    const [row] = store.rows(AssistedSellingThread)
    expect(row.lastActivityAt).toEqual(row.updatedAt)
    expect((row.updatedAt as Date).getTime()).toBeGreaterThan(new Date(VERSION).getTime())
    expect(store.lockCalls()).toHaveLength(1)
    expect(mockEmit.mock.calls).toEqual([
      [
        'assisted_selling.message.posted',
        { threadId: THREAD_ID, messageId: result.messageId, tenantId: TENANT_A, organizationId: ORG_A },
        { tenantId: TENANT_A, organizationId: ORG_A },
      ],
    ])
    expect(JSON.stringify(mockEmit.mock.calls)).not.toContain(input.body)
  })

  it('joins a rep who has not joined through the join path first, once', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })

    const result = await postMessageCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result.joined).toBe(true)
    expect(store.rows(AssistedSellingParticipant)).toEqual([expect.objectContaining({ id: result.participantId, actorType: 'rep', actorId: REP_ID })])
    expect(store.rows(AssistedSellingThread)[0].assignedActorId).toBe(REP_ID)
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.participant.joined', 'assisted_selling.message.posted'])
    expect(mockEmit.mock.calls[0][2]).toEqual({ tenantId: TENANT_A, organizationId: ORG_A })
  })

  it('rejoins a rep who left before posting', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep({ leftAt: new Date(VERSION) })], users: [repUser] })

    const result = await postMessageCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toMatchObject({ joined: true, participantId: PARTICIPANT_ID })
    expect(store.rows(AssistedSellingParticipant)[0].leftAt).toBeNull()
  })

  it('refuses mode off only for a rep who has not joined; a joined rep still posts', async () => {
    resolveSettingsMock.mockResolvedValue(settings('off'))
    const unjoined = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: unjoined.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'assisted_selling_unavailable' } })
    expect(unjoined.rows(AssistedSellingMessage)).toHaveLength(0)
    expect(unjoined.rows(AssistedSellingParticipant)).toHaveLength(0)

    const joined = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })
    const result = await postMessageCommand.execute(input, makeActionCtx({ em: joined.em }))
    expect(result.joined).toBe(false)
    expect(joined.rows(AssistedSellingMessage)).toHaveLength(1)
  })

  it('answers 409 thread_closed on a closed thread and writes nothing', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed' })], participants: [joinedRep()], users: [repUser] })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_closed' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 409 thread_closed when the idle sweeper closed the thread before the lock', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })
    store.beforeNextLock(() => {
      store.rows(AssistedSellingThread)[0].status = 'closed'
    })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_closed' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
  })

  it('answers 404 and writes nothing for a thread erased between the lookup and the lock', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })
    store.beforeNextLock(() => {
      store.rows(AssistedSellingThread)[0].deletedAt = new Date()
    })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
  })

  it.each([
    ['an erased thread', thread(THREAD_ID, { deletedAt: new Date() })],
    ['a thread of another organization', thread(THREAD_ID, { organizationId: ORG_B })],
  ])('answers 404 for %s', async (_label, row) => {
    const store = createActionStore({ threads: [row], users: [repUser] })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: store.em })))
    expect(error.status).toBe(404)
  })

  it('checks only assisted_selling.messages.post, in the thread organization', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { organizationId: ORG_B })], users: [repUser] })
    const rbac = makeRbac(['assisted_selling.messages.post'])

    await postMessageCommand.execute({ ...input, organizationIds: [ORG_A, ORG_B] }, makeActionCtx({ em: store.em, rbac }))

    expect(rbac.userHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(REP_ID, ['assisted_selling.messages.post'], { tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('answers 403 without the feature', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })
    const error = await rejection(postMessageCommand.execute(input, makeActionCtx({ em: store.em, rbac: makeRbac(['assisted_selling.threads.participate']) })))
    expect(error.status).toBe(403)
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
  })

  it('retries once after a lost participant race and posts with the winner', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    store.em.flush.mockImplementationOnce(async () => {
      throw participantUniqueViolation()
    })
    store.afterNextRollback(() => {
      store.rows(AssistedSellingParticipant).splice(0, store.rows(AssistedSellingParticipant).length, joinedRep({ id: 'winner-participant' }))
    })

    const result = await postMessageCommand.execute(input, makeActionCtx({ em: store.em }))

    expect(result).toMatchObject({ participantId: 'winner-participant', joined: false })
    expect(store.rows(AssistedSellingMessage)).toEqual([expect.objectContaining({ participantId: 'winner-participant' })])
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.message.posted'])
  })

  it('rethrows any other error without retrying', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })
    const failure = new Error('connection reset')
    store.failNextFlush(failure)
    const error = await postMessageCommand.execute(input, makeActionCtx({ em: store.em })).catch((err: unknown) => err)
    expect(error).toBe(failure)
    expect(store.lockCalls()).toHaveLength(1)
  })
})

describe('assisted_selling.message.post by an API key (D-AS3-2)', () => {
  it('posts as the user the key acts for', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], participants: [joinedRep()], users: [repUser] })

    const result = await postMessageCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: store.em }), REP_ID))

    expect(result).toEqual({ threadId: THREAD_ID, messageId: expect.any(String), participantId: PARTICIPANT_ID, joined: false })
  })

  it('refuses a key without a user with 403 and writes nothing', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })

    const error = await rejection(postMessageCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: store.em }), null)))

    expect(error.status).toBe(403)
    expect(store.rows(AssistedSellingMessage)).toEqual([])
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
