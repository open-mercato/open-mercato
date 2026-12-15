import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteIngestedPhoneCallFixture,
  ingestPhoneCallFixture,
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

type TranscriptBody = {
  version?: number
  isActive?: boolean
  segments?: Array<{ text?: string }>
  versions?: Array<{ version?: number; isActive?: boolean }>
}

/**
 * TC-PHONE-HUB-010 — `phone_calls.transcript.record` through the command bus: re-recording the
 * same content is a no-op, new content becomes version 2 and the active one, and version 1
 * stays readable through `?version=1`.
 */
test.describe('TC-PHONE-HUB-010: transcript record and versions', () => {
  test('same content is a no-op, new content is version 2, version 1 stays readable', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let scope: ReturnType<typeof getTokenScope> | null = null
    let callId: string | null = null

    try {
      const token = await getAuthToken(request)
      scope = getTokenScope(token)
      callId = (await ingestPhoneCallFixture(scope, {
        providerKey: `qa-versions-${stamp}`,
        externalCallId: `qa-phone-hub-010-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [],
        rawPayload: { source: 'TC-PHONE-HUB-010' },
      })).phoneCallId

      const firstSegments = [{ role: 'caller' as const, startSec: 0, text: `First take ${stamp}` }]
      const first = await recordTranscriptFixture(scope, { phoneCallId: callId, providerKey: 'qa', segments: firstSegments })
      expect(first).toMatchObject({ version: 1, created: true })

      const repeat = await recordTranscriptFixture(scope, { phoneCallId: callId, providerKey: 'qa', segments: firstSegments })
      expect(repeat, 'identical content must not create a version').toMatchObject({ versionId: first.versionId, version: 1, created: false })

      const second = await recordTranscriptFixture(scope, {
        phoneCallId: callId,
        providerKey: 'qa',
        segments: [{ role: 'caller', startSec: 0, text: `Second take ${stamp}` }],
      })
      expect(second).toMatchObject({ version: 2, created: true })

      const active = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript`, { token })
      expect(active.status()).toBe(200)
      const activeBody = await readJsonSafe<TranscriptBody>(active)
      expect(activeBody?.version).toBe(2)
      expect(activeBody?.isActive).toBe(true)
      expect(activeBody?.segments?.[0]?.text).toBe(`Second take ${stamp}`)
      expect(activeBody?.versions?.map((entry) => entry.version)).toEqual([2, 1])

      const older = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript?version=1`, { token })
      expect(older.status()).toBe(200)
      const olderBody = await readJsonSafe<TranscriptBody>(older)
      expect(olderBody?.version).toBe(1)
      expect(olderBody?.isActive).toBe(false)
      expect(olderBody?.segments?.[0]?.text).toBe(`First take ${stamp}`)

      const unknown = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript?version=9`, { token })
      expect(unknown.status()).toBe(404)
      const invalid = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript?version=abc`, { token })
      expect(invalid.status()).toBe(400)
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, callId)
    }
  })
})
