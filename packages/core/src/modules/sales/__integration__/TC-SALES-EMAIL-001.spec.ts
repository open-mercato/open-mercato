import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { createSalesQuoteFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'messages', 'configs'],
}

function extractQuoteToken(body: unknown): string {
  const text = String(body ?? '')
  const match = /\/quote\/([0-9a-f-]{36})/i.exec(text)
  expect(match?.[1], 'quote acceptance token should be present in the email body').toBeTruthy()
  return match![1]
}

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

test.describe('TC-SALES-EMAIL-001: Sales emails use system channel', () => {
  useRaisedExternalEmailBudget()
  test('a Polish quote email keeps the precision of the localized total', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, token)
    const customerEmail = `qa-sales-8420-${crypto.randomUUID()}@example.test`
    let quoteId: string | null = null
    try {
      const create = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: {
          currencyCode: 'EUR',
          metadata: { customerEmail },
          lines: [{
            name: 'QA quote line',
            currencyCode: 'EUR',
            quantity: 1,
            unitPriceGross: '64.9994',
            priceMode: 'gross',
            taxRate: 0,
          }],
        },
      })
      expect(create.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id: string }>(create))?.id ?? null
      expect(quoteId).toBeTruthy()

      const send = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token,
        data: { quoteId, validForDays: 14 },
        headers: { Cookie: 'locale=pl', 'Accept-Language': 'pl-PL' },
      })
      expect(send.status()).toBe(200)

      const email = await waitForCapturedSystemEmail(
        request, token, (message) => message.metadata?.to === customerEmail,
        { description: 'Polish sales quote email' },
      )
      expect(email.metadata?.subject).toMatch(/^Oferta /)
      expect(email.content.bodyFormat).toBe('html')
      expect(email.content.text ?? email.content.html).toContain('Suma: 64,9994 EUR')
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('quote send and quote accept notify the tenant seller through Communications Hub without leaking to ADMIN_EMAIL', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    expect(scope.organizationId).toBeTruthy()
    const adminEmail = (process.env.ADMIN_EMAIL || 'ops@your-domain.com').trim().toLowerCase()
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, token)
    await clearCapturedSystemEmails(request, token)

    const stamp = crypto.randomUUID()
    const customerEmail = `qa-sales-email-${stamp}@example.test`
    const sellerEmail = `qa-sales-seller-${stamp}@example.test`
    const sellerPassword = `QaSeller1!${stamp}`
    let personId: string | null = null
    let quoteId: string | null = null
    let orderId: string | null = null
    let sellerRoleId: string | null = null
    let sellerUserId: string | null = null

    try {
      sellerRoleId = await createRoleFixture(request, token, { name: `QA Quote Seller ${stamp}` })
      await setRoleAclFeatures(request, token, {
        roleId: sellerRoleId,
        organizations: [scope.organizationId!],
        features: ['sales.quotes.view', 'sales.quotes.manage', 'sales.orders.view', 'customers.people.view'],
      })
      sellerUserId = await createUserFixture(request, token, {
        email: sellerEmail,
        password: sellerPassword,
        organizationId: scope.organizationId!,
        roles: [sellerRoleId],
      })
      const sellerToken = await getAuthToken(request, sellerEmail, sellerPassword)

      personId = await createPersonFixture(request, token, {
        firstName: 'Quote',
        lastName: 'Recipient',
        displayName: `Quote Recipient ${stamp}`,
        primaryEmail: customerEmail,
      })

      const create = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: {
          currencyCode: 'USD',
          customerEntityId: personId,
        },
      })
      expect(create.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id?: string }>(create))?.id ?? null
      expect(typeof quoteId).toBe('string')

      const update = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token,
        data: {
          id: quoteId,
          metadata: { customerEmail },
        },
      })
      const updateBody = await readJsonSafe<{ contactEmail?: string | null }>(update)
      expect(update.status(), `quote update response: ${JSON.stringify(updateBody)}`).toBe(200)
      expect(updateBody?.contactEmail).toBe(customerEmail)

      const detailUrl = `/api/sales/quotes?id=${quoteId}&page=1&pageSize=1`
      const beforeSend = await apiRequest(request, 'GET', detailUrl, { token })
      expect(beforeSend.status()).toBe(200)
      const beforeBody = await readJsonSafe<{ items: Array<{ updatedAt: string }> }>(beforeSend)
      expect(beforeBody?.items[0]?.updatedAt).toBeTruthy()
      const gridUrl = `/api/sales/quotes?customerId=${encodeURIComponent(personId)}&page=1&pageSize=1`
      const cacheEnabled = parseBooleanToken(process.env.ENABLE_CRUD_API_CACHE) === true
      if (cacheEnabled) {
        const repeatedDetail = await apiRequest(request, 'GET', detailUrl, { token })
        expect(repeatedDetail.status()).toBe(200)
        expect(repeatedDetail.headers()['x-om-cache']).toBeUndefined()
        const grid = await apiRequest(request, 'GET', gridUrl, { token })
        const gridBody = await readJsonSafe<{ items: Array<{ id: string }> }>(grid)
        expect(gridBody?.items[0]?.id).toBe(quoteId)
        const warmed = await apiRequest(request, 'GET', gridUrl, { token })
        expect(warmed.headers()['x-om-cache']).toBe('hit')
      }

      const send = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token: sellerToken,
        data: { quoteId, validForDays: 14 },
      })
      expect(send.status(), `quote send response: ${JSON.stringify(await readJsonSafe(send))}`).toBe(200)

      if (cacheEnabled) {
        const updatedGrid = await apiRequest(request, 'GET', gridUrl, { token })
        expect(updatedGrid.headers()['x-om-cache']).not.toBe('hit')
        const updatedGridBody = await readJsonSafe<{ items: Array<{ id: string; status: string }> }>(updatedGrid)
        expect(updatedGridBody?.items[0]).toMatchObject({ id: quoteId, status: 'sent' })
      }
      const afterSend = await apiRequest(request, 'GET', detailUrl, { token })
      expect(afterSend.status()).toBe(200)
      expect(afterSend.headers()['x-om-cache']).not.toBe('hit')
      const afterBody = await readJsonSafe<{ items: Array<{ status: string; updatedAt: string; validUntil: string }> }>(afterSend)
      const sentQuote = afterBody?.items[0]
      expect(sentQuote?.status).toBe('sent')
      expect(sentQuote?.updatedAt).not.toBe(beforeBody?.items[0]?.updatedAt)
      expect(new Date(sentQuote!.validUntil).getTime()).toBeGreaterThan(Date.now() + 13 * 86400000)
      const quoteEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === customerEmail && String(email.metadata?.subject ?? '').startsWith('Quote '),
        { description: 'sales quote email' },
      )
      expect(String(quoteEmail.metadata?.from ?? '')).toContain('@')
      expect(quoteEmail.scope.tenantId).toBe(scope.tenantId)
      expect(quoteEmail.scope.organizationId).toBe(scope.organizationId)
      expect(quoteEmail.content.bodyFormat).toBe('html')

      const acceptanceToken = extractQuoteToken(quoteEmail.content.text ?? quoteEmail.content.html)
      await clearCapturedSystemEmails(request, token)

      const origin = appBaseUrl()
      const accept = await request.post(`${origin}/api/sales/quotes/accept`, {
        data: { token: acceptanceToken },
        headers: { 'Content-Type': 'application/json', Origin: origin },
      })
      expect(accept.status()).toBe(200)
      const acceptBody = await readJsonSafe<{ orderId?: string }>(accept)
      orderId = acceptBody?.orderId ?? null

      const acceptedEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === sellerEmail && String(email.metadata?.subject ?? '').includes('accepted'),
        { description: 'sales quote accepted seller email' },
      )
      expect(acceptedEmail.scope.tenantId).toBe(scope.tenantId)
      expect(acceptedEmail.scope.organizationId).toBe(scope.organizationId)
      expect(acceptedEmail.content.bodyFormat).toBe('html')

      const capturedAfterAccept = await listCapturedSystemEmails(request, token)
      const acceptedEmails = capturedAfterAccept.filter((email) =>
        String(email.metadata?.subject ?? '').includes('accepted'),
      )
      expect(acceptedEmails.map((email) => email.metadata?.to)).toEqual([sellerEmail])
      const leakedToAdminEmail = acceptedEmails.filter(
        (email) => String(email.metadata?.to ?? '').trim().toLowerCase() === adminEmail,
      )
      expect(leakedToAdminEmail).toEqual([])
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteUserIfExists(request, token, sellerUserId)
      await deleteRoleIfExists(request, token, sellerRoleId)
    }
  })
})

test.describe('TC-SALES-EMAIL-001: Quote send refresh and permissions', () => {
  useRaisedExternalEmailBudget()

  test('a quote viewer can open the detail page but cannot send the quote', async ({ page, request }) => {
  const admin = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenScope(admin)
  expect(organizationId).toBeTruthy()
  const fixture = crypto.randomUUID()
  const email = `qa-quote-viewer-${fixture}@example.test`
  const password = `QaViewer1!${fixture}`
  let quoteId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  try {
    quoteId = await createSalesQuoteFixture(request, admin)
    const prepare = await apiRequest(request, 'PUT', '/api/sales/quotes', {
      token: admin,
      data: { id: quoteId, metadata: { customerEmail: `qa-quote-${fixture}@example.test` } },
    })
    expect(prepare.status()).toBe(200)
    roleId = await createRoleFixture(request, admin, { name: `QA Quote Viewer ${fixture}` })
    await setRoleAclFeatures(request, admin, {
      roleId,
      organizations: [organizationId!],
      features: ['sales.quotes.view'],
    })
    userId = await createUserFixture(request, admin, { email, password, organizationId: organizationId!, roles: [roleId] })
    const viewer = await getAuthToken(request, email, password)
    const denied = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
      token: viewer,
      data: { quoteId, validForDays: 14 },
    })
    expect(denied.status()).toBe(403)

    await page.goto('/login', { waitUntil: 'networkidle' })
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL(/\/backend(?:\/.*)?$/)
    await page.goto(`/backend/sales/quotes/${quoteId}`)
    await page.getByRole('button', { name: 'Actions', exact: true }).press('Enter')
    await expect(page.getByRole('menuitem', { name: 'Convert to order', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Send to customer', exact: true })).toHaveCount(0)
  } finally {
    await deleteSalesEntityIfExists(request, admin, '/api/sales/quotes', quoteId)
    await deleteUserIfExists(request, admin, userId)
    await deleteRoleIfExists(request, admin, roleId)
  }
})

test('a warmed quote detail can be edited with the version returned after sending', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  test.skip(!await isChannelSeedingAvailable(request, token), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
  await seedSystemEmailChannel(request, token)
  const quoteId = await createSalesQuoteFixture(request, token)
  try {
    const prepare = await apiRequest(request, 'PUT', '/api/sales/quotes', {
      token, data: { id: quoteId, metadata: { customerEmail: `quote-refresh-${quoteId}@example.test` } },
    })
    expect(prepare.status()).toBe(200)
    const detailUrl = `/api/sales/quotes?id=${quoteId}&page=1&pageSize=1`
    const before = await apiRequest(request, 'GET', detailUrl, { token })
    expect(before.status()).toBe(200)
    const send = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
      token, data: { quoteId, validForDays: 30 },
    })
    expect(send.status()).toBe(200)
    const refreshed = await apiRequest(request, 'GET', detailUrl, { token })
    expect(refreshed.status()).toBe(200)
    expect(refreshed.headers()['x-om-cache']).not.toBe('hit')
    const body = await readJsonSafe<{ items: Array<{ status: string; updatedAt: string }> }>(refreshed)
    expect(body?.items[0]?.status).toBe('sent')
    expect(body?.items[0]?.updatedAt).toBeTruthy()
    const edit = await apiRequest(request, 'PUT', '/api/sales/quotes', {
      token,
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': body!.items[0].updatedAt },
      data: { id: quoteId, externalReference: `sent-${quoteId}` },
    })
    expect(edit.status()).toBe(200)
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
  }
})

for (const emailFailed of [false, true]) {
  test(`quote detail refreshes the committed version before resending (simulated delivery failure: ${emailFailed})`, async ({ page, request }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(!await isChannelSeedingAvailable(request, token), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
    await seedSystemEmailChannel(request, token)
    const quoteId = await createSalesQuoteFixture(request, token)
    try {
      const prepare = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token, data: { id: quoteId, metadata: { customerEmail: `quote-ui-${quoteId}@mail-long-recipient.example.test` } },
      })
      expect(prepare.status()).toBe(200)
      if (emailFailed) await page.setViewportSize({ width: 390, height: 844 })
      await login(page, 'admin')
      await page.goto(`/backend/sales/quotes/${quoteId}`)
      const notice = page.getByTestId('enterprise-gdpr-notice')
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
      if (await notice.isVisible()) {
        await notice.getByRole('button', { name: 'Acknowledge', exact: true }).click()
        await expect(notice).toBeHidden()
      }
      let sends = 0
      await page.route('**/api/sales/quotes/send', async (route) => {
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        sends += 1
        if (emailFailed && sends === 1) {
          await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ quoteSent: true, error: 'Simulated postcommit delivery failure' }) })
        } else {
          await route.fulfill({ response })
        }
      })
      const openSend = async () => {
        const actions = page.getByRole('button', { name: 'Actions', exact: true })
        await actions.focus()
        await actions.press('Enter')
        await page.getByRole('menuitem', { name: 'Send to customer' }).click()
        await expect(page.getByRole('dialog')).toBeVisible()
      }
      await openSend()
      if (emailFailed) {
        await expect.poll(() => page.getByRole('dialog').evaluate((dialog) =>
          dialog.scrollWidth <= dialog.clientWidth,
        )).toBe(true)
      }
      await page.getByRole('button', { name: 'Send quote', exact: true }).click()
      await expect(page.getByRole('dialog')).toBeHidden()
      await expect(page.getByText(emailFailed ? 'Quote marked as sent, but the email could not be delivered.' : 'Quote sent.', { exact: true })).toBeVisible()
      if (emailFailed) {
        await expect.poll(() => page.evaluate(() =>
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        )).toBe(true)
      }
      await page.screenshot({ path: testInfo.outputPath(`quote-send-${emailFailed ? 'delivery-failed' : 'success'}.png`), fullPage: true })
      const refreshed = await apiRequest(request, 'GET', `/api/sales/quotes?id=${quoteId}`, { token })
      const body = await readJsonSafe<{ items: Array<{ updatedAt: string; status: string }> }>(refreshed)
      expect(body?.items[0].status).toBe('sent')
      await openSend()
      const nextSend = page.waitForRequest((sent) => sent.url().endsWith('/api/sales/quotes/send') && sent.method() === 'POST')
      await page.getByRole('button', { name: 'Send quote', exact: true }).click()
      expect((await nextSend).headers()['x-om-ext-optimistic-lock-expected-updated-at']).toBe(body?.items[0].updatedAt)
      await expect(page.getByRole('dialog')).toBeHidden()
      expect(sends).toBe(2)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })
}
})
