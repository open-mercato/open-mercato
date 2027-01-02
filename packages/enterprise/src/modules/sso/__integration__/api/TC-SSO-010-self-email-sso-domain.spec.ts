import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { activateConfigFixture, addDomainFixture, createSsoConfigFixture } from '../helpers/ssoFixtures'

type RejectionBody = { error?: unknown; issues?: unknown }

async function changeOwnEmail(token: string, email: string, currentPassword: string) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
      token,
      data: { email, currentPassword },
    })
    return { status: response.status(), body: await readJsonSafe<RejectionBody & { email?: unknown }>(response) }
  })
}

async function readOwnEmail(token: string): Promise<unknown> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'GET', '/api/auth/profile', { token })
    expect(response.status()).toBe(200)
    return (await readJsonSafe<{ email?: unknown }>(response))?.email
  })
}

test.describe('TC-SSO-010: self-service email changes into SSO-claimed domains (#12017, #13943)', () => {
  test('blocks self-service email changes to verified, pending, and inactive listed domains while allowing unclaimed domains', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID()
    const claimedDomain = `sso-claimed-${stamp}.example`
    const pendingDomain = `sso-pending-${stamp}.example`
    const inactiveDomain = `sso-inactive-${stamp}.example`
    const password = `Test-${randomUUID()}!`
    const originalEmail = `sso-self-email-${stamp}@example.com`
    const secondOriginalEmail = `sso-self-email-2-${stamp}@example.com`
    const pendingEmail = `ceo-${stamp}@${pendingDomain}`
    const inactiveEmail = `ceo-${stamp}@${inactiveDomain}`
    const unclaimedEmail = `sso-self-email-moved-${stamp}@unclaimed-${stamp}.example`
    const secondUnclaimedEmail = `sso-self-email-moved-2-${stamp}@unclaimed-${stamp}.example`
    let config: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let inactiveConfig: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let organizationId: string | null = null
    let siblingOrganizationId: string | null = null
    let userId: string | null = null
    let secondUserId: string | null = null
    try {
      organizationId = await createOrganizationFixture(request, adminToken, {
        name: `SSO self email ${stamp}`,
        tenantId,
      })
      siblingOrganizationId = await createOrganizationFixture(request, adminToken, {
        name: `SSO self email inactive sibling ${stamp}`,
        tenantId,
      })
      userId = await createUserFixture(request, adminToken, {
        email: originalEmail,
        password,
        organizationId,
        roles: [],
        name: 'SSO self email fixture',
      })
      secondUserId = await createUserFixture(request, adminToken, {
        email: secondOriginalEmail,
        password,
        organizationId,
        roles: [],
        name: 'SSO self email fixture 2',
      })
      config = await createSsoConfigFixture(request, adminToken, {
        organizationId,
        tenantId,
        issuer: 'https://accounts.google.com',
        allowedDomains: [claimedDomain],
        jitEnabled: false,
      })
      await activateConfigFixture(request, adminToken, config.configId)
      await addDomainFixture(request, adminToken, config.configId, pendingDomain)

      inactiveConfig = await createSsoConfigFixture(request, adminToken, {
        organizationId: siblingOrganizationId,
        tenantId,
        issuer: 'https://accounts.google.com',
        allowedDomains: [inactiveDomain],
        jitEnabled: false,
      })

      const userToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, originalEmail, password))
      const secondUserToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, secondOriginalEmail, password))

      // Keep rejected attempts per user below the 5-attempt staff-current-password rate limit.
      for (const blockedAddress of [
        `cfo-${stamp}@${claimedDomain}`,
        `CFO-${stamp}@${claimedDomain.toUpperCase()}`,
        pendingEmail,
        `CEO-${stamp}@${pendingDomain.toUpperCase()}`,
      ]) {
        const rejected = await changeOwnEmail(userToken, blockedAddress, password)
        expect(rejected.status).toBe(403)
        expect(typeof rejected.body?.error).toBe('string')
        expect(rejected.body?.error).not.toBe('sso.errors.profileEmailDomainManaged')
        expect(rejected.body?.issues).toEqual([{ path: ['email'], message: rejected.body?.error }])
      }
      expect(await readOwnEmail(userToken)).toBe(originalEmail)

      const allowed = await changeOwnEmail(userToken, unclaimedEmail, password)
      expect(allowed.status).toBe(200)
      expect(allowed.body?.email).toBe(unclaimedEmail)

      const inactiveRejected = await changeOwnEmail(secondUserToken, inactiveEmail, password)
      expect(inactiveRejected.status).toBe(403)
      expect(typeof inactiveRejected.body?.error).toBe('string')
      expect(inactiveRejected.body?.error).not.toBe('sso.errors.profileEmailDomainManaged')
      expect(inactiveRejected.body?.issues).toEqual([{ path: ['email'], message: inactiveRejected.body?.error }])
      expect(await readOwnEmail(secondUserToken)).toBe(secondOriginalEmail)

      const secondAllowed = await changeOwnEmail(secondUserToken, secondUnclaimedEmail, password)
      expect(secondAllowed.status).toBe(200)
      expect(secondAllowed.body?.email).toBe(secondUnclaimedEmail)
    } finally {
      try {
        for (const fixture of [config, inactiveConfig]) {
          if (!fixture) continue
          const { configId, cleanup } = fixture
          await cleanup().catch(() => undefined)
          await withClient(async (client) => {
            await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
            await client.query('delete from sso_configs where id = $1', [configId])
          }).catch(() => undefined)
        }
      } finally {
        await deleteUserIfExists(request, adminToken, secondUserId).catch(() => undefined)
        await deleteUserIfExists(request, adminToken, userId).catch(() => undefined)
        await deleteOrganizationIfExists(request, adminToken, siblingOrganizationId).catch(() => undefined)
        await deleteOrganizationIfExists(request, adminToken, organizationId).catch(() => undefined)
      }
    }
  })
})
