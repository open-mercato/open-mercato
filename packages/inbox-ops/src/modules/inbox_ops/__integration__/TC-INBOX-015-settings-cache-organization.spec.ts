import { expect } from '@playwright/test'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { test } from './helpers/mobileEmptyState'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'inbox_ops'],
}

test.use({ withSecondOrganization: true })

test('TC-INBOX-015: warm settings responses remain in the selected authorized organization', async ({ page, inboxScope }) => {
  const secondOrganizationId = expectId(inboxScope.secondaryOrganizationId, 'Second owned organization exists')
  const settingsByOrganization = new Map<string, { id: string; inboxAddress: string }>()
  for (const organizationId of [inboxScope.organizationId, secondOrganizationId, inboxScope.organizationId, secondOrganizationId]) {
    const response = await apiRequestWithSelectedOrg(page.request, 'GET', '/api/inbox_ops/settings', {
      token: inboxScope.token,
      selectedOrgId: organizationId,
    })
    expect(response.status()).toBe(200)
    const body = await readJsonSafe<{ settings?: { id?: string; inboxAddress?: string } }>(response)
    const id = expectId(body?.settings?.id, 'Selected organization settings have an id')
    inboxScope.trackSettings(id, organizationId)
    const inboxAddress = body?.settings?.inboxAddress
    expect(inboxAddress).toContain(`ops-${organizationId.slice(0, 8)}@`)
    const settings = { id, inboxAddress: inboxAddress! }
    if (settingsByOrganization.has(organizationId)) {
      expect(settings).toEqual(settingsByOrganization.get(organizationId))
    } else {
      settingsByOrganization.set(organizationId, settings)
    }
  }
  expect(settingsByOrganization.get(inboxScope.organizationId)?.id).not.toBe(settingsByOrganization.get(secondOrganizationId)?.id)
  expect(settingsByOrganization.get(inboxScope.organizationId)?.inboxAddress).not.toBe(settingsByOrganization.get(secondOrganizationId)?.inboxAddress)
})
