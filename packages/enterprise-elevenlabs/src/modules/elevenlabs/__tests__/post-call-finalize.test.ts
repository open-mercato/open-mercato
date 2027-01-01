import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { ElevenLabsClient } from '../lib/client'
import type { ElevenLabsClientFactory } from '../lib/credentials'
import {
  PostCallNotReadyError,
  PostCallPayloadError,
  finalizeWithDeps,
  type ExternalRunServiceLike,
  type PostCallDeps,
} from '../lib/postCall/finalize'
import { runPostCallFallbackWithDeps } from '../lib/postCall/fallback'
import { planConversationFinalize, resolveFinalizeTarget } from '../commands/conversation-finalize'
import { isActiveConversationStatus } from '../lib/conversation-settings'
import { voiceConversationResultSchema } from '../data/validators'
import { commandRegistry } from '@open-mercato/shared/lib/commands'

const mockEmit = jest.fn(async () => undefined)

jest.mock('../events', () => {
  const actual = jest.requireActual('../events')
  return { ...actual, emitElevenLabsEvent: (...args: unknown[]) => mockEmit(...(args as [])) }
})

type Row = Record<string, unknown>
const store: { conversations: Row[]; bindings: Row[]; receipts: Row[] } = { conversations: [], bindings: [], receipts: [] }

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && '$in' in (value as Row)) return ((value as { $in: unknown[] }).$in).includes(row[key])
    return row[key] === value
  })
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: { name: string }, where: Record<string, unknown>) => {
    const rows = entity.name === 'ElevenLabsConversation'
      ? store.conversations
      : entity.name === 'ElevenLabsAgentBinding'
        ? store.bindings
        : store.receipts
    return rows.find((row) => matches(row, where)) ?? null
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const BINDING_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const PHONE_CALL_ID = '77777777-7777-4777-8777-777777777777'
const START = Math.floor(new Date('2026-12-14T12:00:00.000Z').getTime() / 1000)

const remoteDone = {
  conversation_id: 'conv_remote_1',
  agent_id: 'agent_1',
  status: 'done',
  transcript: [
    { role: 'agent', message: 'Hi there', time_in_call_secs: 0 },
    { role: 'user', message: 'Book me', time_in_call_secs: 2, tool_calls: [] },
    { role: 'agent', message: 'Booked.', time_in_call_secs: 4, tool_calls: [{ request_id: 'req_1', tool_name: 'calendar', tool_id: 'tool_x' }] },
  ],
  metadata: { start_time_unix_secs: START, call_duration_secs: 6 },
  analysis: { transcript_summary: 'Booked a slot', data_collection_results: { outcome: { value: 'booked' } } },
}

type ExecuteCall = { id: string; input: Row }

function makeDeps(options: {
  remote?: unknown
  runService?: Partial<ExternalRunServiceLike> | null
  failTraceIngest?: boolean
  runSettled?: boolean
} = {}) {
  const calls: ExecuteCall[] = []
  const commandBus = {
    execute: jest.fn(async (id: string, { input }: { input: Row }) => {
      calls.push({ id, input })
      if (id === 'phone_calls.call.ingest') return { result: { phoneCallId: PHONE_CALL_ID, created: true } }
      if (id === 'phone_calls.transcript.record') return { result: { version: 1 } }
      if (id === 'agent_orchestrator.trace.ingest') {
        if (options.failTraceIngest) throw new Error('trace store down')
        return { result: { ok: true } }
      }
      if (id === 'elevenlabs.conversation.finalize') {
        const conversation = store.conversations.find((row) => row.id === input.conversationId)!
        const plan = planConversationFinalize(conversation.status as 'in_progress', input.status as 'completed')
        if (plan === 'transition') conversation.status = input.status
        if (!conversation.phoneCallId) conversation.phoneCallId = input.phoneCallId
        return {
          result: {
            conversationId: conversation.id,
            status: conversation.status,
            transitioned: plan === 'transition',
            phoneCallId: conversation.phoneCallId,
            event: { id: conversation.id, conversationId: conversation.id, status: conversation.status, tenantId: TENANT, organizationId: ORG },
          },
        }
      }
      if (id === 'customers.comments.create') return { result: { commentId: 'comment-1' } }
      throw new Error(`unexpected command ${id}`)
    }),
  }
  const client = { getConversation: jest.fn(async (_id: string) => options.remote ?? remoteDone) }
  const clientFactory = jest.fn(async () => client as unknown as ElevenLabsClient) as unknown as ElevenLabsClientFactory
  const runService: ExternalRunServiceLike | undefined = options.runService === null
    ? undefined
    : {
        complete: jest.fn(async (runId: string, payload: { status?: 'ok' | 'error' }) => ({
          runId,
          status: options.runSettled ? 'timed_out' : payload.status === 'error' ? 'failed' : 'completed',
          alreadySettled: options.runSettled === true,
          errorCode: null,
        })),
        findByExternalRunId: jest.fn(async () => ({ runId: RUN_ID, agentId: 'ao_agent', status: 'waiting_external' })),
        ...(options.runService ?? {}),
      }
  const deps: PostCallDeps = {
    container: {} as AwilixContainer,
    em: { nativeUpdate: jest.fn(async () => 1) } as unknown as EntityManager,
    commandBus: commandBus as unknown as CommandBus,
    clientFactory,
    externalRunService: runService,
  }
  return { deps, calls, client, runService }
}

const scope = { tenantId: TENANT, organizationId: ORG }

beforeEach(() => {
  mockEmit.mockClear()
  store.conversations = [{
    id: CONVERSATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: BINDING_ID,
    channel: 'web',
    status: 'in_progress',
    remoteConversationId: 'conv_remote_1',
    agentRunId: RUN_ID,
    phoneCallId: null,
    subjectEntityType: 'customers:person',
    subjectId: '55555555-5555-4555-8555-555555555555',
    context: null,
    requestedAt: new Date(START * 1000),
    answeredAt: null,
  }]
  store.bindings = [{ id: BINDING_ID, tenantId: TENANT, organizationId: ORG, name: 'Booker', remoteAgentId: 'agent_1', provisionedTools: { 'customers.search': 'tool_om' } }]
  store.receipts = []
})

describe('finalizeWithDeps', () => {
  it('ingests the call, records the transcript and traces, completes the run, then finalizes', async () => {
    const { deps, calls, client, runService } = makeDeps()
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(client.getConversation).toHaveBeenCalledWith('conv_remote_1')
    expect(calls.map((call) => call.id)).toEqual([
      'phone_calls.call.ingest',
      'phone_calls.transcript.record',
      'agent_orchestrator.trace.ingest',
      'elevenlabs.conversation.finalize',
    ])
    expect(calls[0].input).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG, providerKey: 'elevenlabs', externalCallId: 'conv_remote_1', direction: 'web' }))
    expect(calls[1].input).toEqual(expect.objectContaining({ phoneCallId: PHONE_CALL_ID, providerKey: 'elevenlabs' }))
    const tracePayload = calls[2].input.payload as Row
    expect(tracePayload).toEqual(expect.objectContaining({ runtime: 'external', externalRunId: CONVERSATION_ID, agentId: 'ao_agent' }))
    expect(tracePayload).not.toHaveProperty('status')
    expect(runService?.complete).toHaveBeenCalledWith(RUN_ID, {
      status: 'ok',
      output: { outcome: 'booked', summary: 'Booked a slot', collected: { outcome: 'booked' } },
    })
    expect(calls[3].input).toEqual(expect.objectContaining({ status: 'completed', outcome: 'booked', phoneCallId: PHONE_CALL_ID, lastError: null }))
    expect(result).toEqual(expect.objectContaining({
      status: 'finalized',
      conversationStatus: 'completed',
      transitioned: true,
      phoneCallId: PHONE_CALL_ID,
      transcriptVersion: 1,
      traceSpans: 3,
      run: 'settled',
    }))
  })

  it('records everything for a late webhook after the run settled, without changing the run', async () => {
    store.conversations[0].status = 'failed'
    const { deps, calls } = makeDeps({ runSettled: true })
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(calls.map((call) => call.id)).toContain('phone_calls.transcript.record')
    expect(result).toEqual(expect.objectContaining({ run: 'already_settled', conversationStatus: 'completed', transitioned: true }))
  })

  it('only attaches the phone call to an already completed conversation', async () => {
    store.conversations[0].status = 'completed'
    const { deps } = makeDeps({ runSettled: true })
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(result).toEqual(expect.objectContaining({ conversationStatus: 'completed', transitioned: false, phoneCallId: PHONE_CALL_ID }))
  })

  it('settles the run as an error and marks the call missed for call_initiation_failure', async () => {
    const { deps, calls, client, runService } = makeDeps()
    const result = await finalizeWithDeps(deps, {
      ...scope,
      remoteConversationId: 'conv_remote_1',
      source: 'webhook',
      payload: { type: 'call_initiation_failure', failureReason: 'no-answer' },
    })
    expect(client.getConversation).not.toHaveBeenCalled()
    expect(calls.map((call) => call.id)).toEqual(['phone_calls.call.ingest', 'elevenlabs.conversation.finalize'])
    expect(calls[0].input.status).toBe('missed')
    expect(runService?.complete).toHaveBeenCalledWith(RUN_ID, { status: 'ok', output: { outcome: 'missed', summary: null, collected: {} } })
    expect(calls[1].input).toEqual(expect.objectContaining({ status: 'missed', lastError: 'call_no_answer' }))
    expect(result).toEqual(expect.objectContaining({ conversationStatus: 'missed' }))
  })

  it('settles the run with an error code when the call could not be placed', async () => {
    const { deps, runService } = makeDeps()
    await finalizeWithDeps(deps, {
      ...scope,
      remoteConversationId: 'conv_remote_1',
      source: 'webhook',
      payload: { type: 'call_initiation_failure', failureReason: 'unknown' },
    })
    expect(runService?.complete).toHaveBeenCalledWith(RUN_ID, { status: 'error', errorCode: 'elevenlabs_call_initiation_failed' })
  })

  it('settles a remote failed conversation as an error', async () => {
    const { deps, runService } = makeDeps({ remote: { ...remoteDone, status: 'failed' } })
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(runService?.complete).toHaveBeenCalledWith(RUN_ID, { status: 'error', errorCode: 'elevenlabs_conversation_failed' })
    expect(result).toEqual(expect.objectContaining({ conversationStatus: 'failed' }))
  })

  it('ignores conversations outside the stored scope', async () => {
    const { deps, calls } = makeDeps()
    const result = await finalizeWithDeps(deps, { tenantId: '99999999-9999-4999-8999-999999999999', organizationId: ORG, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(result).toEqual({ status: 'ignored', reason: 'unknown_conversation' })
    expect(calls).toHaveLength(0)
  })

  it('throws a retryable error while ElevenLabs is still processing, and a payload error on id mismatch', async () => {
    const processing = makeDeps({ remote: { ...remoteDone, status: 'processing' } })
    await expect(finalizeWithDeps(processing.deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'fallback' }))
      .rejects.toBeInstanceOf(PostCallNotReadyError)
    expect(processing.calls).toHaveLength(0)
    const mismatch = makeDeps({ remote: { ...remoteDone, conversation_id: 'conv_other' } })
    await expect(finalizeWithDeps(mismatch.deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' }))
      .rejects.toBeInstanceOf(PostCallPayloadError)
  })

  it('keeps going when trace ingest fails and when AO is unavailable', async () => {
    const failing = makeDeps({ failTraceIngest: true })
    const result = await finalizeWithDeps(failing.deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(result).toEqual(expect.objectContaining({ traceSpans: 0, run: 'settled', conversationStatus: 'completed' }))
    store.conversations[0].status = 'in_progress'
    store.conversations[0].phoneCallId = null
    const noAo = makeDeps({ runService: null })
    const second = await finalizeWithDeps(noAo.deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(second).toEqual(expect.objectContaining({ traceSpans: 0, run: 'unavailable', conversationStatus: 'completed' }))
    expect(noAo.calls.map((call) => call.id)).not.toContain('agent_orchestrator.trace.ingest')
  })
})

describe('runPostCallFallbackWithDeps', () => {
  const payload = { tenantId: TENANT, organizationId: ORG, conversationId: CONVERSATION_ID }

  it('fetches and finalizes when no webhook receipt exists', async () => {
    const { deps, client } = makeDeps()
    const result = await runPostCallFallbackWithDeps(deps, payload)
    expect(client.getConversation).toHaveBeenCalledWith('conv_remote_1')
    expect(result).toEqual(expect.objectContaining({ status: 'finalized', conversationStatus: 'completed' }))
  })

  it('frees capacity once when recovery wins and the webhook arrives late', async () => {
    store.conversations[0].status = 'ending'
    const { deps } = makeDeps()
    const recovered = await runPostCallFallbackWithDeps(deps, payload)
    expect(recovered).toMatchObject({ transitioned: true, run: 'settled', conversationStatus: 'completed' })
    expect(isActiveConversationStatus(String(store.conversations[0].status))).toBe(false)
    expect(await runPostCallFallbackWithDeps(deps, payload)).toMatchObject({ reason: 'already_final' })
    const late = makeDeps({ runSettled: true })
    const result = await finalizeWithDeps(late.deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(result).toMatchObject({ transitioned: false, run: 'already_settled', conversationStatus: 'completed' })
  })

  it('skips when the webhook already arrived, the call never connected, or the conversation is final', async () => {
    const { deps, client } = makeDeps()
    store.receipts = [{ remoteConversationId: 'conv_remote_1', eventType: 'post_call_transcription' }]
    expect(await runPostCallFallbackWithDeps(deps, payload)).toEqual({ status: 'skipped', reason: 'webhook_received' })
    store.receipts = []
    store.conversations[0].status = 'completed'
    store.conversations[0].phoneCallId = PHONE_CALL_ID
    expect(await runPostCallFallbackWithDeps(deps, payload)).toEqual({ status: 'skipped', reason: 'already_final' })
    store.conversations[0].remoteConversationId = null
    expect(await runPostCallFallbackWithDeps(deps, payload)).toEqual({ status: 'skipped', reason: 'not_accepted' })
    expect(await runPostCallFallbackWithDeps(deps, { ...payload, conversationId: '88888888-8888-4888-8888-888888888888' }))
      .toEqual({ status: 'skipped', reason: 'unknown_conversation' })
    expect(await runPostCallFallbackWithDeps(deps, { tenantId: 'x' })).toEqual({ status: 'skipped', reason: 'invalid_payload' })
    expect(client.getConversation).not.toHaveBeenCalled()
  })
})

describe('planConversationFinalize', () => {
  it('transitions active conversations and upgrades failed/expired only to completed', () => {
    expect(planConversationFinalize('requested', 'missed')).toBe('transition')
    expect(planConversationFinalize('in_progress', 'completed')).toBe('transition')
    expect(planConversationFinalize('ending', 'failed')).toBe('transition')
    expect(planConversationFinalize('failed', 'completed')).toBe('transition')
    expect(planConversationFinalize('expired', 'completed')).toBe('transition')
    expect(planConversationFinalize('failed', 'missed')).toBe('attach_only')
    expect(planConversationFinalize('completed', 'completed')).toBe('attach_only')
    expect(planConversationFinalize('declined', 'completed')).toBe('attach_only')
  })

  it('follows the conversation state machine; an answered call reported missed ends failed', () => {
    expect(resolveFinalizeTarget('in_progress', 'missed')).toBe('failed')
    expect(resolveFinalizeTarget('ending', 'missed')).toBe('failed')
    expect(resolveFinalizeTarget('requested', 'completed')).toBe('failed')
    expect(resolveFinalizeTarget('missed', 'missed')).toBeNull()
    expect(resolveFinalizeTarget('expired', 'failed')).toBeNull()
  })
})

describe('agent output contract', () => {
  it('completes the run with the elevenlabs.voice_conversation result schema', async () => {
    const { deps, runService } = makeDeps()
    await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    const [, payload] = (runService!.complete as jest.Mock).mock.calls[0] as [string, { status: string; output: unknown }]
    expect(payload.status).toBe('ok')
    expect(voiceConversationResultSchema.parse(payload.output)).toEqual({
      outcome: 'booked',
      summary: 'Booked a slot',
      collected: expect.objectContaining({ outcome: 'booked' }),
    })
  })
})

describe('post-call side effects', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('emits elevenlabs.conversation.summarized once and writes the customer note when customers is available', async () => {
    jest.spyOn(commandRegistry, 'has').mockImplementation((id: string) => id === 'customers.comments.create')
    const { deps, calls } = makeDeps()
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    const summarized = mockEmit.mock.calls.filter((call) => (call as unknown[])[0] === 'elevenlabs.conversation.summarized')
    expect(summarized).toHaveLength(1)
    expect((summarized[0] as unknown[])[1]).toEqual(expect.objectContaining({
      conversationId: CONVERSATION_ID,
      status: 'completed',
      hasSummary: true,
      transcriptVersion: 1,
      collectedKeys: ['outcome'],
      tenantId: TENANT,
      organizationId: ORG,
    }))
    const note = calls.find((call) => call.id === 'customers.comments.create')
    expect(note?.input).toEqual(expect.objectContaining({ entityId: '55555555-5555-4555-8555-555555555555', tenantId: TENANT, organizationId: ORG }))
    expect(String(note?.input.body)).toContain('Booked a slot')
    expect(result).toEqual(expect.objectContaining({ subjectNote: { status: 'written', commentId: 'comment-1' } }))

    mockEmit.mockClear()
    const replay = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'fallback' })
    expect(replay).toEqual(expect.objectContaining({ transitioned: false }))
    expect(mockEmit.mock.calls.some((call) => (call as unknown[])[0] === 'elevenlabs.conversation.summarized')).toBe(false)
  })

  it('skips the note when the binding opts out', async () => {
    jest.spyOn(commandRegistry, 'has').mockImplementation((id: string) => id === 'customers.comments.create')
    store.bindings[0].writeSubjectNote = false
    const { deps, calls } = makeDeps()
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(calls.some((call) => call.id === 'customers.comments.create')).toBe(false)
    expect(result).toEqual(expect.objectContaining({ subjectNote: { status: 'skipped', reason: 'disabled' } }))
  })

  it('skips the note when the customers module is not installed', async () => {
    jest.spyOn(commandRegistry, 'has').mockReturnValue(false)
    const { deps } = makeDeps()
    const result = await finalizeWithDeps(deps, { ...scope, remoteConversationId: 'conv_remote_1', source: 'webhook' })
    expect(result).toEqual(expect.objectContaining({ subjectNote: { status: 'skipped', reason: 'customers_unavailable' } }))
  })
})
