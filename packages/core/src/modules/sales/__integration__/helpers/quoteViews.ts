import { randomUUID } from 'node:crypto'
import {
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type Locator,
  type Page,
} from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createHumanLikeRequestContext } from '@open-mercato/core/helpers/integration/humanLikeContext'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * Shared fixtures for the quote view tracking specs (TC-SALES-QV-*).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 */

export const QUOTE_VIEWS_PATH = '/api/sales/quote-views'
export const QUOTE_VIEW_OBJECTIONS_PATH = '/api/sales/quote-views/objections'
export const QUOTE_CUSTOMER_SETTINGS_PATH = '/api/sales/settings/quote-customer'
export const RETENTION_QUEUE = 'sales-quote-view-retention'
export const ALL_ORGANIZATIONS = '__all__'

export const BOT_USER_AGENT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
export const HEADLESS_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36'

/**
 * UI selectors driven by the English strings of the spec (§ Privacy › Transparency, § UI/UX).
 * The frontend components were written in parallel with these specs; adjust here only.
 */
export const QUOTE_VIEW_UI = {
  documentSelector: '[data-quote-document]',
  noticeBarSelector: '[data-quote-view-tracking-notice="bar"]',
  barText: /collects view statistics for this quote/i,
  purposeText: /to follow up on it/i,
  allowButton: /^Allow$/,
  denyButton: /^Don[’']t allow$/,
  detailsButton: /^Details$/,
  acknowledgeButton: /^OK$/,
  objectButton: /^Don[’']t record visits of this quote$/,
  stopRecordingButton: /^Stop recording$/,
  changeButton: /^change$/i,
  footerOn: /View statistics: on/i,
  footerOff: /View statistics: off/i,
  askToRecordAgain: /if you want visits of this quote to be recorded again/i,
  refusalNotRemembered: /ask(ed)? again/i,
  objectedConfirmation: /will not be recorded/i,
  saveAsPdfButton: /^Save as PDF$/,
  retentionText: (days: number) => new RegExp(`\\b${days} days\\b`),
  tabButton: 'Customer views',
  visitsKpi: /^Visits$/,
  viewingNowBadge: /^Viewing now$/,
  publicLinkChannel: /^Link$/,
  objectionAlert: /objected to recording/i,
  allowAgainButton: /^Allow recording again$/,
  eraseButton: /^Delete view data$/,
  settingsSectionHeading: 'Quote customer experience',
  settingsRetentionLabel: /Keep view data for \(days\)/i,
  settingsModeOptions: {
    off: 'Off',
    notice: 'Notice with objection',
    consent: 'Ask for consent first',
  },
  settingsSaveButton: /^Save/,
  orderEditingHeading: 'Order editing guards',
  orderEditingSaveButton: /^Save settings$/,
} as const

/**
 * A notice control by its accessible name. The spec calls Details and change "links"; the
 * component may render them as buttons, so both roles are accepted.
 */
export function noticeControl(scope: Page | Locator, name: RegExp): Locator {
  return scope.getByRole('button', { name }).or(scope.getByRole('link', { name })).first()
}

export type TrackingMode = 'off' | 'notice' | 'consent'

export type QuoteCustomerSettings = {
  trackingMode: TrackingMode
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
  updatedAt: string | null
  documentLogo: { qualifies: boolean }
}

export type QuoteCustomerSettingsPatch = Partial<
  Pick<QuoteCustomerSettings, 'trackingMode' | 'retentionDays' | 'privacyPolicyUrl' | 'portalLinksEnabled'>
>

export type ViewTrackingBlock = {
  mode: TrackingMode
  controllerName: string
  privacyPolicyUrl: string | null
  retentionDays: number
  objected: boolean
}

export type PublicQuoteBody = {
  quote?: { quoteNumber?: string | null; validUntil?: string | null }
  viewTracking?: ViewTrackingBlock
  seller?: { name: string; logoUrl: string | null; logoPreserveAspectRatio: boolean }
}

export type StartedVisit = { viewId: string; secret: string; pulseSeconds: number }

export type VisitCounters = { activeSeconds: number; tabSeconds: number; maxScrollPercent: number }

export type QuoteViewsSummary = {
  visitCount: number
  firstViewedAt: string | null
  lastViewedAt: string | null
  totalActiveSeconds: number
  totalTabSeconds: number
  maxScrollPercent: number
  printedCount: number
  viewingNow: boolean
  objectionCount: number
}

export type QuoteViewItem = {
  id: string
  channel: 'public_link' | 'portal'
  startedAt: string
  lastPulseAt: string
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
  printedAt: string | null
  viewerLabel: string | null
  quoteId?: string | null
  orderId?: string | null
}

export type QuoteViewsList = {
  trackingMode?: TrackingMode
  summary?: QuoteViewsSummary
  items: QuoteViewItem[]
  total: number
  page: number
  pageSize: number
}

export type VisitRow = {
  id: string
  organization_id: string
  quote_id: string
  order_id: string | null
  channel: string
  customer_user_id: string | null
  recording_mode: string
  active_seconds: number
  tab_seconds: number
  max_scroll_percent: number
  printed_at: Date | null
  started_at: Date
  last_pulse_at: Date
  last_active_at: Date
  age_seconds: number
}

export type ObjectionRow = {
  id: string
  quote_id: string
  channel: string
  customer_user_id: string | null
}

export function appOrigin(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  return baseUrl.origin
}

export function scopeCookie(tenantId: string | null, organizationId: string | null): string {
  return [
    `om_selected_tenant=${encodeURIComponent(tenantId ?? '')}`,
    `om_selected_org=${encodeURIComponent(organizationId ?? ALL_ORGANIZATIONS)}`,
  ].join('; ')
}

export async function scopedApiRequest(
  request: APIRequestContext,
  method: string,
  path: string,
  options: { token: string; cookie?: string; data?: unknown; headers?: Record<string, string> },
): Promise<APIResponse> {
  return request.fetch(`${appOrigin()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
    },
    data: options.data,
  })
}

export async function readBody<T>(response: APIResponse): Promise<T> {
  return ((await readJsonSafe<T>(response)) ?? {}) as T
}

export async function getQuoteCustomerSettings(
  request: APIRequestContext,
  token: string,
  cookie?: string,
): Promise<QuoteCustomerSettings> {
  const response = await scopedApiRequest(request, 'GET', QUOTE_CUSTOMER_SETTINGS_PATH, { token, cookie })
  expect(response.status(), `GET ${QUOTE_CUSTOMER_SETTINGS_PATH} should return 200`).toBe(200)
  return readBody<QuoteCustomerSettings>(response)
}

export function lockHeader(updatedAt: string | null): Record<string, string> {
  return updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt } : {}
}

export async function putQuoteCustomerSettings(
  request: APIRequestContext,
  token: string,
  body: Record<string, unknown>,
  options: { cookie?: string; updatedAt?: string | null } = {},
): Promise<APIResponse> {
  return scopedApiRequest(request, 'PUT', QUOTE_CUSTOMER_SETTINGS_PATH, {
    token,
    cookie: options.cookie,
    data: body,
    headers: lockHeader(options.updatedAt ?? null),
  })
}

export async function saveQuoteCustomerSettings(
  request: APIRequestContext,
  token: string,
  patch: QuoteCustomerSettingsPatch,
  cookie?: string,
): Promise<QuoteCustomerSettings> {
  const current = await getQuoteCustomerSettings(request, token, cookie)
  const response = await putQuoteCustomerSettings(
    request,
    token,
    {
      trackingMode: patch.trackingMode ?? current.trackingMode,
      retentionDays: patch.retentionDays ?? current.retentionDays,
      privacyPolicyUrl: patch.privacyPolicyUrl === undefined ? current.privacyPolicyUrl : patch.privacyPolicyUrl,
      ...(patch.portalLinksEnabled === undefined ? {} : { portalLinksEnabled: patch.portalLinksEnabled }),
    },
    { cookie, updatedAt: current.updatedAt },
  )
  const text = await response.text()
  expect(response.status(), `PUT ${QUOTE_CUSTOMER_SETTINGS_PATH} should return 200: ${text.slice(0, 300)}`).toBe(200)
  return JSON.parse(text) as QuoteCustomerSettings
}

/**
 * Applies the given quote customer settings for the duration of `run` and restores the
 * previous values in `finally`, so the shared organization is left as found.
 */
export async function withQuoteCustomerSettings<T>(
  request: APIRequestContext,
  token: string,
  patch: QuoteCustomerSettingsPatch,
  run: (settings: QuoteCustomerSettings) => Promise<T>,
  cookie?: string,
): Promise<T> {
  const previous = await getQuoteCustomerSettings(request, token, cookie)
  try {
    const applied = await saveQuoteCustomerSettings(request, token, patch, cookie)
    return await run(applied)
  } finally {
    await saveQuoteCustomerSettings(
      request,
      token,
      {
        trackingMode: previous.trackingMode,
        retentionDays: previous.retentionDays,
        privacyPolicyUrl: previous.privacyPolicyUrl,
        ...(patch.portalLinksEnabled === undefined ? {} : { portalLinksEnabled: previous.portalLinksEnabled }),
      },
      cookie,
    ).catch(() => undefined)
  }
}

export async function createQuoteWithLines(
  request: APIRequestContext,
  token: string,
  options: { lineCount?: number; cookie?: string; data?: Record<string, unknown>; lineDescription?: string } = {},
): Promise<string> {
  const lineCount = options.lineCount ?? 1
  const stamp = Date.now()
  const lines = Array.from({ length: lineCount }, (_, index) => ({
    currencyCode: 'USD',
    quantity: 1,
    name: `QA QV line ${index + 1} ${stamp}`,
    ...(options.lineDescription ? { description: options.lineDescription } : {}),
    unitPriceNet: 10,
    unitPriceGross: 12.3,
    taxRate: 23,
  }))
  const response = await scopedApiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    cookie: options.cookie,
    data: { currencyCode: 'USD', ...(lineCount > 0 ? { lines } : {}), ...(options.data ?? {}) },
  })
  const text = await response.text()
  expect(response.status(), `POST /api/sales/quotes should return 201: ${text.slice(0, 300)}`).toBe(201)
  return expectId((JSON.parse(text) as { id?: string }).id, 'quote create response should contain an id')
}

/**
 * Prepares a quote as the send route would: a hashed acceptance token, `status = 'sent'` and
 * `sent_at`. With `sent: false` the token is written but the quote stays unsent.
 */
export async function markQuoteSent(quoteId: string, options: { sent?: boolean } = {}): Promise<string> {
  const publicToken = randomUUID()
  const sent = options.sent ?? true
  await withClient(async (client) => {
    const result = await client.query(
      `update sales_quotes
          set acceptance_token = $2,
              status = $3,
              sent_at = ${sent ? 'now()' : 'null'},
              updated_at = now()
        where id = $1`,
      [quoteId, hashAuthToken(publicToken), sent ? 'sent' : 'draft'],
    )
    expect(result.rowCount, 'quote fixture should receive a public token').toBe(1)
  })
  return publicToken
}

export async function createTrackedQuote(
  request: APIRequestContext,
  token: string,
  options: {
    lineCount?: number
    cookie?: string
    data?: Record<string, unknown>
    lineDescription?: string
    sent?: boolean
  } = {},
): Promise<{ quoteId: string; publicToken: string }> {
  const quoteId = await createQuoteWithLines(request, token, options)
  const publicToken = await markQuoteSent(quoteId, { sent: options.sent })
  return { quoteId, publicToken }
}

export async function editQuoteBackToDraft(request: APIRequestContext, token: string, quoteId: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/sales/quotes', {
    token,
    data: { id: quoteId, comments: `QA QV edited ${Date.now()}` },
  })
  expect(response.status(), 'PUT /api/sales/quotes should return 200').toBe(200)
}

export async function deleteQuoteQuietly(
  request: APIRequestContext,
  token: string | null,
  quoteId: string | null,
  cookie?: string,
): Promise<void> {
  if (!token || !quoteId) return
  await scopedApiRequest(request, 'DELETE', `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`, { token, cookie })
    .catch(() => undefined)
}

export async function deleteOrderQuietly(
  request: APIRequestContext,
  token: string | null,
  orderId: string | null,
  cookie?: string,
): Promise<void> {
  if (!token || !orderId) return
  await scopedApiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token, cookie })
    .catch(() => undefined)
}

export async function readVisitRows(documentId: string): Promise<VisitRow[]> {
  return withClient(async (client) => {
    const result = await client.query<VisitRow>(
      `select id, organization_id, quote_id, order_id, channel, customer_user_id, recording_mode,
              active_seconds, tab_seconds, max_scroll_percent, printed_at, started_at, last_pulse_at,
              last_active_at, extract(epoch from (now() - started_at))::float8 as age_seconds
         from sales_quote_views
        where quote_id = $1 or order_id = $1
        order by started_at asc, created_at asc`,
      [documentId],
    )
    return result.rows.map((row) => ({
      ...row,
      active_seconds: Number(row.active_seconds),
      tab_seconds: Number(row.tab_seconds),
      max_scroll_percent: Number(row.max_scroll_percent),
      age_seconds: Number(row.age_seconds),
    }))
  })
}

export async function readVisitRowById(viewId: string): Promise<VisitRow | null> {
  const rows = await withClient(async (client) => {
    const result = await client.query<{ quote_id: string }>('select quote_id from sales_quote_views where id = $1', [viewId])
    return result.rows
  })
  if (!rows[0]) return null
  return (await readVisitRows(rows[0].quote_id)).find((row) => row.id === viewId) ?? null
}

export async function readObjectionRows(quoteId: string): Promise<ObjectionRow[]> {
  return withClient(async (client) => {
    const result = await client.query<ObjectionRow>(
      'select id, quote_id, channel, customer_user_id from sales_quote_view_objections where quote_id = $1',
      [quoteId],
    )
    return result.rows
  })
}

export type VisitRowFixture = {
  tenantId: string
  organizationId: string
  quoteId: string
  orderId?: string | null
  channel?: 'public_link' | 'portal'
  customerUserId?: string | null
  viewerPersonEntityId?: string | null
  recordingMode?: 'notice' | 'consent'
  startedSecondsAgo?: number
  lastPulseSecondsAgo?: number
  lastActiveSecondsAgo?: number
  activeSeconds?: number
  tabSeconds?: number
  maxScrollPercent?: number
  printed?: boolean
}

/** Inserts a visit row directly (DB fixture for backdating, retention and erasure cases). */
export async function insertVisitRow(input: VisitRowFixture): Promise<string> {
  const id = randomUUID()
  const startedAgo = input.startedSecondsAgo ?? 60
  const pulseAgo = input.lastPulseSecondsAgo ?? Math.min(startedAgo, 5)
  const activeAgo = input.lastActiveSecondsAgo ?? pulseAgo
  const tab = input.tabSeconds ?? 30
  const active = Math.min(input.activeSeconds ?? 20, tab)
  await withClient(async (client) => {
    await client.query(
      `insert into sales_quote_views
         (id, tenant_id, organization_id, quote_id, order_id, channel, customer_user_id, viewer_label,
          viewer_person_entity_id, recording_mode, secret_hash, started_at, last_pulse_at, last_active_at,
          active_seconds, tab_seconds, max_scroll_percent, printed_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, null, $8, $9, $10,
               now() - make_interval(secs => $11), now() - make_interval(secs => $12),
               now() - make_interval(secs => $13), $14, $15, $16, ${input.printed ? 'now()' : 'null'},
               now() - make_interval(secs => $11), now())`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.quoteId,
        input.orderId ?? null,
        input.channel ?? 'public_link',
        input.customerUserId ?? null,
        input.viewerPersonEntityId ?? null,
        input.recordingMode ?? 'notice',
        hashAuthToken(randomUUID()),
        startedAgo,
        pulseAgo,
        activeAgo,
        active,
        tab,
        input.maxScrollPercent ?? 50,
      ],
    )
  })
  return id
}

export async function insertObjectionRow(input: {
  tenantId: string
  organizationId: string
  quoteId: string
  channel?: 'public_link' | 'portal'
  customerUserId?: string | null
  createdSecondsAgo?: number
}): Promise<string> {
  const id = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into sales_quote_view_objections (id, tenant_id, organization_id, quote_id, channel, customer_user_id, created_at)
       values ($1, $2, $3, $4, $5, $6, now() - make_interval(secs => $7))`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.quoteId,
        input.channel ?? 'public_link',
        input.customerUserId ?? null,
        input.createdSecondsAgo ?? 0,
      ],
    )
  })
  return id
}

export async function existingVisitIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>('select id from sales_quote_views where id = any($1::uuid[])', [ids])
    return result.rows.map((row) => row.id)
  })
}

export async function existingObjectionIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from sales_quote_view_objections where id = any($1::uuid[])',
      [ids],
    )
    return result.rows.map((row) => row.id)
  })
}

/** Removes every visit and objection that belongs to the given quote/order ids (test cleanup). */
export async function deleteQuoteViewData(documentIds: Array<string | null>): Promise<void> {
  const ids = documentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from sales_quote_views where quote_id = any($1::uuid[]) or order_id = any($1::uuid[])', [ids])
    await client.query('delete from sales_quote_view_objections where quote_id = any($1::uuid[])', [ids])
  })
}

export async function deleteVisitRowsByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from sales_quote_views where id = any($1::uuid[])', [ids])
    await client.query('delete from sales_quote_view_objections where id = any($1::uuid[])', [ids])
  })
}

export async function waitForVisitCount(documentId: string, count: number, timeout = 20_000): Promise<VisitRow[]> {
  await expect
    .poll(async () => (await readVisitRows(documentId)).length, {
      timeout,
      message: `quote ${documentId} should have ${count} recorded visit(s)`,
    })
    .toBe(count)
  return readVisitRows(documentId)
}

export async function createVisitorRequest(
  browser?: Browser,
  extraHTTPHeaders: Record<string, string> = {},
): Promise<APIRequestContext> {
  return createHumanLikeRequestContext(browser, extraHTTPHeaders)
}

export async function createRequestWithUserAgent(userAgent: string): Promise<APIRequestContext> {
  return playwrightRequest.newContext({ baseURL: appOrigin(), userAgent })
}

export async function startVisit(
  visitor: APIRequestContext,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<APIResponse> {
  return visitor.post(QUOTE_VIEWS_PATH, { data: body, headers })
}

export async function startVisitOk(
  visitor: APIRequestContext,
  publicToken: string,
  counters: VisitCounters = { activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0 },
  extra: Record<string, unknown> = {},
): Promise<StartedVisit> {
  const response = await startVisit(visitor, { token: publicToken, ...counters, ...extra })
  const text = await response.text()
  expect(response.status(), `start should record the visit (201): ${text.slice(0, 300)}`).toBe(201)
  const body = JSON.parse(text) as StartedVisit
  expectId(body.viewId, 'start response should contain viewId')
  expect(typeof body.secret, 'start response should contain the secret').toBe('string')
  return body
}

export async function pulseVisit(
  visitor: APIRequestContext,
  viewId: string,
  body: Record<string, unknown>,
): Promise<APIResponse> {
  return visitor.post(`${QUOTE_VIEWS_PATH}/${encodeURIComponent(viewId)}/pulse`, { data: body })
}

export async function pulseAccepted(
  visitor: APIRequestContext,
  visit: StartedVisit,
  counters: VisitCounters & { printed?: true },
): Promise<boolean> {
  const response = await pulseVisit(visitor, visit.viewId, { secret: visit.secret, ...counters })
  expect(response.status(), 'pulse should answer 200').toBe(200)
  const body = await readBody<{ accepted?: boolean }>(response)
  expect(typeof body.accepted, 'pulse should answer { accepted: boolean }').toBe('boolean')
  return body.accepted === true
}

export async function discardVisit(visitor: APIRequestContext, viewId: string, secret: string): Promise<APIResponse> {
  return visitor.post(`${QUOTE_VIEWS_PATH}/${encodeURIComponent(viewId)}/discard`, { data: { secret } })
}

export async function objectToQuote(
  visitor: APIRequestContext,
  publicToken: string,
  headers: Record<string, string> = {},
): Promise<APIResponse> {
  return visitor.post(QUOTE_VIEW_OBJECTIONS_PATH, { data: { token: publicToken }, headers })
}

export async function getPublicQuote(
  visitor: APIRequestContext,
  publicToken: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: PublicQuoteBody }> {
  const response = await visitor.get(`/api/sales/quotes/public/${encodeURIComponent(publicToken)}`, { headers })
  return { status: response.status(), body: await readBody<PublicQuoteBody>(response) }
}

export async function getViewTracking(visitor: APIRequestContext, publicToken: string): Promise<ViewTrackingBlock> {
  const { status, body } = await getPublicQuote(visitor, publicToken)
  expect(status, 'GET /api/sales/quotes/public/[token] should return 200').toBe(200)
  expect(body.viewTracking, 'public quote should carry viewTracking').toBeTruthy()
  return body.viewTracking as ViewTrackingBlock
}

export function documentViewsQuery(kind: 'quote' | 'order', documentId: string, extra = ''): string {
  return `${QUOTE_VIEWS_PATH}?documentKind=${kind}&documentId=${encodeURIComponent(documentId)}${extra}`
}

export async function listQuoteViews(
  request: APIRequestContext,
  token: string,
  kind: 'quote' | 'order',
  documentId: string,
  cookie?: string,
): Promise<APIResponse> {
  return scopedApiRequest(request, 'GET', documentViewsQuery(kind, documentId), { token, cookie })
}

export async function listQuoteViewsOk(
  request: APIRequestContext,
  token: string,
  kind: 'quote' | 'order',
  documentId: string,
  cookie?: string,
): Promise<QuoteViewsList> {
  const response = await listQuoteViews(request, token, kind, documentId, cookie)
  const text = await response.text()
  expect(response.status(), `GET ${QUOTE_VIEWS_PATH} should return 200: ${text.slice(0, 300)}`).toBe(200)
  return JSON.parse(text) as QuoteViewsList
}

export async function eraseQuoteViews(
  request: APIRequestContext,
  token: string,
  kind: 'quote' | 'order',
  documentId: string,
  cookie?: string,
): Promise<APIResponse> {
  return scopedApiRequest(request, 'DELETE', documentViewsQuery(kind, documentId), { token, cookie })
}

export async function allowRecordingAgain(
  request: APIRequestContext,
  token: string,
  quoteId: string,
  cookie?: string,
): Promise<APIResponse> {
  return scopedApiRequest(
    request,
    'DELETE',
    `${QUOTE_VIEW_OBJECTIONS_PATH}?documentKind=quote&documentId=${encodeURIComponent(quoteId)}`,
    { token, cookie },
  )
}

export type StaffUserFixture = { userId: string; token: string; email: string }

/**
 * Creates a staff user whose effective features and organization visibility come from a
 * per-user ACL (written before the first login, so no cached ACL exists yet).
 */
export async function createStaffUserWithFeatures(
  request: APIRequestContext,
  adminToken: string,
  input: { tenantId: string; organizationId: string; features: string[]; organizations?: string[] | null },
): Promise<StaffUserFixture> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  const email = `qa-qv-staff-${suffix}@test.local`
  const password = `Aa1!${suffix}`
  const userId = await createUserFixture(request, adminToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [],
  })
  await setUserAclInDb({
    userId,
    tenantId: input.tenantId,
    features: input.features,
    organizations: input.organizations === undefined ? [input.organizationId] : input.organizations,
  })
  const token = await getAuthToken(request, email, password)
  return { userId, token, email }
}

export async function deleteStaffUser(
  request: APIRequestContext,
  adminToken: string | null,
  user: StaffUserFixture | null,
): Promise<void> {
  if (!user) return
  await deleteUserAclInDb(user.userId).catch(() => undefined)
  await deleteUserIfExists(request, adminToken, user.userId)
}

export async function createOrganizationInTenant(
  request: APIRequestContext,
  superadminToken: string,
  tenantId: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/organizations', {
    token: superadminToken,
    data: { tenantId, name },
  })
  expect(response.status(), 'organization fixture should be created').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'organization create response should contain an id')
}

export async function deleteOrganizationQuietly(
  request: APIRequestContext,
  superadminToken: string | null,
  organizationId: string | null,
): Promise<void> {
  if (!superadminToken || !organizationId) return
  await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${encodeURIComponent(organizationId)}`, {
    token: superadminToken,
  }).catch(() => undefined)
}

export type TrackingCall = { method: string; path: string; status: number; body: unknown; at: number }

/**
 * Records every response of the tracking routes (`/api/sales/quote-views/**`) seen by the page,
 * with its parsed JSON body, in arrival order.
 */
export function recordTrackingCalls(page: Page): TrackingCall[] {
  const calls: TrackingCall[] = []
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (!url.pathname.startsWith(QUOTE_VIEWS_PATH)) return
    const at = Date.now()
    let body: unknown = null
    try {
      const text = await response.text()
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    calls.push({ method: response.request().method(), path: url.pathname, status: response.status(), body, at })
  })
  return calls
}

export function isStartCall(call: TrackingCall): boolean {
  return call.method === 'POST' && call.path === QUOTE_VIEWS_PATH
}

export function isPulseCall(call: TrackingCall): boolean {
  return call.method === 'POST' && call.path.endsWith('/pulse')
}

export function isRejectedPulse(call: TrackingCall): boolean {
  if (!isPulseCall(call)) return false
  const body = call.body as { accepted?: unknown } | null
  return body?.accepted === false
}

/** Generates activity signals (pointer moves and a small scroll) for the tracker's active time. */
export async function simulateReading(page: Page, seconds: number): Promise<void> {
  for (let elapsed = 0; elapsed < seconds; elapsed += 1) {
    await page.mouse.move(100 + (elapsed % 5) * 20, 200 + (elapsed % 3) * 15)
    await page.mouse.wheel(0, elapsed % 2 === 0 ? 40 : -20)
    await page.waitForTimeout(1_000)
  }
}

export async function setLastActiveSecondsAgo(viewId: string, seconds: number): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'update sales_quote_views set last_active_at = now() - make_interval(secs => $2) where id = $1',
      [viewId, seconds],
    )
  })
}
