import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse, type BrowserContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  appOrigin,
  deleteOrderQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  readBody,
  type StartedVisit,
  type ViewTrackingBlock,
  type VisitCounters,
  withQuoteCustomerSettings,
  type QuoteCustomerSettings,
  type QuoteCustomerSettingsPatch,
} from './quoteViews'

/**
 * Shared fixtures for the portal quote specs (TC-SALES-QV-010 … 015b, PR 2).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Phase 3, Phase 4)
 */

export const PORTAL_QUOTES_PATH = '/api/sales/portal/quotes'
export const PORTAL_QUOTES_VIEW = 'portal.quotes.view'
export const PORTAL_QUOTES_ACCEPT = 'portal.quotes.accept'
export const PORTAL_QUOTES_FULL_ACCESS = [PORTAL_QUOTES_VIEW, PORTAL_QUOTES_ACCEPT]
export const PORTAL_ENABLED_TOGGLE = 'portal_enabled'

/** English strings of the portal quote pages and the quote email (sales/i18n/en.json). */
export const PORTAL_QUOTE_UI = {
  navLabel: 'Quotes',
  listTitle: 'Quotes',
  backToList: 'Back to quotes',
  acceptButton: 'Accept quote',
  cancelButton: 'Cancel',
  acceptDialogTitle: (quoteNumber: string) => `Accept quote ${quoteNumber}?`,
  acceptedMessage: (orderNumber: string) => `Quote accepted. Your order number is ${orderNumber}.`,
  acceptedSelector: '[data-portal-quote-accepted]',
  loginEmailSelector: '#login-email',
  loginPasswordSelector: '#login-password',
  loginSubmit: 'Sign In',
  portalViewerChannel: 'Customer portal',
  sentFlash: 'Quote sent.',
  sentViaPortalFlash: 'Quote sent via the customer portal.',
  emailPortalCta: 'Open in customer portal',
  emailSignInHint: (email: string) => `Sign in as ${email} to view and accept this quote.`,
} as const

export const PUBLIC_QUOTE_LINK_PATTERN = /\/quote\//

export type PortalActor = CustomerUserFixture & {
  personEntityId: string | null
  session: PortalSession
}

export type PortalQuoteListItem = {
  id: string
  quoteNumber: string
  status: string | null
  sentAt: string | null
  validUntil: string | null
  grandTotalGrossAmount: string
  currencyCode: string
  isExpired: boolean
}

export type PortalQuoteList = { items: PortalQuoteListItem[]; total: number; page: number; pageSize: number }

export type PortalQuoteDetail = {
  id?: string
  canAccept?: boolean
  isExpired?: boolean
  quote?: { quoteNumber?: string | null; validUntil?: string | null }
  viewTracking?: ViewTrackingBlock
  error?: string
}

export type PortalAcceptResponse = { orderId?: string; orderNumber?: string; error?: string }

export type SendQuoteResponse = { ok?: boolean; linkTarget?: 'portal' | 'public'; error?: string; quoteSent?: boolean }

/** Ids created by a spec, removed by {@link cleanupPortalFixtures} in `finally`. */
export type PortalFixtureRegistry = {
  roleIds: string[]
  userIds: string[]
  companyIds: string[]
  personIds: string[]
  quoteIds: string[]
  orderIds: string[]
}

export function createPortalFixtureRegistry(): PortalFixtureRegistry {
  return { roleIds: [], userIds: [], companyIds: [], personIds: [], quoteIds: [], orderIds: [] }
}

export async function cleanupPortalFixtures(
  request: APIRequestContext,
  adminToken: string | null,
  registry: PortalFixtureRegistry,
): Promise<void> {
  await deleteQuoteViewData([...registry.quoteIds, ...registry.orderIds]).catch(() => undefined)
  for (const orderId of registry.orderIds) await deleteOrderQuietly(request, adminToken, orderId)
  for (const quoteId of registry.quoteIds) await deleteQuoteQuietly(request, adminToken, quoteId)
  for (const userId of registry.userIds) await deleteCustomerUserFixture(request, adminToken, userId)
  for (const roleId of registry.roleIds) await deleteCustomerRoleFixture(request, adminToken, roleId)
  for (const personId of registry.personIds) {
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId).catch(() => undefined)
  }
  for (const companyId of registry.companyIds) {
    await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId).catch(() => undefined)
  }
}

function suffix(): string {
  return randomUUID().replace(/-/g, '').slice(0, 10)
}

export async function createPortalRole(
  request: APIRequestContext,
  adminToken: string,
  registry: PortalFixtureRegistry,
  features: string[],
): Promise<string> {
  const role = await createCustomerRoleFixture(request, adminToken, { features })
  registry.roleIds.push(role.id)
  return role.id
}

export async function createCompany(
  request: APIRequestContext,
  adminToken: string,
  registry: PortalFixtureRegistry,
  label: string,
): Promise<string> {
  const companyId = await createCompanyFixture(request, adminToken, `QA QV Portal ${label} ${suffix()}`)
  registry.companyIds.push(companyId)
  return companyId
}

/** A CRM person without an e-mail, so the CRM auto-link subscribers never touch portal users. */
export async function createPerson(
  request: APIRequestContext,
  adminToken: string,
  registry: PortalFixtureRegistry,
  input: { label: string; companyEntityId?: string },
): Promise<string> {
  const stamp = suffix()
  const personId = await createPersonFixture(request, adminToken, {
    firstName: 'QA',
    lastName: `${input.label} ${stamp}`,
    displayName: `QA ${input.label} ${stamp}`,
    ...(input.companyEntityId ? { companyEntityId: input.companyEntityId } : {}),
  })
  registry.personIds.push(personId)
  return personId
}

export async function linkPortalUserToPerson(
  request: APIRequestContext,
  adminToken: string,
  userId: string,
  personEntityId: string,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${userId}`, {
    token: adminToken,
    data: { personEntityId },
  })
  expect(response.status(), `linking the portal user to the person should return 200: ${await response.text()}`).toBe(200)
}

/**
 * Creates a portal user with the given role, company and person links, then signs in.
 * Links are written before the login, so the session carries them from the start.
 */
export async function createPortalActor(
  request: APIRequestContext,
  adminToken: string,
  registry: PortalFixtureRegistry,
  input: {
    tenantId: string
    roleId: string
    customerEntityId?: string | null
    personEntityId?: string | null
    label?: string
  },
): Promise<PortalActor> {
  const user = await createCustomerUserFixture(request, adminToken, {
    roleIds: [input.roleId],
    customerEntityId: input.customerEntityId ?? null,
    displayName: `QA QV ${input.label ?? 'Portal'} ${suffix()}`,
  })
  registry.userIds.push(user.id)
  if (input.personEntityId) await linkPortalUserToPerson(request, adminToken, user.id, input.personEntityId)
  const session = await portalLogin(request, { email: user.email, password: user.password, tenantId: input.tenantId })
  return { ...user, personEntityId: input.personEntityId ?? null, session }
}

export function portalHeaders(session: PortalSession | null, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: session ? session.cookieHeader : '', ...extra }
}

export function portalQuotePath(quoteId: string, action?: 'accept' | 'views' | 'objections'): string {
  const base = `${PORTAL_QUOTES_PATH}/${encodeURIComponent(quoteId)}`
  return action ? `${base}/${action}` : base
}

export async function listPortalQuotes(
  request: APIRequestContext,
  session: PortalSession | null,
): Promise<{ status: number; body: PortalQuoteList }> {
  const response = await request.get(`${PORTAL_QUOTES_PATH}?page=1&pageSize=50`, { headers: portalHeaders(session) })
  return { status: response.status(), body: await readBody<PortalQuoteList>(response) }
}

export async function listPortalQuoteIds(request: APIRequestContext, session: PortalSession): Promise<string[]> {
  const { status, body } = await listPortalQuotes(request, session)
  expect(status, `GET ${PORTAL_QUOTES_PATH} should return 200`).toBe(200)
  return (body.items ?? []).map((item) => item.id)
}

export async function getPortalQuote(
  request: APIRequestContext,
  session: PortalSession | null,
  quoteId: string,
): Promise<{ status: number; body: PortalQuoteDetail }> {
  const response = await request.get(portalQuotePath(quoteId), { headers: portalHeaders(session) })
  return { status: response.status(), body: await readBody<PortalQuoteDetail>(response) }
}

export async function acceptPortalQuote(
  request: APIRequestContext,
  session: PortalSession | null,
  quoteId: string,
): Promise<{ status: number; body: PortalAcceptResponse }> {
  const response = await request.post(portalQuotePath(quoteId, 'accept'), {
    headers: portalHeaders(session, { 'Content-Type': 'application/json' }),
    data: {},
  })
  return { status: response.status(), body: await readBody<PortalAcceptResponse>(response) }
}

export async function startPortalVisit(
  visitor: APIRequestContext,
  session: PortalSession | null,
  quoteId: string,
  counters: VisitCounters = { activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0 },
): Promise<APIResponse> {
  return visitor.post(portalQuotePath(quoteId, 'views'), {
    headers: portalHeaders(session, { 'Content-Type': 'application/json' }),
    data: counters,
  })
}

export async function startPortalVisitOk(
  visitor: APIRequestContext,
  session: PortalSession,
  quoteId: string,
  counters?: VisitCounters,
): Promise<StartedVisit> {
  const response = await startPortalVisit(visitor, session, quoteId, counters)
  const text = await response.text()
  expect(response.status(), `portal start should record the visit (201): ${text.slice(0, 300)}`).toBe(201)
  return JSON.parse(text) as StartedVisit
}

export async function objectToPortalQuote(
  visitor: APIRequestContext,
  session: PortalSession | null,
  quoteId: string,
): Promise<APIResponse> {
  return visitor.post(portalQuotePath(quoteId, 'objections'), {
    headers: portalHeaders(session, { 'Content-Type': 'application/json' }),
    data: {},
  })
}

export async function readPersonProfileId(personEntityId: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>('select id from customer_people where entity_id = $1', [personEntityId])
    expect(result.rows, 'the person fixture has a profile row').toHaveLength(1)
    return result.rows[0].id
  })
}

/** `customerContactId` holds a person profile id; the backoffice form has no picker for it. */
export async function setQuoteContact(quoteId: string, contactProfileId: string): Promise<void> {
  await withClient(async (client) => {
    const result = await client.query('update sales_quotes set customer_contact_id = $2 where id = $1', [quoteId, contactProfileId])
    expect(result.rowCount, 'the quote fixture receives the contact').toBe(1)
  })
}

/** Sets the quote's "Send to" address (`metadata.customerEmail`, #8459). Editing reverts a sent quote to draft. */
export async function setQuoteRecipientEmail(
  request: APIRequestContext,
  token: string,
  quoteId: string,
  email: string,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/sales/quotes', {
    token,
    data: { id: quoteId, metadata: { customerEmail: email } },
  })
  expect(response.status(), `setting the quote recipient should return 200: ${await response.text()}`).toBe(200)
}

export async function sendQuote(
  request: APIRequestContext,
  token: string,
  quoteId: string,
  cc: string[] = [],
): Promise<{ status: number; body: SendQuoteResponse }> {
  const response = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
    token,
    data: { quoteId, validForDays: 14, ...(cc.length ? { cc } : {}) },
  })
  return { status: response.status(), body: await readBody<SendQuoteResponse>(response) }
}

export async function sendQuoteLinkTarget(
  request: APIRequestContext,
  token: string,
  quoteId: string,
  cc: string[] = [],
): Promise<'portal' | 'public' | undefined> {
  const { status, body } = await sendQuote(request, token, quoteId, cc)
  expect(status, `POST /api/sales/quotes/send should return 200: ${JSON.stringify(body)}`).toBe(200)
  expect(body.ok).toBe(true)
  return body.linkTarget
}

export async function resolveOrganizationSlug(
  request: APIRequestContext,
  adminToken: string,
  tenantId: string,
  organizationId: string,
): Promise<string> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
    { token: adminToken },
  )
  expect(response.ok(), 'organization lookup should succeed').toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(response)
  const slug = body?.items?.[0]?.slug ?? null
  expect(slug, 'the organization has a portal slug').toBeTruthy()
  return slug as string
}

export function portalQuotePagePath(orgSlug: string, quoteId: string): string {
  return `/${orgSlug}/portal/quotes/${quoteId}`
}

export async function withPortalLinks<T>(
  request: APIRequestContext,
  token: string,
  patch: QuoteCustomerSettingsPatch,
  run: (settings: QuoteCustomerSettings) => Promise<T>,
): Promise<T> {
  return withQuoteCustomerSettings(request, token, { portalLinksEnabled: true, ...patch }, run)
}

async function resolveToggleId(request: APIRequestContext, token: string, identifier: string): Promise<string> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/feature_toggles/global?page=1&pageSize=100&identifier=${encodeURIComponent(identifier)}`,
    { token },
  )
  expect(response.status(), 'feature toggle lookup should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; identifier?: string }> }>(response)
  const toggle = (body?.items ?? []).find((item) => item.identifier === identifier)
  expect(toggle?.id, `the ${identifier} toggle exists`).toBeTruthy()
  return toggle!.id as string
}

async function putToggleOverride(
  request: APIRequestContext,
  token: string,
  data: { toggleId: string; isOverride: boolean; overrideValue?: boolean },
): Promise<APIResponse> {
  return apiRequest(request, 'PUT', '/api/feature_toggles/overrides', { token, data })
}

async function readToggleOverride(
  request: APIRequestContext,
  token: string,
  toggleId: string,
): Promise<{ isOverride: false } | { isOverride: true; overrideValue: boolean }> {
  const response = await apiRequest(request, 'GET', `/api/feature_toggles/global/${encodeURIComponent(toggleId)}/override`, { token })
  expect(response.status(), 'reading the current toggle override should return 200').toBe(200)
  const body = await readJsonSafe<{ id?: string; value?: unknown }>(response)
  if (!body?.id) return { isOverride: false }
  return { isOverride: true, overrideValue: body.value === true }
}

/** Overrides `portal_enabled` for the admin's tenant while `run` executes, then restores the previous override state. */
export async function withPortalEnabledOverride<T>(
  request: APIRequestContext,
  adminToken: string,
  value: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const toggleId = await resolveToggleId(request, adminToken, PORTAL_ENABLED_TOGGLE)
  const previous = await readToggleOverride(request, adminToken, toggleId)
  const set = await putToggleOverride(request, adminToken, { toggleId, isOverride: true, overrideValue: value })
  expect(set.status(), 'setting the portal_enabled override should return 200').toBe(200)
  try {
    return await run()
  } finally {
    await putToggleOverride(request, adminToken, { toggleId, ...previous }).catch(() => undefined)
  }
}

/** Replays the portal cookies into a browser context (the login route sets them `Secure`). */
export async function addPortalSessionCookies(context: BrowserContext, session: PortalSession): Promise<void> {
  const url = appOrigin()
  await context.addCookies([
    { name: 'customer_auth_token', value: session.authToken, url, sameSite: 'Lax' },
    { name: 'customer_session_token', value: session.sessionToken, url, sameSite: 'Lax' },
  ])
}

export async function readStoredViewerLabel(viewId: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ viewer_label: string | null }>('select viewer_label from sales_quote_views where id = $1', [viewId])
    return result.rows[0]?.viewer_label ?? null
  })
}

export type PortalVisitRow = {
  id: string
  channel: string
  customer_user_id: string | null
  viewer_person_entity_id: string | null
}

export async function readPortalVisitRow(viewId: string): Promise<PortalVisitRow | null> {
  return withClient(async (client) => {
    const result = await client.query<PortalVisitRow>(
      'select id, channel, customer_user_id, viewer_person_entity_id from sales_quote_views where id = $1',
      [viewId],
    )
    return result.rows[0] ?? null
  })
}

export type ConvertActionLog =
  | { state: 'missing' }
  | { state: 'encrypted'; actorUserId: string | null }
  | { state: 'readable'; actorUserId: string | null; acceptance: Record<string, unknown> | null }

function readAcceptance(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const envelope = payload as Record<string, unknown>
  const direct = envelope.acceptance
  if (direct && typeof direct === 'object') return direct as Record<string, unknown>
  const value = envelope.value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const nested = (value as Record<string, unknown>).acceptance
    if (nested && typeof nested === 'object') return nested as Record<string, unknown>
  }
  return null
}

/**
 * Reads the action log the quote conversion wrote for the order. `command_payload` is in the
 * audit encryption map, so with tenant encryption on the stored value is ciphertext and only
 * the row itself can be checked from the database.
 */
export async function readConvertActionLog(orderId: string): Promise<ConvertActionLog> {
  const row = await withClient(async (client) => {
    const result = await client.query<{ command_payload: unknown; actor_user_id: string | null }>(
      `select command_payload, actor_user_id
         from action_logs
        where resource_kind = 'sales.order' and resource_id = $1
        order by created_at desc
        limit 1`,
      [orderId],
    )
    return result.rows[0] ?? null
  })
  if (!row) return { state: 'missing' }
  let payload = row.command_payload
  if (typeof payload === 'string') {
    if (isEncryptedPayloadShape(payload)) return { state: 'encrypted', actorUserId: row.actor_user_id }
    try {
      payload = JSON.parse(payload)
    } catch {
      return { state: 'encrypted', actorUserId: row.actor_user_id }
    }
  }
  return { state: 'readable', actorUserId: row.actor_user_id, acceptance: readAcceptance(payload) }
}

export type CustomerUserSignInState = {
  password_hash: string | null
  email_verified_at: Date | null
  locked_until: Date | null
}

export async function readCustomerUserSignInState(userId: string): Promise<CustomerUserSignInState> {
  return withClient(async (client) => {
    const result = await client.query<CustomerUserSignInState>(
      'select password_hash, email_verified_at, locked_until from customer_users where id = $1',
      [userId],
    )
    expect(result.rows, 'the portal user exists').toHaveLength(1)
    return result.rows[0]
  })
}

export async function writeCustomerUserSignInState(userId: string, state: CustomerUserSignInState): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'update customer_users set password_hash = $2, email_verified_at = $3, locked_until = $4 where id = $1',
      [userId, state.password_hash, state.email_verified_at, state.locked_until],
    )
  })
}

/** Runs `run` with the portal user's sign-in columns changed, then restores them. */
export async function withCustomerUserSignInState<T>(
  userId: string,
  change: Partial<CustomerUserSignInState>,
  run: () => Promise<T>,
): Promise<T> {
  const original = await readCustomerUserSignInState(userId)
  await writeCustomerUserSignInState(userId, { ...original, ...change })
  try {
    return await run()
  } finally {
    await writeCustomerUserSignInState(userId, original)
  }
}
