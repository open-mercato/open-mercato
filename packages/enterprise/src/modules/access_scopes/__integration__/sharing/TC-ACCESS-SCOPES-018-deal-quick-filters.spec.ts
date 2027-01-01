import { expect, test, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { DEAL_ENTITY, RelationshipTenant, type TenantUser } from '../helpers/relationshipTenant'
import { share } from '../helpers/recordShares'

/**
 * TC-ACCESS-SCOPES-018: deal quick filters (`accessScopeView`) on `/backend/customers/deals`.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 6, quick filter widget).
 * Verifies that the injected `accessScopeView` quick filter on the Deals list filters rows to
 * "Mine" or "Shared with me", synchronizes `?accessScopeView=...` into the URL, and restores the
 * selection and filtered rows across a full page reload.
 */

async function signIn(page: Page, tenant: RelationshipTenant, user: TenantUser, baseURL: string | undefined): Promise<void> {
  const url = baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000'
  await acknowledgeGlobalNotices(page)
  await page.context().addCookies([
    { name: 'auth_token', value: user.token, url, httpOnly: true, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: tenant.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: tenant.organizationId, url, sameSite: 'Lax' },
  ])
}

async function selectQuickFilter(page: Page, optionName: RegExp): Promise<void> {
  const combobox = page.getByLabel(/^Assignment$/i)
  await expect(combobox, 'the injected Assignment quick filter combobox').toBeVisible({ timeout: 30_000 })
  await combobox.click()
  const option = page.getByRole('option', { name: optionName })
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()
}

test.describe('TC-ACCESS-SCOPES-018: deal quick filters', () => {
  test('filters deals by Mine and Shared with me and persists accessScopeView across reload', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'deal-quick-filters')
    try {
      const alice = await tenant.user('alice', ['customers.deals.view'])
      const bob = await tenant.user('bob', ['customers.deals.view'])
      const ownTitle = `QA relationship own ${tenant.marker}`
      const sharedTitle = `QA relationship shared ${tenant.marker}`

      await tenant.deal('own', alice.id)
      const sharedDealId = await tenant.deal('shared', bob.id)
      await tenant.setPolicy(DEAL_ENTITY, 'own', 'own')

      await share(tenant, tenant.admin.token, sharedDealId, 'user', alice.id, 'read')

      await signIn(page, tenant, alice, baseURL)
      await page.goto('/backend/customers/deals')

      // Initially both Alice's own deal and Bob's shared deal are visible
      await expect(page.getByText(ownTitle)).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(sharedTitle)).toBeVisible({ timeout: 30_000 })

      // Select "Mine" -> URL carries ?accessScopeView=mine, only Alice's deal is listed
      await selectQuickFilter(page, /^Mine$/i)
      await expect(page).toHaveURL(/[?&]accessScopeView=mine(?:&|$)/, { timeout: 15_000 })
      await expect(page.getByText(ownTitle)).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(sharedTitle)).toBeHidden({ timeout: 15_000 })

      // Reload preserves the URL query parameter and filtered table state
      await page.reload()
      await expect(page).toHaveURL(/[?&]accessScopeView=mine(?:&|$)/)
      await expect(page.getByText(ownTitle)).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(sharedTitle)).toBeHidden({ timeout: 15_000 })

      // Switch to "Shared with me" -> URL carries ?accessScopeView=shared, only Bob's shared deal is listed
      await selectQuickFilter(page, /^Shared with me$/i)
      await expect(page).toHaveURL(/[?&]accessScopeView=shared(?:&|$)/, { timeout: 15_000 })
      await expect(page.getByText(sharedTitle)).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(ownTitle)).toBeHidden({ timeout: 15_000 })
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })
})
