import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['planner', 'dictionaries'],
}

const REASON_DICTIONARY_KEY = 'planner.unavailability-reasons.staff'

test.describe('TC-STAFF-11808: Leave request seeded unavailability reasons localization', () => {
  test('localizes seeded default reasons in Polish and English while preserving custom labels verbatim', async ({ page, request }) => {
    const bootstrap = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(bootstrap)
    const marker = `qa11808-staff-${randomUUID().slice(0, 8)}`
    const password = `QaStaff1!${marker}`
    const customReason = `Custom Leave ${marker}`

    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, bootstrap, {
        tenantId,
        name: `${marker} Org`,
      })
      roleId = await createRoleFixture(request, bootstrap, {
        tenantId,
        name: `${marker}-role`,
      })
      await setRoleAclFeatures(request, bootstrap, {
        roleId,
        organizations: [organizationId],
        features: [
          'staff.leave_requests.view',
          'staff.leave_requests.manage',
          'staff.leave_requests.send',
          'staff.team_members.view',
          'dictionaries.view',
          'dictionaries.manage',
        ],
      })

      const email = `${marker}@example.com`
      userId = await createUserFixture(request, bootstrap, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })

      const actorToken = await getAuthToken(request, email, password)

      // Ensure the unavailability reasons dictionary and entries exist in this isolated org.
      const dictListResponse = await apiRequestWithSelectedOrg(request, 'GET', '/api/dictionaries', {
        token: actorToken,
        selectedOrgId: organizationId,
      })
      expect(dictListResponse.status(), 'GET /api/dictionaries').toBe(200)
      const dictListBody = await readJsonSafe<{ items?: Array<{ id?: string; key?: string }> }>(dictListResponse)
      let dictionaryId = dictListBody?.items?.find((item) => item.key === REASON_DICTIONARY_KEY)?.id ?? null

      if (!dictionaryId) {
        const createDictResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/dictionaries', {
          token: actorToken,
          selectedOrgId: organizationId,
          data: { key: REASON_DICTIONARY_KEY, name: 'Staff unavailability reasons' },
        })
        expect(createDictResponse.status(), 'POST /api/dictionaries').toBe(201)
        dictionaryId = expectId(
          (await readJsonSafe<{ id?: string }>(createDictResponse))?.id,
          'Created dictionary ID',
        )
      }

      const existingEntriesRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/dictionaries/${dictionaryId}/entries`,
        { token: actorToken, selectedOrgId: organizationId },
      )
      expect(existingEntriesRes.status(), 'GET dictionary entries').toBe(200)
      const existingValues = new Set(
        ((await readJsonSafe<{ items?: Array<{ value?: string }> }>(existingEntriesRes))?.items ?? [])
          .map((item) => (item.value ?? '').trim().toLowerCase()),
      )

      // Seed defaults (including legacy 'Sick off' if neither 'Sick leave' nor 'Sick off' is present) + custom reason.
      const entriesToEnsure = [
        ...(existingValues.has('sick leave') || existingValues.has('sick off') ? [] : ['Sick off']),
        'Holidays',
        'Work from home',
        'Unspecified',
        customReason,
      ]
      for (const value of entriesToEnsure) {
        if (existingValues.has(value.toLowerCase())) continue
        const createEntryRes = await apiRequestWithSelectedOrg(
          request,
          'POST',
          `/api/dictionaries/${dictionaryId}/entries`,
          {
            token: actorToken,
            selectedOrgId: organizationId,
            data: { value, label: value },
          },
        )
        expect(createEntryRes.status(), `POST dictionary entry ${value}`).toBe(201)
      }

      // 1. Verify Polish UI
      await setAuthSessionCookies(page, actorToken, { locale: 'pl' })
      await page.goto('/backend/staff/leave-requests/create', { waitUntil: 'domcontentloaded' })
      await expect(page.locator('html')).toHaveAttribute('lang', 'pl')

      const plTrigger = page.getByRole('combobox').filter({ hasText: 'Wybierz powód' })
      await expect(plTrigger).toBeVisible()
      await plTrigger.click()

      const plListbox = page.getByRole('listbox')
      await expect(plListbox.getByRole('option', { name: 'Zwolnienie lekarskie', exact: true })).toBeVisible()
      await expect(plListbox.getByRole('option', { name: 'Urlop', exact: true })).toBeVisible()
      await expect(plListbox.getByRole('option', { name: 'Praca zdalna', exact: true })).toBeVisible()
      await expect(plListbox.getByRole('option', { name: 'Nieokreślony', exact: true })).toBeVisible()
      await expect(plListbox.getByRole('option', { name: customReason, exact: true })).toBeVisible()

      await expect(plListbox.getByRole('option', { name: 'Sick off', exact: true })).toHaveCount(0)
      await expect(plListbox.getByRole('option', { name: 'Holidays', exact: true })).toHaveCount(0)
      await expect(plListbox.getByRole('option', { name: 'Work from home', exact: true })).toHaveCount(0)
      await expect(plListbox.getByRole('option', { name: 'Unspecified', exact: true })).toHaveCount(0)
      await page.keyboard.press('Escape')

      // 2. Verify English UI (legacy 'Sick off' still renders as 'Sick leave')
      await setAuthSessionCookies(page, actorToken, { locale: 'en' })
      await page.goto('/backend/staff/leave-requests/create', { waitUntil: 'domcontentloaded' })
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')

      const enTrigger = page.getByRole('combobox').filter({ hasText: 'Select a reason' })
      await expect(enTrigger).toBeVisible()
      await enTrigger.click()

      const enListbox = page.getByRole('listbox')
      await expect(enListbox.getByRole('option', { name: 'Sick leave', exact: true })).toBeVisible()
      await expect(enListbox.getByRole('option', { name: 'Holidays', exact: true })).toBeVisible()
      await expect(enListbox.getByRole('option', { name: 'Work from home', exact: true })).toBeVisible()
      await expect(enListbox.getByRole('option', { name: 'Unspecified', exact: true })).toBeVisible()
      await expect(enListbox.getByRole('option', { name: customReason, exact: true })).toBeVisible()
      await expect(enListbox.getByRole('option', { name: 'Sick off', exact: true })).toHaveCount(0)
    } finally {
      if (userId) {
        await apiRequest(request, 'DELETE', `/api/auth/users?id=${userId}`, { token: bootstrap }).catch(() => {})
      }
      if (roleId) {
        await apiRequest(request, 'DELETE', `/api/auth/roles?id=${roleId}`, { token: bootstrap }).catch(() => {})
      }
      if (organizationId) {
        await apiRequest(request, 'DELETE', '/api/directory/organizations', {
          token: bootstrap,
          data: { id: organizationId },
        }).catch(() => {})
      }
    }
  })
})
