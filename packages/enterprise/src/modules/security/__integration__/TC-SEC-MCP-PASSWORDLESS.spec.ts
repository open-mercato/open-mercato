import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createAdminApiToken,
  createUserFixture,
  deleteUserFixture,
  enrollTotp,
  generateNextTotpCode,
  loginViaApi,
} from './helpers/securityFixtures'

async function readResponseJson<T>(response: { json(): Promise<unknown> }): Promise<T | null> {
  try {
    return (await response.json()) as T
  } catch {
    return null
  }
}

export const integrationMeta = { dependsOnModules: ['security', 'ai_assistant', 'api_keys', 'auth'] }

test('TC-SEC-MCP-PASSWORDLESS: a passwordless user completes the real provider-backed step-up before MCP issuance', async ({ page, request }) => {
  test.slow()
  const adminToken = await createAdminApiToken(request)
  const { organizationId } = getTokenContext(adminToken)
  let roleId: string | null = null
  let user: Awaited<ReturnType<typeof createUserFixture>> | null = null
  try {
    roleId = await createRoleFixture(request, adminToken, { name: `MCP passwordless ${randomUUID()}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['security.mfa.manage', 'security.profile.view', 'ai_assistant.view', 'ai_assistant.settings.manage', 'api_keys.view', 'api_keys.create'],
      organizations: organizationId ? [organizationId] : undefined,
    })
    user = await createUserFixture(request, adminToken, { roles: [roleId] })
    const login = await loginViaApi(request, user.email, user.password)
    const enrollment = await enrollTotp(request, login.token)
    await withClient((client) => client.query('update users set password_hash = null, updated_at = now() where id = $1', [user!.id]))
    const refused = await apiRequest(request, 'POST', '/api/ai_assistant/mcp-key', { token: login.token, data: {} })
    expect(refused.status()).toBe(403)
    expect(await readJsonSafe<{ error?: string }>(refused)).toMatchObject({ error: 'sudo_required' })

    await setAuthSessionCookies(page, login.token, { locale: 'en' })
    await page.goto('/backend/config/ai-assistant/settings', { waitUntil: 'load' })
    await page.getByRole('button', { name: /Generate MCP Config/i }).first().click()
    const configDialog = page.getByRole('dialog')
    const initiatedPromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/security/sudo')
    const preparedPromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/security/sudo/prepare' && response.request().postDataJSON()?.methodType === 'totp')
    await configDialog.getByRole('button', { name: /Generate API Key/i }).click()
    const initiated = await initiatedPromise
    expect(initiated.status()).toBe(200)
    const challenge = await readResponseJson<{ required: boolean; sessionId: string; method: string; availableMfaMethods: Array<{ type: string; label: string }> }>(initiated)
    expect(challenge).toMatchObject({ required: true, method: 'mfa' })
    const sudoDialog = page.getByRole('dialog', { name: /Confirm sensitive action/i })
    await expect(sudoDialog).toBeVisible()
    if (!await sudoDialog.locator('#totp-code').isVisible()) {
      const totpMethod = challenge!.availableMfaMethods.find((method) => method.type === 'totp')
      expect(totpMethod).toBeTruthy()
      await sudoDialog.getByRole('button', { name: /Use another method/i }).click()
      await sudoDialog.getByRole('button', { name: totpMethod!.label, exact: true }).click()
    }
    const prepared = await preparedPromise
    expect(prepared.status()).toBe(200)
    expect(prepared.request().postDataJSON()).toEqual({ sessionId: challenge!.sessionId, methodType: 'totp' })
    await sudoDialog.locator('input[autocomplete="one-time-code"]').fill(generateNextTotpCode(enrollment.secret))
    const verifiedPromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/security/sudo/verify')
    const issuedPromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai_assistant/mcp-key' && response.status() === 200)
    await sudoDialog.getByRole('button', { name: /^Verify$/ }).click()
    const verified = await verifiedPromise
    expect(verified.status()).toBe(200)
    expect(verified.request().postDataJSON()).toMatchObject({ sessionId: challenge!.sessionId, targetIdentifier: 'api_keys.create', methodType: 'totp' })
    const issued = await issuedPromise
    expect(issued.request().headers()['x-sudo-token']).toBeTruthy()
    const key = await readResponseJson<{ id?: string; secret?: string }>(issued)
    expect(key?.id).toBeTruthy()
    expect(key?.secret).toMatch(/^omk_/)
    await expect(page.getByRole('dialog', { name: /MCP Configuration/i })).toBeVisible()
  } finally {
    if (user) {
      const userId = user.id
      await withClient(async (client) => {
        await client.query('delete from api_keys where created_by = $1', [userId])
        await client.query('delete from sudo_sessions where user_id = $1', [userId])
        await client.query('delete from mfa_challenges where user_id = $1', [userId])
        await client.query('delete from mfa_recovery_codes where user_id = $1', [userId])
        await client.query('delete from user_mfa_methods where user_id = $1', [userId])
      })
      await deleteUserFixture(request, adminToken, userId)
    }
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})
