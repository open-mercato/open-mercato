import {
  buildPhoneCallIngestInput,
  buildTraceIngestEnvelope,
  buildTranscriptSegments,
  resolveCallInitiationFailure,
  resolveTranscriptionOutcome,
  type ConversationFacts,
} from '../lib/postCall/mapping'
import { isRemoteConversationFinal, normalizeRemoteConversation } from '../lib/postCall/payload'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '55555555-5555-4555-8555-555555555555'

const facts: ConversationFacts = {
  id: CONVERSATION_ID,
  tenantId: TENANT,
  organizationId: ORG,
  channel: 'web',
  subjectEntityType: 'customers:person',
  subjectId: PERSON_ID,
  context: { subject: { displayName: 'Ada Lovelace', email: 'ada@example.com' } },
  requestedAt: new Date('2026-12-14T11:59:00.000Z'),
  bindingName: 'Support agent',
  remoteAgentId: 'agent_1',
  remoteConversationId: 'conv_remote_1',
}

const START = Math.floor(new Date('2026-12-14T12:00:00.000Z').getTime() / 1000)

const rawConversation = {
  conversation_id: 'conv_remote_1',
  agent_id: 'agent_1',
  status: 'done',
  transcript: [
    { role: 'agent', message: 'Hello, how can I help?', time_in_call_secs: 0 },
    { role: 'user', message: 'Find my order', time_in_call_secs: 3 },
    {
      role: 'agent',
      message: null,
      time_in_call_secs: 5,
      tool_calls: [
        { request_id: 'req_om', tool_name: 'om_sales_orders_search', tool_id: 'tool_om_1', params_as_json: '{"q":"1"}', type: 'webhook' },
        { request_id: 'req_ext', tool_name: 'lookup_weather', tool_id: 'tool_ext', params_as_json: '{"city":"Berlin"}', type: 'client' },
      ],
      tool_results: [
        { request_id: 'req_ext', result_value: 'sunny', is_error: false, tool_latency_secs: 0.25 },
      ],
    },
    {
      role: 'agent',
      message: 'It ships tomorrow.',
      time_in_call_secs: 8,
      tool_calls: [{ request_id: 'req_ext', tool_name: 'lookup_weather', tool_id: 'tool_ext' }],
    },
    { role: 'user', message: '   ', time_in_call_secs: 10 },
    'not a turn',
  ],
  metadata: { start_time_unix_secs: START, accepted_time_unix_secs: START + 1, call_duration_secs: 12.4, termination_reason: 'end_call tool', main_language: 'en' },
  analysis: {
    call_successful: 'success',
    transcript_summary: ' Customer asked about an order. ',
    data_collection_results: { outcome: { value: 'order_status_given' }, order_number: { value: '1001' }, empty: { value: null } },
    evaluation_criteria_results: { resolved: { result: 'success' } },
  },
}

describe('post-call payload normalization', () => {
  it('normalizes the webhook/GET conversation shape and skips malformed turns', () => {
    const remote = normalizeRemoteConversation(rawConversation)
    expect(remote).not.toBeNull()
    expect(remote?.transcript).toHaveLength(5)
    expect(remote?.durationSeconds).toBe(12.4)
    expect(remote?.dataCollection).toEqual({ outcome: 'order_status_given', order_number: '1001' })
    expect(remote?.evaluation).toEqual({ resolved: 'success' })
    expect(remote?.transcriptSummary).toBe('Customer asked about an order.')
    expect(normalizeRemoteConversation({ transcript: [] })).toBeNull()
  })

  it('treats only done/failed (or no status) as final', () => {
    expect(isRemoteConversationFinal('done')).toBe(true)
    expect(isRemoteConversationFinal('failed')).toBe(true)
    expect(isRemoteConversationFinal(null)).toBe(true)
    expect(isRemoteConversationFinal('processing')).toBe(false)
    expect(isRemoteConversationFinal('in-progress')).toBe(false)
  })
})

describe('post-call resolution', () => {
  it('maps data collection to the agent output {outcome, summary, collected}', () => {
    const remote = normalizeRemoteConversation(rawConversation)!
    expect(resolveTranscriptionOutcome(remote)).toEqual({
      kind: 'completed',
      outcome: 'order_status_given',
      summary: 'Customer asked about an order.',
      collected: { outcome: 'order_status_given', order_number: '1001' },
    })
    const plain = normalizeRemoteConversation({ ...rawConversation, analysis: {} })!
    expect(resolveTranscriptionOutcome(plain)).toEqual({ kind: 'completed', outcome: 'completed', summary: null, collected: {} })
    const failed = normalizeRemoteConversation({ ...rawConversation, status: 'failed' })!
    expect(resolveTranscriptionOutcome(failed)).toEqual({ kind: 'failed', outcome: 'failed', errorCode: 'elevenlabs_conversation_failed' })
  })

  it('maps call_initiation_failure reasons to missed or failed', () => {
    expect(resolveCallInitiationFailure('busy')).toEqual({ kind: 'missed', outcome: 'missed', reason: 'busy' })
    expect(resolveCallInitiationFailure('no-answer')).toEqual({ kind: 'missed', outcome: 'missed', reason: 'no-answer' })
    expect(resolveCallInitiationFailure('unknown')).toEqual({ kind: 'failed', outcome: 'failed', errorCode: 'elevenlabs_call_initiation_failed' })
    expect(resolveCallInitiationFailure(null).kind).toBe('failed')
  })
})

describe('phone_calls ingest mapping', () => {
  it('builds an elevenlabs web call keyed by the conversation id with the subject as personId', () => {
    const remote = normalizeRemoteConversation(rawConversation)!
    const input = buildPhoneCallIngestInput({
      conversation: facts,
      remote,
      resolution: resolveTranscriptionOutcome(remote),
      eventType: 'post_call_transcription',
      integrationId: 'enterprise_elevenlabs',
    })
    expect(input).toEqual(expect.objectContaining({
      tenantId: TENANT,
      organizationId: ORG,
      providerKey: 'elevenlabs',
      externalCallId: 'conv_remote_1',
      direction: 'web',
      status: 'completed',
      durationSeconds: 12,
      recording: null,
    }))
    expect(input.startedAt).toEqual(new Date(START * 1000))
    expect(input.answeredAt).toEqual(new Date((START + 1) * 1000))
    expect(input.endedAt).toEqual(new Date((START + 12) * 1000))
    expect(input.participants[0]).toEqual(expect.objectContaining({ role: 'agent', providerParticipantId: 'agent_1', displayName: 'Support agent' }))
    expect(input.participants[1]).toEqual(expect.objectContaining({
      role: 'callee',
      displayName: 'Ada Lovelace',
      email: 'ada@example.com',
      metadata: { subjectEntityType: 'customers:person', subjectId: PERSON_ID, personId: PERSON_ID },
    }))
    expect(JSON.stringify(input.rawPayload)).not.toContain('Find my order')
    expect(input.providerFacts).toEqual(expect.objectContaining({ omConversationId: CONVERSATION_ID, terminationReason: 'end_call tool' }))
  })

  it('builds a missed outbound call without timings for call_initiation_failure', () => {
    const input = buildPhoneCallIngestInput({
      conversation: { ...facts, channel: 'phone_outbound', subjectEntityType: 'customers:company' },
      remote: null,
      resolution: resolveCallInitiationFailure('busy'),
      eventType: 'call_initiation_failure',
      integrationId: 'enterprise_elevenlabs',
    })
    expect(input.direction).toBe('outbound')
    expect(input.status).toBe('missed')
    expect(input.answeredAt).toBeNull()
    expect(input.durationSeconds).toBeNull()
    expect(input.participants[1].metadata).toEqual({ subjectEntityType: 'customers:company', subjectId: PERSON_ID })
    expect(input.providerFacts).toEqual(expect.objectContaining({ failureReason: 'busy' }))
  })

  it('builds transcript segments from spoken turns only', () => {
    const remote = normalizeRemoteConversation(rawConversation)!
    expect(buildTranscriptSegments(remote.transcript)).toEqual([
      { role: 'agent', speaker: null, startSec: 0, endSec: 3, text: 'Hello, how can I help?' },
      { role: 'callee', speaker: null, startSec: 3, endSec: 8, text: 'Find my order' },
      { role: 'agent', speaker: null, startSec: 8, endSec: null, text: 'It ships tomorrow.' },
    ])
  })
})

describe('trace ingest envelope', () => {
  const provisioned = { remoteToolIds: new Set(['tool_om_1']), remoteToolNames: new Set(['om_sales_orders_search']) }

  it('emits one llm span per agent turn and one tool span per request id, skipping OM-provisioned tools', () => {
    const remote = normalizeRemoteConversation(rawConversation)!
    const envelope = buildTraceIngestEnvelope({ omConversationId: CONVERSATION_ID, agentId: 'ao_agent', remote, provisioned, fallbackStart: new Date() })
    expect(envelope).toEqual(expect.objectContaining({ runtime: 'external', externalRunId: CONVERSATION_ID, agentId: 'ao_agent' }))
    expect(envelope).not.toHaveProperty('status')
    expect(envelope).not.toHaveProperty('output')
    const ids = envelope.spans.map((span) => span.externalSpanId)
    expect(ids).toEqual(['elevenlabs:turn:0', 'elevenlabs:turn:2', 'elevenlabs:tool:req_ext', 'elevenlabs:turn:3'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(envelope.spans.map((span) => span.sequence)).toEqual([0, 1, 2, 3])
    const toolTurn = envelope.spans[1]
    expect(toolTurn.kind).toBe('llm')
    expect(toolTurn.attributes?.omToolRequestIds).toEqual(['req_om'])
    const tool = envelope.spans[2]
    expect(tool).toEqual(expect.objectContaining({ kind: 'tool', parentExternalSpanId: 'elevenlabs:turn:2', status: 'ok', durationMs: 250 }))
    expect(tool.toolCalls?.[0]).toEqual(expect.objectContaining({ toolName: 'lookup_weather', requestSummary: { city: 'Berlin' }, responseSummary: 'sunny' }))
    expect(JSON.stringify(envelope.spans[0].attributes)).not.toContain('Hello')
  })

  it('is deterministic, so a re-delivered conversation yields the same span ids', () => {
    const remote = normalizeRemoteConversation(rawConversation)!
    const first = buildTraceIngestEnvelope({ omConversationId: CONVERSATION_ID, agentId: 'ao_agent', remote, provisioned, fallbackStart: new Date(0) })
    const second = buildTraceIngestEnvelope({ omConversationId: CONVERSATION_ID, agentId: 'ao_agent', remote, provisioned, fallbackStart: new Date(0) })
    expect(second).toEqual(first)
  })
})
