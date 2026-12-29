import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ElevenLabsAgentBinding, ElevenLabsConversation } from '../data/entities'
import { setConversationJobEnqueuer, transitionConversationCommand } from '../commands/conversations'
import { acceptConversation, declineConversation, type AcceptOutcome, type ServiceResolver } from '../lib/conversation-service'

const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('../events', () => ({
  emitElevenLabsEvent: jest.fn(async () => undefined),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'

function conversationRow(): ElevenLabsConversation {
  return Object.assign(new ElevenLabsConversation(), {
    id: CONVERSATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: BINDING_ID,
    agentRunId: RUN_ID,
    channel: 'browser',
    status: 'requested',
    inviteeKind: 'user',
    inviteeRef: 'user-1',
    remoteConversationId: null,
    deadlineAt: new Date(Date.now() + 30_000),
    requestedAt: new Date(),
    context: { variables: {}, subject: null, dynamicVariables: { customer_name: 'Ada' } },
  })
}

function bindingRow(): ElevenLabsAgentBinding {
  return Object.assign(new ElevenLabsAgentBinding(), {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    key: 'reception',
    remoteAgentId: 'agent_remote',
    remoteBranchId: null,
    ringTimeoutSeconds: 60,
    maxDurationSeconds: 600,
    isActive: true,
    deletedAt: null,
  })
}

/**
 * A shared fake store behind the real transition command: one stored conversation row, and a
 * transaction that runs one caller at a time (the command's `PESSIMISTIC_WRITE` row lock).
 */
function harness(contenders = 2) {
  const stored = conversationRow()
  const binding = bindingRow()
  mockFindOne.mockReset()
  mockFindOne.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === ElevenLabsConversation) return stored
    if (entity === ElevenLabsAgentBinding) return binding
    return null
  })
  let lockChain: Promise<void> = Promise.resolve()
  const tx = { flush: jest.fn(async () => undefined) }
  const em = {
    fork: () => em,
    transactional: async <T,>(fn: (inner: typeof tx) => Promise<T>): Promise<T> => {
      const run = lockChain.then(() => fn(tx))
      lockChain = run.then(() => undefined, () => undefined)
      return run
    },
  }

  let minted = 0
  let releaseMint: () => void = () => undefined
  const bothMinted = new Promise<void>((resolve) => { releaseMint = resolve })
  const getConversationToken = jest.fn(async () => {
    minted += 1
    const remoteConversationId = `conv_remote_${minted}`
    if (minted === contenders) releaseMint()
    await bothMinted
    return { token: `token_${remoteConversationId}`, conversationId: remoteConversationId }
  })
  const runService = {
    complete: jest.fn(async (runId: string) => ({ runId, status: 'completed', alreadySettled: false, errorCode: null })),
    progress: jest.fn(async () => undefined),
  }
  const services: Record<string, unknown> = {
    em,
    agentExternalRunService: runService,
    elevenLabsClientFactory: async () => ({ getConversationToken }),
  }
  const container: ServiceResolver = { resolve: <T,>(name: string) => services[name] as T }
  services.commandBus = {
    execute: async (commandId: string, options: { input: unknown; ctx: CommandRuntimeContext }) => {
      if (commandId !== transitionConversationCommand.id) throw new Error(`[internal] unexpected command ${commandId}`)
      return { result: await transitionConversationCommand.execute(options.input as never, options.ctx) }
    },
  }
  const restore = setConversationJobEnqueuer({
    enqueueRingTimeout: jest.fn(async () => undefined),
    enqueuePostCallFallback: jest.fn(async () => undefined),
    enqueueRunSettlement: jest.fn(async () => undefined),
  })
  return { container, em, stored, getConversationToken, runService, restore }
}

describe('concurrent accept', () => {
  it('lets exactly one of two concurrent accepts win; the loser gets no token', async () => {
    const h = harness()
    const outcomes = await Promise.all([
      acceptConversation({ container: h.container, em: h.em as never, conversation: conversationRow() }),
      acceptConversation({ container: h.container, em: h.em as never, conversation: conversationRow() }),
    ])
    expect(h.getConversationToken).toHaveBeenCalledTimes(2)

    const winners = outcomes.filter((outcome): outcome is Extract<AcceptOutcome, { ok: true }> => outcome.ok)
    const losers = outcomes.filter((outcome) => !outcome.ok)
    expect(winners).toHaveLength(1)
    expect(losers).toEqual([{ ok: false, code: 'not_requested' }])
    expect(h.stored.status).toBe('in_progress')
    expect(h.stored.remoteConversationId).toBe(winners[0].remoteConversationId)
    expect(winners[0].conversationToken).toBe(`token_${h.stored.remoteConversationId}`)
    expect(h.runService.progress).toHaveBeenCalledTimes(1)
    h.restore()
  })

  it('refuses an accept that loses to a decline committed after its status check', async () => {
    const h = harness(1)
    const staleSnapshot = conversationRow()
    expect(await declineConversation(h.container, conversationRow())).toEqual({ ok: true })
    expect(h.stored.status).toBe('declined')
    const outcome = await acceptConversation({ container: h.container, em: h.em as never, conversation: staleSnapshot })
    expect(outcome).toEqual({ ok: false, code: 'not_requested' })
    expect(h.stored.status).toBe('declined')
    expect(h.stored.remoteConversationId ?? null).toBeNull()
    h.restore()
  })
})
