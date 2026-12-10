import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type APIRequestContext, type APIResponse, type BrowserContext, type Page } from '@playwright/test'
import { apiRequest, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  customerTestPassword,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  uniqueSuffix,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createSuperadminApiToken, fetchJson, generateNextTotpCode, generateTotpCode, loginViaApi } from './securityFixtures'
import { buildSudoScopeCookie, createPasswordSudoConfig, initiateSudoChallenge, verifySudoChallenge } from './sudoFixtures'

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
      "delete from mfa_verification_states where user_id = $1 and principal_type = 'customer_user'",
      [customerUserId],
    )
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
    await client.query("delete from mfa_verification_states where user_id = $1 and principal_type = 'user'", [userId])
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
  return fetchOrganizationSlug(request, adminToken, tenantId, organizationId)
}

export async function fetchOrganizationSlug(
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
      { label: 'QA portal authenticator', reauth: { currentPassword: fixture.user.password } },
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
  return expectPortalMfaPendingStep(response, label, 'challenge')
}

export async function expectPortalMfaEnrollment(response: APIResponse, label: string): Promise<PortalMfaPendingSignIn> {
  return expectPortalMfaPendingStep(response, label, 'enroll')
}

async function expectPortalMfaPendingStep(
  response: APIResponse,
  label: string,
  step: 'challenge' | 'enroll',
): Promise<PortalMfaPendingSignIn> {
  expect(response.status(), `${label}: status`).toBe(200)
  const body = (await readJsonSafe<PortalMfaRequiredBody>(response)) ?? {}
  expect(body.ok, `${label}: ok`).toBe(true)
  expect(body.mfa_required, `${label}: mfa_required`).toBe(true)
  expect(body.mfa_step, `${label}: mfa_step`).toBe(step)
  expect(typeof body.challenge_id, `${label}: challenge_id`).toBe('string')
  expect(body.redirect ?? '', `${label}: redirect to the ${step} page`).toContain(
    step === 'challenge' ? '/portal/mfa/challenge' : '/portal/mfa/setup',
  )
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

export async function waitForNextTotpWindow(): Promise<void> {
  const currentStep = Math.floor(Date.now() / TOTP_PERIOD_MS)
  while (Math.floor(Date.now() / TOTP_PERIOD_MS) === currentStep) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

export async function completePortalTotpSignIn(
  request: APIRequestContext,
  fixture: PortalMfaUserFixture,
  secret: string,
): Promise<PortalSession> {
  const pending = await startPortalMfaSignIn(request, fixture)
  const verifyResponse = await verifyPortalChallenge(request, pending, generateNextTotpCode(secret))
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

export const PORTAL_MFA_STATUS_PATH = `${PORTAL_MFA_BASE_PATH}/status`
export const PORTAL_INVITATION_ACCEPT_PATH = '/api/customer_accounts/invitations/accept'
export const ENFORCEMENT_POLICIES_PATH = '/api/security/enforcement'
export const PORTAL_MFA_RESET_SUDO_TARGET = 'security.admin.portal_mfa.reset'

const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim()
  || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

export type EnforcementAudienceValue = 'backoffice' | 'portal'

export type DedicatedPortalOrganization = {
  superadminToken: string
  tenantId: string
  organizationId: string
  orgSlug: string
  scopeCookie: string
}

export type DedicatedStaffUser = {
  id: string
  email: string
  password: string
  roleId: string
  token: string
}

export type EnforcementPolicyFixtureInput = {
  audience?: EnforcementAudienceValue
  scope?: 'organisation' | 'tenant'
  isEnforced?: boolean
  allowedMethods?: string[] | null
  enforcementDeadline?: Date | null
}

export type PortalMfaStatusBody = {
  enrolled?: boolean
  enforced?: boolean
  deadline?: string | null
  compliant?: boolean
  canManage?: boolean
}

export type PortalPendingProvidersBody = {
  providers?: Array<{ type?: string }>
  policy?: { enforced?: boolean; allowedMethods?: string[] | null; deadline?: string | null }
}

export type PortalForcedEnrollment = {
  secret: string
  recoveryCodes: string[]
  session: PortalSession
}

type CapturedEmail = { to?: string; links?: string[] }

/**
 * Creates a fresh organization in the superadmin's tenant. Every portal/backoffice enforcement policy a
 * spec needs is scoped to this organization so it never challenges or force-enrols the shared `admin`
 * user or the customer users of concurrently running specs (they live in the tenant's home organization).
 * `scopeCookie` pins the superadmin's request scope to the organization, so customer roles, users and
 * invitations created through {@link organizationRequest} land in it.
 */
export async function createDedicatedPortalOrganization(request: APIRequestContext): Promise<DedicatedPortalOrganization> {
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(superadminToken)
  expect(tenantId, 'the superadmin token should carry a tenant').toBeTruthy()
  const organizationId = await createOrganizationFixture(request, superadminToken, {
    name: `QA Portal MFA ${uniqueSuffix()}`,
    tenantId,
  })
  try {
    const orgSlug = await fetchOrganizationSlug(request, superadminToken, tenantId, organizationId)
    return {
      superadminToken,
      tenantId,
      organizationId,
      orgSlug,
      scopeCookie: buildSudoScopeCookie(tenantId, organizationId),
    }
  } catch (error) {
    await deleteOrganizationIfExists(request, superadminToken, organizationId)
    throw error
  }
}

export async function deleteDedicatedPortalOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization | null,
): Promise<void> {
  if (!organization) return
  await withClient(async (client) => {
    await client.query('delete from mfa_enforcement_policies where organization_id = $1', [organization.organizationId])
    await client.query('delete from sudo_challenge_configs where organization_id = $1', [organization.organizationId])
  }).catch(() => undefined)
  await deleteOrganizationIfExists(request, organization.superadminToken, organization.organizationId)
}

export async function organizationRequest(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: Record<string, unknown>,
): Promise<APIResponse> {
  return apiRequest(request, method, path, {
    token: organization.superadminToken,
    headers: { Cookie: organization.scopeCookie },
    ...(data ? { data } : {}),
  })
}

export async function createCustomerRoleInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  features: string[] = [PORTAL_MFA_MANAGE_FEATURE],
): Promise<string> {
  const suffix = uniqueSuffix()
  const created = await organizationRequest(request, organization, 'POST', '/api/customer_accounts/admin/roles', {
    name: `QA Portal MFA Role ${suffix}`,
    slug: `qa-portal-mfa-${suffix}`,
    description: 'Integration fixture role',
    customerAssignable: false,
  })
  expect(created.status(), 'POST /admin/roles in the dedicated organization').toBe(201)
  const roleId = expectId(
    (await readJsonSafe<{ role?: { id?: string } }>(created))?.role?.id,
    'Role creation response should include role.id',
  )
  try {
    const acl = await organizationRequest(request, organization, 'PUT', `/api/customer_accounts/admin/roles/${roleId}/acl`, {
      features,
    })
    expect(acl.status(), 'PUT /admin/roles/[id]/acl in the dedicated organization').toBe(200)
    return roleId
  } catch (error) {
    await deleteCustomerRoleInOrganization(request, organization, roleId)
    throw error
  }
}

export async function deleteCustomerRoleInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  roleId: string | null,
): Promise<void> {
  if (!roleId) return
  await organizationRequest(request, organization, 'DELETE', `/api/customer_accounts/admin/roles/${roleId}`)
    .catch(() => undefined)
}

export async function createPortalMfaUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  features: string[] = [PORTAL_MFA_MANAGE_FEATURE],
): Promise<PortalMfaUserFixture> {
  const roleId = await createCustomerRoleInOrganization(request, organization, features)
  try {
    const suffix = uniqueSuffix()
    const user: CustomerUserFixture = {
      id: '',
      email: `qa-portal-mfa-${suffix}@test.local`,
      password: customerTestPassword(),
      displayName: `QA Portal MFA ${suffix}`,
      customerEntityId: null,
    }
    const created = await organizationRequest(request, organization, 'POST', '/api/customer_accounts/admin/users', {
      email: user.email,
      password: user.password,
      displayName: user.displayName,
      roleIds: [roleId],
      organizationId: organization.organizationId,
    })
    expect(created.status(), 'POST /admin/users in the dedicated organization').toBe(201)
    user.id = expectId(
      (await readJsonSafe<{ user?: { id?: string } }>(created))?.user?.id,
      'User creation response should include user.id',
    )
    return { user, roleId, tenantId: organization.tenantId, organizationId: organization.organizationId }
  } catch (error) {
    await deleteCustomerRoleInOrganization(request, organization, roleId)
    throw error
  }
}

export async function deletePortalMfaUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization | null,
  fixture: PortalMfaUserFixture | null,
): Promise<void> {
  if (!organization || !fixture) return
  await deletePortalMfaRows(fixture.user.id)
  await deleteCustomerTokenRows(fixture.user.id)
  if (fixture.user.id) {
    await organizationRequest(request, organization, 'DELETE', `/api/customer_accounts/admin/users/${fixture.user.id}`)
      .catch(() => undefined)
  }
  await deleteCustomerRoleInOrganization(request, organization, fixture.roleId)
}

export async function deleteCustomerUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization | null,
  customerUserId: string | null,
): Promise<void> {
  if (!organization || !customerUserId) return
  await deletePortalMfaRows(customerUserId)
  await deleteCustomerTokenRows(customerUserId)
  await organizationRequest(request, organization, 'DELETE', `/api/customer_accounts/admin/users/${customerUserId}`)
    .catch(() => undefined)
}

export async function createEnforcementPolicyInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  input: EnforcementPolicyFixtureInput = {},
): Promise<string> {
  const scope = input.scope ?? 'organisation'
  const response = await fetchJson<{ id?: string; error?: string }>(request, 'POST', ENFORCEMENT_POLICIES_PATH, {
    token: organization.superadminToken,
    data: {
      audience: input.audience ?? 'portal',
      scope,
      tenantId: organization.tenantId,
      organizationId: scope === 'organisation' ? organization.organizationId : null,
      isEnforced: input.isEnforced ?? true,
      allowedMethods: input.allowedMethods ?? null,
      enforcementDeadline: input.enforcementDeadline ? input.enforcementDeadline.toISOString() : null,
    },
  })
  expect(response.status, `POST ${ENFORCEMENT_POLICIES_PATH} (${input.audience ?? 'portal'}, ${scope})`).toBe(201)
  return expectId(response.body.id, 'Enforcement policy creation response should include id')
}

export async function deleteEnforcementPolicy(
  request: APIRequestContext,
  token: string | null,
  policyId: string | null,
): Promise<void> {
  if (!policyId) return
  if (token) {
    await apiRequest(request, 'DELETE', `${ENFORCEMENT_POLICIES_PATH}/${policyId}`, { token }).catch(() => undefined)
  }
  await withClient(async (client) => {
    await client.query('delete from mfa_enforcement_policies where id = $1', [policyId])
  }).catch(() => undefined)
}

export async function createStaffUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  features: string[],
): Promise<DedicatedStaffUser> {
  const suffix = randomUUID()
  const roleId = await createRoleFixture(request, organization.superadminToken, {
    name: `qa-portal-mfa-staff-${suffix}`,
    tenantId: organization.tenantId,
  })
  let userId: string | null = null
  try {
    await setRoleAclFeatures(request, organization.superadminToken, {
      roleId,
      features,
      organizations: [organization.organizationId],
    })
    const email = `qa-portal-mfa-staff-${suffix}@acme.com`
    const password = `Staff1!${suffix}`
    userId = await createUserFixture(request, organization.superadminToken, {
      email,
      password,
      organizationId: organization.organizationId,
      roles: [roleId],
    })
    const login = await withCredentialIsolatedRequest((isolated) => loginViaApi(isolated, email, password))
    expect(login.mfa_required ?? false, 'the dedicated staff user signs in without a second factor').toBe(false)
    return { id: userId, email, password, roleId, token: login.token }
  } catch (error) {
    await deleteUserIfExists(request, organization.superadminToken, userId)
    await deleteRoleIfExists(request, organization.superadminToken, roleId)
    throw error
  }
}

export async function deleteStaffUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization | null,
  staff: DedicatedStaffUser | null,
): Promise<void> {
  if (!organization || !staff) return
  await withClient(async (client) => {
    await client.query('delete from sudo_sessions where user_id = $1', [staff.id])
  }).catch(() => undefined)
  await deleteStaffMfaRows(staff.id)
  await deleteUserIfExists(request, organization.superadminToken, staff.id)
  await deleteRoleIfExists(request, organization.superadminToken, staff.roleId)
}

/**
 * Pins the portal MFA reset sudo target to the password method for the dedicated organization, so the
 * step-up a staff fixture performs does not depend on the developer-default (`auto`) resolution.
 * Removed with the organization by {@link deleteDedicatedPortalOrganization}.
 */
export async function createPortalMfaResetSudoConfig(
  organization: DedicatedPortalOrganization,
  configuredBy: string,
): Promise<string> {
  return createPasswordSudoConfig({
    targetIdentifier: PORTAL_MFA_RESET_SUDO_TARGET,
    tenantId: organization.tenantId,
    organizationId: organization.organizationId,
    configuredBy,
  })
}

export async function obtainPortalMfaResetSudoToken(
  request: APIRequestContext,
  staff: DedicatedStaffUser,
): Promise<string> {
  const initiated = await initiateSudoChallenge(request, { token: staff.token, targetIdentifier: PORTAL_MFA_RESET_SUDO_TARGET })
  expect(initiated.status, 'sudo challenge initiated').toBe(200)
  expect(initiated.body.required, 'the reset target is sudo-protected').toBe(true)
  expect(initiated.body.method, 'the dedicated organization pins the password method').toBe('password')
  const verified = await verifySudoChallenge(request, {
    token: staff.token,
    sessionId: initiated.body.sessionId as string,
    targetIdentifier: PORTAL_MFA_RESET_SUDO_TARGET,
    password: staff.password,
  })
  expect(verified.status, 'sudo challenge verified').toBe(200)
  return expectId(verified.body.sudoToken, 'sudo verification should return a sudo token')
}

export async function waitForPortalInvitationToken(email: string): Promise<string> {
  const found: { token: string | null } = { token: null }
  await expect.poll(async () => {
    const raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8').catch(() => '')
    const tokens: string[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let entry: CapturedEmail
      try {
        entry = JSON.parse(line) as CapturedEmail
      } catch {
        continue
      }
      if (entry.to?.toLowerCase() !== email.toLowerCase()) continue
      for (const link of entry.links ?? []) {
        try {
          const url = new URL(link)
          const token = url.searchParams.get('token')
          if (url.pathname.endsWith('/invite') && token) tokens.push(token)
        } catch {
          continue
        }
      }
    }
    found.token = tokens.length > 0 ? tokens[tokens.length - 1] : null
    return found.token !== null
  }, { timeout: 15_000, message: `the invitation email to ${email} should be captured` }).toBe(true)
  return found.token as string
}

export async function invitePortalUserInOrganization(
  request: APIRequestContext,
  organization: DedicatedPortalOrganization,
  input: { email: string; roleId: string },
): Promise<{ invitationId: string; token: string }> {
  const created = await organizationRequest(request, organization, 'POST', '/api/customer_accounts/admin/users-invite', {
    email: input.email,
    roleIds: [input.roleId],
  })
  expect(created.status(), 'POST /admin/users-invite in the dedicated organization').toBe(201)
  const invitationId = expectId(
    (await readJsonSafe<{ invitation?: { id?: string } }>(created))?.invitation?.id,
    'Invitation creation response should include invitation.id',
  )
  return { invitationId, token: await waitForPortalInvitationToken(input.email) }
}

export async function deletePortalInvitationRows(invitationIds: string[]): Promise<void> {
  const ids = invitationIds.filter(Boolean)
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from customer_user_invitations where id = any($1::uuid[])', [ids])
  }).catch(() => undefined)
}

export async function readPortalMfaStatus(
  request: APIRequestContext,
  session: PortalSession,
): Promise<PortalMfaStatusBody> {
  const response = await portalSessionFetch(request, 'GET', PORTAL_MFA_STATUS_PATH, session)
  expect(response.status(), 'GET portal MFA status').toBe(200)
  return (await readJsonSafe<PortalMfaStatusBody>(response)) ?? {}
}

export async function readPendingPortalProviders(
  request: APIRequestContext,
  pending: PortalMfaPendingSignIn,
): Promise<PortalPendingProvidersBody> {
  const response = await portalCookieFetch(request, 'GET', `${PORTAL_MFA_BASE_PATH}/providers`, pending.pendingCookieHeader)
  expect(response.status(), 'GET portal MFA providers with the enrolment pending cookie').toBe(200)
  return (await readJsonSafe<PortalPendingProvidersBody>(response)) ?? {}
}

export async function completePendingPortalTotpEnrollment(
  request: APIRequestContext,
  pending: PortalMfaPendingSignIn,
): Promise<PortalForcedEnrollment> {
  const setupResponse = await portalCookieFetch(
    request,
    'POST',
    `${PORTAL_MFA_BASE_PATH}/provider/totp`,
    pending.pendingCookieHeader,
    { label: 'QA forced authenticator' },
  )
  expect(setupResponse.status(), 'forced-enrolment TOTP setup').toBe(200)
  const setup = await readJsonSafe<SetupResponse>(setupResponse)
  const secret = setup?.clientData?.secret
  expect(typeof setup?.setupId, 'forced-enrolment TOTP setup id').toBe('string')
  expect(typeof secret, 'forced-enrolment TOTP setup exposes the secret').toBe('string')

  const confirmResponse = await portalCookieFetch(
    request,
    'PUT',
    `${PORTAL_MFA_BASE_PATH}/provider/totp`,
    pending.pendingCookieHeader,
    { setupId: setup?.setupId as string, payload: { code: generateTotpCode(secret as string) } },
  )
  expect(confirmResponse.status(), 'forced-enrolment TOTP confirmation').toBe(200)
  const session = readSessionFromResponse(confirmResponse, 'forced-enrolment TOTP confirmation')
  const confirm = await readJsonSafe<ConfirmResponse>(confirmResponse)
  expect(confirm?.ok, 'forced-enrolment confirmation ok').toBe(true)
  expect(Array.isArray(confirm?.recoveryCodes), 'forced enrolment returns recovery codes').toBe(true)
  const recoveryCodes = (confirm?.recoveryCodes as unknown[]).map((code) => String(code))
  expect(recoveryCodes).toHaveLength(expectedRecoveryCodeCount())
  return { secret: secret as string, recoveryCodes, session }
}

export async function submitPortalSignInForm(
  page: Page,
  orgSlug: string,
  credentials: { email: string; password: string },
): Promise<void> {
  await page.context().clearCookies()
  await page.goto(`/${orgSlug}/portal/login`, { waitUntil: 'domcontentloaded' })
  const emailInput = page.getByLabel('Email', { exact: true })
  await expect(emailInput).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(
      () => emailInput.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 15_000 },
    )
    .toBe(true)
  await emailInput.fill(credentials.email)
  await page.getByLabel('Password', { exact: true }).fill(credentials.password)
  await expect(emailInput).toHaveValue(credentials.email)
  await page.getByRole('button', { name: 'Log In', exact: true }).click()
}
