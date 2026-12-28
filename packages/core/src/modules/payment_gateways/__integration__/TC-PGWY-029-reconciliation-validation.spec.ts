import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { capturePayment, createPaymentSession } from './helpers/fixtures'

type ReconciliationFixture = {
  transactionId: string
  operationId: string
  currencyCode: string
  amount: string
}

async function createReconciliationCaseFixture(
  request: APIRequestContext,
  token: string,
  amount = 50,
  currencyCode = 'USD',
): Promise<ReconciliationFixture> {
  const session = await createPaymentSession(request, token, {
    providerKey: 'mock',
    amount,
    currencyCode,
    captureMethod: 'manual',
  })
  await capturePayment(request, token, session.transactionId, amount)

  const operationId = await withClient(async (client) => {
    await client.query(
      `update gateway_transactions set unified_status = 'cancelled' where id = $1`,
      [session.transactionId],
    )
    const updated = await client.query<{ id: string }>(
      `update gateway_payment_operations
         set created_at = now() - interval '2 minutes',
             result = coalesce(result, '{}'::jsonb) || jsonb_build_object(
               'status', 'captured',
               'capturedAmount', $2::numeric,
               'capturedAmountExact', $3::text,
               '__settledTransactionStatus', 'cancelled'
             )
       where transaction_id = $1
         and operation_type = 'capture'
         and status = 'succeeded'
       returning id`,
      [session.transactionId, amount, String(amount)],
    )
    if (!updated.rows[0]?.id) {
      throw new Error(`Expected succeeded capture operation for transaction ${session.transactionId}`)
    }
    return updated.rows[0].id
  })

  return {
    transactionId: session.transactionId,
    operationId,
    currencyCode,
    amount: String(amount),
  }
}

async function deleteTransactions(ids: string[]) {
  if (!ids.length) return
  await withClient(async (client) => {
    await client.query("delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)", [ids])
    await client.query('delete from gateway_payment_operations where transaction_id = any($1::uuid[])', [ids])
    await client.query('delete from gateway_transactions where id = any($1::uuid[])', [ids])
  })
}

/**
 * TC-PGWY-029: Capture reconciliation amount validation (issue #14235)
 *
 * Verifies that malformed decimal amounts (`abc`, `12,5,0`) and non-positive amounts
 * return HTTP 422 with structured field validation errors instead of HTTP 500, and that
 * the reconciliation form UI surfaces localized field validation messages directly under
 * the Exact amount field while preserving valid decimal-comma / decimal-dot submission
 * and mismatch error handling.
 */
test.describe('TC-PGWY-029: Capture reconciliation amount validation', () => {
  test('returns HTTP 422 with structured field errors for malformed amounts and resolves exact amounts via API', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const createdTransactionIds: string[] = []

    try {
      const fixture = await createReconciliationCaseFixture(request, token, 50, 'USD')
      createdTransactionIds.push(fixture.transactionId)
      const confirmedAt = new Date(Date.now() - 10_000).toISOString()

      for (const invalidAmount of ['abc', '12,5,0']) {
        const enResponse = await apiRequest(request, 'POST', `/api/payment_gateways/reconciliations/${fixture.operationId}/resolve`, {
          token,
          headers: { 'Accept-Language': 'en' },
          data: {
            refundReference: `REF-INVALID-${randomUUID()}`,
            refund: { amount: invalidAmount, currencyCode: fixture.currencyCode },
            confirmedAt,
            confirmed: true,
          },
        })
        expect(enResponse.status()).toBe(422)
        const enBody = await enResponse.json()
        expect(enBody.fieldErrors?.['refund.amount']).toContain('valid decimal number')
        expect(enBody.details).toEqual(expect.arrayContaining([
          expect.objectContaining({ path: ['refund', 'amount'] }),
        ]))

        const plResponse = await apiRequest(request, 'POST', `/api/payment_gateways/reconciliations/${fixture.operationId}/resolve`, {
          token,
          headers: { 'Accept-Language': 'pl' },
          data: {
            refundReference: `REF-INVALID-PL-${randomUUID()}`,
            refund: { amount: invalidAmount, currencyCode: fixture.currencyCode },
            confirmedAt,
            confirmed: true,
          },
        })
        expect(plResponse.status()).toBe(422)
        const plBody = await plResponse.json()
        expect(plBody.fieldErrors?.['refund.amount']).toContain('prawidłową liczbą dziesiętną')
      }

      const zeroResponse = await apiRequest(request, 'POST', `/api/payment_gateways/reconciliations/${fixture.operationId}/resolve`, {
        token,
        headers: { 'Accept-Language': 'en' },
        data: {
          refundReference: `REF-ZERO-${randomUUID()}`,
          refund: { amount: '0', currencyCode: fixture.currencyCode },
          confirmedAt,
          confirmed: true,
        },
      })
      expect(zeroResponse.status()).toBe(422)
      expect((await zeroResponse.json()).fieldErrors?.['refund.amount']).toContain('greater than zero')

      const mismatchResponse = await apiRequest(request, 'POST', `/api/payment_gateways/reconciliations/${fixture.operationId}/resolve`, {
        token,
        headers: { 'Accept-Language': 'en' },
        data: {
          refundReference: `REF-MISMATCH-${randomUUID()}`,
          refund: { amount: '49.99', currencyCode: fixture.currencyCode },
          confirmedAt,
          confirmed: true,
        },
      })
      expect(mismatchResponse.status()).toBe(409)
      expect(await mismatchResponse.json()).toMatchObject({
        code: 'payment_reconciliation_evidenceMismatch',
      })

      const validResponse = await apiRequest(request, 'POST', `/api/payment_gateways/reconciliations/${fixture.operationId}/resolve`, {
        token,
        data: {
          refundReference: `REF-VALID-${randomUUID()}`,
          refund: { amount: '50.00', currencyCode: fixture.currencyCode },
          confirmedAt,
          confirmed: true,
        },
      })
      expect(validResponse.status()).toBe(200)
      expect(await validResponse.json()).toMatchObject({
        id: fixture.operationId,
        reconciliation: { status: 'resolved' },
      })
    } finally {
      await deleteTransactions(createdTransactionIds)
    }
  })

  test('displays localized field validation errors under the amount field in Polish and resolves valid decimal-comma and decimal-dot inputs', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const createdTransactionIds: string[] = []

    try {
      const plFixture = await createReconciliationCaseFixture(request, token, 50, 'USD')
      const enFixture = await createReconciliationCaseFixture(request, token, 50, 'USD')
      createdTransactionIds.push(plFixture.transactionId, enFixture.transactionId)

      const confirmedAt = new Date(Date.now() - 10_000).toISOString()

      // Polish locale: malformed amounts, mismatch error, then valid decimal comma
      await setAuthSessionCookies(page, token, { locale: 'pl' })
      await page.goto('/backend/payment-gateways/reconciliations', { waitUntil: 'domcontentloaded' })
      await page.getByText(plFixture.operationId).click()

      const plRefInput = page.getByLabel(/Identyfikator zwrotu u dostawcy/)
      const plAmountInput = page.getByLabel(/Dokładna kwota/)
      const plAmountField = page.locator('[data-crud-field-id="refundAmount"]')
      const plTimeInput = page.getByLabel(/Czas ostatecznego rozliczenia/)
      const plCheckbox = page.getByRole('checkbox', { name: /Sprawdzono/ })
      const plSubmitButton = page.locator('form').getByRole('button', { name: 'Zapisz potwierdzony zwrot' })

      await plRefInput.fill(`ZWROT-${randomUUID().slice(0, 8)}`)
      await plTimeInput.fill(confirmedAt)
      await plCheckbox.check()

      for (const invalidAmount of ['abc', '12,5,0']) {
        await plAmountInput.fill(invalidAmount)
        await plSubmitButton.click()
        await expect(plAmountField).toContainText('Kwota musi być prawidłową liczbą dziesiętną w obsługiwanym zakresie')
        await expect(page.getByText('Nie można zapisać dowodu zwrotu.')).toHaveCount(0)
      }

      // Mismatch amount (valid decimal comma, wrong value)
      await plAmountInput.fill('49,99')
      await plSubmitButton.click()
      await expect(page.locator('form').getByText('Potwierdź pełny rozliczony zwrot w oryginalnej walucie i dokładnej kwocie z prawidłowym czasem rozliczenia.')).toBeVisible()

      // Valid Polish decimal comma amount resolves the case
      await plAmountInput.fill('50,00')
      await plSubmitButton.click()
      await expect(page.getByText(plFixture.operationId)).toHaveCount(0)

      // English locale: malformed amount then valid decimal dot
      await setAuthSessionCookies(page, token, { locale: 'en' })
      await page.goto('/backend/payment-gateways/reconciliations', { waitUntil: 'domcontentloaded' })
      await page.getByText(enFixture.operationId).click()

      const enRefInput = page.getByLabel(/Provider refund reference/)
      const enAmountInput = page.getByLabel(/Exact amount/)
      const enAmountField = page.locator('[data-crud-field-id="refundAmount"]')
      const enTimeInput = page.getByLabel(/Final settlement time/)
      const enCheckbox = page.getByRole('checkbox', { name: /verified/i })
      const enSubmitButton = page.locator('form').getByRole('button', { name: 'Record confirmed refund' })

      await enRefInput.fill(`REF-${randomUUID().slice(0, 8)}`)
      await enTimeInput.fill(confirmedAt)
      await enCheckbox.check()

      await enAmountInput.fill('abc')
      await enSubmitButton.click()
      await expect(enAmountField).toContainText('Amount must be a valid decimal number within the supported range')
      await expect(page.getByText('Could not record the refund evidence.')).toHaveCount(0)

      await enAmountInput.fill('50.00')
      await enSubmitButton.click()
      await expect(page.getByText(enFixture.operationId)).toHaveCount(0)
    } finally {
      await deleteTransactions(createdTransactionIds)
    }
  })
})
