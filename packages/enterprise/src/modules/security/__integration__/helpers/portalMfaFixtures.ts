import { expect, type APIRequestContext, type APIResponse, type BrowserContext } from '@playwright/test'
import { apiRequest, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateTotpCode } from './securityFixtures'

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const TOTP_PERIOD_MS = 30_000
const DEFAULT_RECOVERY_CODE_COUNT = 10
const DEFAULT_MFA_MAX_ATTEMPTS = 5
const DEFAULT_PORTAL_MFA_FAILURE_LIMIT = 10

export const PORTAL_MFA_MANAGE_FEATURE = 'portal.security.mfa.manage'
export const PORTAL_PROFILE_PATH = '/api/customer_accounts/portal/profile'
export const PORTAL_LOGIN_PATH = '/api/customer_accounts/login'
export const PORTAL_MFA_BASE_PATH = '/api/security/portal/mfa'
export const PORTAL_MFA_PENDING_COOKIE = 'customer_mfa_pending'
export const CUSTOMER_AUTH_COOKIE = 'customer_auth_token'
export const CUSTOMER_SESSION_COOKIE = 'customer_session_token'

export type PortalMfaUserFixture = {
  user: CustomerUserFixture
  roleId: string
  tenantId: string
  organizationId: string
}

export type PortalTotpEnrollment = {
  secret: string
  recoveryCodes: string[]
  session: PortalSession
}

export type PortalMfaRequiredBody = {
  ok?: boolean
  mfa_required?: boolean
  mfa_step?: string
  challenge_id?: string
  available_methods?: Array<{ type?: string }>
  redirect?: string
}

export type PortalMfaPendingSignIn = {
  response: APIResponse
  body: PortalMfaRequiredBody
  challengeId: string
  pendingToken: string
  pendingCookieHeader: string
}

export type PortalMethodsResponse = {
  methods?: Array<{ id?: string; type?: string }>
  recoveryCodesRemaining?: number
}

type SetupResponse = {
  setupId?: string
  clientData?: { secret?: unknown }
}

type ConfirmResponse = {
  ok?: boolean
  recoveryCodes?: unknown
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const configured = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isInteger(configured) && configured > 0 ? configured : fallback
}

export function expectedRecoveryCodeCount(): number {
  return readPositiveIntegerEnv('OM_SECURITY_RECOVERY_CODE_COUNT', DEFAULT_RECOVERY_CODE_COUNT)
}

export function expectedMfaMaxAttempts(): number {
  return readPositiveIntegerEnv('OM_SECURITY_OTP_MAX_ATTEMPTS', DEFAULT_MFA_MAX_ATTEMPTS)
}

export function expectedPortalMfaFailureLimit(): number {
  return readPositiveIntegerEnv('OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT', DEFAULT_PORTAL_MFA_FAILURE_LIMIT)
}

export function isPortalMfaFailureLimiterActive(): boolean {
  return process.env.OM_TEST_MODE === '1' && process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
}

export function invalidTotpCode(secret: string): string {
  const now = Date.now()
  const acceptedCodes = new Set(
    [-2, -1, 0, 1, 2].map((offset) => generateTotpCode(secret, now + offset * TOTP_PERIOD_MS)),
  )
  let candidate = (Number(generateTotpCode(secret, now)) + 500_000) % 1_000_000
  while (acceptedCodes.has(String(candidate).padStart(6, '0'))) {
    candidate = (candidate + 1) % 1_000_000
  }
  return String(candidate).padStart(6, '0')
}

export function readSetCookieValue(response: APIResponse, name: string): string | null {
  const prefix = `${name}=`
  for (const header of response.headersArray()) {
    if (header.name.toLowerCase() !== 'set-cookie') continue
    for (const line of header.value.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith(prefix)) continue
      return trimmed.slice(prefix.length).split(';')[0] ?? ''
    }
  }
  return null
}

export function readSetCookieAttributes(response: APIResponse, name: string): string | null {
  const prefix = `${name}=`
  for (const header of response.headersArray()) {
    if (header.name.toLowerCase() !== 'set-cookie') continue
    for (const line of header.value.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith(prefix)) return trimmed
    }
  }
  return null
}

export function pendingCookieHeader(pendingToken: string): string {
  return `${PORTAL_MFA_PENDING_COOKIE}=${pendingToken}`
}

export function expectNoSessionCookies(response: APIResponse, label: string): void {
  expect(readSetCookieValue(response, CUSTOMER_AUTH_COOKIE) ?? '', `${label}: no customer_auth_token issued`).toBe('')
  expect(readSetCookieValue(response, CUSTOMER_SESSION_COOKIE) ?? '', `${label}: no customer_session_token issued`).toBe('')
}

export function readSessionFromResponse(response: APIResponse, label: string): PortalSession {
  const authToken = readSetCookieValue(response, CUSTOMER_AUTH_COOKIE)
  const sessionToken = readSetCookieValue(response, CUSTOMER_SESSION_COOKIE)
  expect(authToken, `${label}: customer_auth_token issued`).toBeTruthy()
  expect(sessionToken, `${label}: customer_session_token issued`).toBeTruthy()
  return {
    authToken: authToken as string,
    sessionToken: sessionToken as string,
    cookieHeader: `${CUSTOMER_AUTH_COOKIE}=${authToken}; ${CUSTOMER_SESSION_COOKIE}=${sessionToken}`,
  }
}

export async function portalCookieFetch(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  cookieHeader: string,
  data?: Record<string, unknown>,
): Promise<APIResponse> {
  return request.fetch(path, {
    method,
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    ...(data ? { data } : {}),
  })
}

export async function portalSessionFetch(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  session: PortalSession,
  data?: Record<string, unknown>,
): Promise<APIResponse> {
  return request.fetch(path, {
    method,
    headers: portalCookieHeaders(session, { 'Content-Type': 'application/json' }),
    ...(data ? { data } : {}),
  })
}

export async function createPortalMfaUserFixture(
  request: APIRequestContext,
  adminToken: string,
): Promise<PortalMfaUserFixture> {
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const role = await createCustomerRoleFixture(request, adminToken, { features: [PORTAL_MFA_MANAGE_FEATURE] })
  try {
    const user = await createCustomerUserFixture(request, adminToken, { roleIds: [role.id] })
    return { user, roleId: role.id, tenantId, organizationId }
  } catch (error) {
    await deleteCustomerRoleFixture(request, adminToken, role.id)
    throw error
  }
}

export async function deletePortalMfaRows(customerUserId: string | null): Promise<void> {
  if (!customerUserId) return
  await withClient(async (client) => {
    await client.query(
      "delete from mfa_recovery_codes where user_id = $1 and principal_type = 'customer_user'",
      [customerUserId],
    )
    await client.query(
      "delete from mfa_challenges where user_id = $1 and principal_type = 'customer_user'",
      [customerUserId],
    )
    await client.query(
      "delete from user_mfa_methods where user_id = $1 and principal_type = 'customer_user'",
      [customerUserId],
    )
  }).catch(() => undefined)
}

export async function deleteStaffMfaRows(userId: string | null): Promise<void> {
  if (!userId) return
  await withClient(async (client) => {
    await client.query("delete from mfa_recovery_codes where user_id = $1 and principal_type = 'user'", [userId])
    await client.query("delete from mfa_challenges where user_id = $1 and principal_type = 'user'", [userId])
    await client.query("delete from user_mfa_methods where user_id = $1 and principal_type = 'user'", [userId])
  }).catch(() => undefined)
}

export async function deleteCustomerTokenRows(customerUserId: string | null): Promise<void> {
  if (!customerUserId) return
  await withClient(async (client) => {
    await client.query('delete from customer_user_email_verifications where user_id = $1', [customerUserId])
    await client.query('delete from customer_user_password_resets where user_id = $1', [customerUserId])
  }).catch(() => undefined)
}

export async function deletePortalMfaUserFixture(
  request: APIRequestContext,
  adminToken: string | null,
  fixture: PortalMfaUserFixture | null,
): Promise<void> {
  if (!fixture) return
  await deletePortalMfaRows(fixture.user.id)
  await deleteCustomerTokenRows(fixture.user.id)
  await deleteCustomerUserFixture(request, adminToken, fixture.user.id)
  await deleteCustomerRoleFixture(request, adminToken, fixture.roleId)
}

export async function readCustomerFailedLoginAttempts(customerUserId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query(
      'select failed_login_attempts from customer_users where id = $1',
      [customerUserId],
    )
    const row = result.rows[0] as { failed_login_attempts?: unknown } | undefined
    return Number(row?.failed_login_attempts ?? 0)
  })
}

export async function fetchAdminOrganizationSlug(request: APIRequestContext, adminToken: string): Promise<string> {
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const response = await apiRequest(
    request,
    'GET',
    `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
    { token: adminToken },
  )
  expect(response.ok(), 'organization lookup should succeed').toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(response)
  const slug = body?.items?.[0]?.slug ?? null
  expect(slug, 'the organization should expose a portal slug').toBeTruthy()
  return slug as string
}

export async function enrollPortalTotp(fixture: PortalMfaUserFixture): Promise<PortalTotpEnrollment> {
  return withCredentialIsolatedRequest(async (portal) => {
    const session = await portalLogin(portal, {
      email: fixture.user.email,
      password: fixture.user.password,
      tenantId: fixture.tenantId,
    })
    const setupResponse = await portalSessionFetch(
      portal,
      'POST',
      `${PORTAL_MFA_BASE_PATH}/provider/totp`,
      session,
      { label: 'QA portal authenticator' },
    )
    expect(setupResponse.status(), 'portal TOTP setup').toBe(200)
    const setup = await readJsonSafe<SetupResponse>(setupResponse)
    const secret = setup?.clientData?.secret
    expect(typeof setup?.setupId, 'portal TOTP setup id').toBe('string')
    expect(typeof secret, 'portal TOTP setup exposes the secret').toBe('string')

    const confirmResponse = await portalSessionFetch(
      portal,
      'PUT',
      `${PORTAL_MFA_BASE_PATH}/provider/totp`,
      session,
      { setupId: setup?.setupId as string, payload: { code: generateTotpCode(secret as string) } },
    )
    expect(confirmResponse.status(), 'portal TOTP confirmation').toBe(200)
    const confirm = await readJsonSafe<ConfirmResponse>(confirmResponse)
    expect(Array.isArray(confirm?.recoveryCodes), 'first portal method returns recovery codes').toBe(true)
    const recoveryCodes = (confirm?.recoveryCodes as unknown[]).map((code) => String(code))
    return { secret: secret as string, recoveryCodes, session }
  })
}

export async function postPortalLogin(
  request: APIRequestContext,
  input: { email: string; password: string; tenantId: string },
): Promise<APIResponse> {
  return request.post(PORTAL_LOGIN_PATH, {
    data: { email: input.email, password: input.password, tenantId: input.tenantId },
    headers: { 'Content-Type': 'application/json' },
  })
}

export async function expectPortalMfaChallenge(response: APIResponse, label: string): Promise<PortalMfaPendingSignIn> {
  expect(response.status(), `${label}: status`).toBe(200)
  const body = (await readJsonSafe<PortalMfaRequiredBody>(response)) ?? {}
  expect(body.ok, `${label}: ok`).toBe(true)
  expect(body.mfa_required, `${label}: mfa_required`).toBe(true)
  expect(body.mfa_step, `${label}: mfa_step`).toBe('challenge')
  expect(typeof body.challenge_id, `${label}: challenge_id`).toBe('string')
  expect(body.redirect ?? '', `${label}: redirect to the challenge page`).toContain('/portal/mfa/challenge')
  expectNoSessionCookies(response, label)
  const pendingToken = readSetCookieValue(response, PORTAL_MFA_PENDING_COOKIE)
  expect(pendingToken, `${label}: customer_mfa_pending cookie issued`).toBeTruthy()
  return {
    response,
    body,
    challengeId: body.challenge_id as string,
    pendingToken: pendingToken as string,
    pendingCookieHeader: pendingCookieHeader(pendingToken as string),
  }
}

export async function startPortalMfaSignIn(
  request: APIRequestContext,
  fixture: PortalMfaUserFixture,
  password: string = fixture.user.password,
): Promise<PortalMfaPendingSignIn> {
  const response = await postPortalLogin(request, {
    email: fixture.user.email,
    password,
    tenantId: fixture.tenantId,
  })
  return expectPortalMfaChallenge(response, 'POST /login')
}

export async function verifyPortalChallenge(
  request: APIRequestContext,
  pending: PortalMfaPendingSignIn,
  code: string,
): Promise<APIResponse> {
  return portalCookieFetch(request, 'POST', `${PORTAL_MFA_BASE_PATH}/verify`, pending.pendingCookieHeader, {
    challengeId: pending.challengeId,
    methodType: 'totp',
    payload: { code },
  })
}

export async function submitPortalRecoveryCode(
  request: APIRequestContext,
  pending: PortalMfaPendingSignIn,
  code: string,
): Promise<APIResponse> {
  return portalCookieFetch(request, 'POST', `${PORTAL_MFA_BASE_PATH}/recovery`, pending.pendingCookieHeader, {
    challengeId: pending.challengeId,
    code,
  })
}

export async function completePortalTotpSignIn(
  request: APIRequestContext,
  fixture: PortalMfaUserFixture,
  secret: string,
): Promise<PortalSession> {
  const pending = await startPortalMfaSignIn(request, fixture)
  const verifyResponse = await verifyPortalChallenge(request, pending, generateTotpCode(secret))
  expect(verifyResponse.status(), 'portal TOTP verify').toBe(200)
  return readSessionFromResponse(verifyResponse, 'portal TOTP verify')
}

export async function readPortalMethods(
  request: APIRequestContext,
  session: PortalSession,
): Promise<PortalMethodsResponse> {
  const response = await portalSessionFetch(request, 'GET', `${PORTAL_MFA_BASE_PATH}/methods`, session)
  expect(response.status(), 'GET portal MFA methods').toBe(200)
  return (await readJsonSafe<PortalMethodsResponse>(response)) ?? {}
}

export async function setPortalSessionCookies(context: BrowserContext, session: PortalSession): Promise<void> {
  await context.addCookies([
    { name: CUSTOMER_AUTH_COOKIE, value: session.authToken, url: BASE_URL, sameSite: 'Lax' },
    { name: CUSTOMER_SESSION_COOKIE, value: session.sessionToken, url: BASE_URL, sameSite: 'Lax' },
  ])
}
