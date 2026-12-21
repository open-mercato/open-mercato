import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  submitAndExpect,
  transitionAndExpect,
  uniqueLabel,
} from './helpers'

test.describe('TC-WC-8725: return-label idempotency contract', () => {
  test('rejects mismatched header/body idempotency keys, replays notConfigured safely, and rejects reused key on a different version', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-8725-rl')
    let claimId: string | null = null

    try {
      let claim = await createClaimFixture(request, adminToken, {
        claimType: 'return',
        customerName: `QA WC Idempotency ${stamp}`,
        reasonCode: 'damaged',
        currencyCode: 'USD',
      })
      claimId = claim.id
      claim = await submitAndExpect(request, adminToken, claim)
      claim = await transitionAndExpect(request, adminToken, claim, 'in_review')
      claim = await transitionAndExpect(request, adminToken, claim, 'approved')

      const mismatchResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': `${stamp}-header` },
        data: { claimId: claim.id, idempotencyKey: `${stamp}-body`, updatedAt: claim.updatedAt },
      })
      expect(mismatchResponse.status()).toBe(400)

      const key = `${stamp}-key`
      const firstResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': key },
        data: { claimId: claim.id, updatedAt: claim.updatedAt },
      })
      expect(firstResponse.status()).toBe(200)
      expect(await readJsonSafe(firstResponse)).toEqual({ status: 'notConfigured' })

      const replayResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': key },
        data: { claimId: claim.id, updatedAt: claim.updatedAt },
      })
      expect(replayResponse.status()).toBe(200)
      expect(await readJsonSafe(replayResponse)).toEqual({ status: 'notConfigured' })

      const conflictResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': key },
        data: { claimId: claim.id, updatedAt: '2099-01-01T00:00:00.000Z' },
      })
      expect(conflictResponse.status()).toBe(409)
      expect(await readJsonSafe(conflictResponse)).toMatchObject({
        code: 'warranty_claims.errors.idempotencyKeyConflict',
      })
    } finally {
      await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
    }
  })
})
