import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCheckoutClientHeaders,
  createCustomAmountTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  listCheckoutTransactions,
  readCheckoutTransaction,
  submitPayLink,
} from './helpers/fixtures'

/**
 * TC-CHKT-14767: Public pay page validates custom amount currency minor-unit precision
 * immediately on input/blur/submit, marks the field invalid, avoids showing a rounded
 * payable total, and formats rejected amounts with the active locale's decimal separator.
 */
test.describe('TC-CHKT-14767: public pay page custom amount decimal precision validation', () => {
  test('validates 3-decimal PLN input before Pay now in Polish locale and formats server errors per locale', async ({
    page,
    request,
    baseURL,
  }) => {
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      const link = await createLinkFixture(request, token, {
        ...createCustomAmountTemplateInput({
          status: 'active',
          customAmountMin: 10,
          customAmountMax: 200,
          customAmountCurrencyCode: 'PLN',
          collectCustomerDetails: false,
          gatewayProviderKey: 'mock',
        }),
      })
      linkId = link.id

      const expectedPolishPrecisionError =
        'Kwota 15,999 ma więcej miejsc po przecinku, niż obsługuje waluta PLN (2)'

      await page.context().setExtraHTTPHeaders(createCheckoutClientHeaders())
      await page.context().addCookies([
        { name: 'locale', value: 'pl', url: new URL('/', baseURL).href },
      ])

      const payUrl = `/pay/${encodeURIComponent(link.slug)}`
      await page.goto(payUrl)

      const amountInput = page.locator('#checkout-custom-amount')
      await amountInput.waitFor({ state: 'visible' })
      await expect(amountInput).toHaveAttribute('type', 'text')
      await expect(amountInput).toHaveAttribute('inputmode', 'decimal')

      const amountError = page.locator('#checkout-custom-amount-error')
      const summarySection = page.locator('[data-component-handle="section:checkout.pay-page.summary"]')
      const submitButton = page.getByRole('button', { name: 'Zapłać teraz', exact: true })

      let unexpectedSubmitCount = 0
      const trackSubmit = (req: import('@playwright/test').Request) => {
        if (
          req.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`)
          && req.method() === 'POST'
        ) {
          unexpectedSubmitCount += 1
        }
      }
      page.on('request', trackSubmit)

      try {
        // 1. Comma-formatted 3-decimal input ("15,999") fails immediately on input & blur
        await amountInput.fill('15,999')
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(amountError).toBeVisible()
        await expect(amountError).toHaveText(expectedPolishPrecisionError)
        await expect(summarySection).toContainText('Nieprawidłowa kwota')
        await expect(summarySection).not.toContainText('16,00')

        await amountInput.blur()
        await expect(amountInput).toHaveValue('15,999')
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(amountError).toHaveText(expectedPolishPrecisionError)
        await expect(summarySection).not.toContainText('16,00')

        await submitButton.click()
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(amountError).toHaveText(expectedPolishPrecisionError)
        await expect(summarySection).not.toContainText('16,00')
        await expect(page.getByText('15.999')).toHaveCount(0)

        // 2. Dot-formatted 3-decimal input ("15.999") also fails immediately with Polish comma message
        await amountInput.fill('15.999')
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(amountError).toHaveText(expectedPolishPrecisionError)
        await expect(summarySection).toContainText('Nieprawidłowa kwota')
        await expect(summarySection).not.toContainText('16,00')

        await amountInput.blur()
        await expect(amountInput).toHaveValue('15,999')
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(amountError).toHaveText(expectedPolishPrecisionError)

        await submitButton.click()
        await expect(amountInput).toHaveAttribute('aria-invalid', 'true')
        await expect(page.getByText('15.999')).toHaveCount(0)

        expect(unexpectedSubmitCount, 'invalid precision inputs must not POST /submit').toBe(0)
      } finally {
        page.off('request', trackSubmit)
      }

      // 3. Direct server API rejection also formats the amount using the request locale
      const plApiResponse = await submitPayLink(
        request,
        link.slug,
        {
          customerData: {},
          acceptedLegalConsents: {},
          amount: '15.999' as unknown as number,
        },
        { headers: { Cookie: 'locale=pl' } },
      )
      expect(plApiResponse.status()).toBe(400)
      const plApiBody = (await plApiResponse.json()) as { error?: string }
      expect(plApiBody.error).toBe(expectedPolishPrecisionError)

      const enApiResponse = await submitPayLink(
        request,
        link.slug,
        {
          customerData: {},
          acceptedLegalConsents: {},
          amount: '15.999' as unknown as number,
        },
        { headers: { Cookie: 'locale=en' } },
      )
      expect(enApiResponse.status()).toBe(400)
      const enApiBody = (await enApiResponse.json()) as { error?: string }
      expect(enApiBody.error).toBe('Amount 15.999 has more decimal places than PLN supports (2)')

      // Verify zero transactions were created by invalid inputs or rejected API calls
      const beforeValid = await listCheckoutTransactions(request, token, `linkId=${encodeURIComponent(link.id)}`)
      expect(beforeValid.items).toHaveLength(0)

      // 4. Correcting to a valid 2-decimal amount ("15,99") clears the error and submits cleanly
      await amountInput.fill('15,99')
      await expect(amountInput).not.toHaveAttribute('aria-invalid', 'true')
      await expect(amountError).toHaveCount(0)
      await expect(summarySection).toContainText('15,99')
      await expect(summarySection).not.toContainText('Nieprawidłowa kwota')

      const submitResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`)
          && res.request().method() === 'POST',
      )
      await submitButton.click()
      const submitResponse = await submitResponsePromise
      expect(submitResponse.status()).toBe(201)
      const submitBody = (await submitResponse.json()) as { transactionId?: string }
      expect(submitBody.transactionId).toBeTruthy()

      const savedTransaction = await readCheckoutTransaction(request, token, submitBody.transactionId!)
      expect((savedTransaction as { amountExact?: string }).amountExact ?? String((savedTransaction as { amount?: unknown }).amount)).toBe('15.99')
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
