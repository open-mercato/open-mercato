import eventsConfig from '../events'
import { buildConversationEventPayload, conversationDurationSec } from '../lib/conversation-events'
import type { ElevenLabsConversation } from '../data/entities'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

function conversation(overrides: Partial<ElevenLabsConversation> = {}): ElevenLabsConversation {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: '44444444-4444-4444-8444-444444444444',
    agentRunId: '66666666-6666-4666-8666-666666666666',
    phoneCallId: null,
    remoteConversationId: 'conv_remote',
    channel: 'browser',
    status: 'completed',
    subjectEntityType: 'customers:person',
    subjectId: '55555555-5555-4555-8555-555555555555',
    inviteeKind: 'link',
    inviteeRef: 'a'.repeat(64),
    context: {
      variables: { phone: '+48 600 000 000' },
      subject: { entityType: 'customers:person', id: '55555555-5555-4555-8555-555555555555', fields: { displayName: 'Ada' } },
      dynamicVariables: { customer_name: 'Ada' },
      workflowInstanceId: '77777777-7777-4777-8777-777777777777',
    },
    deadlineAt: new Date('2026-12-21T12:10:00.000Z'),
    outcome: 'booked',
    requestedAt: new Date('2026-12-21T12:00:00.000Z'),
    answeredAt: new Date('2026-12-21T12:00:10.000Z'),
    endedAt: new Date('2026-12-21T12:02:25.400Z'),
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as ElevenLabsConversation
}

describe('conversation lifecycle event payload', () => {
  it('carries ids, outcome, timing and the workflow origin, and nothing personal', () => {
    const payload = buildConversationEventPayload(conversation())
    expect(payload).toEqual({
      id: '33333333-3333-4333-8333-333333333333',
      conversationId: '33333333-3333-4333-8333-333333333333',
      bindingId: '44444444-4444-4444-8444-444444444444',
      agentRunId: '66666666-6666-4666-8666-666666666666',
      workflowInstanceId: '77777777-7777-4777-8777-777777777777',
      phoneCallId: null,
      channel: 'browser',
      status: 'completed',
      outcome: 'booked',
      subjectEntityType: 'customers:person',
      subjectId: '55555555-5555-4555-8555-555555555555',
      requestedAt: '2026-12-21T12:00:00.000Z',
      answeredAt: '2026-12-21T12:00:10.000Z',
      endedAt: '2026-12-21T12:02:25.400Z',
      durationSec: 135,
      tenantId: TENANT,
      organizationId: ORG,
    })
    const serialized = JSON.stringify(payload)
    for (const secret of ['Ada', '+48', 'aaaaaaaa', 'conv_remote']) expect(serialized).not.toContain(secret)
  })

  it('leaves duration and workflow empty when unknown', () => {
    const payload = buildConversationEventPayload(conversation({ answeredAt: null, context: null }))
    expect(payload.durationSec).toBeNull()
    expect(payload.workflowInstanceId).toBeNull()
    expect(conversationDurationSec({ answeredAt: new Date(2000), endedAt: new Date(1000) })).toBeNull()
  })
})

describe('conversation events declaration', () => {
  const declared = new Map(eventsConfig.events.map((event) => [event.id, event]))

  it('declares every lifecycle event, deliverable by webhooks and broadcast to the backoffice', () => {
    for (const id of [
      'elevenlabs.conversation.requested',
      'elevenlabs.conversation.answered',
      'elevenlabs.conversation.declined',
      'elevenlabs.conversation.missed',
      'elevenlabs.conversation.ended',
      'elevenlabs.conversation.failed',
      'elevenlabs.conversation.summarized',
    ]) {
      const event = declared.get(id)
      expect(event).toBeDefined()
      expect(event?.clientBroadcast).toBe(true)
      expect((event as { excludeFromTriggers?: boolean }).excludeFromTriggers).not.toBe(true)
    }
  })
})
