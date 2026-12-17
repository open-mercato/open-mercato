import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  countActiveEncryptionMaps,
  deleteIngestedPhoneCallFixture,
  ingestPhoneCallFixture,
  readRawTranscriptRows,
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

const TRANSCRIPT_ENTITY_ID = 'phone_calls:phone_call_transcript_version'

/**
 * TC-PHONE-HUB-014 — transcript content is encrypted at rest. After a record through the
 * command, the raw `segments` and `text` columns read over SQL carry no plaintext, while the
 * transcript route still returns it decrypted.
 */
test.describe('TC-PHONE-HUB-014: transcript encryption at rest', () => {
  test('raw segments and text columns are not plaintext', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const secret = `Confidential order detail ${stamp}`
    let scope: ReturnType<typeof getTokenScope> | null = null
    let callId: string | null = null

    try {
      const token = await getAuthToken(request)
      scope = getTokenScope(token)
      test.skip((await countActiveEncryptionMaps(scope.tenantId)) === 0, 'tenant data encryption is not active')
      expect(
        await countActiveEncryptionMaps(scope.tenantId, TRANSCRIPT_ENTITY_ID),
        'the tenant has an encryption map for transcripts',
      ).toBeGreaterThan(0)

      callId = (await ingestPhoneCallFixture(scope, {
        providerKey: `qa-enc-${stamp}`,
        externalCallId: `qa-phone-hub-014-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [],
        rawPayload: { source: 'TC-PHONE-HUB-014' },
      })).phoneCallId
      await recordTranscriptFixture(scope, {
        phoneCallId: callId,
        providerKey: 'qa',
        segments: [{ role: 'caller', speaker: 'Customer', startSec: 0, text: secret }],
      })

      const rows = await readRawTranscriptRows(callId)
      expect(rows).toHaveLength(1)
      expect(rows[0].text).not.toContain(secret)
      expect(rows[0].segments).not.toContain(secret)
      expect(rows[0].segments).not.toContain('Customer')

      const response = await apiRequest(request, 'GET', `/api/phone_calls/calls/${callId}/transcript`, { token })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ text?: string; segments?: Array<{ text?: string }> }>(response)
      expect(body?.text).toBe(secret)
      expect(body?.segments?.[0]?.text).toBe(secret)
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, callId)
    }
  })
})
