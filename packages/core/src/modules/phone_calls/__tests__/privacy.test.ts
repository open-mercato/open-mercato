import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { PhoneCall, PhoneCallParticipant } from '../data/entities'
import { createPhoneCallsPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const CALL_ID = '44444444-4444-4444-8444-444444444444'
const RECORDING_ATT_ID = '55555555-5555-4555-8555-555555555555'

describe('phone_calls privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('phone_calls', privacy)
    expect(validated.dataClasses[0]?.id).toBe('phone_calls.calls')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['person_id', 'phone', 'email'])
  })

  it('clears all participants of matched calls and raw call data while preserving timestamps/duration/status', async () => {
    const startedAt = new Date('2025-02-01T10:00:00.000Z')
    const call = Object.assign(new PhoneCall(), {
      id: CALL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'tillio',
      externalCallId: 'call-ext-1',
      direction: 'inbound',
      status: 'completed',
      startedAt,
      durationSeconds: 180,
      recordingUrl: 'https://provider.example/rec/1.mp3',
      recordingAttachmentId: RECORDING_ATT_ID,
      rawSnapshot: { caller: '+48123456789' },
      providerFacts: { agent: 'Alice' },
    })
    const caller = Object.assign(new PhoneCallParticipant(), {
      id: '66666666-6666-4666-8666-666666666661',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phoneCallId: CALL_ID,
      role: 'caller',
      phoneNumber: '+48 123-456-789',
      displayName: 'Jan Kowalski',
      email: 'jan@example.com',
      metadata: { personId: PERSON_ID },
    })
    const agent = Object.assign(new PhoneCallParticipant(), {
      id: '66666666-6666-4666-8666-666666666662',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phoneCallId: CALL_ID,
      role: 'callee',
      phoneNumber: '+48 987-654-321',
      displayName: 'Support Desk',
      email: 'support@acme.com',
      metadata: { extension: '101' },
    })

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === PhoneCallParticipant) {
          if (where.id && typeof where.id === 'object' && '$gt' in (where.id as object)) return []
          return [caller, agent]
        }
        if (entity === PhoneCall) return [call]
        return []
      }),
      flush: jest.fn(async () => undefined),
    }

    const handler = createPhoneCallsPrivacyHandler(em as never)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { phones: ['+48123456789'] },
    }

    const count = await handler.countSubject!(request)
    expect(count.files).toBe(1)
    expect(count.sections).toEqual([
      { key: 'phone_calls', records: 1 },
      { key: 'phone_call_participants', records: 2 },
    ])

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(result.anonymized).toBe(3)
    expect(result.filesToDelete).toEqual([RECORDING_ATT_ID])
    expect(call.rawSnapshot).toBeNull()
    expect(call.providerFacts).toBeNull()
    expect(call.recordingUrl).toBeNull()
    expect(call.recordingAttachmentId).toBeNull()
    expect(call.startedAt).toBe(startedAt)
    expect(call.durationSeconds).toBe(180)
    expect(call.status).toBe('completed')
    for (const p of [caller, agent]) {
      expect(p.phoneNumber).toBeNull()
      expect(p.displayName).toBeNull()
      expect(p.email).toBeNull()
      expect(p.metadata).toBeNull()
    }
  })
})
