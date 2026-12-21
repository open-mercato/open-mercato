import { randomBytes } from 'node:crypto'
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createSalesOrderFixture,
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['search', 'messages', 'sales'] }

type SearchHit = {
  entityId?: string
  recordId?: string
  url?: string | null
  presenter?: { title?: string; subtitle?: string } | null
}

type SearchResponse = {
  results?: SearchHit[]
}

type DocumentAddressListItem = {
  id?: string
  name?: string | null
  address_line1?: string | null
  city?: string | null
  country?: string | null
  updated_at?: string | null
}

type DisposableActor = {
  roleId: string
  userId: string
  email: string
  password: string
  token: string
}

type CleanupState = {
  roleIds: string[]
  userIds: string[]
  organizationIds: string[]
  tenantIds: string[]
  contexts: BrowserContext[]
}

type Box = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

const MESSAGE_ENTITY = 'messages:message'
const SALES_NOTE_ENTITY = 'sales:sales_note'
const SALES_ADDRESS_ENTITY = 'sales:sales_document_address'
const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const SHORTCUT_KEY = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'

function uniqueStamp(prefix: string): string {
  return `${prefix}${Date.now()}${randomBytes(3).toString('hex')}`
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

function createCleanupState(): CleanupState {
  return { roleIds: [], userIds: [], organizationIds: [], tenantIds: [], contexts: [] }
}

async function createDisposableActor(
  request: APIRequestContext,
  operatorToken: string,
  scope: { tenantId: string; organizationId: string },
  prefix: string,
  features: string[],
  cleanup: CleanupState,
): Promise<DisposableActor> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`
  const roleName = `${prefix}-role-${suffix}`
  const email = `${prefix}-${suffix}@example.test`
  const password = `Qa10441!${suffix}`

  const roleId = await createRoleFixture(request, operatorToken, {
    name: roleName,
    tenantId: scope.tenantId,
  })
  cleanup.roleIds.push(roleId)

  await setRoleAclFeatures(request, operatorToken, {
    roleId,
    features,
    organizations: [scope.organizationId],
  })

  const userId = await createUserFixture(request, operatorToken, {
    email,
    password,
    organizationId: scope.organizationId,
    roles: [roleId],
    name: `${prefix} user`,
  })
  cleanup.userIds.push(userId)

  const token = await getAuthToken(request, email, password)
  return { roleId, userId, email, password, token }
}

async function deleteTenantIfExists(
  request: APIRequestContext,
  superadminToken: string | null,
  tenantId: string | null,
): Promise<void> {
  if (!superadminToken || !tenantId) return
  await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
    token: superadminToken,
  }).catch(() => undefined)
}

async function cleanupAll(
  request: APIRequestContext,
  operatorToken: string | null,
  cleanup: CleanupState,
): Promise<void> {
  for (const context of [...cleanup.contexts].reverse()) {
    await context.close().catch(() => undefined)
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, operatorToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, operatorToken, roleId)
  }
  for (const orgId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, operatorToken, orgId)
  }
  for (const tenantId of [...cleanup.tenantIds].reverse()) {
    await deleteTenantIfExists(request, operatorToken, tenantId)
  }
}

async function openActorPage(
  browser: Browser,
  token: string,
  cleanup: CleanupState,
  options: {
    baseURL?: string
    locale?: string
    viewport?: { width: number; height: number }
    path?: string
    openSearchLabel?: string
    expectSearchVisible?: boolean
  } = {},
): Promise<Page> {
  const context = await browser.newContext({
    baseURL: options.baseURL || process.env.BASE_URL || 'http://localhost:3000',
    viewport: options.viewport ?? { width: 1280, height: 800 },
  })
  cleanup.contexts.push(context)
  const page = await context.newPage()
  await setAuthSessionCookies(page, token, {
    baseUrl: options.baseURL || process.env.BASE_URL || 'http://localhost:3000',
    locale: options.locale ?? 'en',
  })
  await page.goto(options.path ?? '/backend/messages', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', {
    timeout: 15_000,
  })
  if (options.expectSearchVisible !== false) {
    const label = options.openSearchLabel ?? 'Open global search'
    await expect(page.getByRole('button', { name: label })).toBeVisible({ timeout: 10_000 })
  }
  return page
}

async function searchViaGlobalShortcut(
  page: Page,
  query: string,
): Promise<{ status: number; raw: string; results: SearchHit[] }> {
  await page.keyboard.press(SHORTCUT_KEY)
  const input = page.locator('[data-search-expanded="true"] input[role="combobox"]')
  await expect(input).toBeVisible({ timeout: 5_000 })
  await expect(input).toBeFocused()

  const responsePromise = page.waitForResponse(
    (response) => {
      if (response.request().method() !== 'GET') return false
      try {
        const url = new URL(response.url())
        return url.pathname === '/api/search/search/global' && url.searchParams.get('q') === query
      } catch {
        return false
      }
    },
    { timeout: 20_000 },
  )

  await input.fill('')
  await input.fill(query)
  const response = await responsePromise
  const raw = await response.text()
  let parsed: SearchResponse = {}
  try {
    parsed = raw ? (JSON.parse(raw) as SearchResponse) : {}
  } catch {
    parsed = {}
  }
  return {
    status: response.status(),
    raw,
    results: Array.isArray(parsed.results) ? parsed.results : [],
  }
}

async function waitUntilGlobalIndexed(
  request: APIRequestContext,
  token: string,
  query: string,
  entityId: string,
  expectedIds: string[],
): Promise<void> {
  const params = new URLSearchParams({ q: query, limit: '20', entityTypes: entityId })
  await expect
    .poll(
      async () => {
        const response = await apiRequest(request, 'GET', `/api/search/search/global?${params.toString()}`, {
          token,
        })
        if (response.status() !== 200) return `status:${response.status()}`
        const body = (await readJsonSafe<SearchResponse>(response)) ?? {}
        const found = new Set(
          (body.results ?? []).filter((item) => item.entityId === entityId).map((item) => item.recordId),
        )
        const missing = expectedIds.filter((id) => !found.has(id))
        return missing.length === 0 ? 'ready' : `missing:${missing.join(',')}`
      },
      { timeout: 30_000 },
    )
    .toBe('ready')
}

async function waitUntilGlobalAbsent(
  request: APIRequestContext,
  token: string,
  query: string,
  entityId: string,
  absentId: string,
): Promise<void> {
  const params = new URLSearchParams({ q: query, limit: '20', entityTypes: entityId })
  await expect
    .poll(
      async () => {
        const response = await apiRequest(request, 'GET', `/api/search/search/global?${params.toString()}`, {
          token,
        })
        if (response.status() !== 200) return `status:${response.status()}`
        const body = (await readJsonSafe<SearchResponse>(response)) ?? {}
        const found = (body.results ?? []).some(
          (item) => item.entityId === entityId && item.recordId === absentId,
        )
        return found ? 'present' : 'absent'
      },
      { timeout: 30_000 },
    )
    .toBe('absent')
}

async function composeViaUiWithoutEmail(
  page: Page,
  recipientEmail: string,
  subject: string,
  body: string,
): Promise<string> {
  await page.goto('/backend/messages/compose', { waitUntil: 'domcontentloaded' })
  const recipientInput = page.getByPlaceholder('Search recipients...')
  await expect(recipientInput).toBeVisible({ timeout: 10_000 })

  const usersLoaded = page.waitForResponse(
    (response) => response.url().includes('/api/auth/users') && response.status() === 200,
    { timeout: 10_000 },
  ).catch(() => null)
  await recipientInput.click()
  await usersLoaded

  const suggestion = page.getByRole('button', { name: new RegExp(escapeRegex(recipientEmail), 'i') }).first()
  if (!(await suggestion.isVisible().catch(() => false))) {
    await recipientInput.fill(recipientEmail)
  }
  await expect(suggestion).toBeVisible({ timeout: 10_000 })
  await suggestion.click()
  await expect(page.getByRole('button', { name: new RegExp(`^${escapeRegex(recipientEmail)}$`, 'i') })).toHaveCount(0)

  await page.locator('#messages-compose-subject').fill(subject)
  await page.getByPlaceholder('Write your message...').fill(body)

  const composeResponsePromise = page.waitForResponse(
    (response) => {
      if (response.request().method() !== 'POST') return false
      try {
        return new URL(response.url()).pathname === '/api/messages'
      } catch {
        return false
      }
    },
    { timeout: 15_000 },
  )

  await page.getByRole('button', { name: /^send$/i }).click()
  const composeResponse = await composeResponsePromise
  const sentPayload = composeResponse.request().postDataJSON() as { sendViaEmail?: boolean } | null
  expect(sentPayload?.sendViaEmail, 'compose UI must keep email delivery off by default').toBe(false)
  expect(composeResponse.status(), 'POST /api/messages should return 201').toBe(201)
  const created = (await composeResponse.json()) as { id?: string }
  const id = expectId(created.id, 'composed message id')
  await expect(page).toHaveURL(/\/backend\/messages(?:\?.*)?$/, { timeout: 15_000 })
  return id
}

async function deleteMessageAsActor(
  request: APIRequestContext,
  token: string | null,
  messageId: string | null,
): Promise<void> {
  if (!token || !messageId) return
  await apiRequest(request, 'DELETE', `/api/messages/${encodeURIComponent(messageId)}`, {
    token,
  }).catch(() => undefined)
}

async function deleteDocumentAddressIfExists(
  request: APIRequestContext,
  token: string | null,
  addressId: string | null,
  documentId: string | null,
  documentKind: 'order' | 'quote',
): Promise<void> {
  if (!token || !addressId || !documentId) return
  const query = new URLSearchParams({ id: addressId, documentId, documentKind })
  await apiRequest(request, 'DELETE', `/api/sales/document-addresses?${query.toString()}`, {
    token,
  }).catch(() => undefined)
}

/**
 * TC-SEARCH-10441: Browser-level Cmd+K global search row authorization (#10441).
 *
 * Complements TC-SEARCH-5183-row-authorization.spec.ts (request-only API controls)
 * by verifying real Cmd+K interactions, rendered listbox options, intercepted
 * GET /api/search/search/global payloads, recipient-copy bulk deletion, sales
 * reader document boundaries, mobile/Polish/error states, lifecycle/stale writes,
 * and cross-organization / cross-tenant isolation.
 */
test.describe('TC-SEARCH-10441: row-authorized global search in the browser', () => {
  test('isolates message participants, nonparticipants, no-access users, and preserves sender visibility after recipient delete', async ({
    browser,
    request,
    baseURL,
  }) => {
    test.slow()
    const cleanup = createCleanupState()
    let adminToken: string | null = null
    let senderToken: string | null = null
    let participantMsgId: string | null = null
    let otherMsgId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const adminCtx = getTokenContext(adminToken)
      const scope = { tenantId: adminCtx.tenantId, organizationId: adminCtx.organizationId }
      expect(scope.tenantId, 'admin token must carry tenantId').toBeTruthy()
      expect(scope.organizationId, 'admin token must carry organizationId').toBeTruthy()

      const sender = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-sender',
        ['search.global', 'messages.view', 'messages.compose', 'auth.users.list'],
        cleanup,
      )
      senderToken = sender.token

      const recipient = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-recipient',
        ['search.global', 'messages.view'],
        cleanup,
      )
      const otherRecipient = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-other',
        ['messages.view'],
        cleanup,
      )
      const nonparticipant = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-nonpart',
        ['search.global', 'messages.view'],
        cleanup,
      )
      const noAccess = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-noaccess',
        [],
        cleanup,
      )

      const sharedToken = uniqueStamp('QASRCH10441MSG')
      const participantSecret = uniqueStamp('VISIBLEPARTICIPANT')
      const otherSecret = uniqueStamp('HIDDENOTHERRECIPIENT')
      const longBodySuffix = 'long-search-body-content '.repeat(10).trim()

      const senderPage = await openActorPage(browser, sender.token, cleanup, { baseURL })
      participantMsgId = await composeViaUiWithoutEmail(
        senderPage,
        recipient.email,
        `${sharedToken} ${participantSecret}`,
        `Participant body ${sharedToken} ${participantSecret} ${longBodySuffix}`,
      )
      otherMsgId = await composeViaUiWithoutEmail(
        senderPage,
        otherRecipient.email,
        `${sharedToken} ${otherSecret}`,
        `Private body ${sharedToken} ${otherSecret}`,
      )

      await waitUntilGlobalIndexed(request, sender.token, sharedToken, MESSAGE_ENTITY, [
        participantMsgId,
        otherMsgId,
      ])

      // 1. Participant session sees only its own message in both JSON response and rendered options.
      const recipientPage = await openActorPage(browser, recipient.token, cleanup, { baseURL })
      const recipientSearch = await searchViaGlobalShortcut(recipientPage, sharedToken)
      expect(recipientSearch.status).toBe(200)
      expect(recipientSearch.results.map((item) => item.recordId)).toContain(participantMsgId)
      expect(recipientSearch.results.map((item) => item.recordId)).not.toContain(otherMsgId)
      expect(recipientSearch.raw).toContain(participantSecret)
      expect(recipientSearch.raw).not.toContain(otherSecret)

      const recipientPanel = recipientPage.locator('#topbar-search-results')
      const recipientOptions = recipientPanel.getByRole('option')
      await expect(recipientOptions).toHaveCount(1)
      await expect(recipientOptions.first()).toContainText(participantSecret)
      await expect(recipientPanel).not.toContainText(otherSecret)

      // 2. Nonparticipant sees empty state and zero leaked subjects/secrets.
      const nonpartPage = await openActorPage(browser, nonparticipant.token, cleanup, { baseURL })
      const nonpartSearch = await searchViaGlobalShortcut(nonpartPage, sharedToken)
      expect(nonpartSearch.status).toBe(200)
      expect(nonpartSearch.results.map((item) => item.recordId)).not.toContain(participantMsgId)
      expect(nonpartSearch.results.map((item) => item.recordId)).not.toContain(otherMsgId)
      expect(nonpartSearch.raw).not.toContain(participantSecret)
      expect(nonpartSearch.raw).not.toContain(otherSecret)

      const nonpartPanel = nonpartPage.locator('#topbar-search-results')
      await expect(nonpartPanel.getByRole('option')).toHaveCount(0)
      await expect(nonpartPanel.getByRole('status')).toContainText('No results found.')

      // 3. No-access actor has no search control, receives 403 from both search APIs, and the
      //    participant-scoped messages list (auth-only since #1633) returns none of the messages.
      const noAccessPage = await openActorPage(browser, noAccess.token, cleanup, {
        baseURL,
        path: '/backend',
        expectSearchVisible: false,
      })
      await expect(noAccessPage.getByRole('button', { name: 'Open global search' })).toHaveCount(0)
      for (const path of [
        `/api/search/search/global?q=${encodeURIComponent(sharedToken)}`,
        `/api/search/search?q=${encodeURIComponent(sharedToken)}`,
      ]) {
        const refused = await apiRequest(request, 'GET', path, { token: noAccess.token })
        const refusedRaw = await refused.text()
        expect(refused.status(), `${path} must refuse no-access actor`).toBe(403)
        expect(refusedRaw).not.toContain(participantSecret)
        expect(refusedRaw).not.toContain(otherSecret)
      }
      const noAccessMessages = await apiRequest(
        request,
        'GET',
        `/api/messages?search=${encodeURIComponent(sharedToken)}`,
        { token: noAccess.token },
      )
      const noAccessMessagesRaw = await noAccessMessages.text()
      expect(noAccessMessages.status(), 'messages list stays participant-scoped for no-access actor').toBe(200)
      expect(noAccessMessagesRaw).not.toContain(participantMsgId)
      expect(noAccessMessagesRaw).not.toContain(otherMsgId)
      expect(noAccessMessagesRaw).not.toContain(participantSecret)
      expect(noAccessMessagesRaw).not.toContain(otherSecret)

      // 4. Stale delete header is rejected with 409 and preserves the recipient's copy.
      const detailRes = await apiRequest(
        request,
        'GET',
        `/api/messages/${encodeURIComponent(participantMsgId)}?skipMarkRead=1`,
        { token: recipient.token },
      )
      expect(detailRes.status()).toBe(200)
      const detail = await readJsonSafe<{ updatedAt?: string | null }>(detailRes)
      expect(detail?.updatedAt, 'message detail must include updatedAt').toBeTruthy()
      const staleTimestamp = new Date(Date.parse(String(detail?.updatedAt)) - 60_000).toISOString()
      const staleDelete = await apiRequest(
        request,
        'DELETE',
        `/api/messages/${encodeURIComponent(participantMsgId)}`,
        {
          token: recipient.token,
          headers: { [OPTIMISTIC_LOCK_HEADER]: staleTimestamp },
        },
      )
      expect(staleDelete.status(), 'stale delete must return 409').toBe(409)
      const staleBody = await readJsonSafe<{ code?: string }>(staleDelete)
      expect(staleBody?.code).toBe('optimistic_lock_conflict')

      // 5. Recipient deletes its own copy via inbox bulk Delete UI.
      await recipientPage.goto('/backend/messages', { waitUntil: 'domcontentloaded' })
      const inboxSearch = recipientPage.getByPlaceholder('Search messages')
      await expect(inboxSearch).toBeVisible({ timeout: 10_000 })
      const inboxResponse = recipientPage.waitForResponse(
        (response) => {
          if (response.request().method() !== 'GET' || !response.ok()) return false
          try {
            const url = new URL(response.url())
            return url.pathname === '/api/messages' && url.searchParams.get('search') === sharedToken
          } catch {
            return false
          }
        },
        { timeout: 15_000 },
      )
      await inboxSearch.fill(sharedToken)
      await inboxResponse

      const row = recipientPage.getByRole('row', { name: new RegExp(escapeRegex(participantSecret), 'i') }).first()
      await expect(row).toBeVisible({ timeout: 10_000 })
      await row.getByRole('checkbox', { name: /Select row/i }).click()
      await recipientPage.getByRole('button', { name: /^Delete$/i }).click()

      const deleteDialog = recipientPage.getByRole('alertdialog')
      await expect(deleteDialog).toBeVisible()
      const deleteApiPromise = recipientPage.waitForResponse(
        (response) =>
          response.request().method() === 'DELETE' &&
          response.url().includes(`/api/messages/${encodeURIComponent(participantMsgId!)}`),
        { timeout: 15_000 },
      )
      await deleteDialog.getByRole('button', { name: /^Delete$/i }).click()
      const deleteApiRes = await deleteApiPromise
      expect(deleteApiRes.status()).toBe(200)
      await expect(
        recipientPage.locator('div.pointer-events-none.fixed').getByText(/1 messages? deleted\./i).first(),
      ).toBeVisible({ timeout: 10_000 })

      // Recipient search no longer sees the deleted copy or the other message.
      const afterDeleteRecipient = await searchViaGlobalShortcut(recipientPage, sharedToken)
      expect(afterDeleteRecipient.status).toBe(200)
      expect(afterDeleteRecipient.results.map((item) => item.recordId)).not.toContain(participantMsgId)
      expect(afterDeleteRecipient.results.map((item) => item.recordId)).not.toContain(otherMsgId)
      expect(afterDeleteRecipient.raw).not.toContain(participantSecret)
      expect(afterDeleteRecipient.raw).not.toContain(otherSecret)
      await expect(recipientPage.locator('#topbar-search-results').getByRole('option')).toHaveCount(0)

      // Sender still sees both messages after recipient deletes its copy.
      await senderPage.goto('/backend/messages', { waitUntil: 'domcontentloaded' })
      await expect(senderPage.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', {
        timeout: 15_000,
      })
      await expect(senderPage.getByRole('button', { name: 'Open global search' })).toBeVisible({
        timeout: 10_000,
      })
      const senderSearch = await searchViaGlobalShortcut(senderPage, sharedToken)
      expect(senderSearch.status).toBe(200)
      expect(senderSearch.results.map((item) => item.recordId)).toContain(participantMsgId)
      expect(senderSearch.results.map((item) => item.recordId)).toContain(otherMsgId)
      expect(senderSearch.raw).toContain(participantSecret)
      expect(senderSearch.raw).toContain(otherSecret)
      const senderOptions = senderPage.locator('#topbar-search-results').getByRole('option')
      await expect(senderOptions).toHaveCount(2)
    } finally {
      await deleteMessageAsActor(request, senderToken, participantMsgId)
      await deleteMessageAsActor(request, senderToken, otherMsgId)
      await cleanupAll(request, adminToken, cleanup)
    }
  })

  test('restricts order-only and quote-only readers to matching notes and document addresses in Cmd+K', async ({
    browser,
    request,
    baseURL,
  }) => {
    test.slow()
    const cleanup = createCleanupState()
    let adminToken: string | null = null
    let orderId: string | null = null
    let quoteId: string | null = null
    let orderNoteId: string | null = null
    let quoteNoteId: string | null = null
    let orderAddressId: string | null = null
    let quoteAddressId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      if (!(await canManageSalesOrders(request, adminToken))) {
        test.skip(true, 'Admin cannot manage sales orders in this environment')
        return
      }
      const adminCtx = getTokenContext(adminToken)
      const scope = { tenantId: adminCtx.tenantId, organizationId: adminCtx.organizationId }

      const orderReader = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-order',
        ['search.global', 'sales.orders.view'],
        cleanup,
      )
      const quoteReader = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-quote',
        ['search.global', 'sales.quotes.view'],
        cleanup,
      )

      orderId = await createSalesOrderFixture(request, adminToken)
      quoteId = await createSalesQuoteFixture(request, adminToken)

      const noteToken = uniqueStamp('QASRCH10441NOTE')
      const orderNoteSecret = uniqueStamp('ORDERNOTESECRET')
      const quoteNoteSecret = uniqueStamp('QUOTENOTESECRET')
      const addrToken = uniqueStamp('QASRCH10441ADDR')
      const orderAddrSecret = uniqueStamp('ORDERADDRSECRET')
      const quoteAddrSecret = uniqueStamp('QUOTEADDRSECRET')

      const orderNoteRes = await apiRequest(request, 'POST', '/api/sales/notes', {
        token: adminToken,
        data: { contextType: 'order', contextId: orderId, orderId, body: `${noteToken} ${orderNoteSecret}` },
      })
      expect(orderNoteRes.status()).toBe(201)
      orderNoteId = expectId((await readJsonSafe<{ id?: string }>(orderNoteRes))?.id, 'order note id')

      const quoteNoteRes = await apiRequest(request, 'POST', '/api/sales/notes', {
        token: adminToken,
        data: { contextType: 'quote', contextId: quoteId, quoteId, body: `${noteToken} ${quoteNoteSecret}` },
      })
      expect(quoteNoteRes.status()).toBe(201)
      quoteNoteId = expectId((await readJsonSafe<{ id?: string }>(quoteNoteRes))?.id, 'quote note id')

      const orderAddrRes = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token: adminToken,
        data: {
          documentKind: 'order',
          documentId: orderId,
          name: `${addrToken} ${orderAddrSecret}`,
          addressLine1: `100 ${addrToken} Way`,
          city: 'Orderville',
          country: 'US',
        },
      })
      expect(orderAddrRes.status()).toBe(201)
      orderAddressId = expectId((await readJsonSafe<{ id?: string }>(orderAddrRes))?.id, 'order address id')

      const quoteAddrRes = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token: adminToken,
        data: {
          documentKind: 'quote',
          documentId: quoteId,
          name: `${addrToken} ${quoteAddrSecret}`,
          addressLine1: `200 ${addrToken} Ave`,
          city: 'Quotetown',
          country: 'US',
        },
      })
      expect(quoteAddrRes.status()).toBe(201)
      quoteAddressId = expectId((await readJsonSafe<{ id?: string }>(quoteAddrRes))?.id, 'quote address id')

      await waitUntilGlobalIndexed(request, adminToken, noteToken, SALES_NOTE_ENTITY, [orderNoteId, quoteNoteId])
      await waitUntilGlobalIndexed(request, adminToken, addrToken, SALES_ADDRESS_ENTITY, [
        orderAddressId,
        quoteAddressId,
      ])

      const assertions = [
        {
          label: 'order-only reader',
          actor: orderReader,
          allowedNoteId: orderNoteId,
          deniedNoteId: quoteNoteId,
          allowedNoteSecret: orderNoteSecret,
          deniedNoteSecret: quoteNoteSecret,
          allowedAddrId: orderAddressId,
          deniedAddrId: quoteAddressId,
          allowedAddrSecret: orderAddrSecret,
          deniedAddrSecret: quoteAddrSecret,
          expectedUrlPrefix: `/backend/sales/orders/${orderId}`,
        },
        {
          label: 'quote-only reader',
          actor: quoteReader,
          allowedNoteId: quoteNoteId,
          deniedNoteId: orderNoteId,
          allowedNoteSecret: quoteNoteSecret,
          deniedNoteSecret: orderNoteSecret,
          allowedAddrId: quoteAddressId,
          deniedAddrId: orderAddressId,
          allowedAddrSecret: quoteAddrSecret,
          deniedAddrSecret: orderAddrSecret,
          expectedUrlPrefix: `/backend/sales/quotes/${quoteId}`,
        },
      ]

      for (const arm of assertions) {
        const page = await openActorPage(browser, arm.actor.token, cleanup, {
          baseURL,
          path: '/backend',
        })
        const panel = page.locator('#topbar-search-results')

        const noteSearch = await searchViaGlobalShortcut(page, noteToken)
        expect(noteSearch.status, `${arm.label} notes global search`).toBe(200)
        expect(noteSearch.results.map((item) => item.recordId)).toContain(arm.allowedNoteId)
        expect(noteSearch.results.map((item) => item.recordId)).not.toContain(arm.deniedNoteId)
        expect(noteSearch.raw).toContain(arm.allowedNoteSecret)
        expect(noteSearch.raw).not.toContain(arm.deniedNoteSecret)
        expect(noteSearch.results.find((item) => item.recordId === arm.allowedNoteId)?.url).toBe(
          arm.expectedUrlPrefix,
        )
        await expect(panel.getByRole('option')).toHaveCount(1)
        await expect(panel.getByRole('option').first()).toContainText(arm.allowedNoteSecret)
        await expect(panel).not.toContainText(arm.deniedNoteSecret)

        const addrSearch = await searchViaGlobalShortcut(page, addrToken)
        expect(addrSearch.status, `${arm.label} addresses global search`).toBe(200)
        expect(addrSearch.results.map((item) => item.recordId)).toContain(arm.allowedAddrId)
        expect(addrSearch.results.map((item) => item.recordId)).not.toContain(arm.deniedAddrId)
        expect(addrSearch.raw).toContain(arm.allowedAddrSecret)
        expect(addrSearch.raw).not.toContain(arm.deniedAddrSecret)
        expect(addrSearch.results.find((item) => item.recordId === arm.allowedAddrId)?.url).toBe(
          arm.expectedUrlPrefix,
        )
        await expect(panel.getByRole('option')).toHaveCount(1)
        await expect(panel.getByRole('option').first()).toContainText(arm.allowedAddrSecret)
        await expect(panel).not.toContainText(arm.deniedAddrSecret)

        await panel.getByRole('option').first().click()
        await page.waitForURL(new RegExp(`${escapeRegex(arm.expectedUrlPrefix)}$`), { timeout: 15_000 })

        // Minimal topbar-only readers lack search.view and must be refused by hybrid search without leakage.
        for (const [query, deniedSecret] of [
          [noteToken, arm.deniedNoteSecret],
          [addrToken, arm.deniedAddrSecret],
        ] as const) {
          const hybrid = await apiRequest(
            request,
            'GET',
            `/api/search/search?q=${encodeURIComponent(query)}`,
            { token: arm.actor.token },
          )
          const hybridRaw = await hybrid.text()
          expect(hybrid.status(), `${arm.label} hybrid search without search.view`).toBe(403)
          expect(hybridRaw).not.toContain(deniedSecret)
        }
      }
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/notes', orderNoteId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/notes', quoteNoteId)
      await deleteDocumentAddressIfExists(request, adminToken, orderAddressId, orderId, 'order')
      await deleteDocumentAddressIfExists(request, adminToken, quoteAddressId, quoteId, 'quote')
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/quotes', quoteId)
      await cleanupAll(request, adminToken, cleanup)
    }
  })

  test('handles Polish locale, 390px mobile layout, empty/hint/error recovery, and long content', async ({
    browser,
    request,
    baseURL,
  }) => {
    test.slow()
    const cleanup = createCleanupState()
    let adminToken: string | null = null
    let senderToken: string | null = null
    let messageId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const adminCtx = getTokenContext(adminToken)
      const scope = { tenantId: adminCtx.tenantId, organizationId: adminCtx.organizationId }

      const sender = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-ui-sender',
        ['messages.view', 'messages.compose'],
        cleanup,
      )
      senderToken = sender.token

      const reader = await createDisposableActor(
        request,
        adminToken,
        scope,
        'tc-10441-ui-reader',
        ['search.global', 'messages.view'],
        cleanup,
      )

      const token = uniqueStamp('QASRCH10441LOC')
      const longTitle = `${token} ${'LongAuthorizedSubjectSegment'.repeat(4)}`
      const emptyQuery = uniqueStamp('QASRCH10441EMPTY')

      const createRes = await apiRequest(request, 'POST', '/api/messages', {
        token: sender.token,
        data: {
          recipients: [{ userId: reader.userId, type: 'to' }],
          subject: longTitle,
          body: `Localized body ${token} ${'details '.repeat(30)}`,
          sendViaEmail: false,
        },
      })
      expect(createRes.status()).toBe(201)
      messageId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'ui message id')
      await waitUntilGlobalIndexed(request, reader.token, token, MESSAGE_ENTITY, [messageId])

      // 1. Polish locale: hint, empty, scope hint, entity label, and Escape handling.
      const plPage = await openActorPage(browser, reader.token, cleanup, {
        baseURL,
        locale: 'pl',
        openSearchLabel: 'Otwórz globalne wyszukiwanie',
      })
      await plPage.getByRole('button', { name: 'Otwórz globalne wyszukiwanie' }).click()
      const plInput = plPage.locator('[data-search-expanded="true"] input[role="combobox"]')
      await expect(plInput).toBeVisible()
      await expect(plInput).toHaveAttribute('aria-label', 'Szukaj')

      await plInput.fill('a')
      const plPanel = plPage.locator('#topbar-search-results')
      await expect(plPanel).toBeVisible()
      await expect(plPanel).toContainText(/Wpisz co najmniej \d+ znak/i)
      await expect(plPanel).not.toContainText('search.dialog.')
      await expect(plPanel).toContainText('Zakres: bieżąca organizacja')

      const emptyPromise = plPage.waitForResponse(
        (response) => {
          try {
            const url = new URL(response.url())
            return url.pathname === '/api/search/search/global' && url.searchParams.get('q') === emptyQuery
          } catch {
            return false
          }
        },
        { timeout: 15_000 },
      )
      await plInput.fill(emptyQuery)
      const emptyRes = await emptyPromise
      expect(emptyRes.status()).toBe(200)
      await expect(plPanel.getByRole('status')).toContainText('Brak wyników.')

      const plHitPromise = plPage.waitForResponse(
        (response) => {
          try {
            const url = new URL(response.url())
            return url.pathname === '/api/search/search/global' && url.searchParams.get('q') === token
          } catch {
            return false
          }
        },
        { timeout: 15_000 },
      )
      await plInput.fill(token)
      const plHitRes = await plHitPromise
      expect(plHitRes.status()).toBe(200)
      await expect(plPanel.getByRole('listbox', { name: 'Wyniki wyszukiwania' })).toBeVisible()
      await expect(plPanel.getByRole('option')).toHaveCount(1)
      await expect(plPanel.getByRole('option').first()).toContainText(token)
      await expect(plPanel.getByRole('option').first()).toContainText('Wiadomość')
      await expect(plPanel).not.toContainText('search.dialog.')
      await expect(plPanel).not.toContainText('search.entityType.')
      await expect(plPanel).not.toContainText('search.scopeHint.')

      await plInput.press('Escape')
      await expect(plPanel.getByRole('listbox')).toHaveCount(0)

      // 2. Narrow 390px mobile viewport: no horizontal overflow and no overlap with header controls.
      const mobilePage = await openActorPage(browser, reader.token, cleanup, {
        baseURL,
        locale: 'en',
        viewport: { width: 390, height: 844 },
      })
      await mobilePage.getByRole('button', { name: 'Open global search' }).click()
      const mobileInput = mobilePage.locator('[data-search-expanded="true"] input[role="combobox"]')
      await expect(mobileInput).toBeVisible()
      await mobileInput.fill(token)
      await expect(mobilePage.locator('#topbar-search-results').getByRole('option')).toHaveCount(1)

      const layout = await mobilePage.evaluate(() => {
        const toBox = (rect: DOMRect) => ({
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        })
        const expandedEl = document.querySelector<HTMLElement>('[data-search-expanded="true"]')
        const inputEl = expandedEl?.querySelector<HTMLElement>('input[role="combobox"]') ?? null
        const popoverEl = document.querySelector<HTMLElement>('#topbar-search-results')
        const headerEl = document.querySelector('header')
        const controls = Array.from(headerEl?.querySelectorAll<HTMLElement>('button, a, [role="button"]') ?? [])
          .filter((el) => !expandedEl?.contains(el))
          .map((el) => ({
            label: el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent?.trim() || el.tagName,
            box: toBox(el.getBoundingClientRect()),
          }))
          .filter((item) => item.box.width > 0 && item.box.height > 0)
        return {
          scrollWidth: document.documentElement.scrollWidth,
          expandedBox: expandedEl ? toBox(expandedEl.getBoundingClientRect()) : null,
          inputBox: inputEl ? toBox(inputEl.getBoundingClientRect()) : null,
          popoverBox: popoverEl ? toBox(popoverEl.getBoundingClientRect()) : null,
          controls,
        }
      })

      expect(layout.scrollWidth).toBeLessThanOrEqual(390)
      expect(layout.expandedBox).not.toBeNull()
      expect(layout.inputBox).not.toBeNull()
      expect(layout.popoverBox).not.toBeNull()
      expect(layout.inputBox!.left).toBeGreaterThanOrEqual(0)
      expect(layout.inputBox!.right).toBeLessThanOrEqual(390)
      expect(layout.popoverBox!.left).toBeGreaterThanOrEqual(0)
      expect(layout.popoverBox!.right).toBeLessThanOrEqual(390)
      for (const control of layout.controls) {
        expect(
          boxesOverlap(layout.expandedBox!, control.box),
          `expanded search must not overlap "${control.label}"`,
        ).toBe(false)
        expect(
          boxesOverlap(layout.inputBox!, control.box),
          `search input must not overlap "${control.label}"`,
        ).toBe(false)
      }

      // 3. Loading state + simulated 503 outage -> error state -> recovery on real 200 -> Escape closes listbox.
      const errorPage = await openActorPage(browser, reader.token, cleanup, { baseURL })
      let releaseOutage: () => void = () => undefined
      const outageGate = new Promise<void>((resolve) => {
        releaseOutage = resolve
      })
      await errorPage.route('**/api/search/search/global*', async (route) => {
        await outageGate
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated search outage' }),
        })
      })
      let errInput = errorPage.locator('[data-search-expanded="true"] input[role="combobox"]')
      let errRes
      try {
        await errorPage.keyboard.press(SHORTCUT_KEY)
        errInput = errorPage.locator('[data-search-expanded="true"] input[role="combobox"]')
        await expect(errInput).toBeVisible({ timeout: 5_000 })
        const errResponsePromise = errorPage.waitForResponse(
          (response) => {
            try {
              const url = new URL(response.url())
              return url.pathname === '/api/search/search/global' && url.searchParams.get('q') === token
            } catch {
              return false
            }
          },
          { timeout: 15_000 },
        )
        await errInput.fill(token)
        await expect(errorPage.locator('[data-search-expanded="true"] .animate-spin')).toBeVisible({
          timeout: 5_000,
        })
        releaseOutage()
        errRes = await errResponsePromise
      } finally {
        releaseOutage()
      }
      expect(errRes.status()).toBe(503)
      const errPanel = errorPage.locator('#topbar-search-results')
      await expect(errPanel).toContainText('Simulated search outage')
      await expect(errPanel.getByRole('option')).toHaveCount(0)

      await errorPage.unroute('**/api/search/search/global*')
      const recovered = await searchViaGlobalShortcut(errorPage, token)
      expect(recovered.status).toBe(200)
      await expect(errPanel).not.toContainText('Simulated search outage')
      await expect(errPanel.getByRole('option')).toHaveCount(1)
      await errInput.press('Escape')
      await expect(errPanel.getByRole('listbox')).toHaveCount(0)
    } finally {
      await deleteMessageAsActor(request, senderToken, messageId)
      await cleanupAll(request, adminToken, cleanup)
    }
  })

  test('reflects sales address update/stale-409/delete lifecycle and blocks cross-org and cross-tenant rows', async ({
    browser,
    request,
    baseURL,
  }) => {
    test.slow()
    const cleanup = createCleanupState()
    let adminToken: string | null = null
    let superadminToken: string | null = null
    let orderId: string | null = null
    let addressId: string | null = null
    let homeSenderToken: string | null = null
    let homeMsgId: string | null = null
    let otherOrgSenderToken: string | null = null
    let otherOrgMsgId: string | null = null
    let foreignSenderToken: string | null = null
    let foreignMsgId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      superadminToken = await getAuthToken(request, 'superadmin')
      const adminCtx = getTokenContext(adminToken)
      const homeScope = { tenantId: adminCtx.tenantId, organizationId: adminCtx.organizationId }

      const boundaryToken = uniqueStamp('QASRCH10441BND')
      const homeSecret = uniqueStamp('HOMEORGMESSAGE')
      const otherOrgSecret = uniqueStamp('OTHERORGMESSAGE')
      const foreignTenantSecret = uniqueStamp('FOREIGNTENANTMSG')

      // Disposable actors in home org.
      const homeSender = await createDisposableActor(
        request,
        superadminToken,
        homeScope,
        'tc-10441-home-sender',
        ['messages.view', 'messages.compose'],
        cleanup,
      )
      homeSenderToken = homeSender.token

      const homeReader = await createDisposableActor(
        request,
        superadminToken,
        homeScope,
        'tc-10441-home-reader',
        ['search.global', 'messages.view', 'sales.orders.view'],
        cleanup,
      )

      // Sibling organization in the same tenant with its own message.
      const otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 10441 Other Org ${boundaryToken}`,
        tenantId: homeScope.tenantId,
      })
      cleanup.organizationIds.push(otherOrgId)
      const otherOrgSender = await createDisposableActor(
        request,
        superadminToken,
        { tenantId: homeScope.tenantId, organizationId: otherOrgId },
        'tc-10441-otherorg-sender',
        ['search.global', 'messages.view', 'messages.compose'],
        cleanup,
      )
      otherOrgSenderToken = otherOrgSender.token

      // Separate disposable tenant with its own organization, role, user, and message.
      const foreignTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 10441 Foreign Tenant ${boundaryToken}` },
      })
      expect(foreignTenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const foreignTenantId = expectId(
        (await readJsonSafe<{ id?: string }>(foreignTenantRes))?.id,
        'foreign tenant id',
      )
      cleanup.tenantIds.push(foreignTenantId)
      const foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 10441 Foreign Org ${boundaryToken}`,
        tenantId: foreignTenantId,
      })
      cleanup.organizationIds.push(foreignOrgId)
      const foreignSender = await createDisposableActor(
        request,
        superadminToken,
        { tenantId: foreignTenantId, organizationId: foreignOrgId },
        'tc-10441-foreign-sender',
        ['search.global', 'messages.view', 'messages.compose'],
        cleanup,
      )
      foreignSenderToken = foreignSender.token

      const homeMsgRes = await apiRequest(request, 'POST', '/api/messages', {
        token: homeSender.token,
        data: {
          recipients: [{ userId: homeReader.userId, type: 'to' }],
          subject: `${boundaryToken} ${homeSecret}`,
          body: `Home org body ${boundaryToken} ${homeSecret}`,
          sendViaEmail: false,
        },
      })
      expect(homeMsgRes.status()).toBe(201)
      homeMsgId = expectId((await readJsonSafe<{ id?: string }>(homeMsgRes))?.id, 'home message id')

      const otherOrgMsgRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/messages', {
        token: otherOrgSender.token,
        selectedOrgId: otherOrgId,
        data: {
          recipients: [{ userId: otherOrgSender.userId, type: 'to' }],
          subject: `${boundaryToken} ${otherOrgSecret}`,
          body: `Other org body ${boundaryToken} ${otherOrgSecret}`,
          sendViaEmail: false,
        },
      })
      expect(otherOrgMsgRes.status()).toBe(201)
      otherOrgMsgId = expectId(
        (await readJsonSafe<{ id?: string }>(otherOrgMsgRes))?.id,
        'other org message id',
      )

      const foreignMsgRes = await apiRequest(request, 'POST', '/api/messages', {
        token: foreignSender.token,
        data: {
          recipients: [{ userId: foreignSender.userId, type: 'to' }],
          subject: `${boundaryToken} ${foreignTenantSecret}`,
          body: `Foreign tenant body ${boundaryToken} ${foreignTenantSecret}`,
          sendViaEmail: false,
        },
      })
      expect(foreignMsgRes.status()).toBe(201)
      foreignMsgId = expectId(
        (await readJsonSafe<{ id?: string }>(foreignMsgRes))?.id,
        'foreign message id',
      )

      await waitUntilGlobalIndexed(request, homeReader.token, boundaryToken, MESSAGE_ENTITY, [homeMsgId])
      await waitUntilGlobalIndexed(request, otherOrgSender.token, boundaryToken, MESSAGE_ENTITY, [otherOrgMsgId])
      await waitUntilGlobalIndexed(request, foreignSender.token, boundaryToken, MESSAGE_ENTITY, [foreignMsgId])

      const readerPage = await openActorPage(browser, homeReader.token, cleanup, {
        baseURL,
        path: '/backend',
      })
      const panel = readerPage.locator('#topbar-search-results')

      // Cross-org and cross-tenant rows must never appear in homeReader's Cmd+K search.
      const boundarySearch = await searchViaGlobalShortcut(readerPage, boundaryToken)
      expect(boundarySearch.status).toBe(200)
      expect(boundarySearch.results.map((item) => item.recordId)).toContain(homeMsgId)
      expect(boundarySearch.results.map((item) => item.recordId)).not.toContain(otherOrgMsgId)
      expect(boundarySearch.results.map((item) => item.recordId)).not.toContain(foreignMsgId)
      expect(boundarySearch.raw).toContain(homeSecret)
      expect(boundarySearch.raw).not.toContain(otherOrgSecret)
      expect(boundarySearch.raw).not.toContain(foreignTenantSecret)
      await expect(panel.getByRole('option')).toHaveCount(1)
      await expect(panel.getByRole('option').first()).toContainText(homeSecret)

      // Sales address lifecycle (create -> update -> stale 409 -> delete).
      const canManageOrders = await canManageSalesOrders(request, adminToken)
      test.skip(!canManageOrders, 'Admin cannot manage sales orders in this environment')
      orderId = await createSalesOrderFixture(request, adminToken)
      const addrToken = uniqueStamp('QASRCH10441LIFE')
      const initialSecret = uniqueStamp('ADDRINITIAL')
      const updatedSecret = uniqueStamp('ADDRUPDATED')
      const staleSecret = uniqueStamp('ADDRSTALE')

      const createAddrRes = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token: adminToken,
        data: {
          documentKind: 'order',
          documentId: orderId,
          name: `${addrToken} ${initialSecret}`,
          addressLine1: `10 ${addrToken} Road`,
          city: 'LifecycleCity',
          country: 'US',
        },
      })
      expect(createAddrRes.status()).toBe(201)
      addressId = expectId(
        (await readJsonSafe<{ id?: string }>(createAddrRes))?.id,
        'lifecycle address id',
      )
      await waitUntilGlobalIndexed(request, adminToken, addrToken, SALES_ADDRESS_ENTITY, [addressId])

      const initialListRes = await apiRequest(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderId)}&documentKind=order`,
        { token: adminToken },
      )
      expect(initialListRes.status()).toBe(200)
      const initialList = await readJsonSafe<{ items?: DocumentAddressListItem[] }>(initialListRes)
      const initialRecord = initialList?.items?.find((item) => item.id === addressId)
      expect(initialRecord?.updated_at, 'address must expose updated_at').toBeTruthy()
      const initialUpdatedAt = String(initialRecord?.updated_at)

      // Fresh update replaces the indexed title in Cmd+K.
      const updateRes = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER]: initialUpdatedAt },
        data: {
          id: addressId,
          documentKind: 'order',
          documentId: orderId,
          name: `${addrToken} ${updatedSecret}`,
          addressLine1: `20 ${addrToken} Road`,
          city: 'LifecycleCity',
          country: 'US',
        },
      })
      expect(updateRes.status()).toBe(200)

      await expect
        .poll(
          async () => {
            const res = await apiRequest(
              request,
              'GET',
              `/api/search/search/global?q=${encodeURIComponent(addrToken)}&limit=10`,
              { token: homeReader.token },
            )
            if (res.status() !== 200) return `status:${res.status()}`
            const text = await res.text()
            if (!text.includes(updatedSecret)) return 'missing-updated'
            if (text.includes(initialSecret)) return 'stale-initial'
            return 'ready'
          },
          { timeout: 30_000 },
        )
        .toBe('ready')

      const afterUpdate = await searchViaGlobalShortcut(readerPage, addrToken)
      expect(afterUpdate.status).toBe(200)
      expect(afterUpdate.raw).toContain(updatedSecret)
      expect(afterUpdate.raw).not.toContain(initialSecret)
      await expect(panel.getByRole('option')).toHaveCount(1)
      await expect(panel.getByRole('option').first()).toContainText(updatedSecret)

      // Stale update using the original updated_at must return 409 and preserve untouched fields.
      const staleRes = await apiRequest(request, 'PUT', '/api/sales/document-addresses', {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER]: initialUpdatedAt },
        data: {
          id: addressId,
          documentKind: 'order',
          documentId: orderId,
          name: `${addrToken} ${staleSecret}`,
          addressLine1: `99 ${addrToken} Stale`,
          city: 'WrongCity',
          country: 'DE',
        },
      })
      expect(staleRes.status(), 'stale address write must return 409').toBe(409)
      const staleBody = await readJsonSafe<{ code?: string }>(staleRes)
      expect(staleBody?.code).toBe('optimistic_lock_conflict')

      const verifyListRes = await apiRequest(
        request,
        'GET',
        `/api/sales/document-addresses?documentId=${encodeURIComponent(orderId)}&documentKind=order`,
        { token: adminToken },
      )
      expect(verifyListRes.status()).toBe(200)
      const verifyList = await readJsonSafe<{ items?: DocumentAddressListItem[] }>(verifyListRes)
      const currentRecord = verifyList?.items?.find((item) => item.id === addressId)
      expect(currentRecord?.name).toBe(`${addrToken} ${updatedSecret}`)
      expect(currentRecord?.address_line1).toBe(`20 ${addrToken} Road`)
      expect(currentRecord?.city).toBe('LifecycleCity')
      expect(currentRecord?.country).toBe('US')

      const afterStale = await searchViaGlobalShortcut(readerPage, addrToken)
      expect(afterStale.status).toBe(200)
      expect(afterStale.raw).toContain(updatedSecret)
      expect(afterStale.raw).not.toContain(staleSecret)
      await expect(panel.getByRole('option')).toHaveCount(1)

      // Delete removes the address from Cmd+K.
      await deleteDocumentAddressIfExists(request, adminToken, addressId, orderId, 'order')
      const deletedAddressId = addressId
      addressId = null
      await waitUntilGlobalAbsent(request, homeReader.token, addrToken, SALES_ADDRESS_ENTITY, deletedAddressId)

      const afterDelete = await searchViaGlobalShortcut(readerPage, addrToken)
      expect(afterDelete.status).toBe(200)
      expect(afterDelete.raw).not.toContain(updatedSecret)
      await expect(panel.getByRole('option')).toHaveCount(0)
    } finally {
      await deleteDocumentAddressIfExists(request, adminToken, addressId, orderId, 'order')
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await deleteMessageAsActor(request, homeSenderToken, homeMsgId)
      await deleteMessageAsActor(request, otherOrgSenderToken, otherOrgMsgId)
      await deleteMessageAsActor(request, foreignSenderToken, foreignMsgId)
      await cleanupAll(request, superadminToken, cleanup)
    }
  })
})
