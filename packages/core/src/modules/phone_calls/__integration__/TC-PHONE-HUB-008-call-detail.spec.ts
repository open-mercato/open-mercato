import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteIngestedPhoneCallFixture,
  deletePhoneCallsIfExist,
  ingestPhoneCallFixture,
  recordTranscriptFixture,
  seedPhoneCalls,
} from './helpers/phoneCallsFixtures'

type Participant = { role?: string; displayName?: string | null; phoneNumber?: string | null; email?: string | null }
type DetailBody = {
  call?: Record<string, unknown> & { id?: string; externalCallId?: string; direction?: string; hasRecording?: boolean }
  participants?: Participant[]
  activeTranscript?: unknown
}

/**
 * TC-PHONE-HUB-008 — `GET /api/phone_calls/calls/:id` returns one call with its decrypted
 * participants, never the recording link or the raw payload, and a call in another
 * organization is indistinguishable from a missing one.
 *
 * The call is ingested through the command bus because participants are encrypted: a direct
 * INSERT would store plaintext that the decrypting read path cannot be trusted to return.
 */
test.describe('TC-PHONE-HUB-008: phone call detail route', () => {
  test('returns the call with participants and hides other organizations', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'Phone008!Pass1'
    const email = `qa-phone-hub-008-${stamp}@acme.com`
    const externalCallId = `qa-phone-hub-008-${stamp}`

    let superToken: string | null = null
    let ingestedId: string | null = null
    let otherOrgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let foreign: string[] = []
    let scope: ReturnType<typeof getTokenScope> | null = null

    try {
      const adminToken = await getAuthToken(request)
      scope = getTokenScope(adminToken)

      const ingested = await ingestPhoneCallFixture(scope, {
        providerKey: `qa-detail-${stamp}`,
        externalCallId,
        externalConversationId: `conv-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [
          { role: 'caller', phoneNumber: '+48500100200', displayName: `Caller ${stamp}` },
          { role: 'agent', displayName: `Agent ${stamp}`, email: `agent-${stamp}@example.com` },
        ],
        recording: { url: `https://recordings.example.com/${stamp}.mp3?token=secret` },
        startedAt: new Date('2026-03-10T09:00:00Z'),
        durationSeconds: 125,
        rawPayload: { source: 'TC-PHONE-HUB-008' },
      })
      ingestedId = ingested.phoneCallId

      const response = await apiRequest(request, 'GET', `/api/phone_calls/calls/${ingestedId}`, { token: adminToken })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<DetailBody>(response)
      expect(body?.call?.id).toBe(ingestedId)
      expect(body?.call?.externalCallId).toBe(externalCallId)
      expect(body?.call?.direction).toBe('inbound')
      expect(body?.call?.hasRecording, 'the recording is signalled without exposing its link').toBe(true)
      expect(body?.call, 'the tokenized recording link stays out of the payload').not.toHaveProperty('recordingUrl')
      expect(body?.call, 'the raw provider payload stays out of the payload').not.toHaveProperty('rawSnapshot')
      expect(JSON.stringify(body)).not.toContain('token=secret')
      expect(body?.activeTranscript, 'no transcript has been recorded yet').toBeNull()

      const participants = body?.participants ?? []
      expect(participants).toHaveLength(2)
      expect(participants).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'caller', phoneNumber: '+48500100200', displayName: `Caller ${stamp}` }),
        expect.objectContaining({ role: 'agent', email: `agent-${stamp}@example.com` }),
      ]))

      const transcriptText = `Transcript content ${stamp} must stay out of the detail`
      const recorded = await recordTranscriptFixture(scope, {
        phoneCallId: ingestedId,
        providerKey: `qa-detail-${stamp}`,
        language: 'en',
        segments: [
          { role: 'agent', startSec: 0, endSec: 2, text: transcriptText },
          { role: 'caller', startSec: 2.5, text: 'Thanks' },
        ],
      })
      const withTranscript = await apiRequest(request, 'GET', `/api/phone_calls/calls/${ingestedId}`, { token: adminToken })
      expect(withTranscript.status()).toBe(200)
      const withTranscriptBody = await readJsonSafe<DetailBody>(withTranscript)
      expect(withTranscriptBody?.activeTranscript).toEqual({
        versionId: recorded.versionId,
        version: 1,
        language: 'en',
        segmentCount: 2,
        createdAt: expect.any(String),
      })
      expect(JSON.stringify(withTranscriptBody), 'the detail carries a summary, never transcript content').not.toContain(transcriptText)

      const missing = await apiRequest(request, 'GET', `/api/phone_calls/calls/${randomUUID()}`, { token: adminToken })
      expect(missing.status(), 'an unknown id is a 404').toBe(404)
      const malformed = await apiRequest(request, 'GET', '/api/phone_calls/calls/not-a-uuid', { token: adminToken })
      expect(malformed.status(), 'a malformed id is a 404').toBe(404)

      superToken = await getAuthToken(request, 'superadmin')
      otherOrgId = await createOrganizationFixture(request, superToken, {
        name: `qa-phone-hub-008-org-${stamp}`,
        tenantId: scope.tenantId,
      })
      foreign = await seedPhoneCalls([{
        organizationId: otherOrgId,
        tenantId: scope.tenantId,
        externalCallId: `qa-phone-hub-008-foreign-${stamp}`,
        direction: 'inbound',
        status: 'completed',
      }])

      roleId = await createRoleFixture(request, superToken, { name: `qa_phone_hub_008_${stamp}`, tenantId: scope.tenantId })
      await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superToken,
        data: { roleId, features: ['phone_calls.view'], organizations: [scope.organizationId] },
      })
      userId = await createUserFixture(request, superToken, {
        email,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      const home = await apiRequest(request, 'GET', `/api/phone_calls/calls/${ingestedId}`, { token: userToken })
      expect(home.status(), 'the scoped user reads a call of their own organization').toBe(200)
      const foreignRead = await apiRequest(request, 'GET', `/api/phone_calls/calls/${foreign[0]}`, { token: userToken })
      expect(foreignRead.status(), 'another organization call is indistinguishable from a missing one').toBe(404)
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, ingestedId)
      await deletePhoneCallsIfExist(foreign)
      await deleteUserIfExists(request, superToken, userId)
      await deleteRoleIfExists(request, superToken, roleId)
      await deleteOrganizationIfExists(request, superToken, otherOrgId)
    }
  })
})
