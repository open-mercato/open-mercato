import { expect, test, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { DEAL_ENTITY, RelationshipTenant, type TenantUser } from '../helpers/relationshipTenant'
import { recordShares, SHARE_FEATURES } from '../helpers/recordShares'

/**
 * TC-ACCESS-SCOPES-014: the share dialog on a deal page.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 6, share dialog).
 * The deal owner holds only what the default `employee` role adds for sharing
 * (`access_scopes.record_shares.view` / `.share`) plus the deal features: no `auth.users.list`,
 * `staff.view` or `auth.roles.list`. Before step 6.2-fix the grantee picker searched the auth users
 * list and showed "no permission" for such a user; it now searches `/record-shares/grantees`.
 *
 * Covers: Escape closes the dialog, the grantee picker finds a colleague, Cmd/Ctrl+Enter shares,
 * the share appears in the list and in the API, Revoke removes it.
 */

const OWNER_FEATURES = ['customers.deals.view', 'customers.deals.manage', ...SHARE_FEATURES]

async function signIn(page: Page, tenant: RelationshipTenant, user: TenantUser, baseURL: string | undefined): Promise<void> {
  const url = baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000'
  await acknowledgeGlobalNotices(page)
  await page.context().addCookies([
    { name: 'auth_token', value: user.token, url, httpOnly: true, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: tenant.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: tenant.organizationId, url, sameSite: 'Lax' },
  ])
}

test.describe('TC-ACCESS-SCOPES-014: share dialog', () => {
  test('an employee-like owner shares a deal with a colleague through the picker and revokes it', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'share-dialog')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', ['customers.deals.view'])
      const deal = await tenant.deal('dialog share', alice.id)
      await tenant.setPolicy(DEAL_ENTITY, 'own', 'own')
      const search = `bob-${tenant.marker}`

      await expect.poll(async () => {
        const response = await tenant.call('GET', `/api/access_scopes/record-shares/grantees?kind=user&search=${encodeURIComponent(search)}`, undefined, alice.token)
        const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
        return (body?.items ?? []).map((item) => item.id)
      }, { message: 'the colleague is searchable for the sharer', timeout: 30_000 }).toEqual([bob.id])

      await signIn(page, tenant, alice, baseURL)
      await page.goto(`/backend/customers/deals/${deal}`)
      const action = page.getByTestId('access-scopes-deal-share')
      await expect(action, 'the Share action on the deal header').toBeVisible({ timeout: 30_000 })

      await action.click()
      const dialog = page.getByTestId('access-scopes-record-share-dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('record-share-empty')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog, 'Escape closes the dialog').toBeHidden()

      await action.click()
      await expect(dialog).toBeVisible()
      await dialog.getByRole('combobox').fill(search)
      const option = page.getByRole('option', { name: new RegExp(bob.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })
      await expect(option, 'the grantee picker lists the colleague').toBeVisible({ timeout: 15_000 })
      await option.click()
      await dialog.getByTestId('record-share-level-read').click()
      await page.keyboard.press('ControlOrMeta+Enter')

      const item = dialog.getByTestId('record-share-item')
      await expect(item, 'the share appears in the list').toHaveCount(1, { timeout: 15_000 })
      await expect(item).toContainText(bob.email)
      const stored = await recordShares(tenant, deal)
      expect(stored.map((share) => ({ granteeKind: share.granteeKind, granteeId: share.granteeId, access: share.access })))
        .toEqual([{ granteeKind: 'user', granteeId: bob.id, access: 'read' }])
      expect(await tenant.listIds('/api/customers/deals', bob.token, [deal]), 'the grantee sees the deal').toEqual([deal])

      await dialog.getByTestId(`record-share-revoke-${stored[0].id}`).click()
      await page.getByRole('button', { name: /^confirm$/i }).click()
      await expect(dialog.getByTestId('record-share-empty'), 'revoking empties the list').toBeVisible({ timeout: 15_000 })
      expect(await recordShares(tenant, deal)).toEqual([])
      expect(await tenant.listIds('/api/customers/deals', bob.token, [deal])).toEqual([])
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })
})
