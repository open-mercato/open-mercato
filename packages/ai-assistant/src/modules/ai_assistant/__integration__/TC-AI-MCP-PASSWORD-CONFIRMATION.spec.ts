import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['ai_assistant', 'api_keys', 'auth', 'directory'] }

test.describe('TC-AI-MCP-PASSWORD-CONFIRMATION: MCP key dialog password confirmation & shortcuts', () => {
  test('requires password confirmation, supports Ctrl+Enter/Escape, enforces bounded expiry, and renders EN/PL labels', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const email = `tc-ai-mcp-${stamp}@example.com`
    const password = `Aa1!${randomBytes(12).toString('hex')}`
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const createdKeyIds: string[] = []

    try {
      organizationId = await createOrganizationInDb({
        name: `TC-AI-MCP ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, adminToken, {
        name: `TC-AI-MCP ${stamp}`,
      })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      await setUserAclInDb({
        userId,
        tenantId,
        features: ['ai_assistant.view', 'ai_assistant.settings.manage', 'api_keys.view', 'api_keys.create'],
        organizations: [organizationId],
      })

      const userToken = await getAuthToken(request, email, password)
      await setAuthSessionCookies(page, userToken, { locale: 'en' })
      await page.goto('/backend/config/ai-assistant/settings', { waitUntil: 'load' })

      const openDialogBtn = page.getByRole('button', { name: /Generate MCP Config/i }).first()
      await expect(openDialogBtn).toBeVisible({ timeout: 20_000 })
      await openDialogBtn.click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      const passwordInput = dialog.locator('#mcp-key-password')
      await expect(passwordInput).toBeVisible()
      await expect(passwordInput).toHaveAttribute('type', 'password')
      await expect(passwordInput).toHaveAttribute('autocomplete', 'current-password')

      // Missing password is refused with 403 and creates no key.
      const refusedPromise = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/ai_assistant/mcp-key',
      )
      await dialog.getByRole('button', { name: /Generate API Key/i }).click()
      const refusedRes = await refusedPromise
      expect(refusedRes.status()).toBe(403)
      const refusedBody = await readJsonSafe<{ id?: string; secret?: string }>(refusedRes)
      expect(refusedBody?.id).toBeUndefined()
      expect(refusedBody?.secret).toBeUndefined()

      // Escape closes the dialog cleanly and reopening allows a fresh retry.
      await passwordInput.focus()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await openDialogBtn.click()
      await expect(dialog).toBeVisible()

      // Valid password + Ctrl+Enter issues exactly one key with bounded default 90-day expiry.
      let mcpKeyPostCount = 0
      page.on('request', (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/ai_assistant/mcp-key') {
          mcpKeyPostCount += 1
        }
      })

      await dialog.locator('#mcp-key-password').fill(password)
      const successPromise = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/ai_assistant/mcp-key',
      )
      await dialog.locator('#mcp-key-password').press('Control+Enter')
      const successRes = await successPromise
      expect(successRes.status()).toBe(200)
      expect(mcpKeyPostCount).toBe(1)

      const generated = await readJsonSafe<{ id?: string; expiresAt?: string; secret?: string }>(successRes)
      expect(generated?.id).toBeTruthy()
      if (generated?.id) createdKeyIds.push(generated.id)
      expect(generated?.secret).toMatch(/^omk_/)
      expect(generated?.expiresAt).toBeTruthy()
      const expiresMs = Date.parse(generated!.expiresAt!)
      const nowMs = Date.now()
      const daysUntilExpiry = (expiresMs - nowMs) / (1000 * 60 * 60 * 24)
      expect(daysUntilExpiry).toBeGreaterThan(88)
      expect(daysUntilExpiry).toBeLessThan(92)
      // Password field clears after generation.
      await expect(dialog.locator('#mcp-key-password')).toHaveValue('')

      // Polish locale renders translated password confirmation label cleanly.
      await setAuthSessionCookies(page, userToken, { locale: 'pl' })
      await page.goto('/backend/config/ai-assistant/settings', { waitUntil: 'load' })
      await page.getByRole('button', { name: /Generuj konfigurację MCP/i }).first().click()
      const plDialog = page.getByRole('dialog')
      await expect(plDialog).toBeVisible()
      await expect(plDialog.locator('#mcp-key-password')).toBeVisible()
      await expect(plDialog.getByText('Potwierdź hasło')).toBeVisible()
    } finally {
      for (const keyId of createdKeyIds) {
        await withClient((client) => client.query('delete from api_keys where id = $1', [keyId])).catch(() => undefined)
      }
      if (userId) {
        await deleteUserAclInDb(userId).catch(() => undefined)
        await deleteUserIfExists(request, adminToken, userId)
      }
      if (roleId) {
        await deleteRoleIfExists(request, adminToken, roleId)
      }
      if (organizationId) {
        await deleteOrganizationInDb(organizationId).catch(() => undefined)
      }
    }
  })
})
