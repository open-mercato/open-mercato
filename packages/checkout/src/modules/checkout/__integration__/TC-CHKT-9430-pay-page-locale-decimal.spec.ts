import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCheckoutClientHeaders,
  createCustomAmountTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  readCheckoutTransaction,
} from './helpers/fixtures'

test.describe('TC-CHKT-9430: public pay page custom amount Polish decimal comma', () => {
  test('accepts Polish decimal comma and dot on custom_amount pay page without dropping the comma', async ({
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

      await page.context().setExtraHTTPHeaders(createCheckoutClientHeaders())
      await page.context().addCookies([
        { name: 'locale', value: 'pl', url: new URL('/', baseURL).href },
      ])

      const payUrl = `/pay/${encodeURIComponent(link.slug)}`

      // 1. Validate invalid text, cleared empty input, and min/max bounds without sending submit requests
      await page.goto(payUrl)
      const amountInput = page.locator('#checkout-custom-amount')
      await amountInput.waitFor({ state: 'visible' })
      await expect(amountInput).toHaveAttribute('type', 'text')
      await expect(amountInput).toHaveAttribute('inputmode', 'decimal')

      const submitButton = page.getByRole('button', { name: 'Zapłać teraz', exact: true })
      let unexpectedSubmitFired = false
      const trackSubmit = (req: import('@playwright/test').Request) => {
        if (req.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`) && req.method() === 'POST') {
          unexpectedSubmitFired = true
        }
      }
      page.on('request', trackSubmit)
      try {
        // Invalid text must not turn into 0 and must show localized invalid-number error
        await amountInput.fill('15,99abc')
        await amountInput.blur()
        await expect(amountInput).toHaveValue('15,99abc')
        await submitButton.click()
        await expect(page.locator('#checkout-custom-amount-error')).toContainText('Wpisz prawidłową liczbę.')

        // Cleared input stays empty and shows required error
        await amountInput.fill('')
        await expect(amountInput).toHaveValue('')
        await submitButton.click()
        await expect(page.locator('#checkout-custom-amount-error')).toContainText('Podaj kwotę, aby kontynuować.')

        // Below minimum (5,5 < 10)
        await amountInput.fill('')
        await amountInput.pressSequentially('5,5')
        await expect(amountInput).toHaveValue('5,5')
        await submitButton.click()
        await expect(page.locator('#checkout-custom-amount-error')).toContainText('Podaj co najmniej')

        // Above maximum (250,5 > 200)
        await amountInput.fill('')
        await amountInput.pressSequentially('250,5')
        await expect(amountInput).toHaveValue('250,5')
        await submitButton.click()
        await expect(page.locator('#checkout-custom-amount-error')).toContainText('Podaj nie więcej niż')

        // Dot input normalizes to Polish comma on blur
        await amountInput.fill('')
        await amountInput.pressSequentially('15.99')
        await amountInput.blur()
        await expect(amountInput).toHaveValue('15,99')

        expect(unexpectedSubmitFired, 'invalid or out-of-range inputs must not POST /submit').toBe(false)
      } finally {
        page.off('request', trackSubmit)
      }

      // 2. Submit Polish decimal comma amounts ("150,5" and "15,99") and verify exact payload & saved transaction
      for (const [typed, expectedExact] of [
        ['150,5', '150.5'],
        ['15,99', '15.99'],
      ] as const) {
        await page.goto(payUrl)
        await amountInput.waitFor({ state: 'visible' })
        await amountInput.fill('')
        await amountInput.pressSequentially(typed)
        await expect(amountInput).toHaveValue(typed)

        const submitRequestPromise = page.waitForRequest(
          (req) => req.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`) && req.method() === 'POST',
        )
        const submitResponsePromise = page.waitForResponse(
          (res) => res.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`) && res.request().method() === 'POST',
        )
        await submitButton.click()

        const submitRequest = await submitRequestPromise
        const submitResponse = await submitResponsePromise
        expect(submitResponse.ok(), `POST /submit should succeed for "${typed}"`).toBe(true)

        const postedBody = submitRequest.postDataJSON() as { amount?: unknown }
        expect(postedBody.amount, `submitted amount for "${typed}"`).toBe(expectedExact)

        const responseBody = await submitResponse.json() as { transactionId?: string }
        expect(responseBody.transactionId, `transactionId should be returned for "${typed}"`).toBeTruthy()

        const transaction = await readCheckoutTransaction(request, token, responseBody.transactionId!) as {
          amount?: number
          amountExact?: string | null
          currencyCode?: string | null
        }
        expect(transaction.amountExact, `persisted amountExact for "${typed}"`).toBe(expectedExact)
        expect(transaction.amount, `persisted numeric amount for "${typed}"`).toBe(Number(expectedExact))
        expect(transaction.currencyCode).toBe('PLN')
      }
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
