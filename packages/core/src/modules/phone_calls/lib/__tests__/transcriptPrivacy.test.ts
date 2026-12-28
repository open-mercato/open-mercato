import type { EntityManager } from '@mikro-orm/postgresql'
import { PhoneCallParticipant, PhoneCallTranscriptVersion } from '@open-mercato/core/modules/phone_calls/data/entities'
import {
  createPhoneCallTranscriptPrivacyHandler,
  findCallIdsForLookup,
} from '@open-mercato/core/modules/phone_calls/lib/transcriptPrivacy'

const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'

function createFakeEm() {
  const participants = [
    { id: 'p1', phoneCallId: 'call-a', phoneNumber: '+48 500-100-200', email: null, tenantId, organizationId },
    { id: 'p2', phoneCallId: 'call-b', phoneNumber: null, email: 'Jane@Example.com', tenantId, organizationId },
    { id: 'p3', phoneCallId: 'call-c', phoneNumber: '+1 555 000 1111', email: 'other@example.com', tenantId, organizationId },
  ]
  const transcripts = [
    { id: 't1', phoneCallId: 'call-a', version: 1, providerKey: 'demo', segments: [], text: 'A', createdAt: new Date(), organizationId, tenantId },
    { id: 't2', phoneCallId: 'call-c', version: 1, providerKey: 'demo', segments: [], text: 'C', createdAt: new Date(), organizationId, tenantId },
  ]
  const em = {
    fork() {
      return em
    },
    async find(entity: unknown, where: { phoneCallId?: { $in: string[] } }) {
      if (entity === PhoneCallParticipant) return participants
      if (entity === PhoneCallTranscriptVersion) {
        const ids = where.phoneCallId?.$in ?? []
        return transcripts.filter((row) => ids.includes(row.phoneCallId))
      }
      return []
    },
  }
  return em as unknown as EntityManager
}

describe('phone call transcript privacy handler', () => {
  it('matches participants by phone digits and case-insensitive email', async () => {
    const em = createFakeEm()
    const ids = await findCallIdsForLookup(em, { tenantId, organizationId }, {
      phones: ['+48500100200'],
      emails: ['jane@example.com'],
    })
    expect(ids.sort()).toEqual(['call-a', 'call-b'])
  })

  it('finds nothing without an email or phone to match', async () => {
    const em = createFakeEm()
    expect(await findCallIdsForLookup(em, { tenantId }, {})).toEqual([])
  })

  it('exports and counts only the transcripts of matched calls', async () => {
    const handler = createPhoneCallTranscriptPrivacyHandler(createFakeEm())
    const request = { scope: { tenantId, organizationId }, lookup: { phones: ['+48500100200'] } }
    const exported = await handler.exportSubject(request)
    expect(exported.sections).toHaveLength(1)
    expect(exported.sections[0].records.map((record) => record.id)).toEqual(['t1'])
    const counted = await handler.countSubject!(request)
    expect(counted).toEqual({ sections: [{ key: 'phone_call_transcripts', records: 1 }], files: 0 })
  })
})
