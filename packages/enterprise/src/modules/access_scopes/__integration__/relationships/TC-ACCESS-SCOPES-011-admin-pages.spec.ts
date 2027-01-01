import { expect, test, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { DEAL_ENTITY, RelationshipTenant } from '../helpers/relationshipTenant'

/**
 * TC-ACCESS-SCOPES-011: access scopes admin pages in the browser.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 3 and Phase 5 UI).
 * Step 5.4 found that the user and role widgets were registered on a spot id CrudForm never
 * publishes, which unit tests rendering the widgets directly could not catch. This spec opens the
 * real edit pages and the Record visibility settings page as a tenant administrator, in its own
 * tenant because saving a visibility preset is tenant-wide.
 */

async function signIn(page: Page, tenant: RelationshipTenant, baseURL: string | undefined): Promise<void> {
  const url = baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000'
  await acknowledgeGlobalNotices(page)
  await page.context().addCookies([
    { name: 'auth_token', value: tenant.admin.token, url, httpOnly: true, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: tenant.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: tenant.organizationId, url, sameSite: 'Lax' },
  ])
}

test.describe('TC-ACCESS-SCOPES-011: admin pages', () => {
  test('user and role edit pages render the access scope groups; visibility page saves a preset', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'admin-ui')
    try {
      const member = await tenant.user('member', ['customers.deals.view'])
      const roleResponse = await tenant.call('POST', '/api/auth/roles', { name: `qa-access-scopes-ui-${tenant.marker}` })
      const roleBody = await readJsonSafe<{ id?: string }>(roleResponse)
      expect(roleResponse.status(), `POST /api/auth/roles: ${JSON.stringify(roleBody)}`).toBe(201)
      const roleId = expectId(roleBody?.id, 'role id')
      tenant.defer(async () => { await tenant.call('DELETE', `/api/auth/roles?id=${roleId}`) })

      await signIn(page, tenant, baseURL)

      await page.goto(`/backend/users/${member.id}/edit`)
      await expect(page.getByText('Access scope', { exact: true }).first(), 'the user Limit scope group').toBeVisible({ timeout: 30_000 })
      await expect(page.getByText('Reporting line', { exact: true }).first(), 'the user reporting line group').toBeVisible()

      await page.goto(`/backend/roles/${roleId}/edit`)
      await expect(page.getByText('Access scope', { exact: true }).first(), 'the role Limit scope group').toBeVisible({ timeout: 30_000 })

      await page.goto('/backend/access-scopes/visibility')
      const card = page.getByTestId(`visibility-policy-${DEAL_ENTITY}`)
      await expect(card).toBeVisible({ timeout: 30_000 })
      await expect(card.getByText('Default: all records')).toBeVisible()
      await card.getByTestId('visibility-read-preset').click()
      await page.getByRole('option', { name: 'Own only', exact: true }).click()
      await card.getByTestId('visibility-save').click()
      await expect(page.getByText('Visibility policy saved.').first()).toBeVisible()
      await expect(card.getByText('Policy set')).toBeVisible()

      const stored = await tenant.call('GET', `/api/access_scopes/visibility-policies?entityId=${encodeURIComponent(DEAL_ENTITY)}`)
      const storedBody = await readJsonSafe<{ items?: Array<{ entityId: string; readPreset: string; configured: boolean }> }>(stored)
      expect(storedBody?.items?.find((item) => item.entityId === DEAL_ENTITY)).toMatchObject({ readPreset: 'own', configured: true })
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })
})
