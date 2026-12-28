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
  test('rejects mismatched/whitespace idempotency keys, rejects manual+key, replays notConfigured safely, and enforces key conflicts across versions and claims', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-8725-rl')
    let claimId: string | null = null
    let secondClaimId: string | null = null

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

      let secondClaim = await createClaimFixture(request, adminToken, {
        claimType: 'return',
        customerName: `QA WC Idempotency Second ${stamp}`,
        reasonCode: 'damaged',
        currencyCode: 'USD',
      })
      secondClaimId = secondClaim.id
      secondClaim = await submitAndExpect(request, adminToken, secondClaim)
      secondClaim = await transitionAndExpect(request, adminToken, secondClaim, 'in_review')
      secondClaim = await transitionAndExpect(request, adminToken, secondClaim, 'approved')

      const whitespaceResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': '   ' },
        data: { claimId: claim.id, updatedAt: claim.updatedAt },
      })
      expect(whitespaceResponse.status()).toBe(400)

      const manualWithKeyResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': `${stamp}-manual-key` },
        data: { claimId: claim.id, manual: true, trackingNumber: `TRK-${stamp}`, updatedAt: claim.updatedAt },
      })
      expect(manualWithKeyResponse.status()).toBe(400)

      const mismatchResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': `${stamp}-header` },
        data: { claimId: claim.id, idempotencyKey: `${stamp}-body`, updatedAt: claim.updatedAt },
      })
      expect(mismatchResponse.status()).toBe(400)

      const key = `${stamp}-key`
      const firstResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: {
          'Idempotency-Key': key,
          'x-om-ext-optimistic-lock-expected-updated-at': claim.updatedAt!,
        },
        data: { claimId: claim.id },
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

      const headerConflictResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: {
          'Idempotency-Key': key,
          'x-om-ext-optimistic-lock-expected-updated-at': '2099-01-01T00:00:00.000Z',
        },
        data: { claimId: claim.id },
      })
      expect(headerConflictResponse.status()).toBe(409)
      expect(await readJsonSafe(headerConflictResponse)).toMatchObject({
        code: 'warranty_claims.errors.idempotencyKeyConflict',
      })

      const crossClaimResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
        token: adminToken,
        headers: { 'Idempotency-Key': key },
        data: { claimId: secondClaim.id, updatedAt: secondClaim.updatedAt },
      })
      expect(crossClaimResponse.status()).toBe(409)
      expect(await readJsonSafe(crossClaimResponse)).toMatchObject({
        code: 'warranty_claims.errors.idempotencyKeyConflict',
      })
    } finally {
      await cancelThenDeleteClaimIfPossible(request, adminToken, secondClaimId)
      await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
    }
  })
})
