import type { AgentRegistryEntry } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/defineAgent'
import type { AgentRunnerStartCtx, ExternalRunRef } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/runnerRegistry'
import { voiceConversationResultSchema } from '../data/validators'
import { ElevenLabsAgentBinding, ElevenLabsConversation, type ElevenLabsConversationStatus } from '../data/entities'
import { setConversationJobEnqueuer } from '../commands/conversations'
import {
  acceptConversation,
  completeRun,
  declineConversation,
  failRun,
  isRetryableSettlementError,
  reportClientEnded,
  type ServiceResolver,
} from '../lib/conversation-service'
import { createElevenLabsRuntimeRunner, ElevenLabsRunnerError } from '../lib/runtime-runner'
import { runRingTimeout } from '../workers/ring-timeout'
import { runRunSettlement } from '../workers/run-settlement'

class FakeDeliveryError extends Error {
  readonly code = 'external_run_delivery_failed'
  readonly retryable = true
}

function notWaitingError(): Error {
  return Object.assign(new Error('[internal] not waiting'), { code: 'external_run_not_waiting' })
}

const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/enterprise/modules/agent_orchestrator/lib/identity/agentWriteScope', () => ({
  withAuditedCommand: <T,>(fn: () => Promise<T>) => fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    throw new Error('[internal] tests inject a container')
  }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'
const USER = '66666666-6666-4666-8666-666666666666'
const AGENT_ID = 'elevenlabs.voice_conversation'

function binding(overrides: Partial<ElevenLabsAgentBinding> = {}): ElevenLabsAgentBinding {
  return Object.assign(new ElevenLabsAgentBinding(), {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    key: 'reception',
    aoAgentId: AGENT_ID,
    remoteAgentId: 'agent_remote',
    remoteBranchId: null,
    variableMapping: { customer_name: { kind: 'subject', field: 'displayName' } },
    ringTimeoutSeconds: 60,
    maxDurationSeconds: 600,
    isActive: true,
    deletedAt: null,
    ...overrides,
  })
}

function conversation(status: ElevenLabsConversationStatus = 'requested', overrides: Partial<ElevenLabsConversation> = {}): ElevenLabsConversation {
  return Object.assign(new ElevenLabsConversation(), {
    id: CONVERSATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: BINDING_ID,
    agentRunId: RUN_ID,
    status,
    inviteeKind: 'user',
    inviteeRef: USER,
    remoteConversationId: status === 'requested' ? null : 'conv_remote',
    deadlineAt: new Date(Date.now() + 30_000),
    context: { variables: { secret: 'server-only' }, subject: null, dynamicVariables: { customer_name: 'Ada' } },
    ...overrides,
  })
}

type CommandCall = { commandId: string; input: Record<string, unknown> }

function harness(options: { binding?: ElevenLabsAgentBinding | null; conversation?: ElevenLabsConversation | null } = {}) {
  const commands: CommandCall[] = []
  const runService = {
    complete: jest.fn(async (runId: string) => ({ runId, status: 'completed', alreadySettled: false, errorCode: null })),
    progress: jest.fn(async () => undefined),
  }
  const getConversationToken = jest.fn(async () => ({ token: 'conv_token', conversationId: 'conv_remote_new' }))
  const enqueuer = {
    enqueueRingTimeout: jest.fn(async () => undefined),
    enqueuePostCallFallback: jest.fn(async () => undefined),
    enqueueRunSettlement: jest.fn(async () => undefined),
  }
  const restore = setConversationJobEnqueuer(enqueuer)
  mockFindOne.mockReset()
  mockFindOne.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === ElevenLabsAgentBinding) return options.binding === undefined ? binding() : options.binding
    if (entity === ElevenLabsConversation) return options.conversation === undefined ? conversation() : options.conversation
    return null
  })
  const commandBus = {
    execute: jest.fn(async (commandId: string, { input }: { input: Record<string, unknown> }) => {
      commands.push({ commandId, input })
      if (commandId === 'elevenlabs.conversation.create') {
        return { result: { conversationId: CONVERSATION_ID, ringDeadline: new Date(Date.now() + 60_000).toISOString(), callDeadline: '2030-01-01T00:00:00.000Z' } }
      }
      if (commandId === 'elevenlabs.conversation.transition') {
        return { result: { conversationId: input.id, agentRunId: RUN_ID, bindingId: BINDING_ID, from: 'requested', to: input.to, changed: true } }
      }
      return { result: {} }
    }),
  }
  const em = { fork: () => em }
  const services: Record<string, unknown> = {
    em,
    commandBus,
    agentExternalRunService: runService,
    elevenLabsClientFactory: async () => ({ getConversationToken }),
  }
  const container: ServiceResolver = { resolve: <T,>(name: string) => services[name] as T }
  return { container, commands, runService, getConversationToken, enqueuer, restore, em }
}

const entry = { id: AGENT_ID } as unknown as AgentRegistryEntry

function startCtx(overrides: Partial<AgentRunnerStartCtx> = {}): AgentRunnerStartCtx {
  return {
    runId: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    userId: USER,
    invoker: { kind: 'user', userId: USER },
    ...overrides,
  } as unknown as AgentRunnerStartCtx
}

describe('ElevenLabs runtime runner', () => {
  it('opens a requested conversation and hands the run to AO as pending', async () => {
    const h = harness()
    const runner = createElevenLabsRuntimeRunner({ createContainer: async () => h.container })
    const result = await runner.start(entry, { bindingKey: 'reception', variables: { slot: '10:00' } }, startCtx())
    expect(runner.key).toBe('elevenlabs')
    expect(result).toEqual({
      kind: 'pending',
      externalRunId: CONVERSATION_ID,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      progress: { phase: 'ringing', status: 'ringing', externalRunner: 'elevenlabs', conversationId: CONVERSATION_ID, bindingId: BINDING_ID },
    })
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0]).toMatchObject({
      commandId: 'elevenlabs.conversation.create',
      input: { bindingId: BINDING_ID, agentRunId: RUN_ID, inviteeKind: 'user', inviteeRef: USER, tenantId: TENANT, organizationId: ORG },
    })
    h.restore()
  })

  it('records the originating workflow instance in the conversation context', async () => {
    const h = harness()
    const runner = createElevenLabsRuntimeRunner({ createContainer: async () => h.container })
    const workflowInstanceId = '12121212-1212-4212-8212-121212121212'
    await runner.start(entry, { bindingKey: 'reception' }, startCtx({ workflowInstanceId } as Partial<AgentRunnerStartCtx>))
    expect(h.commands[0]).toMatchObject({ input: { context: { workflowInstanceId } } })
    await runner.start(entry, { bindingKey: 'reception' }, startCtx())
    expect(h.commands[1]).toMatchObject({ input: { context: { workflowInstanceId: null } } })
    h.restore()
  })

  it('refuses invalid input, an unknown binding and a binding of another agent', async () => {
    const h = harness()
    const runner = createElevenLabsRuntimeRunner({ createContainer: async () => h.container })
    await expect(runner.start(entry, {}, startCtx())).rejects.toMatchObject({ code: 'invalid_input' })
    const missing = harness({ binding: null })
    await expect(createElevenLabsRuntimeRunner({ createContainer: async () => missing.container }).start(entry, { bindingKey: 'reception' }, startCtx()))
      .rejects.toBeInstanceOf(ElevenLabsRunnerError)
    const other = harness({ binding: binding({ aoAgentId: 'other.agent' }) })
    await expect(createElevenLabsRuntimeRunner({ createContainer: async () => other.container }).start(entry, { bindingKey: 'reception' }, startCtx()))
      .rejects.toMatchObject({ code: 'binding_agent_mismatch' })
    const anonymous = harness()
    await expect(
      createElevenLabsRuntimeRunner({ createContainer: async () => anonymous.container }).start(entry, { bindingKey: 'reception' }, startCtx({ invoker: undefined, userId: undefined } as Partial<AgentRunnerStartCtx>)),
    ).rejects.toMatchObject({ code: 'invitee_required' })
    expect(other.commands).toHaveLength(0)
    anonymous.restore()
  })

  it('cancel moves the conversation to expired on AO timeout and to failed otherwise', async () => {
    const ref = { runId: RUN_ID, externalRunId: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG } as unknown as ExternalRunRef
    const timeout = harness()
    await createElevenLabsRuntimeRunner({ createContainer: async () => timeout.container }).cancel?.(ref, 'external_timeout')
    expect(timeout.commands[0]).toMatchObject({ commandId: 'elevenlabs.conversation.transition', input: { to: 'expired', outcome: 'failed', lastError: 'external_timeout' } })
    const cancelled = harness()
    await createElevenLabsRuntimeRunner({ createContainer: async () => cancelled.container }).cancel?.(ref, 'Cancelled by <user>')
    expect(cancelled.commands[0]).toMatchObject({ input: { to: 'failed', lastError: 'cancelled' } })
    const terminal = harness({ conversation: conversation('completed') })
    await createElevenLabsRuntimeRunner({ createContainer: async () => terminal.container }).cancel?.(ref, 'external_timeout')
    expect(terminal.commands).toHaveLength(0)
    terminal.restore()
  })
})

describe('conversation lifecycle', () => {
  it('accept mints the token server-side, binds the remote id before the call and returns display variables only', async () => {
    const h = harness()
    const outcome = await acceptConversation({ container: h.container, em: h.em as never, conversation: conversation() })
    expect(h.getConversationToken).toHaveBeenCalledWith('agent_remote', { branchId: null })
    expect(h.commands[0]).toMatchObject({
      commandId: 'elevenlabs.conversation.transition',
      input: { to: 'in_progress', from: ['requested'], remoteConversationId: 'conv_remote_new' },
    })
    expect(outcome).toMatchObject({ ok: true, conversationToken: 'conv_token', remoteConversationId: 'conv_remote_new', dynamicVariables: { customer_name: 'Ada' } })
    expect(JSON.stringify(outcome)).not.toContain('server-only')
    expect(h.runService.progress).toHaveBeenCalledWith(RUN_ID, { phase: 'on_call', status: 'on_call', externalRunner: 'elevenlabs', conversationId: CONVERSATION_ID })
    h.restore()
  })

  it('accept after the ring deadline marks the conversation missed and completes the run', async () => {
    const h = harness()
    const outcome = await acceptConversation({ container: h.container, em: h.em as never, conversation: conversation('requested', { deadlineAt: new Date(Date.now() - 1000) }) })
    expect(outcome).toEqual({ ok: false, code: 'missed' })
    expect(h.getConversationToken).not.toHaveBeenCalled()
    expect(h.commands[0].input).toMatchObject({ to: 'missed', outcome: 'missed' })
    expect(h.runService.complete).toHaveBeenCalledWith(RUN_ID, { status: 'ok', output: { outcome: 'missed', summary: null, collected: {} } })
    h.restore()
  })

  it('accept of an already answered conversation is refused without minting', async () => {
    const h = harness()
    expect(await acceptConversation({ container: h.container, em: h.em as never, conversation: conversation('in_progress') })).toEqual({ ok: false, code: 'not_requested' })
    expect(h.getConversationToken).not.toHaveBeenCalled()
    h.restore()
  })

  it('decline completes the run with outcome declined', async () => {
    const h = harness()
    expect(await declineConversation(h.container, conversation())).toEqual({ ok: true })
    expect(h.commands[0].input).toMatchObject({ to: 'declined', from: ['requested'], outcome: 'declined' })
    expect(h.runService.complete).toHaveBeenCalledWith(RUN_ID, { status: 'ok', output: { outcome: 'declined', summary: null, collected: {} } })
    const [, settlement] = h.runService.complete.mock.calls[0] as unknown as [string, { output: unknown }]
    expect(voiceConversationResultSchema.safeParse(settlement.output).success).toBe(true)
    h.restore()
  })

  it('decline answers ok and schedules a settlement retry when AO fails retryably', async () => {
    const h = harness()
    h.runService.complete.mockRejectedValueOnce(new FakeDeliveryError('delivery failed'))
    expect(await declineConversation(h.container, conversation())).toEqual({ ok: true })
    expect(h.enqueuer.enqueueRunSettlement).toHaveBeenCalledWith(
      { conversationId: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG },
      expect.any(Number),
    )
    h.restore()
  })

  it('a repeated decline re-attempts the settlement without a transition', async () => {
    const h = harness()
    expect(await declineConversation(h.container, conversation('declined'))).toEqual({ ok: true })
    expect(h.commands).toHaveLength(0)
    expect(h.runService.complete).toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ output: expect.objectContaining({ outcome: 'declined' }) }))
    h.restore()
  })

  it('reports an enqueue failure and retries an ending call without a second transition or delay reset', async () => {
    const setup = harness()
    try {
      setup.enqueuer.enqueuePostCallFallback.mockRejectedValueOnce(new Error('queue offline'))
      await expect(reportClientEnded(setup.container, conversation('in_progress'))).rejects.toThrow('queue offline')
      const pending = conversation('ending', { endedAt: new Date(Date.now() - 150_000) })
      await expect(reportClientEnded(setup.container, pending)).resolves.toEqual({ ok: true, status: 'ending' })
      expect(setup.enqueuer.enqueuePostCallFallback).toHaveBeenCalledTimes(2)
      expect(setup.enqueuer.enqueuePostCallFallback).toHaveBeenLastCalledWith(
        { tenantId: TENANT, organizationId: ORG, conversationId: CONVERSATION_ID }, 0,
      )
      expect(setup.commands).toHaveLength(1)
      expect(setup.runService.progress).toHaveBeenCalledTimes(1)
      expect(setup.runService.complete).not.toHaveBeenCalled()
    } finally {
      setup.restore()
    }
  })

  it('client-ended moves the conversation to ending and schedules the post-call fallback', async () => {
    const h = harness()
    expect(await reportClientEnded(h.container, conversation('in_progress'))).toEqual({ ok: true, status: 'ending' })
    expect(h.commands[0].input).toMatchObject({ to: 'ending', from: ['in_progress'] })
    expect(h.enqueuer.enqueuePostCallFallback).toHaveBeenCalledWith(
      { tenantId: TENANT, organizationId: ORG, conversationId: CONVERSATION_ID },
      120_000,
    )
    expect(h.runService.progress).toHaveBeenCalledWith(RUN_ID, { phase: 'ending', status: 'ending', externalRunner: 'elevenlabs', conversationId: CONVERSATION_ID })
    expect(h.runService.complete).not.toHaveBeenCalled()
    h.restore()
  })
})

describe('ring timeout worker', () => {
  const payload = { conversationId: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG }

  it('marks a still-ringing conversation missed at its deadline', async () => {
    const h = harness({ conversation: conversation('requested', { deadlineAt: new Date(Date.now() - 10) }) })
    expect(await runRingTimeout(h.container, payload)).toBe('missed')
    expect(h.runService.complete).toHaveBeenCalledWith(RUN_ID, { status: 'ok', output: { outcome: 'missed', summary: null, collected: {} } })
    h.restore()
  })

  it('fails the job on a retryable AO error and re-settles a missed conversation on retry', async () => {
    const h = harness({ conversation: conversation('requested', { deadlineAt: new Date(Date.now() - 10) }) })
    h.runService.complete.mockRejectedValueOnce(notWaitingError())
    await expect(runRingTimeout(h.container, payload)).rejects.toThrow('not waiting')
    expect(h.enqueuer.enqueueRunSettlement).not.toHaveBeenCalled()
    h.restore()
    const retry = harness({ conversation: conversation('missed') })
    expect(await runRingTimeout(retry.container, payload)).toBe('resettled')
    expect(retry.runService.complete).toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ output: expect.objectContaining({ outcome: 'missed' }) }))
    expect(retry.commands).toHaveLength(0)
    retry.restore()
  })

  it('recovers answered calls before the run expires even without another client notification', async () => {
    const now = new Date()
    const answered = harness({ conversation: conversation('in_progress', { deadlineAt: new Date(now.getTime() + 900_000) }) })
    try {
      await expect(runRingTimeout(answered.container, payload, now)).resolves.toBe('rescheduled')
      expect(answered.commands).toHaveLength(0)
      expect(answered.enqueuer.enqueuePostCallFallback).toHaveBeenCalledWith(payload, 720_000, 'timeout')
    } finally {
      answered.restore()
    }
  })

  it('reuses the client fallback when the call ended before the ring timer fired', async () => {
    const now = new Date()
    const ended = harness({ conversation: conversation('ending', { endedAt: new Date(now.getTime() - 15_000) }) })
    try {
      ended.enqueuer.enqueuePostCallFallback.mockRejectedValueOnce(new Error('queue offline'))
      await expect(runRingTimeout(ended.container, payload, now)).rejects.toThrow('queue offline')
      await expect(runRingTimeout(ended.container, payload, now)).resolves.toBe('rescheduled')
      expect(ended.enqueuer.enqueuePostCallFallback).toHaveBeenLastCalledWith(payload, 105_000, 'client')
      expect(ended.commands).toHaveLength(0)
    } finally {
      ended.restore()
    }
  })

  it('re-schedules an early job and ignores missing calls', async () => {
    const early = harness({ conversation: conversation('requested', { deadlineAt: new Date(Date.now() + 20_000) }) })
    expect(await runRingTimeout(early.container, payload)).toBe('rescheduled')
    expect(early.enqueuer.enqueueRingTimeout).toHaveBeenCalledWith(payload, expect.any(Number))
    const gone = harness({ conversation: null })
    expect(await runRingTimeout(gone.container, payload)).toBe('not_found')
    gone.restore()
  })
})

describe('run settlement retries', () => {
  const payload = { conversationId: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG }

  it('classifies retryable AO errors structurally', () => {
    expect(isRetryableSettlementError(new FakeDeliveryError('x'))).toBe(true)
    expect(isRetryableSettlementError(notWaitingError())).toBe(true)
    expect(isRetryableSettlementError(Object.assign(new Error('x'), { retryable: true }))).toBe(true)
    expect(isRetryableSettlementError(new Error('run not found'))).toBe(false)
    expect(isRetryableSettlementError(null)).toBe(false)
  })

  it('completeRun and failRun rethrow retryable errors and swallow the rest', async () => {
    const h = harness()
    h.runService.complete.mockRejectedValueOnce(new FakeDeliveryError('x'))
    await expect(completeRun(h.container, RUN_ID, 'declined')).rejects.toBeInstanceOf(FakeDeliveryError)
    h.runService.complete.mockRejectedValueOnce(new Error('[internal] agent run not found'))
    await expect(completeRun(h.container, RUN_ID, 'declined')).resolves.toBeUndefined()
    h.runService.complete.mockRejectedValueOnce(notWaitingError())
    await expect(failRun(h.container, RUN_ID, 'boom')).rejects.toThrow('not waiting')
    h.restore()
  })

  it('the settlement worker settles declined and missed conversations from their stored status', async () => {
    const declined = harness({ conversation: conversation('declined') })
    expect(await runRunSettlement(declined.container, payload)).toBe('settled')
    expect(declined.runService.complete).toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ output: expect.objectContaining({ outcome: 'declined' }) }))
    declined.restore()
    const active = harness({ conversation: conversation('in_progress') })
    expect(await runRunSettlement(active.container, payload)).toBe('skipped')
    expect(active.runService.complete).not.toHaveBeenCalled()
    active.restore()
    const failing = harness({ conversation: conversation('missed') })
    failing.runService.complete.mockRejectedValueOnce(new FakeDeliveryError('x'))
    await expect(runRunSettlement(failing.container, payload)).rejects.toBeInstanceOf(FakeDeliveryError)
    failing.restore()
  })
})
