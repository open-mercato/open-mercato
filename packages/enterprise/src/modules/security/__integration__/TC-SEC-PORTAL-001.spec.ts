import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateTotpCode } from './helpers/securityFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

const PORTAL_MFA_MANAGE_FEATURE = 'portal.security.mfa.manage'
const PORTAL_PROFILE_PATH = '/api/customer_accounts/portal/profile'
const PORTAL_MFA_BASE_PATH = '/api/security/portal/mfa'
const DEFAULT_RECOVERY_CODE_COUNT = 10

type SetupResponse = {
  providerType?: string
  setupId?: string
  clientData?: { secret?: unknown }
}

type ConfirmResponse = {
  ok?: boolean
  recoveryCodes?: unknown
}

type MethodsResponse = {
  methods?: Array<{ id?: string; type?: string }>
  recoveryCodesRemaining?: number
}

function expectedRecoveryCodeCount(): number {
  const configured = Number.parseInt(process.env.OM_SECURITY_RECOVERY_CODE_COUNT ?? '', 10)
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_RECOVERY_CODE_COUNT
}

async function portalJson(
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

async function deletePortalMfaRows(customerUserId: string | null): Promise<void> {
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

test.describe('TC-SEC-PORTAL-001: portal MFA enrolment', () => {
  test('TOTP enrolment returns recovery codes once, lists the method, revokes other sessions and requires re-auth for a second method', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let roleId: string | null = null
    let customerUserId: string | null = null

    try {
      const role = await createCustomerRoleFixture(request, adminToken, {
        features: [PORTAL_MFA_MANAGE_FEATURE],
      })
      roleId = role.id
      const user = await createCustomerUserFixture(request, adminToken, { roleIds: [role.id] })
      customerUserId = user.id

      const enrollingSession = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      const otherSession = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      expect(otherSession.sessionToken, 'two logins yield two distinct sessions').not.toBe(enrollingSession.sessionToken)

      const otherProfileBefore = await portalJson(request, 'GET', PORTAL_PROFILE_PATH, otherSession)
      expect(otherProfileBefore.status(), 'second session works before enrolment').toBe(200)

      const initialMethodsResponse = await portalJson(request, 'GET', `${PORTAL_MFA_BASE_PATH}/methods`, enrollingSession)
      expect(initialMethodsResponse.status(), 'GET methods before enrolment').toBe(200)
      const initialMethods = await readJsonSafe<MethodsResponse>(initialMethodsResponse)
      expect(initialMethods?.methods ?? []).toHaveLength(0)

      const firstSetupWithoutReauth = await portalJson(
        request,
        'POST',
        `${PORTAL_MFA_BASE_PATH}/provider/totp`,
        enrollingSession,
        { label: 'QA portal authenticator' },
      )
      expect(firstSetupWithoutReauth.status(), 'first TOTP setup without the current password is rejected').toBe(403)

      const setupResponse = await portalJson(
        request,
        'POST',
        `${PORTAL_MFA_BASE_PATH}/provider/totp`,
        enrollingSession,
        { label: 'QA portal authenticator', reauth: { currentPassword: user.password } },
      )
      expect(setupResponse.status(), 'first TOTP setup with the current password').toBe(200)
      const setup = await readJsonSafe<SetupResponse>(setupResponse)
      expect(setup?.providerType).toBe('totp')
      expect(typeof setup?.setupId).toBe('string')
      const secret = setup?.clientData?.secret
      expect(typeof secret, 'TOTP setup exposes the shared secret').toBe('string')

      const confirmResponse = await portalJson(
        request,
        'PUT',
        `${PORTAL_MFA_BASE_PATH}/provider/totp`,
        enrollingSession,
        { setupId: setup?.setupId as string, payload: { code: generateTotpCode(secret as string) } },
      )
      expect(confirmResponse.status(), 'TOTP confirmation').toBe(200)
      const confirm = await readJsonSafe<ConfirmResponse>(confirmResponse)
      expect(confirm?.ok).toBe(true)
      expect(Array.isArray(confirm?.recoveryCodes), 'first method returns recovery codes').toBe(true)
      const recoveryCodes = confirm?.recoveryCodes as unknown[]
      expect(recoveryCodes).toHaveLength(expectedRecoveryCodeCount())
      expect(new Set(recoveryCodes).size).toBe(recoveryCodes.length)

      const methodsResponse = await portalJson(request, 'GET', `${PORTAL_MFA_BASE_PATH}/methods`, enrollingSession)
      expect(methodsResponse.status(), 'enrolling session still works after enrolment').toBe(200)
      const methods = await readJsonSafe<MethodsResponse>(methodsResponse)
      expect(methods?.methods?.map((method) => method.type)).toEqual(['totp'])
      expect(methods?.recoveryCodesRemaining).toBe(recoveryCodes.length)
      expect(JSON.stringify(methods)).not.toContain(String(recoveryCodes[0]))

      const enrollingProfile = await portalJson(request, 'GET', PORTAL_PROFILE_PATH, enrollingSession)
      expect(enrollingProfile.status(), 'enrolling session keeps its profile access').toBe(200)

      const otherProfileAfter = await portalJson(request, 'GET', PORTAL_PROFILE_PATH, otherSession)
      expect(otherProfileAfter.status(), 'other session is revoked on first enrolment').toBe(401)

      const secondSetupWithoutReauth = await portalJson(
        request,
        'POST',
        `${PORTAL_MFA_BASE_PATH}/provider/passkey`,
        enrollingSession,
        { label: 'QA portal passkey' },
      )
      expect(secondSetupWithoutReauth.status(), 'second method without reauth is rejected').toBe(403)

      const secondSetupWithReauth = await portalJson(
        request,
        'POST',
        `${PORTAL_MFA_BASE_PATH}/provider/passkey`,
        enrollingSession,
        { label: 'QA portal passkey', reauth: { currentPassword: user.password } },
      )
      expect(secondSetupWithReauth.status(), 'second method with password reauth passes the reauth check').toBe(200)
      const secondSetup = await readJsonSafe<SetupResponse>(secondSetupWithReauth)
      expect(typeof secondSetup?.setupId).toBe('string')

      const methodsAfterSecondSetup = await readJsonSafe<MethodsResponse>(
        await portalJson(request, 'GET', `${PORTAL_MFA_BASE_PATH}/methods`, enrollingSession),
      )
      expect(methodsAfterSecondSetup?.methods?.map((method) => method.type)).toEqual(['totp'])
    } finally {
      await deletePortalMfaRows(customerUserId)
      await deleteCustomerUserFixture(request, adminToken, customerUserId)
      await deleteCustomerRoleFixture(request, adminToken, roleId)
    }
  })

  test('customer user whose role lacks portal.security.mfa.manage is forbidden', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let roleId: string | null = null
    let customerUserId: string | null = null

    try {
      const role = await createCustomerRoleFixture(request, adminToken, { features: [] })
      roleId = role.id
      const user = await createCustomerUserFixture(request, adminToken, { roleIds: [role.id] })
      customerUserId = user.id

      const session = await portalLogin(request, { email: user.email, password: user.password, tenantId })

      const methodsResponse = await portalJson(request, 'GET', `${PORTAL_MFA_BASE_PATH}/methods`, session)
      expect(methodsResponse.status(), 'GET methods without the feature').toBe(403)

      const setupResponse = await portalJson(
        request,
        'POST',
        `${PORTAL_MFA_BASE_PATH}/provider/totp`,
        session,
        { label: 'QA portal authenticator' },
      )
      expect(setupResponse.status(), 'TOTP setup without the feature').toBe(403)

      const profileResponse = await portalJson(request, 'GET', PORTAL_PROFILE_PATH, session)
      expect(profileResponse.status(), 'session itself stays valid').toBe(200)
    } finally {
      await deletePortalMfaRows(customerUserId)
      await deleteCustomerUserFixture(request, adminToken, customerUserId)
      await deleteCustomerRoleFixture(request, adminToken, roleId)
    }
  })
})
