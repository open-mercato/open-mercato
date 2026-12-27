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
    const pendingEmail = `ceo-${stamp}@${pendingDomain}`
    const inactiveEmail = `ceo-${stamp}@${inactiveDomain}`
    const unclaimedEmail = `sso-self-email-moved-${stamp}@unclaimed-${stamp}.example`
    let config: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let inactiveConfig: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let organizationId: string | null = null
    let siblingOrganizationId: string | null = null
    let userId: string | null = null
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

      for (const blockedAddress of [
        `cfo-${stamp}@${claimedDomain}`,
        `CFO-${stamp}@${claimedDomain.toUpperCase()}`,
        pendingEmail,
        `CEO-${stamp}@${pendingDomain.toUpperCase()}`,
        inactiveEmail,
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
    } finally {
      try {
        for (const fixture of [config, inactiveConfig]) {
          if (!fixture) continue
          const { configId, cleanup } = fixture
          await cleanup()
          await withClient(async (client) => {
            await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
            await client.query('delete from sso_configs where id = $1', [configId])
          })
        }
      } finally {
        await deleteUserIfExists(request, adminToken, userId)
        await deleteOrganizationIfExists(request, adminToken, siblingOrganizationId)
        await deleteOrganizationIfExists(request, adminToken, organizationId)
      }
    }
  })
})
