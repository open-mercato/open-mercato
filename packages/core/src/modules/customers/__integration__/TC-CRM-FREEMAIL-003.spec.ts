import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { CONFLICT_BANNER_TESTID, CONFLICT_DIALOG_TESTID } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { setUserAclInDb } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createFreeMailSandbox,
  createSandboxOrganization,
  disposeFreeMailSandbox,
  freeMailDomainsRequest,
  type FreeMailDomainsBody,
} from './helpers/freeMailDomainsFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

const SETTINGS_PAGE_PATH = '/backend/config/customers'

async function loginWithCredentials(
  page: Page,
  input: { email: string; password: string; tenantId: string; organizationId: string },
): Promise<void> {
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: input.tenantId, url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_org', value: input.organizationId, url: baseUrl, sameSite: 'Lax' },
  ])
  const form = new URLSearchParams({ email: input.email, password: input.password })
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `POST /api/auth/login returned ${response.status()}`).toBe(true)
  await page.goto('/backend', { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(/\/backend(?:\/.*)?$/)
}

async function readSettings(request: Parameters<typeof freeMailDomainsRequest>[0], token: string): Promise<FreeMailDomainsBody> {
  const response = await freeMailDomainsRequest(request, 'GET', token)
  expect(response.status()).toBe(200)
  return (await readJsonSafe<FreeMailDomainsBody>(response)) as FreeMailDomainsBody
}

/**
 * TC-CRM-FREEMAIL-003 — free-mail domains section on the Customers settings page.
 *
 * A sandbox manager opens the Customers configuration page in a fresh
 * organization: the section lists the default free-mail domains as toggle
 * chips, saves an additional domain plus an excluded default, and, after an
 * out-of-band save through the API, a stale save surfaces the record conflict
 * (the OSS conflict bar or the enterprise record-lock dialog) without
 * overwriting the newer value.
 */
test.describe('TC-CRM-FREEMAIL-003: free-mail domains settings UI', () => {
  test('renders defaults, saves an addition and shows the conflict surface on a concurrent edit', async ({ page, request }) => {
    test.setTimeout(120_000)
    const marker = `tc-freemail-003-${randomUUID().slice(0, 8)}`
    const sandbox = createFreeMailSandbox()
    let rootToken: string | null = null
    try {
      rootToken = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
      const organizationId = await createSandboxOrganization(sandbox, { name: marker, tenantId })
      const email = `${marker}-manager@example.com`
      const password = customerTestPassword()
      const userId = await createUserFixture(request, rootToken, { email, password, organizationId, roles: [] })
      sandbox.users.push({ id: userId, tenantId, organizationId })
      await setUserAclInDb({
        userId,
        tenantId,
        organizations: [organizationId],
        features: ['customers.settings.manage', 'customers.people.view'],
      })
      const token = await getAuthToken(request, email, password)

      const initial = await readSettings(request, token)
      expect(initial.defaults).toContain('gmail.com')
      expect(initial.defaults).toContain('wp.pl')
      expect(initial.additional).toEqual([])
      expect(initial.updatedAt).toBeNull()

      await loginWithCredentials(page, { email, password, tenantId, organizationId })
      await page.goto(SETTINGS_PAGE_PATH, { waitUntil: 'domcontentloaded' })
      const section = page.getByTestId('customers-free-mail-domains-settings')
      await expect(section).toBeVisible({ timeout: 30_000 })
      await expect(section).toContainText('Free-mail domains')
      const effective = section.getByTestId('customers-free-mail-domains-effective')
      await expect(effective).toHaveText(`Effective free-mail domains: ${initial.effective.length}`, { timeout: 30_000 })
      const gmailChip = section.getByRole('button', { name: 'Exclude gmail.com' })
      await expect(gmailChip).toBeVisible()
      await expect(gmailChip).toHaveAttribute('aria-pressed', 'false')

      const addedDomain = `${marker}.test`
      await section.getByRole('button', { name: 'Exclude wp.pl' }).click()
      await expect(section.getByRole('button', { name: 'Include wp.pl again' })).toHaveAttribute('aria-pressed', 'true')
      const textarea = section.getByLabel('Additional free-mail domains')
      await textarea.fill(addedDomain)
      await section.getByRole('button', { name: 'Save free-mail domains' }).click()
      await expect(page.getByText('Free-mail domains saved.')).toBeVisible({ timeout: 20_000 })

      const saved = await readSettings(request, token)
      expect(saved.additional).toEqual([addedDomain])
      expect(saved.excluded).toEqual(['wp.pl'])
      expect(saved.effective).toContain(addedDomain)
      expect(saved.effective).not.toContain('wp.pl')
      await expect(effective).toHaveText(`Effective free-mail domains: ${saved.effective.length}`)

      const concurrentDomain = `${marker}-concurrent.test`
      const outOfBand = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: [addedDomain, concurrentDomain], excluded: ['wp.pl'] },
      })
      expect(outOfBand.status(), await outOfBand.text()).toBe(200)

      await textarea.fill(`${addedDomain}\n${marker}-stale.test`)
      await section.getByRole('button', { name: 'Save free-mail domains' }).click()
      const conflictSurface = page
        .locator(`[data-testid="${CONFLICT_BANNER_TESTID}"], [data-testid="${CONFLICT_DIALOG_TESTID}"]`)
        .first()
      await expect(conflictSurface).toBeVisible({ timeout: 20_000 })

      const afterConflict = await readSettings(request, token)
      expect([...afterConflict.additional].sort()).toEqual([addedDomain, concurrentDomain].sort())
      expect(afterConflict.additional).not.toContain(`${marker}-stale.test`)
    } finally {
      await disposeFreeMailSandbox(request, sandbox, rootToken)
    }
  })
})
