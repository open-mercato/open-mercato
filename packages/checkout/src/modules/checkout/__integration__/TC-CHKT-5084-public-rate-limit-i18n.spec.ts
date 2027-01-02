import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, request as playwrightRequest, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
} from './helpers/fixtures'

export const integrationMeta = {
  description: 'Public checkout pay/[slug] routes and Polish PayPage localize 429 and fail-closed 503 rate-limit copy (issue #5084)',
  dependsOnModules: ['checkout', 'payment_gateways'],
}

const unavailable = isolatedAppInstanceUnavailableReason()

const polishCheckout = JSON.parse(
  readFileSync(new URL('../i18n/pl.json', import.meta.url), 'utf8'),
) as Record<string, string>

const polishApp = JSON.parse(
  readFileSync(new URL('../../../../../../apps/mercato/src/i18n/pl.json', import.meta.url), 'utf8'),
) as Record<string, string>

const POLISH_TOO_MANY_VIEW = polishCheckout['checkout.payPage.errors.tooManyRequests']
const POLISH_TOO_MANY_PAYMENT = polishCheckout['checkout.payPage.errors.tooManyPaymentAttempts']
const POLISH_TOO_MANY_PASSWORD = polishCheckout['checkout.payPage.errors.tooManyPasswordAttempts']
const POLISH_TOO_MANY_STATUS = polishCheckout['checkout.payPage.errors.tooManyStatusRequests']
const POLISH_UNAVAILABLE = polishApp['api.errors.rateLimitUnavailable']

let ipCounter = 10
function nextTestIp(): string {
  ipCounter += 1
  return `198.51.108.${ipCounter}`
}

test.describe('TC-CHKT-5084: localized 429 rate-limit copy on public pay routes and Polish UI', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_chkt_5084_429_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '1',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        RATE_LIMIT_CHECKOUT_PUBLIC_VIEW_POINTS: '2',
        RATE_LIMIT_CHECKOUT_SUBMIT_POINTS: '1',
        RATE_LIMIT_CHECKOUT_PASSWORD_POINTS: '1',
        RATE_LIMIT_CHECKOUT_STATUS_POINTS: '1',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('returns Polish 429 responses on all four public pay/[slug] routes', async ({ request }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let token: string | null = null
    let linkId: string | null = null
    let passwordLinkId: string | null = null
    const anon = await playwrightRequest.newContext()

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
      }))
      linkId = link.id

      const passwordLink = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
        password: 'polish-password-5084',
      }))
      passwordLinkId = passwordLink.id

      // 1. GET /api/checkout/pay/[slug] (Cookie: locale=pl)
      const viewIp = nextTestIp()
      for (let i = 0; i < 2; i += 1) {
        const res = await anon.get(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}`, {
          headers: { 'x-forwarded-for': viewIp, cookie: 'locale=pl' },
        })
        expect(res.status()).toBe(200)
      }
      const viewLimited = await anon.get(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}`, {
        headers: { 'x-forwarded-for': viewIp, cookie: 'locale=pl' },
      })
      expect(viewLimited.status()).toBe(429)
      expect(await viewLimited.json()).toEqual({ error: POLISH_TOO_MANY_VIEW })

      // Also verify Accept-Language: pl without a locale cookie
      const acceptLangIp = nextTestIp()
      for (let i = 0; i < 2; i += 1) {
        const res = await anon.get(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}`, {
          headers: { 'x-forwarded-for': acceptLangIp, 'accept-language': 'pl-PL,pl;q=0.9' },
        })
        expect(res.status()).toBe(200)
      }
      const acceptLangLimited = await anon.get(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}`, {
        headers: { 'x-forwarded-for': acceptLangIp, 'accept-language': 'pl-PL,pl;q=0.9' },
      })
      expect(acceptLangLimited.status()).toBe(429)
      expect(await acceptLangLimited.json()).toEqual({ error: POLISH_TOO_MANY_VIEW })

      // 2. POST /api/checkout/pay/[slug]/submit
      const submitIp = nextTestIp()
      const firstSubmit = await anon.post(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`, {
        headers: {
          'x-forwarded-for': submitIp,
          cookie: 'locale=pl',
          'content-type': 'application/json',
          'Idempotency-Key': `idem-5084-submit-${Date.now()}`,
          origin: app.baseUrl,
        },
        data: { customerData: {}, acceptedLegalConsents: {} },
      })
      expect(firstSubmit.status()).toBe(201)
      const submittedBody = await firstSubmit.json() as { transactionId: string }

      const submitLimited = await anon.post(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`, {
        headers: {
          'x-forwarded-for': submitIp,
          cookie: 'locale=pl',
          'content-type': 'application/json',
          'Idempotency-Key': `idem-5084-submit2-${Date.now()}`,
          origin: app.baseUrl,
        },
        data: { customerData: {}, acceptedLegalConsents: {} },
      })
      expect(submitLimited.status()).toBe(429)
      expect(await submitLimited.json()).toEqual({ error: POLISH_TOO_MANY_PAYMENT })

      // 3. POST /api/checkout/pay/[slug]/verify-password
      const passwordIp = nextTestIp()
      const firstPassword = await anon.post(
        `${app.baseUrl}/api/checkout/pay/${encodeURIComponent(passwordLink.slug)}/verify-password`,
        {
          headers: { 'x-forwarded-for': passwordIp, cookie: 'locale=pl', 'content-type': 'application/json' },
          data: { password: 'wrong-password' },
        },
      )
      expect(firstPassword.status()).toBe(401)

      const passwordLimited = await anon.post(
        `${app.baseUrl}/api/checkout/pay/${encodeURIComponent(passwordLink.slug)}/verify-password`,
        {
          headers: { 'x-forwarded-for': passwordIp, cookie: 'locale=pl', 'content-type': 'application/json' },
          data: { password: 'wrong-password' },
        },
      )
      expect(passwordLimited.status()).toBe(429)
      expect(await passwordLimited.json()).toEqual({ error: POLISH_TOO_MANY_PASSWORD })

      // 4. GET /api/checkout/pay/[slug]/status/[transactionId]
      const statusIp = nextTestIp()
      const firstStatus = await anon.get(
        `${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/status/${encodeURIComponent(submittedBody.transactionId)}`,
        { headers: { 'x-forwarded-for': statusIp, cookie: 'locale=pl' } },
      )
      expect(firstStatus.status()).toBe(200)

      const statusLimited = await anon.get(
        `${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/status/${encodeURIComponent(submittedBody.transactionId)}`,
        { headers: { 'x-forwarded-for': statusIp, cookie: 'locale=pl' } },
      )
      expect(statusLimited.status()).toBe(429)
      expect(await statusLimited.json()).toEqual({ error: POLISH_TOO_MANY_STATUS })
    } finally {
      await anon.dispose()
      await deleteCheckoutEntityIfExists(request, token, 'links', passwordLinkId)
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })

  test('renders Polish 429 messages in live Polish /pay/[slug] UI for submit, password, and page load', async ({
    browser,
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let token: string | null = null
    let linkId: string | null = null
    let passwordLinkId: string | null = null
    const anon = await playwrightRequest.newContext()

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
      }))
      linkId = link.id

      const passwordLink = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
        password: 'polish-ui-password-5084',
      }))
      passwordLinkId = passwordLink.id

      // Submit 429 in Polish UI
      const submitUiIp = nextTestIp()
      const submitCtx = await browser.newContext({
        extraHTTPHeaders: { 'x-forwarded-for': submitUiIp },
      })
      try {
        await submitCtx.addCookies([{ name: 'locale', value: 'pl', url: app.baseUrl }])
        const page = await submitCtx.newPage()
        await page.goto(`${app.baseUrl}/pay/${encodeURIComponent(link.slug)}`)
        await expect(page.getByRole('button', { name: 'Zapłać teraz', exact: true })).toBeVisible()

        // Exhaust the 1-point submit quota for this client IP before clicking Pay now
        const primeRes = await anon.post(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`, {
          headers: { 'x-forwarded-for': submitUiIp, cookie: 'locale=pl', 'content-type': 'application/json' },
          data: {},
        })
        expect(primeRes.status()).toBe(400)

        const submit429Promise = page.waitForResponse(
          (res) => res.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`) && res.status() === 429,
        )
        await page.getByRole('button', { name: 'Zapłać teraz', exact: true }).click()
        const submit429 = await submit429Promise
        expect(await submit429.json()).toEqual({ error: POLISH_TOO_MANY_PAYMENT })

        await expect(page.getByText(POLISH_TOO_MANY_PAYMENT)).toBeVisible()
        await expect(page.getByText('Too many payment attempts')).toHaveCount(0)
      } finally {
        await submitCtx.close()
      }

      // Password 429 in Polish UI
      const pwUiIp = nextTestIp()
      const pwCtx = await browser.newContext({
        extraHTTPHeaders: { 'x-forwarded-for': pwUiIp },
      })
      try {
        await pwCtx.addCookies([{ name: 'locale', value: 'pl', url: app.baseUrl }])
        const page = await pwCtx.newPage()
        await page.goto(`${app.baseUrl}/pay/${encodeURIComponent(passwordLink.slug)}`)
        await expect(page.getByRole('button', { name: 'Kontynuuj', exact: true })).toBeVisible()

        await page.getByPlaceholder('Hasło').fill('wrong-pass')
        await page.getByRole('button', { name: 'Kontynuuj', exact: true }).click()
        await expect(page.getByText(polishCheckout['checkout.payPage.errors.password'])).toBeVisible()

        const pw429Promise = page.waitForResponse(
          (res) => res.url().includes(`/api/checkout/pay/${encodeURIComponent(passwordLink.slug)}/verify-password`) && res.status() === 429,
        )
        await page.getByRole('button', { name: 'Kontynuuj', exact: true }).click()
        const pw429 = await pw429Promise
        expect(await pw429.json()).toEqual({ error: POLISH_TOO_MANY_PASSWORD })

        await expect(page.getByText(POLISH_TOO_MANY_PASSWORD)).toBeVisible()
        await expect(page.getByText('Too many password attempts')).toHaveCount(0)
      } finally {
        await pwCtx.close()
      }

      // Page-load 429 in Polish UI
      const viewUiIp = nextTestIp()
      for (let i = 0; i < 2; i += 1) {
        const res = await anon.get(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}`, {
          headers: { 'x-forwarded-for': viewUiIp, cookie: 'locale=pl' },
        })
        expect(res.status()).toBe(200)
      }
      const viewCtx = await browser.newContext({
        extraHTTPHeaders: { 'x-forwarded-for': viewUiIp },
      })
      try {
        await viewCtx.addCookies([{ name: 'locale', value: 'pl', url: app.baseUrl }])
        const page = await viewCtx.newPage()
        await page.goto(`${app.baseUrl}/pay/${encodeURIComponent(link.slug)}`)
        await expect(page.getByText(POLISH_TOO_MANY_VIEW)).toBeVisible()
        await expect(page.getByText('Too many checkout page requests')).toHaveCount(0)
      } finally {
        await viewCtx.close()
      }
    } finally {
      await anon.dispose()
      await deleteCheckoutEntityIfExists(request, token, 'links', passwordLinkId)
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})

test.describe('TC-CHKT-5084: localized fail-closed 503 rate-limit copy on public pay routes and Polish UI', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'invalid-fail-closed-strategy',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('returns and displays Polish 503 copy via RATE_LIMIT_UNAVAILABLE_KEY on submit and verify-password', async ({
    browser,
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    let token: string | null = null
    let linkId: string | null = null
    let passwordLinkId: string | null = null
    const anon = await playwrightRequest.newContext()

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
      }))
      linkId = link.id

      const passwordLink = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
        password: 'polish-503-password-5084',
      }))
      passwordLinkId = passwordLink.id

      // API 503 checks in Polish
      const submit503Api = await anon.post(`${app.baseUrl}/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`, {
        headers: {
          cookie: 'locale=pl',
          'content-type': 'application/json',
          'Idempotency-Key': `idem-5084-503-${Date.now()}`,
          origin: app.baseUrl,
        },
        data: { customerData: {}, acceptedLegalConsents: {} },
      })
      expect(submit503Api.status()).toBe(503)
      expect(await submit503Api.json()).toEqual({ error: POLISH_UNAVAILABLE })

      const pw503Api = await anon.post(
        `${app.baseUrl}/api/checkout/pay/${encodeURIComponent(passwordLink.slug)}/verify-password`,
        {
          headers: { cookie: 'locale=pl', 'content-type': 'application/json' },
          data: { password: 'polish-503-password-5084' },
        },
      )
      expect(pw503Api.status()).toBe(503)
      expect(await pw503Api.json()).toEqual({ error: POLISH_UNAVAILABLE })

      // Live Polish UI 503 checks
      const ctx = await browser.newContext()
      try {
        await ctx.addCookies([{ name: 'locale', value: 'pl', url: app.baseUrl }])
        const page = await ctx.newPage()

        // Submit 503 in Polish UI
        await page.goto(`${app.baseUrl}/pay/${encodeURIComponent(link.slug)}`)
        await expect(page.getByRole('button', { name: 'Zapłać teraz', exact: true })).toBeVisible()
        const submit503Promise = page.waitForResponse(
          (res) => res.url().includes(`/api/checkout/pay/${encodeURIComponent(link.slug)}/submit`) && res.status() === 503,
        )
        await page.getByRole('button', { name: 'Zapłać teraz', exact: true }).click()
        const submit503 = await submit503Promise
        expect(await submit503.json()).toEqual({ error: POLISH_UNAVAILABLE })
        await expect(page.getByText(POLISH_UNAVAILABLE)).toBeVisible()
        await expect(page.getByText('Service temporarily unavailable')).toHaveCount(0)

        // Password verify 503 in Polish UI
        await page.goto(`${app.baseUrl}/pay/${encodeURIComponent(passwordLink.slug)}`)
        await expect(page.getByRole('button', { name: 'Kontynuuj', exact: true })).toBeVisible()
        await page.getByPlaceholder('Hasło').fill('polish-503-password-5084')
        const pw503Promise = page.waitForResponse(
          (res) => res.url().includes(`/api/checkout/pay/${encodeURIComponent(passwordLink.slug)}/verify-password`) && res.status() === 503,
        )
        await page.getByRole('button', { name: 'Kontynuuj', exact: true }).click()
        const pw503 = await pw503Promise
        expect(await pw503.json()).toEqual({ error: POLISH_UNAVAILABLE })
        await expect(page.getByText(POLISH_UNAVAILABLE)).toBeVisible()
        await expect(page.getByText('Service temporarily unavailable')).toHaveCount(0)
      } finally {
        await ctx.close()
      }
    } finally {
      await anon.dispose()
      await deleteCheckoutEntityIfExists(request, token, 'links', passwordLinkId)
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
