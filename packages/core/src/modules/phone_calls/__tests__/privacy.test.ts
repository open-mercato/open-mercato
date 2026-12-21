import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion } from '../data/entities'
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
    expect(validated.dataClasses[1]?.id).toBe('phone_calls.transcripts')
  })

  it.each(['anonymize', 'hard_delete', 'shared'] as const)('handles %s with participant ownership checks', async (scenario) => {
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

    let deleted = false
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (deleted) return []
        if (entity === PhoneCallParticipant) {
          if (where.id && typeof where.id === 'object' && '$gt' in (where.id as object)) return []
          return scenario === 'shared' ? [caller, agent] : [caller]
        }
        if (entity === PhoneCall) return [call]
        return []
      }),
      nativeDelete: jest.fn(async () => { deleted = true; return 1 }),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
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
      { key: 'phone_call_participants', records: scenario === 'shared' ? 2 : 1 },
    ])

    const mode = scenario === 'anonymize' ? 'anonymize' : 'hard_delete'
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode })
    expect(em.nativeDelete).not.toHaveBeenCalled()
    const result = await handler.eraseSubject!(request, { dryRun: false, mode })
    expect(result).toEqual(preview)

    if (scenario === 'shared') {
      expect(result.blockers).toEqual([expect.objectContaining({ reason: 'other_party', requiresRootRef: request.subject })])
      expect(result.filesToDelete).toEqual([])
      expect(agent.email).toBe('support@acme.com')
      expect(em.nativeDelete).not.toHaveBeenCalled()
      return
    }

    if (scenario === 'hard_delete') {
      expect(result.deleted).toBe(2)
      expect(em.nativeDelete).toHaveBeenCalledWith(PhoneCall, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        id: { $in: [CALL_ID] },
      })
      expect((await handler.eraseSubject!(request, { dryRun: false, mode })).deleted).toBe(0)
      return
    }

    expect(result.anonymized).toBe(2)
    expect(result.filesToDelete).toEqual([RECORDING_ATT_ID])
    expect(call.rawSnapshot).toBeNull()
    expect(call.providerFacts).toBeNull()
    expect(call.recordingUrl).toBeNull()
    expect(call.recordingAttachmentId).toBeNull()
    expect(call.startedAt).toBe(startedAt)
    expect(call.durationSeconds).toBe(180)
    expect(call.status).toBe('completed')
    expect(caller.phoneNumber).toBeNull()
    expect(caller.displayName).toBeNull()
    expect(caller.email).toBeNull()
    expect(caller.metadata).toBeNull()
  })

  it.each(['anonymize', 'hard_delete'] as const)('deletes transcript versions of erased calls in %s mode', async (mode) => {
    const call = Object.assign(new PhoneCall(), {
      id: CALL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'tillio',
      externalCallId: 'call-ext-2',
      direction: 'inbound',
      status: 'completed',
      activeTranscriptVersionId: '77777777-7777-4777-8777-777777777771',
    })
    const caller = Object.assign(new PhoneCallParticipant(), {
      id: '66666666-6666-4666-8666-666666666663',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phoneCallId: CALL_ID,
      role: 'caller',
      phoneNumber: '+48 123-456-789',
      metadata: { personId: PERSON_ID },
    })
    const transcript = Object.assign(new PhoneCallTranscriptVersion(), {
      id: '77777777-7777-4777-8777-777777777771',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      phoneCallId: CALL_ID,
      version: 1,
    })
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === PhoneCallParticipant) {
          if (where.id && typeof where.id === 'object' && '$gt' in (where.id as object)) return []
          return [caller]
        }
        if (entity === PhoneCall) return [call]
        if (entity === PhoneCallTranscriptVersion) return [transcript]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
    }

    const handler = createPhoneCallsPrivacyHandler(em as never)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { phones: ['+48123456789'] },
    }

    const preview = await handler.eraseSubject!(request, { dryRun: true, mode })
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(preview.tableBreakdown).toContainEqual({ table: 'phone_call_transcript_versions', action: 'delete', count: 1 })

    const result = await handler.eraseSubject!(request, { dryRun: false, mode })
    expect(em.nativeDelete).toHaveBeenCalledWith(PhoneCallTranscriptVersion, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      id: { $in: [transcript.id] },
    })
    expect(result.deletedRefs).toContainEqual({
      entityType: 'phone_calls:phone_call_transcript_version',
      recordId: transcript.id,
      organizationId: ORG_ID,
    })
    expect(result.deleted).toBe(mode === 'hard_delete' ? 3 : 1)
  })
})
