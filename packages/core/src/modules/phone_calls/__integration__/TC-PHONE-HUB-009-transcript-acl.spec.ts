import { randomInt } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

type TranscriptBody = { segments?: Array<{ role?: string; text?: string }>; version?: number }

/**
 * TC-PHONE-HUB-009 — transcript content is gated separately from the call: `phone_calls.view`
 * alone reads the call but gets 403 on its transcript; adding `phone_calls.transcript.view`
 * returns the segments.
 */
test.describe('TC-PHONE-HUB-009: transcript access control', () => {
  test('phone_calls.view alone is refused, phone_calls.transcript.view reads the segments', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'Phone009!Pass1'
    let superToken: string | null = null
    let scope: ReturnType<typeof getTokenScope> | null = null
    let callId: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []

    async function createScopedUser(context: APIRequestContext, label: string, features: string[]): Promise<string> {
      if (!superToken || !scope) throw new Error('[internal] fixtures not ready')
      const roleId = await createRoleFixture(context, superToken, { name: `qa_phone_hub_009_${label}_${stamp}`, tenantId: scope.tenantId })
      roleIds.push(roleId)
      await apiRequest(context, 'PUT', '/api/auth/roles/acl', {
        token: superToken,
        data: { roleId, features, organizations: [scope.organizationId] },
      })
      const email = `qa-phone-hub-009-${label}-${stamp}@acme.com`
      userIds.push(await createUserFixture(context, superToken, {
        email,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      }))
      return getAuthToken(context, email, password)
    }

    try {
      superToken = await getAuthToken(request, 'superadmin')
      scope = getTokenScope(await getAuthToken(request))
      const ingested = await ingestPhoneCallFixture(scope, {
        providerKey: `qa-acl-${stamp}`,
        externalCallId: `qa-phone-hub-009-${stamp}`,
        direction: 'web',
        status: 'completed',
        participants: [],
        rawPayload: { source: 'TC-PHONE-HUB-009' },
      })
      callId = ingested.phoneCallId
      await recordTranscriptFixture(scope, {
        phoneCallId: callId,
        providerKey: `qa-acl-${stamp}`,
        segments: [
          { role: 'agent', startSec: 0, text: `Agent line ${stamp}` },
          { role: 'caller', startSec: 1.5, text: `Caller line ${stamp}` },
        ],
      })

      const viewerToken = await createScopedUser(request, 'viewer', ['phone_calls.view'])
      const readerToken = await createScopedUser(request, 'reader', ['phone_calls.view', 'phone_calls.transcript.view'])

      const detail = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}`, { token: viewerToken })
      expect(detail.status(), 'the call itself stays readable with phone_calls.view').toBe(200)

      const denied = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript`, { token: viewerToken })
      expect(denied.status(), 'transcript content needs phone_calls.transcript.view').toBe(403)
      expect(await denied.text()).not.toContain(`Agent line ${stamp}`)

      const allowed = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript`, { token: readerToken })
      expect(allowed.status()).toBe(200)
      const body = await readJsonSafe<TranscriptBody>(allowed)
      expect(body?.version).toBe(1)
      expect(body?.segments).toEqual([
        expect.objectContaining({ role: 'agent', text: `Agent line ${stamp}` }),
        expect.objectContaining({ role: 'caller', text: `Caller line ${stamp}` }),
      ])
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, callId)
      for (const userId of userIds) await deleteUserIfExists(request, superToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superToken, roleId)
    }
  })
})
