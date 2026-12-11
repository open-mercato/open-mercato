import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteIngestedPhoneCallFixture,
  ingestPhoneCallFixture,
  readActiveTranscriptPointer,
  readRawTranscriptRows,
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

type EraseBody = { ok?: boolean; versionCount?: number }
type DetailBody = { activeTranscript?: unknown }

/**
 * TC-PHONE-HUB-011 — `DELETE /api/phone_calls/calls/:id/transcripts` hard-deletes every version
 * and clears the active pointer, and is refused without `phone_calls.manage` even for a reader
 * who may see transcript content.
 */
test.describe('TC-PHONE-HUB-011: transcript erase', () => {
  test('erases every version and clears the pointer; 403 without phone_calls.manage', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'Phone011!Pass1'
    const email = `qa-phone-hub-011-${stamp}@acme.com`
    let superToken: string | null = null
    let scope: ReturnType<typeof getTokenScope> | null = null
    let callId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      const adminToken = await getAuthToken(request)
      scope = getTokenScope(adminToken)
      superToken = await getAuthToken(request, 'superadmin')
      callId = (await ingestPhoneCallFixture(scope, {
        providerKey: `qa-erase-${stamp}`,
        externalCallId: `qa-phone-hub-011-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [],
        rawPayload: { source: 'TC-PHONE-HUB-011' },
      })).phoneCallId
      await recordTranscriptFixture(scope, { phoneCallId: callId, providerKey: 'qa', segments: [{ role: 'caller', startSec: 0, text: 'One' }] })
      await recordTranscriptFixture(scope, { phoneCallId: callId, providerKey: 'qa', segments: [{ role: 'caller', startSec: 0, text: 'Two' }] })
      expect(await readRawTranscriptRows(callId)).toHaveLength(2)

      roleId = await createRoleFixture(request, superToken, { name: `qa_phone_hub_011_${stamp}`, tenantId: scope.tenantId })
      await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superToken,
        data: { roleId, features: ['phone_calls.view', 'phone_calls.transcript.view'], organizations: [scope.organizationId] },
      })
      userId = await createUserFixture(request, superToken, {
        email,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      const readerToken = await getAuthToken(request, email, password)

      const refused = await apiRequest(request, 'DELETE', `/api/phone_calls/calls/${callId}/transcripts`, { token: readerToken })
      expect(refused.status(), 'erasing needs phone_calls.manage').toBe(403)
      expect(await readRawTranscriptRows(callId), 'a refused erase leaves every version').toHaveLength(2)

      const erased = await apiRequest(request, 'DELETE', `/api/phone_calls/calls/${callId}/transcripts`, { token: adminToken })
      expect(erased.status()).toBe(200)
      expect(await readJsonSafe<EraseBody>(erased)).toMatchObject({ ok: true, versionCount: 2 })

      expect(await readRawTranscriptRows(callId), 'every version is hard-deleted').toHaveLength(0)
      expect(await readActiveTranscriptPointer(callId)).toBeNull()

      const detail = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}`, { token: adminToken })
      expect((await readJsonSafe<DetailBody>(detail))?.activeTranscript).toBeNull()
      const transcript = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript`, { token: adminToken })
      expect(transcript.status()).toBe(404)
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, callId)
      await deleteUserIfExists(request, superToken, userId)
      await deleteRoleIfExists(request, superToken, roleId)
    }
  })
})
