import { expect, test, type Locator } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

/**
 * TC-CAT-COMP-005: Canonical URL uses inline zod validation instead of native HTML5 bubble (#3485).
 *
 * Regression test for #3485: rendering Canonical URL as `<Input type="url">` caused the
 * browser's native constraint validation to intercept submit before zod ran, hiding both
 * `catalog.products.validation.canonicalUrlInvalid` and sibling compliance errors such as
 * `maxOrderQty < minOrderQty` (`catalog.products.validation.orderQtyRange`).
 *
 * Self-contained: create-page cases are blocked client-side (zero POST requests); the
 * edit-page case creates a fixture product via API and deletes it in `finally`.
 */

const PRODUCTS_PATH = '/api/catalog/products'
const CANONICAL_URL_INPUT = '#catalog-product-compliance-canonical-url'
const CANONICAL_URL_ERROR = '#catalog-product-compliance-canonical-url-error'
const MIN_QTY_INPUT = '#catalog-product-compliance-min-qty'
const MAX_QTY_INPUT = '#catalog-product-compliance-max-qty'
const MAX_QTY_ERROR = '#catalog-product-compliance-max-qty-error'

async function assertNoNativeUrlConstraint(canonicalInput: Locator): Promise<void> {
  await expect(canonicalInput).toHaveAttribute('type', 'text')
  await expect(canonicalInput).toHaveAttribute('inputmode', 'url')
  await expect(canonicalInput).toHaveAttribute('maxlength', '500')
  const state = await canonicalInput.evaluate((el) => {
    const input = el as HTMLInputElement
    return {
      valid: input.validity.valid,
      typeMismatch: input.validity.typeMismatch,
      validationMessage: input.validationMessage,
    }
  })
  expect(state.valid, 'canonical URL input must not fail native HTML5 validation').toBe(true)
  expect(state.typeMismatch, 'canonical URL input must not report typeMismatch').toBe(false)
  expect(state.validationMessage, 'canonical URL input must have no native validation message').toBe('')
}

test.describe('TC-CAT-COMP-005: canonical URL inline zod validation (#3485)', () => {
  test('create product (EN) renders canonical URL and maxOrderQty zod errors without native blocking', async ({ page }) => {
    test.setTimeout(120_000)
    const stamp = Date.now()
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    const postRequests: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes(PRODUCTS_PATH)) {
        postRequests.push(req.url())
      }
    })

    await login(page, 'admin')
    await page.context().addCookies([
      { name: 'locale', value: 'en', url: baseUrl, sameSite: 'Lax' },
      { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
      { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    ])

    await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', {
      timeout: 30_000,
    })

    const titleInput = page.getByPlaceholder('e.g., Summer sneaker').first()
    const descriptionInput = page.getByPlaceholder('Describe the product...').first()
    await expect(titleInput).toBeVisible({ timeout: 15_000 })
    await fillControlledInput(titleInput, `Canonical URL QA EN ${stamp}`)
    await fillControlledInput(
      descriptionInput,
      'Valid product description for testing inline compliance validation.',
    )

    await page.getByRole('button', { name: 'Compliance & commerce' }).click()

    const canonicalInput = page.locator(CANONICAL_URL_INPUT)
    const minQtyInput = page.locator(MIN_QTY_INPUT)
    const maxQtyInput = page.locator(MAX_QTY_INPUT)
    await expect(canonicalInput).toBeVisible({ timeout: 15_000 })

    await fillControlledInput(canonicalInput, 'not-a-valid-url')
    await fillControlledInput(minQtyInput, '10')
    await fillControlledInput(maxQtyInput, '5')

    await assertNoNativeUrlConstraint(canonicalInput)

    await page.getByRole('button', { name: 'Create product' }).first().click()

    const canonicalError = page.locator(CANONICAL_URL_ERROR)
    const maxQtyError = page.locator(MAX_QTY_ERROR)
    await expect(canonicalError).toBeVisible({ timeout: 15_000 })
    await expect(canonicalError).toContainText('Canonical URL must start with http:// or https://.')
    await expect(canonicalInput).toHaveAttribute('aria-invalid', 'true')
    await expect(canonicalInput).toHaveAttribute(
      'aria-describedby',
      'catalog-product-compliance-canonical-url-error',
    )

    await expect(maxQtyError).toBeVisible({ timeout: 15_000 })
    await expect(maxQtyError).toContainText(
      'Maximum order quantity cannot be lower than the minimum.',
    )
    await expect(maxQtyInput).toHaveAttribute('aria-invalid', 'true')
    await expect(maxQtyInput).toHaveAttribute(
      'aria-describedby',
      'catalog-product-compliance-max-qty-error',
    )

    expect(postRequests, 'invalid submit must not POST to /api/catalog/products').toHaveLength(0)
  })

  test('create product (PL) renders translated canonical URL and maxOrderQty zod errors without native blocking', async ({ page }) => {
    test.setTimeout(120_000)
    const stamp = Date.now()
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    const postRequests: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes(PRODUCTS_PATH)) {
        postRequests.push(req.url())
      }
    })

    await login(page, 'admin')
    await page.context().addCookies([
      { name: 'locale', value: 'pl', url: baseUrl, sameSite: 'Lax' },
      { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
      { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    ])

    await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', {
      timeout: 30_000,
    })

    const titleInput = page.getByPlaceholder('np. Letnie trampki').first()
    const descriptionInput = page.getByPlaceholder('Opisz produkt...').first()
    await expect(titleInput).toBeVisible({ timeout: 15_000 })
    await fillControlledInput(titleInput, `Produkt QA URL ${stamp}`)
    await fillControlledInput(
      descriptionInput,
      'Poprawny opis produktu do testowania walidacji zgodności i adresu kanonicznego.',
    )

    await page.getByRole('button', { name: 'Zgodność i handel' }).click()

    const canonicalInput = page.locator(CANONICAL_URL_INPUT)
    const minQtyInput = page.locator(MIN_QTY_INPUT)
    const maxQtyInput = page.locator(MAX_QTY_INPUT)
    await expect(canonicalInput).toBeVisible({ timeout: 15_000 })

    await fillControlledInput(canonicalInput, 'not-a-valid-url')
    await fillControlledInput(minQtyInput, '10')
    await fillControlledInput(maxQtyInput, '5')

    await assertNoNativeUrlConstraint(canonicalInput)

    await page.getByRole('button', { name: 'Utwórz produkt' }).first().click()

    const canonicalError = page.locator(CANONICAL_URL_ERROR)
    const maxQtyError = page.locator(MAX_QTY_ERROR)
    await expect(canonicalError).toBeVisible({ timeout: 15_000 })
    await expect(canonicalError).toContainText(
      'Adres kanoniczny musi zaczynać się od http:// lub https://.',
    )
    await expect(canonicalInput).toHaveAttribute('aria-invalid', 'true')
    await expect(canonicalInput).toHaveAttribute(
      'aria-describedby',
      'catalog-product-compliance-canonical-url-error',
    )

    await expect(maxQtyError).toBeVisible({ timeout: 15_000 })
    await expect(maxQtyError).toContainText(
      'Maksymalna ilość zamówienia nie może być mniejsza niż minimalna.',
    )
    await expect(maxQtyInput).toHaveAttribute('aria-invalid', 'true')
    await expect(maxQtyInput).toHaveAttribute(
      'aria-describedby',
      'catalog-product-compliance-max-qty-error',
    )

    expect(postRequests, 'invalid submit must not POST to /api/catalog/products').toHaveLength(0)
  })

  test('edit product (EN) renders canonical URL and maxOrderQty zod errors without native blocking', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    let productId: string | null = null
    const putRequests: string[] = []

    try {
      productId = await createProductFixture(request, token, {
        title: `QA COMP-005 Edit ${stamp}`,
        sku: `QA-COMP-005-${stamp}`,
      })

      page.on('request', (req) => {
        if (req.method() === 'PUT' && req.url().includes(PRODUCTS_PATH)) {
          putRequests.push(req.url())
        }
      })

      await login(page, 'admin')
      await page.context().addCookies([
        { name: 'locale', value: 'en', url: baseUrl, sameSite: 'Lax' },
        { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
        { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
      ])

      await page.goto(`/backend/catalog/products/${encodeURIComponent(productId)}`, {
        waitUntil: 'domcontentloaded',
      })

      const titleInput = page.getByPlaceholder(/summer sneaker/i).first()
      await expect(titleInput).toBeVisible({ timeout: 15_000 })
      await expect(titleInput).toHaveValue(`QA COMP-005 Edit ${stamp}`)

      const canonicalInput = page.locator(CANONICAL_URL_INPUT)
      const minQtyInput = page.locator(MIN_QTY_INPUT)
      const maxQtyInput = page.locator(MAX_QTY_INPUT)
      await canonicalInput.scrollIntoViewIfNeeded()
      await expect(canonicalInput).toBeVisible({ timeout: 15_000 })

      await fillControlledInput(canonicalInput, 'not-a-valid-url')
      await fillControlledInput(minQtyInput, '10')
      await fillControlledInput(maxQtyInput, '5')

      await assertNoNativeUrlConstraint(canonicalInput)

      await page.getByRole('button', { name: /^save changes$/i }).first().click()

      const canonicalError = page.locator(CANONICAL_URL_ERROR)
      const maxQtyError = page.locator(MAX_QTY_ERROR)
      await expect(canonicalError).toBeVisible({ timeout: 15_000 })
      await expect(canonicalError).toContainText(
        'Canonical URL must start with http:// or https://.',
      )
      await expect(canonicalInput).toHaveAttribute('aria-invalid', 'true')
      await expect(canonicalInput).toHaveAttribute(
        'aria-describedby',
        'catalog-product-compliance-canonical-url-error',
      )

      await expect(maxQtyError).toBeVisible({ timeout: 15_000 })
      await expect(maxQtyError).toContainText(
        'Maximum order quantity cannot be lower than the minimum.',
      )
      await expect(maxQtyInput).toHaveAttribute('aria-invalid', 'true')
      await expect(maxQtyInput).toHaveAttribute(
        'aria-describedby',
        'catalog-product-compliance-max-qty-error',
      )

      expect(putRequests, 'invalid edit submit must not PUT to /api/catalog/products').toHaveLength(0)
    } finally {
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })
})
