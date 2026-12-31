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
import { activateConfigFixture, createSsoConfigFixture } from '../helpers/ssoFixtures'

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

test.describe('TC-SSO-010: self-service email changes into SSO-claimed domains (#12017, #14980)', () => {
  test('blocks self-service email changes to an active SSO domain and allows unclaimed domains', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID()
    const claimedDomain = `sso-claimed-${stamp}.example`
    const password = `Test-${randomUUID()}!`
    const originalEmail = `sso-self-email-${stamp}@example.com`
    const unclaimedEmail = `sso-self-email-moved-${stamp}@unclaimed-${stamp}.example`
    let config: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let organizationId: string | null = null
    let userId: string | null = null
    try {
      organizationId = await createOrganizationFixture(request, adminToken, {
        name: `SSO self email ${stamp}`,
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

      const userToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, originalEmail, password))

      for (const claimedAddress of [`cfo-${stamp}@${claimedDomain}`, `CFO-${stamp}@${claimedDomain.toUpperCase()}`]) {
        const rejected = await changeOwnEmail(userToken, claimedAddress, password)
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
        if (config) {
          const { configId, cleanup } = config
          await cleanup()
          await withClient(async (client) => {
            await client.query('delete from sso_configs where id = $1', [configId])
          })
        }
      } finally {
        await deleteUserIfExists(request, adminToken, userId)
        await deleteOrganizationIfExists(request, adminToken, organizationId)
      }
    }
  })
})
