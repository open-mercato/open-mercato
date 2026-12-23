import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isStandaloneIntegration } from '@open-mercato/core/helpers/integration/standaloneEnv'

export const integrationMeta = {
  dependsOnModules: ['perspectives', 'customers', 'auth'],
}

type SavedPerspective = { id?: string; name?: string; isDefault?: boolean }
type StateResponse = {
  perspectives?: SavedPerspective[]
  defaultPerspectiveId?: string | null
}

const PEOPLE_LIST_PATH = '/backend/customers/people'
const COMPANIES_LIST_PATH = '/backend/customers/companies'
const TABLE_ID = 'customers.people.list'

async function listUserViews(
  request: APIRequestContext,
  token: string,
  tableId: string,
): Promise<StateResponse> {
  const res = await apiRequest(request, 'GET', `/api/perspectives/${encodeURIComponent(tableId)}`, { token })
  expect(res.status(), 'load user perspectives').toBe(200)
  return (await readJsonSafe<StateResponse>(res)) ?? {}
}

/**
 * TC-PERSP-DEFAULT-001 (#2036):
 * 1. "Set as default" is disabled with clear helper text when no personal saved view
 *    exists/is selected, and on shared/role views.
 * 2. Creating a personal view with "Set as default" checked (or toggling it on an
 *    active personal view) persists the default and restores that default view on
 *    page reload and navigation back even after switching to another view.
 */
test.describe('TC-PERSP-DEFAULT-001: Set as default clarity and persistence across reload/navigation', () => {
  test('UI: disables Set as default without a personal saved view and restores default view after switch + reload + navigation', async ({
    page,
    request,
  }) => {
    test.skip(isStandaloneIntegration(), 'Standalone smoke runs omit this monorepo-only Views panel default test.')
    test.slow()

    const stamp = randomUUID().slice(0, 8)
    const email = `qa-persp-default-${stamp}@example.com`
    const password = 'QaSecret123!'
    const defaultViewName = `QA Default View ${stamp}`
    const secondaryViewName = `QA Secondary View ${stamp}`
    const sharedViewName = `QA Shared Role View ${stamp}`

    let adminToken: string | null = null
    let userToken: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let adminSharedPersonalId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { organizationId } = getTokenContext(adminToken)

      roleId = await createRoleFixture(request, adminToken, { name: `TC-PERSP-DEFAULT-001 Role ${stamp}` })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      await setUserAclVisibility(request, adminToken, {
        userId,
        features: ['customers.people.view', 'customers.companies.view', 'perspectives.use'],
        organizations: [organizationId],
      })

      userToken = await getAuthToken(request, email, password)
      await setAuthSessionCookies(page, userToken, { locale: 'en' })

      // 1. Fresh user with zero saved views: "Set as default" must be disabled with helper text.
      await page.goto(PEOPLE_LIST_PATH, { waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})

      await page.getByTestId('data-table-open-views-sidebar').first().click()
      await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()

      const setAsDefault = page.getByRole('checkbox', { name: 'Set as default' })
      await expect(setAsDefault).toBeDisabled()
      await expect(setAsDefault).not.toBeChecked()
      await expect(page.getByText('Create or select a saved view before setting it as default.')).toBeVisible()

      // 2. Entering "New" mode enables "Set as default" and hides the helper text.
      await page.getByRole('button', { name: 'New', exact: true }).click()
      await expect(setAsDefault).toBeEnabled()
      await expect(page.getByText('Create or select a saved view before setting it as default.')).toHaveCount(0)

      // Create Default View with "Set as default" checked.
      await setAsDefault.click()
      await expect(setAsDefault).toBeChecked()
      await page.getByPlaceholder('View name...').fill(defaultViewName)

      const createDefaultResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/perspectives/${TABLE_ID}`,
      )
      await page.getByRole('button', { name: 'Create view' }).click()
      expect((await createDefaultResponse).status()).toBe(200)

      const defaultChipButton = page.locator('[data-active]').getByRole('button', { name: defaultViewName, exact: true })
      await expect(defaultChipButton).toHaveAttribute('aria-current', 'true')
      await expect(setAsDefault).toBeEnabled()
      await expect(setAsDefault).toBeChecked()

      // 3. Create Secondary View (NOT default) — becomes active in-session.
      await page.getByRole('button', { name: 'New', exact: true }).click()
      await expect(setAsDefault).toBeEnabled()
      await expect(setAsDefault).not.toBeChecked()
      await page.getByPlaceholder('View name...').fill(secondaryViewName)

      const createSecondaryResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/perspectives/${TABLE_ID}`,
      )
      await page.getByRole('button', { name: 'Create view' }).click()
      expect((await createSecondaryResponse).status()).toBe(200)

      const secondaryChipButton = page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true })
      await expect(secondaryChipButton).toHaveAttribute('aria-current', 'true')
      await expect(setAsDefault).toBeEnabled()
      await expect(setAsDefault).not.toBeChecked()

      // Verify server persisted defaultViewName as defaultPerspectiveId.
      const serverState = await listUserViews(request, userToken, TABLE_ID)
      const defaultViewRecord = (serverState.perspectives ?? []).find((p) => p.name === defaultViewName)
      expect(defaultViewRecord?.id).toBeTruthy()
      expect(serverState.defaultPerspectiveId).toBe(defaultViewRecord?.id)

      // 4. Reload while Secondary View is active -> Default View must be restored!
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
      await page.getByTestId('data-table-open-views-sidebar').first().click()
      await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()

      await expect(
        page.locator('[data-active]').getByRole('button', { name: defaultViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')
      await expect(
        page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }),
      ).not.toHaveAttribute('aria-current', 'true')
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).toBeChecked()

      // 5. Switch to Secondary View in-session, navigate away to Companies, and return -> Default View must open!
      await page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }).click()
      await expect(
        page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')

      await page.goto(COMPANIES_LIST_PATH, { waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})

      await page.goto(PEOPLE_LIST_PATH, { waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
      await page.getByTestId('data-table-open-views-sidebar').first().click()
      await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()

      await expect(
        page.locator('[data-active]').getByRole('button', { name: defaultViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).toBeChecked()

      // 5b. Toggle "Set as default" directly on an existing saved view (Secondary View),
      //     switch back to Default View, and reload -> Secondary View must now be restored!
      await page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }).click()
      await expect(
        page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).not.toBeChecked()

      const promoteSecondaryResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/perspectives/${TABLE_ID}`,
      )
      await page.getByRole('checkbox', { name: 'Set as default' }).click()
      expect((await promoteSecondaryResponse).status()).toBe(200)
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).toBeChecked()

      await page.locator('[data-active]').getByRole('button', { name: defaultViewName, exact: true }).click()
      await expect(
        page.locator('[data-active]').getByRole('button', { name: defaultViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).not.toBeChecked()

      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
      await page.getByTestId('data-table-open-views-sidebar').first().click()
      await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
      await expect(
        page.locator('[data-active]').getByRole('button', { name: secondaryViewName, exact: true }),
      ).toHaveAttribute('aria-current', 'true')
      await expect(page.getByRole('checkbox', { name: 'Set as default' })).toBeChecked()

      // 6. Seed a shared role perspective for this user's role -> activating it disables "Set as default" with shared helper text.
      const seedRoleRes = await apiRequest(request, 'POST', `/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
        token: adminToken,
        data: {
          name: sharedViewName,
          settings: { pageSize: 25 },
          applyToRoles: [roleId],
          setRoleDefault: false,
          createOnly: true,
        },
      })
      expect(seedRoleRes.status(), 'seed role perspective').toBe(200)
      const seedRoleBody = await readJsonSafe<{ perspective?: { id?: string } }>(seedRoleRes)
      adminSharedPersonalId = seedRoleBody?.perspective?.id ?? null

      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
      await page.getByTestId('data-table-open-views-sidebar').first().click()
      await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()

      const sharedChipButton = page.locator('[data-active]').getByRole('button', { name: sharedViewName, exact: true })
      await expect(sharedChipButton).toBeVisible()
      await sharedChipButton.click()
      await expect(sharedChipButton).toHaveAttribute('aria-current', 'true')

      const checkboxOnShared = page.getByRole('checkbox', { name: 'Set as default' })
      await expect(checkboxOnShared).toBeDisabled()
      await expect(checkboxOnShared).not.toBeChecked()
      await expect(
        page.getByText('Shared views cannot be set as your personal default directly. Clone this view to save a personal copy first.'),
      ).toBeVisible()
    } finally {
      if (userToken) {
        const remaining = await apiRequest(request, 'GET', `/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
          token: userToken,
        }).catch(() => null)
        if (remaining?.ok()) {
          const body = await readJsonSafe<StateResponse>(remaining)
          for (const view of body?.perspectives ?? []) {
            if (!view.id) continue
            await apiRequest(
              request,
              'DELETE',
              `/api/perspectives/${encodeURIComponent(TABLE_ID)}/${encodeURIComponent(view.id)}`,
              { token: userToken },
            ).catch(() => {})
          }
        }
      }
      if (adminToken && adminSharedPersonalId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/perspectives/${encodeURIComponent(TABLE_ID)}/${encodeURIComponent(adminSharedPersonalId)}`,
          { token: adminToken },
        ).catch(() => {})
      }
      if (adminToken && roleId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${encodeURIComponent(roleId)}`,
          { token: adminToken },
        ).catch(() => {})
      }
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
