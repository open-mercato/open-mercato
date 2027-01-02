import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ElevenLabsAgentBinding, ElevenLabsConversation, type ElevenLabsConversationStatus } from '../data/entities'
import {
  createConversationCommand,
  eventForTransition,
  setConversationJobEnqueuer,
  transitionConversationCommand,
} from '../commands/conversations'
import {
  computeAnsweredDeadline,
  computeConversationTimeline,
  ELEVENLABS_SETTLEMENT_GRACE_SECONDS,
  isTransitionAllowed,
  resolveMaxConcurrentConversations,
} from '../lib/conversation-settings'

const mockFindOne = jest.fn()
const mockEmit = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('../events', () => ({
  emitElevenLabsEvent: (...args: unknown[]) => mockEmit(...(args as [])),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'

type TxStub = {
  execute: jest.Mock
  count: jest.Mock
  create: jest.Mock
  flush: jest.Mock
}

function buildCtx(tx: TxStub): CommandRuntimeContext {
  const em = {
    fork: () => em,
    transactional: async <T>(fn: (inner: TxStub) => Promise<T>) => fn(tx),
  }
  return {
    container: { resolve: (name: string) => (name === 'em' ? em : undefined) },
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  } as unknown as CommandRuntimeContext
}

function buildTx(activeCount = 0): TxStub {
  return {
    execute: jest.fn(async () => []),
    count: jest.fn(async () => activeCount),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: CONVERSATION_ID, ...data })),
    flush: jest.fn(async () => undefined),
  }
}

function binding(overrides: Partial<ElevenLabsAgentBinding> = {}): ElevenLabsAgentBinding {
  return Object.assign(new ElevenLabsAgentBinding(), {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    key: 'support',
    routeKey: 'rk_test_route_key_0123456789',
    name: 'Support',
    remoteAgentId: 'agent_1',
    ringTimeoutSeconds: 60,
    maxDurationSeconds: 300,
    isActive: true,
    ...overrides,
  })
}

function conversation(status: ElevenLabsConversationStatus): ElevenLabsConversation {
  return Object.assign(new ElevenLabsConversation(), {
    id: CONVERSATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: BINDING_ID,
    agentRunId: RUN_ID,
    channel: 'browser',
    status,
    inviteeKind: 'user',
    inviteeRef: 'user-1',
    deadlineAt: new Date(Date.now() + 60_000),
    requestedAt: new Date(),
  })
}

const createInput = {
  tenantId: TENANT,
  organizationId: ORG,
  bindingId: BINDING_ID,
  agentRunId: RUN_ID,
  inviteeKind: 'user' as const,
  inviteeRef: 'user-1',
  subject: null,
  context: { variables: {}, subject: null, dynamicVariables: { name: 'Ada' } },
}

describe('conversation state machine', () => {
  it('allows only the documented transitions', () => {
    expect(isTransitionAllowed('requested', 'in_progress')).toBe(true)
    expect(isTransitionAllowed('requested', 'declined')).toBe(true)
    expect(isTransitionAllowed('requested', 'missed')).toBe(true)
    expect(isTransitionAllowed('in_progress', 'ending')).toBe(true)
    expect(isTransitionAllowed('ending', 'completed')).toBe(true)
    expect(isTransitionAllowed('expired', 'completed')).toBe(true)
    expect(isTransitionAllowed('declined', 'in_progress')).toBe(false)
    expect(isTransitionAllowed('missed', 'in_progress')).toBe(false)
    expect(isTransitionAllowed('in_progress', 'requested')).toBe(false)
    expect(isTransitionAllowed('completed', 'failed')).toBe(false)
  })

  it('maps transitions to lifecycle events', () => {
    expect(eventForTransition('requested', 'in_progress')).toBe('elevenlabs.conversation.answered')
    expect(eventForTransition('requested', 'declined')).toBe('elevenlabs.conversation.declined')
    expect(eventForTransition('requested', 'missed')).toBe('elevenlabs.conversation.missed')
    expect(eventForTransition('in_progress', 'ending')).toBe('elevenlabs.conversation.ended')
    expect(eventForTransition('in_progress', 'completed')).toBe('elevenlabs.conversation.ended')
    expect(eventForTransition('ending', 'completed')).toBeNull()
    expect(eventForTransition('in_progress', 'expired')).toBe('elevenlabs.conversation.failed')
  })

  it('computes ring and call deadlines', () => {
    const now = new Date('2026-12-14T10:00:00.000Z')
    const timeline = computeConversationTimeline({ ringTimeoutSeconds: 60, maxDurationSeconds: 300 }, now)
    expect(timeline.ringDeadline.toISOString()).toBe('2026-12-14T10:01:00.000Z')
    expect(timeline.callDeadline.getTime() - timeline.ringDeadline.getTime()).toBe((300 + ELEVENLABS_SETTLEMENT_GRACE_SECONDS) * 1000)
    expect(computeAnsweredDeadline({ maxDurationSeconds: 300 }, now).getTime() - now.getTime()).toBe(
      (300 + ELEVENLABS_SETTLEMENT_GRACE_SECONDS) * 1000,
    )
  })

  it('reads the concurrency limit from the environment', () => {
    expect(resolveMaxConcurrentConversations({})).toBe(5)
    expect(resolveMaxConcurrentConversations({ OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS: '2' })).toBe(2)
    expect(resolveMaxConcurrentConversations({ OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS: 'zero' })).toBe(5)
    expect(resolveMaxConcurrentConversations({ OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS: '0' })).toBe(5)
  })
})

describe('elevenlabs.conversation.create', () => {
  const enqueueRingTimeout = jest.fn(async () => undefined)
  let restore: () => void

  beforeEach(() => {
    jest.clearAllMocks()
    restore = setConversationJobEnqueuer({
      enqueueRingTimeout,
      enqueuePostCallFallback: jest.fn(async () => undefined),
      enqueueRunSettlement: jest.fn(async () => undefined),
    })
  })

  afterEach(() => restore())

  it('creates a requested conversation, emits requested and schedules the ring timeout', async () => {
    mockFindOne.mockResolvedValueOnce(binding())
    const tx = buildTx(0)
    const result = await createConversationCommand.execute(createInput, buildCtx(tx))
    expect(result.conversationId).toBe(CONVERSATION_ID)
    expect(tx.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), [`elevenlabs:conversations:${TENANT}`])
    const created = tx.create.mock.calls[0][1] as Record<string, unknown>
    expect(created).toMatchObject({ status: 'requested', channel: 'browser', agentRunId: RUN_ID, inviteeKind: 'user' })
    expect(new Date(result.ringDeadline).getTime()).toBe((created.deadlineAt as Date).getTime())
    expect(mockEmit).toHaveBeenCalledWith(
      'elevenlabs.conversation.requested',
      expect.objectContaining({ id: CONVERSATION_ID }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
    expect(enqueueRingTimeout).toHaveBeenCalledWith(
      { conversationId: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG },
      expect.any(Number),
    )
    const delay = (enqueueRingTimeout.mock.calls[0] as unknown as [unknown, number])[1]
    expect(delay).toBeGreaterThan(55_000)
    expect(delay).toBeLessThanOrEqual(60_000)
  })

  it('refuses a new conversation at the per-tenant concurrency limit', async () => {
    mockFindOne.mockResolvedValueOnce(binding())
    const tx = buildTx(5)
    await expect(createConversationCommand.execute(createInput, buildCtx(tx))).rejects.toMatchObject({
      status: 429,
      body: expect.objectContaining({ code: 'concurrency_limit' }),
    })
    expect(tx.count).toHaveBeenCalledWith(ElevenLabsConversation, {
      tenantId: TENANT,
      status: { $in: ['requested', 'in_progress', 'ending'] },
    })
    expect(tx.create).not.toHaveBeenCalled()
    expect(enqueueRingTimeout).not.toHaveBeenCalled()
  })

  it('honours OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS', async () => {
    const previous = process.env.OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS
    process.env.OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS = '1'
    try {
      mockFindOne.mockResolvedValueOnce(binding())
      await expect(createConversationCommand.execute(createInput, buildCtx(buildTx(1)))).rejects.toBeInstanceOf(CrudHttpError)
    } finally {
      if (previous === undefined) delete process.env.OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS
      else process.env.OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS = previous
    }
  })

  it('refuses an inactive binding', async () => {
    mockFindOne.mockResolvedValueOnce(binding({ isActive: false }))
    await expect(createConversationCommand.execute(createInput, buildCtx(buildTx(0)))).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'binding_unavailable' }),
    })
  })

  it('keeps the conversation when the ring-timeout job cannot be scheduled', async () => {
    mockFindOne.mockResolvedValueOnce(binding())
    enqueueRingTimeout.mockRejectedValueOnce(new Error('queue down'))
    const result = await createConversationCommand.execute(createInput, buildCtx(buildTx(0)))
    expect(result.conversationId).toBe(CONVERSATION_ID)
  })
})

describe('elevenlabs.conversation.transition', () => {
  beforeEach(() => jest.clearAllMocks())

  it('moves requested to in_progress and emits answered', async () => {
    const record = conversation('requested')
    mockFindOne.mockResolvedValueOnce(record)
    const tx = buildTx()
    const result = await transitionConversationCommand.execute(
      { id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, to: 'in_progress', from: ['requested'], remoteConversationId: 'conv_1' },
      buildCtx(tx),
    )
    expect(result).toMatchObject({ from: 'requested', to: 'in_progress', changed: true, agentRunId: RUN_ID })
    expect(record.remoteConversationId).toBe('conv_1')
    expect(tx.flush).toHaveBeenCalled()
    expect(mockEmit).toHaveBeenCalledWith(
      'elevenlabs.conversation.answered',
      expect.objectContaining({ status: 'in_progress' }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('is idempotent for the current status', async () => {
    mockFindOne.mockResolvedValueOnce(conversation('declined'))
    const tx = buildTx()
    const result = await transitionConversationCommand.execute(
      { id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, to: 'declined' },
      buildCtx(tx),
    )
    expect(result.changed).toBe(false)
    expect(tx.flush).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('refuses a transition the state machine forbids', async () => {
    mockFindOne.mockResolvedValueOnce(conversation('declined'))
    await expect(
      transitionConversationCommand.execute({ id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, to: 'in_progress' }, buildCtx(buildTx())),
    ).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'invalid_transition' }) })
  })

  it('refuses when the expected source status no longer holds (accept racing the ring timeout)', async () => {
    mockFindOne.mockResolvedValueOnce(conversation('in_progress'))
    await expect(
      transitionConversationCommand.execute(
        { id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, to: 'missed', from: ['requested'] },
        buildCtx(buildTx()),
      ),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('answers 404 for an unknown conversation', async () => {
    mockFindOne.mockResolvedValueOnce(null)
    await expect(
      transitionConversationCommand.execute({ id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, to: 'failed' }, buildCtx(buildTx())),
    ).rejects.toMatchObject({ status: 404 })
  })
})
