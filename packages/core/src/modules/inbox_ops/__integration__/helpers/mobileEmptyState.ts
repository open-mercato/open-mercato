import { randomUUID } from 'node:crypto'
import { expect, test as base, type Locator } from '@playwright/test'
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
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
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type InboxScope = {
  inboxAddress: string
  token: string
  organizationId: string
  secondaryOrganizationId: string | null
  trackSettings: (id: string, organizationId: string) => void
}

export const test = base.extend<{ inboxScope: InboxScope; withSecondOrganization: boolean }>({
  withSecondOrganization: [false, { option: true }],
  inboxScope: async ({ page, request, withSecondOrganization }, provideFixture) => {
    const administratorToken = await getAuthToken(request, 'superadmin')
    const fixtureId = randomUUID()
    const name = `qa-inbox-mobile-${fixtureId}`
    const credentials = { email: `${name}@example.com`, password: `Test-${fixtureId}!` }
    let tenantId: string | null = null
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let secondaryOrganizationId: string | null = null
    const settingsRows: Array<{ id: string; organizationId: string }> = []

    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: administratorToken,
        data: { name },
      })
      expect(tenantResponse.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant fixture has an id')
      organizationId = await createOrganizationFixture(request, administratorToken, { name, tenantId })
      if (withSecondOrganization) {
        secondaryOrganizationId = await createOrganizationFixture(request, administratorToken, { name: `${name}-secondary`, tenantId })
      }
      roleId = await createRoleFixture(request, administratorToken, { name, tenantId })
      await setRoleAclFeatures(request, administratorToken, {
        roleId,
        features: ['inbox_ops.proposals.view', 'inbox_ops.settings.manage', 'inbox_ops.log.view'],
        organizations: secondaryOrganizationId ? [organizationId, secondaryOrganizationId] : [organizationId],
      })
      userId = await createUserFixture(request, administratorToken, {
        ...credentials,
        organizationId,
        roles: [roleId],
      })
      const loginResponse = await postForm(page.request, '/api/auth/login', credentials)
      expect(loginResponse.status()).toBe(200)
      const loginBody = await readJsonSafe<{ token?: string }>(loginResponse)
      expect(loginBody?.token).toBeTruthy()
      const url = new URL(loginResponse.url()).origin
      await page.context().addCookies([
        { name: 'locale', value: 'pl', url, sameSite: 'Lax' },
        { name: 'om_selected_tenant', value: tenantId, url, sameSite: 'Lax' },
        { name: 'om_selected_org', value: organizationId, url, sameSite: 'Lax' },
      ])
      await acknowledgeGlobalNotices(page)
      const settingsResponse = await apiRequest(page.request, 'GET', '/api/inbox_ops/settings', {
        token: loginBody!.token!,
      })
      expect(settingsResponse.status()).toBe(200)
      const body = await readJsonSafe<{ settings?: { id?: string; inboxAddress?: string } }>(settingsResponse)
      settingsRows.push({ id: expectId(body?.settings?.id, 'Owned inbox settings have an id'), organizationId })
      expect(body?.settings?.inboxAddress).toContain(`ops-${organizationId.slice(0, 8)}@`)
      await provideFixture({
        inboxAddress: body!.settings!.inboxAddress!,
        token: loginBody!.token!,
        organizationId,
        secondaryOrganizationId,
        trackSettings: (id, settingsOrganizationId) => settingsRows.push({ id, organizationId: settingsOrganizationId }),
      })
    } finally {
      try {
        if (tenantId) {
          await withClient(async (client) => {
            for (const settings of settingsRows) {
              await client.query('delete from inbox_settings where id = $1 and tenant_id = $2 and organization_id = $3', [
                settings.id, tenantId, settings.organizationId,
              ])
            }
          })
        }
      } finally {
        await deleteUserIfExists(request, administratorToken, userId)
        await deleteRoleIfExists(request, administratorToken, roleId)
        await deleteOrganizationIfExists(request, administratorToken, secondaryOrganizationId)
        await deleteOrganizationIfExists(request, administratorToken, organizationId)
        await deleteGeneralEntityIfExists(request, administratorToken, '/api/directory/tenants', tenantId)
      }
    }
  },
})

export async function expectTextInsideHorizontalViewport(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible()
  const bounds = await locator.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    let left = 0
    let right = window.innerWidth
    let ancestor: Element | null = element
    while (ancestor) {
      if (/(auto|scroll|hidden|clip)/.test(window.getComputedStyle(ancestor).overflowX)) {
        const rect = ancestor.getBoundingClientRect()
        left = Math.max(left, rect.left)
        right = Math.min(right, rect.right)
      }
      ancestor = ancestor.parentElement
    }
    return {
      left,
      right,
      rects: Array.from(range.getClientRects()).filter((rect) => rect.width > 0).map((rect) => ({
        left: rect.left,
        right: rect.right,
      })),
    }
  })
  expect(bounds.rects.length).toBeGreaterThan(0)
  for (const rect of bounds.rects) {
    expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1)
    expect(rect.right).toBeLessThanOrEqual(bounds.right + 1)
  }
}
