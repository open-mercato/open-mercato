import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg, createOrganizationFixture, createRoleFixture, createUserFixture, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { dotSeparatedItemName, INTERACTIONS_PATH, localTimeAt, waitForCalendarLoaded } from './helpers/calendarFixtures'

async function createMultiOrgAdmin(request: APIRequestContext, input: { features: string[]; label: string }) {
  const adminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(adminToken)
  const stamp = randomUUID()
  const email = `calendar-${stamp}@example.com`
  const password = `Calendar-${stamp}!`
  const organizationIds: string[] = []
  let roleId: string | null = null
  let userId: string | null = null
  const cleanup = async () => {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
    for (const organizationId of organizationIds.reverse()) {
      await deleteOrganizationIfExists(request, adminToken, organizationId)
    }
  }
  try {
    for (const label of ['Home', 'Other']) {
      organizationIds.push(await createOrganizationFixture(request, adminToken, {
        tenantId, name: `QA Scoped Org ${input.label} ${label} ${stamp}`,
      }))
    }
    const [homeOrgId, otherOrgId] = organizationIds
    roleId = await createRoleFixture(request, adminToken, { tenantId, name: `calendar-${stamp}` })
    await setRoleAclFeatures(request, adminToken, { roleId, features: input.features, organizations: organizationIds })
    userId = await createUserFixture(request, adminToken, { email, password, organizationId: homeOrgId, roles: [roleId] })
    const token = await getAuthToken(request, email, password)
    return {
      token, userId, homeOrgId, otherOrgId, cleanup,
      openSession: async (page: Page, options: { selectedOrgId: string; locale: string }) => {
        const baseUrl = process.env.BASE_URL?.trim() || 'http://localhost:3000'
        const response = await page.request.post(`${baseUrl}/api/auth/login`, { form: { email, password } })
        expect(response.ok()).toBe(true)
        await page.context().addCookies([
          { name: 'om_selected_org', value: options.selectedOrgId, url: baseUrl },
          { name: 'om_selected_tenant', value: tenantId, url: baseUrl },
          { name: 'om_locale', value: options.locale, url: baseUrl },
        ])
        await acknowledgeGlobalNotices(page)
      },
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

test('TC-CAL-12726: calendar events and activity labels follow the organization switcher', async ({ page, request }) => {
  test.slow()
  const actor = await createMultiOrgAdmin(request, {
    features: ['customers.interactions.view', 'customers.interactions.manage', 'customers.settings.manage', 'customers.companies.view', 'customers.companies.manage', 'customers.people.view'],
    label: 'calendar-scope',
  })
  const cleanups: (() => Promise<unknown>)[] = []
  const stamp = randomUUID()
  const type = `qa-calendar-${stamp}`
  const dictionaryPath = '/api/customers/dictionaries/activity-types'

  try {
    const otherOrgId = expectId(actor.otherOrgId, 'second organization id')
    const entries = [
      { orgId: actor.homeOrgId, title: `Calendar A ${stamp}`, label: `Workshop A ${stamp}` },
      { orgId: otherOrgId, title: `Calendar B ${stamp}`, label: `Workshop B ${stamp}` },
    ]

    for (const entry of entries) {
      const options = { token: actor.token, selectedOrgId: entry.orgId }
      const dictionary = await apiRequestWithSelectedOrg(request, 'POST', dictionaryPath, {
        ...options,
        data: { value: type, label: entry.label },
      })
      expect(dictionary.status()).toBe(201)
      const dictionaryEntry = await readJsonSafe<{ id?: string; updatedAt?: string }>(dictionary)
      const dictionaryId = expectId(dictionaryEntry?.id, 'activity type id')
      cleanups.push(() => apiRequest(request, 'DELETE', `${dictionaryPath}/${dictionaryId}`, {
        token: actor.token,
        headers: {
          Cookie: `om_selected_org=${entry.orgId}`,
          ...(dictionaryEntry?.updatedAt ? { 'x-om-ext-optimistic-lock-expected-updated-at': dictionaryEntry.updatedAt } : {}),
        },
      }))

      const company = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        ...options,
        data: { displayName: `QA Calendar Company ${stamp}` },
      })
      expect(company.status()).toBe(201)
      const companyId = expectId((await readJsonSafe<{ id?: string }>(company))?.id, 'company id')
      cleanups.push(() => apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${companyId}`, options))

      const interaction = await apiRequestWithSelectedOrg(request, 'POST', INTERACTIONS_PATH, {
        ...options,
        data: {
          entityId: companyId,
          interactionType: type,
          title: entry.title,
          scheduledAt: localTimeAt(1, 10, 0).toISOString(),
          durationMinutes: 30,
          ownerUserId: actor.userId,
        },
      })
      expect(interaction.status()).toBe(201)
      const interactionId = expectId((await readJsonSafe<{ id?: string }>(interaction))?.id, 'interaction id')
      cleanups.push(() => apiRequestWithSelectedOrg(request, 'DELETE', `${INTERACTIONS_PATH}?id=${interactionId}`, options))
    }

    const [first, second] = entries
    await actor.openSession(page, { selectedOrgId: first.orgId, locale: 'en' })
    await page.goto('/backend/calendar')
    await waitForCalendarLoaded(page)
    const agenda = page.getByRole('radio', { name: 'Agenda', exact: true })
    await agenda.click()
    await expect(agenda).toBeChecked()
    await expect(page).toHaveURL(/[?&]view=agenda(?:&|$)/)
    const firstEvent = page.getByRole('button', { name: dotSeparatedItemName(first.title) })
    const secondEvent = page.getByRole('button', { name: dotSeparatedItemName(second.title) })
    await expect(firstEvent.getByText(first.label, { exact: true })).toBeVisible()
    await expect(secondEvent).toHaveCount(0)

    await page.getByRole('button', { name: /^Organization:/ }).first().click()
    await page.getByRole('button', { name: /^QA Scoped Org calendar-scope Other / }).click()
    await expect(page.getByRole('button', { name: /^Organization: QA Scoped Org calendar-scope Other / })).toBeVisible()

    await expect(agenda).toBeChecked()
    await expect(firstEvent).toHaveCount(0)
    await expect(secondEvent.getByText(second.label, { exact: true })).toBeVisible()
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
    await actor.cleanup()
  }
})
