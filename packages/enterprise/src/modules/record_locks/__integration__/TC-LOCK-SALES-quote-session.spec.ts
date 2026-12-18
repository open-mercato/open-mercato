import { expect, test, type APIRequestContext, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { getRecordLockSettings, saveRecordLockSettings, type RecordLockSettings } from './helpers/recordLocks'

export const integrationMeta = { dependsOnModules: ['record_locks', 'sales'] }

async function createRecord(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'POST', path, { token, data, retryTransport: false })
  expect(response.status(), `Fixture ${path} creation`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Fixture ${path} must return its ID`)
}

function quoteInput() {
  return {
    currencyCode: 'USD',
    customerSnapshot: { customer: { displayName: 'QA 7294', primaryEmail: 'qa-7294@example.test' } },
  }
}

function matchQuotePresenceResponse(quoteId: string) {
  return (response: Response) => {
    const request = response.request()
    if (new URL(response.url()).pathname !== '/api/record_locks/acquire' || request.method() !== 'POST') return false
    const body = request.postDataJSON()
    return body?.resourceKind === 'sales.quote' && body?.resourceId === quoteId
  }
}

async function openQuote(page: Page, quoteId: string) {
  const [documentResponse, presenceResponse] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/sales/quotes' && url.searchParams.get('id') === quoteId
        && response.request().method() === 'GET'
    }),
    page.waitForResponse(matchQuotePresenceResponse(quoteId)),
    page.goto(`/backend/sales/quotes/${quoteId}`, { waitUntil: 'domcontentloaded' }),
  ])
  await expect(page.getByRole('main').getByRole('button', { name: 'Add item', exact: true }).first()).toBeVisible()
  expect(presenceResponse.status(), 'Enterprise presence must run on the quote').toBe(200)
  const presence = await presenceResponse.json() as {
    currentUserId?: string
    latestActionLogId?: string
    lock?: { token?: string; resourceKind?: string; resourceId?: string }
  }
  expect(documentResponse.status(), 'Each tab must load the quote before the concurrent edit').toBe(200)
  const payload = await documentResponse.json() as { items?: Array<Record<string, unknown>> }
  const record = payload.items?.find((item) => item.id === quoteId)
  expect(record, 'Each tab must read the original quote').toBeTruthy()
  return { presence, record: record ?? {} }
}

async function addLine(page: Page, taxRateName: string, name: string) {
  await page.getByRole('main').getByRole('button', { name: 'Add item', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add line', exact: true })
  await dialog.getByRole('button', { name: 'Custom line', exact: true }).click()
  await dialog.getByRole('combobox').filter({ hasText: 'Gross' }).click()
  await page.getByRole('option', { name: 'Net', exact: true }).click()
  await dialog.getByTitle('Manage tax classes', { exact: true }).locator('..').getByRole('combobox').click()
  await page.getByRole('option').filter({ hasText: taxRateName }).click()
  await dialog.getByPlaceholder('Optional line name', { exact: true }).fill(name)
  await dialog.getByRole('textbox', { name: '0.00', exact: true }).fill('50')
  await dialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('2')
  await dialog.getByRole('button', { name: 'Add item', exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function addAdjustment(page: Page, input: {
  kind: 'Shipping' | 'Surcharge'
  label: string
  taxRateName: string
  net: number
  gross: number
}) {
  const main = page.getByRole('main')
  const add = main.getByRole('button', { name: 'Add adjustment', exact: true }).first()
  if (!(await add.isVisible())) await main.getByRole('button', { name: 'Adjustments', exact: true }).click()
  await add.click()
  const dialog = page.getByRole('dialog', { name: 'Add adjustment', exact: true })
  await expect(dialog.getByText('Loading data…', { exact: true })).toBeHidden()
  await dialog.getByRole('combobox').first().click()
  await page.getByRole('option', { name: input.kind, exact: true }).click()
  await dialog.getByRole('combobox').nth(1).click()
  await page.getByRole('option').filter({ hasText: input.taxRateName }).click()
  await dialog.getByPlaceholder('e.g. Shipping fee', { exact: true }).fill(input.label)
  await dialog.getByRole('button', { name: 'Fixed amount', exact: true }).click()
  await dialog.getByRole('textbox', { name: 'Net amount *', exact: true }).fill(String(input.net))
  await dialog.getByRole('textbox', { name: 'Gross amount', exact: true }).fill(String(input.gross))
  await dialog.getByRole('button', { name: 'Add adjustment', exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function readDocument(request: APIRequestContext, token: string, resource: 'quotes' | 'orders', id: string) {
  const response = await apiRequest(request, 'GET', `/api/sales/${resource}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const record = body?.items?.find((item) => item.id === id)
  expect(record, 'The document must remain readable').toBeTruthy()
  return record ?? {}
}

export function expectConcurrentSurcharge(
  originalQuote: Record<string, unknown>,
  changedQuote: Record<string, unknown>,
  adjustment: Record<string, unknown>,
) {
  expect(adjustment.kind, 'The concurrent adjustment must be a surcharge').toBe('surcharge')
  expect(Number(adjustment.amountNet ?? adjustment.amount_net), 'The saved surcharge net amount must be five').toBe(5)
  expect(Number(adjustment.amountGross ?? adjustment.amount_gross), 'The saved surcharge gross amount must be five').toBe(5)
  expect(Number(changedQuote.grandTotalNetAmount) - Number(originalQuote.grandTotalNetAmount),
    'The adjustment command must recalculate parent net totals').toBe(5)
  expect(Number(changedQuote.grandTotalGrossAmount) - Number(originalQuote.grandTotalGrossAmount),
    'The adjustment command must recalculate parent gross totals').toBe(5)
}

test.describe('TC-LOCK-SALES-quote-session: local mutations and stale sessions', () => {
  test.describe.configure({ timeout: 60_000 })

  test.describe('immediate conversion fixture lifecycle', () => {
    let scenarioPage: Page | null = null
    let scenarioRequest: APIRequestContext | null = null
    let token: string | null = null
    let settingsToken: string | null = null
    let previousSettings: RecordLockSettings | null = null
    let quoteId: string | null = null
    let orderId: string | null = null
    let taxRateId: string | null = null
    let suffix = ''
    let taxRateName = ''
    const validated: number[] = []

    test.beforeAll(async ({ baseURL, browser, playwright }, testInfo) => {
      scenarioRequest = await playwright.request.newContext({ baseURL })
      const request = scenarioRequest
      token = await getAuthToken(request, 'admin')
      settingsToken = await getAuthToken(request, 'superadmin')
      suffix = `${Date.now()}-${testInfo.workerIndex}`
      taxRateName = `QA 7294 tax ${suffix}`
      previousSettings = await getRecordLockSettings(request, settingsToken)
      await saveRecordLockSettings(request, settingsToken, {
        ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['sales.quote'],
      })
      taxRateId = await createRecord(request, token, '/api/sales/tax-rates', {
        name: taxRateName, code: `qa-7294-${suffix}`, rate: 23, isDefault: false,
      })
      quoteId = await createRecord(request, token, '/api/sales/quotes', quoteInput())
      scenarioPage = await browser.newPage({ baseURL })
      scenarioPage.on('response', (response) => {
        if (new URL(response.url()).pathname === '/api/record_locks/validate') validated.push(response.status())
      })
      await login(scenarioPage, 'admin')
      await openQuote(scenarioPage, quoteId)
    })

    test.afterAll(async () => {
      const request = scenarioRequest
      try {
        await scenarioPage?.close()
        if (request && token) {
          await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
          await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
          await deleteSalesEntityIfExists(request, token, '/api/sales/tax-rates', taxRateId)
        }
      } finally {
        try {
          if (request && previousSettings && settingsToken) await saveRecordLockSettings(request, settingsToken, previousSettings)
        } finally {
          await request?.dispose()
        }
      }
    })

    test('P0 immediately converts after adding a line, shipping and surcharge', async ({ request }, testInfo) => {
      const page = scenarioPage
      if (!page || !token || !quoteId) throw new Error('[internal] Quote conversion fixture was not initialized')
      await addLine(page, taxRateName, `QA 7294 line ${suffix}`)
      await addAdjustment(page, { kind: 'Shipping', label: `QA shipping ${suffix}`, taxRateName, net: 15, gross: 18.45 })
      await addAdjustment(page, { kind: 'Surcharge', label: `QA surcharge ${suffix}`, taxRateName, net: 5, gross: 6.15 })

      const converted = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/sales/quotes/convert' && response.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Actions', exact: true }).hover()
      await page.getByRole('menuitem', { name: 'Convert to order', exact: true }).click()
      const response = await converted
      expect(response.status(), 'Conversion must succeed on the first attempt').toBe(200)
      const conversion = await response.json() as { orderId?: unknown }
      orderId = expectId(conversion.orderId, 'Conversion must return an order')
      await expect(page).toHaveURL(new RegExp(`/backend/sales/orders/${orderId}$`))
      await expect(page.getByText('This record is currently locked by another user.', { exact: true })).toBeHidden()
      await expect(page.getByRole('dialog', { name: 'Conflict detected', exact: true })).toBeHidden()
      expect(validated.length, 'Enterprise validation must cover local writes and conversion').toBeGreaterThanOrEqual(4)
      expect(validated.every((status) => status === 200)).toBe(true)

      const order = await readDocument(request, token, 'orders', orderId)
      expect(Number(order.shippingNetAmount)).toBe(15)
      expect(Number(order.shippingGrossAmount)).toBe(18.45)
      expect(Number(order.surchargeTotalAmount)).toBe(5)
      expect(Number(order.grandTotalNetAmount)).toBe(120)
      expect(Number(order.grandTotalGrossAmount)).toBe(147.6)
      await page.getByRole('button', { name: 'Show details', exact: true }).click()
      await expect(page.getByText('Shipping (net)', { exact: true })).toBeVisible()
      await expect(page.getByText('Shipping (gross)', { exact: true })).toBeVisible()
      await expect(page.getByText('Surcharges', { exact: true })).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('converted-order-totals.png'), fullPage: true })
    })
  })

  test('can convert a fresh quote while another session for the same user is idle', async ({ baseURL, browser, page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const settingsToken = await getAuthToken(request, 'superadmin')
    const previousSettings = await getRecordLockSettings(request, settingsToken)
    const idleSession = await browser.newContext({ baseURL })
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      await saveRecordLockSettings(request, settingsToken, {
        ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['sales.quote'],
      })
      const idlePage = await idleSession.newPage()
      await login(idlePage, 'admin')
      quoteId = await createRecord(request, token, '/api/sales/quotes', {
        ...quoteInput(),
        lines: [{
          currencyCode: 'USD', name: 'Fresh quote item', quantity: 1, unitPriceNet: 10, unitPriceGross: 10,
        }],
      })
      await login(page, 'admin')
      await openQuote(page, quoteId)
      const converted = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/sales/quotes/convert' && response.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Actions', exact: true }).hover()
      await page.getByRole('menuitem', { name: 'Convert to order', exact: true }).click()
      const response = await converted
      expect(response.status()).toBe(200)
      orderId = expectId((await response.json() as { orderId?: unknown }).orderId, 'Conversion must return an order')
      await expect(page.getByRole('dialog', { name: 'Conflict detected', exact: true })).toBeHidden()
    } finally {
      await idleSession.close()
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await saveRecordLockSettings(request, settingsToken, previousSettings)
    }
  })

  test('P1 keeps a second tab stale after passive refresh and blocks sending the quote', async ({ page, request }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const settingsToken = await getAuthToken(request, 'superadmin')
    const suffix = `${Date.now()}-${testInfo.workerIndex}`
    const taxRateName = `QA 7294 zero tax ${suffix}`
    let previousSettings: RecordLockSettings | null = null
    let quoteId: string | null = null
    let taxRateId: string | null = null
    let stalePage: Page | null = null
    const sendStatuses: number[] = []

    try {
      previousSettings = await getRecordLockSettings(request, settingsToken)
      await saveRecordLockSettings(request, settingsToken, {
        ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['sales.quote'],
      })
      taxRateId = await createRecord(request, token, '/api/sales/tax-rates', {
        name: taxRateName, code: `qa-7294-${suffix}`, rate: 0, isDefault: false,
      })
      quoteId = await createRecord(request, token, '/api/sales/quotes', quoteInput())
      await createRecord(request, token, '/api/sales/quote-lines', {
        quoteId, currencyCode: 'USD', name: `QA existing line ${suffix}`, quantity: 1,
        unitPriceNet: 10, unitPriceGross: 10, taxRateId, taxRate: 0,
      })
      await login(page, 'admin')
      stalePage = await page.context().newPage()
      const [editingSession, staleSession] = await Promise.all([openQuote(page, quoteId), openQuote(stalePage, quoteId)])
      const scope = getTokenScope(token)
      expect(editingSession.presence.currentUserId).toBe(scope.userId)
      expect(staleSession.presence.currentUserId).toBe(scope.userId)
      expect(editingSession.record.tenantId).toBe(scope.tenantId)
      expect(staleSession.record.tenantId).toBe(scope.tenantId)
      expect(editingSession.record.organizationId).toBe(scope.organizationId)
      expect(staleSession.record.organizationId).toBe(scope.organizationId)
      const originalVersion = expectId(editingSession.record.updatedAt, 'The editing tab must have a quote version')
      expect(staleSession.record.updatedAt, 'Both tabs must start from the same version').toBe(originalVersion)
      expect(editingSession.presence.lock?.resourceKind).toBe('sales.quote')
      expect(editingSession.presence.lock?.resourceId).toBe(quoteId)
      const lockToken = expectId(editingSession.presence.lock?.token, 'The editing tab must hold a lock token')
      const baseLogId = expectId(editingSession.presence.latestActionLogId, 'The editing tab must have an action-log baseline')
      expect(staleSession.presence.latestActionLogId, 'Both sessions must start before the concurrent edit').toBe(baseLogId)
      stalePage.on('response', (response) => {
        if (new URL(response.url()).pathname === '/api/sales/quotes/send') sendStatuses.push(response.status())
      })
      const adjustmentResponse = await apiRequest(page.request, 'POST', '/api/sales/quote-adjustments', {
        token,
        retryTransport: false,
        headers: {
          ...buildOptimisticLockHeader(originalVersion),
          'x-om-record-lock-kind': 'sales.quote',
          'x-om-record-lock-resource-id': quoteId,
          'x-om-record-lock-token': lockToken,
          'x-om-record-lock-base-log-id': baseLogId,
        },
        data: {
          quoteId, organizationId: scope.organizationId, tenantId: scope.tenantId, scope: 'order',
          kind: 'surcharge', label: `QA concurrent edit ${suffix}`, currencyCode: 'USD',
          amountNet: 5, amountGross: 5, metadata: { taxRateId, taxRate: 0 },
        },
      })
      expect(adjustmentResponse.status(), 'The concurrent adjustment must succeed on the original session').toBe(201)
      const changedQuote = await readDocument(page.request, token, 'quotes', quoteId)
      const changedVersion = expectId(changedQuote.updatedAt, 'The concurrent edit must return a quote version')
      expect(Date.parse(changedVersion), 'The real adjustment command must advance the parent quote version')
        .toBeGreaterThan(Date.parse(originalVersion))
      const adjustmentId = expectId((await readJsonSafe<{ id?: string }>(adjustmentResponse))?.id, 'The concurrent adjustment must return its ID')
      const adjustmentsResponse = await apiRequest(page.request, 'GET', `/api/sales/quote-adjustments?quoteId=${encodeURIComponent(quoteId)}`, { token, retryTransport: false })
      expect(adjustmentsResponse.status(), 'The concurrent surcharge must be readable').toBe(200)
      const adjustments = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(adjustmentsResponse)
      const savedAdjustment = adjustments?.items?.find((adjustment) => adjustment.id === adjustmentId)
      expect(savedAdjustment, 'The concurrent surcharge must be persisted').toBeTruthy()
      expectConcurrentSurcharge(editingSession.record, changedQuote, savedAdjustment ?? {})
      const [refreshed] = await Promise.all([
        stalePage.waitForResponse(matchQuotePresenceResponse(quoteId)),
        stalePage.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ])
      expect(refreshed.status(), 'Passive enterprise presence must refresh').toBe(200)
      const refreshedPresence = await refreshed.json() as { latestActionLogId?: string }
      const refreshedLogId = expectId(refreshedPresence.latestActionLogId, 'The passive refresh must return an action-log baseline')
      expect(refreshedLogId, 'The passive refresh must observe the concurrent edit on the server').not.toBe(baseLogId)
      await stalePage.getByRole('button', { name: 'Actions', exact: true }).hover()
      await stalePage.getByRole('menuitem', { name: 'Send to customer', exact: true }).click()
      const sendDialog = stalePage.getByRole('dialog', { name: 'Send quote to customer', exact: true })
      await sendDialog.getByRole('button', { name: 'Send quote', exact: true }).click()

      await expect(stalePage.getByRole('dialog', { name: 'Conflict detected', exact: true })).toBeVisible()
      await expect(stalePage.getByText('This record is currently locked by another user.', { exact: true })).toBeHidden()
      await expect(stalePage.getByText('Quote sent.', { exact: true })).toBeHidden()
      expect(sendStatuses.every((status) => status >= 400), 'No send request may succeed').toBe(true)
      const quote = await readDocument(request, token, 'quotes', quoteId)
      expect(quote.sentAt ?? quote.sent_at ?? null, 'The blocked action must not mark the quote as sent').toBeNull()
      await stalePage.screenshot({ path: testInfo.outputPath('stale-tab-conflict.png'), fullPage: true })
    } finally {
      await stalePage?.close()
      await page.close()
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/tax-rates', taxRateId)
      if (previousSettings) await saveRecordLockSettings(request, settingsToken, previousSettings)
    }
  })
})
