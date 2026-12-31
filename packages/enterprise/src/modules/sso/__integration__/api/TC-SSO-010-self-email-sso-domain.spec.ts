import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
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
const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

async function changeOwnEmail(token: string, email: string, currentPassword: string) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
      token,
      data: { email, currentPassword },
    })
    return {
      status: response.status(),
      body: await readJsonSafe<RejectionBody & { email?: unknown; pendingEmail?: unknown; emailChangePending?: unknown }>(response),
    }
  })
}

async function waitForConfirmToken(recipient: string): Promise<string> {
  let token: string | null = null
  await expect.poll(async () => {
    let raw: string
    try {
      raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    for (const line of raw.trim().split('\n')) {
      if (!line) continue
      let message: { to?: string; links?: unknown }
      try {
        message = JSON.parse(line) as { to?: string; links?: unknown }
      } catch {
        continue
      }
      if (message.to?.toLowerCase() !== recipient.toLowerCase() || !Array.isArray(message.links)) continue
      for (const link of message.links) {
        if (typeof link !== 'string') continue
        const match = /^\/confirm-email-change\/([0-9a-f]{64})$/.exec(new URL(link).pathname)
        if (match) token = match[1]
      }
    }
    return token
  }, { timeout: 20_000, message: `Expected confirmation email for ${recipient}` }).toBeTruthy()
  return token!
}

async function confirmEmailChange(token: string) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.post('/api/auth/profile/email-change/confirm', {
      data: { token },
    })
    return {
      status: response.status(),
      body: await readJsonSafe<RejectionBody & { ok?: unknown; email?: unknown }>(response),
    }
  })
}

async function readOwnEmail(token: string): Promise<unknown> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'GET', '/api/auth/profile', { token })
    expect(response.status()).toBe(200)
    return (await readJsonSafe<{ email?: unknown }>(response))?.email
  })
}

test.describe('TC-SSO-010: self-service email changes into SSO-claimed domains (#12017, #14981)', () => {
  test('blocks self-service email changes to a verified domain and requires confirmation for pending and unclaimed domains', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID()
    const claimedDomain = `sso-claimed-${stamp}.example`
    const pendingDomain = `sso-pending-${stamp}.example`
    const password = `Test-${randomUUID()}!`
    const originalEmail = `sso-self-email-${stamp}@example.com`
    const pendingEmail = `sso-self-email-${stamp}@${pendingDomain}`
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
      await addDomainFixture(request, adminToken, config.configId, pendingDomain)

      const userToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, originalEmail, password))

      for (const claimedAddress of [`cfo-${stamp}@${claimedDomain}`, `CFO-${stamp}@${claimedDomain.toUpperCase()}`]) {
        const rejected = await changeOwnEmail(userToken, claimedAddress, password)
        expect(rejected.status).toBe(403)
        expect(typeof rejected.body?.error).toBe('string')
        expect(rejected.body?.error).not.toBe('sso.errors.profileEmailDomainManaged')
        expect(rejected.body?.issues).toEqual([{ path: ['email'], message: rejected.body?.error }])
      }
      expect(await readOwnEmail(userToken)).toBe(originalEmail)

      const pending = await changeOwnEmail(userToken, pendingEmail, password)
      expect(pending.status).toBe(200)
      expect(pending.body).toMatchObject({
        email: originalEmail,
        pendingEmail,
        emailChangePending: true,
      })
      expect(await readOwnEmail(userToken)).toBe(originalEmail)

      const pendingConfirm = await confirmEmailChange(await waitForConfirmToken(pendingEmail))
      expect(pendingConfirm.status).toBe(200)
      expect(pendingConfirm.body?.email).toBe(pendingEmail)

      const updatedToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, pendingEmail, password))
      const allowed = await changeOwnEmail(updatedToken, unclaimedEmail, password)
      expect(allowed.status).toBe(200)
      expect(allowed.body).toMatchObject({
        email: pendingEmail,
        pendingEmail: unclaimedEmail,
        emailChangePending: true,
      })
      const allowedConfirm = await confirmEmailChange(await waitForConfirmToken(unclaimedEmail))
      expect(allowedConfirm.status).toBe(200)
      expect(allowedConfirm.body?.email).toBe(unclaimedEmail)
    } finally {
      try {
        if (config) {
          const { configId, cleanup } = config
          await cleanup()
          await withClient(async (client) => {
            await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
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
