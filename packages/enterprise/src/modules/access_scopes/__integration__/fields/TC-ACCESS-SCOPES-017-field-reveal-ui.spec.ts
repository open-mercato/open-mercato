import { expect, test, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { DEAL_ENTITY, RelationshipTenant, type TenantUser } from '../helpers/relationshipTenant'
import { clearFieldPolicies, DEFAULT_MASK, revealFeature, SELLER_FEATURES, setFieldPolicy } from '../helpers/fieldPolicies'

/**
 * TC-ACCESS-SCOPES-017: field access in the browser.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 7, reveal and field policies UI).
 * Deal field binding from the test-only `access_scope_fixtures` module; every test in its own tenant.
 *
 * Covers: on the deals list a masked value renders through the replaceable masked-value renderer
 * with the access_scopes Reveal action (step 7.3-ui-adopt); revealing it shows the clear value, and
 * Escape closes the dialog. The field policies page saves a masked policy after previewing the mask.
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

test.describe('TC-ACCESS-SCOPES-017: field access UI', () => {
  test('a masked deal value on the list offers Reveal, which shows the clear value', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-reveal-ui')
    try {
      const rep = await tenant.user('rep', [...SELLER_FEATURES, revealFeature('value_amount')], null)
      await setFieldPolicy(tenant, 'value_amount', 'masked', { revealRequiresAction: true })
      const title = `QA reveal ui ${tenant.marker}`
      await tenant.create('/api/customers/deals', { title, valueAmount: 4321, valueCurrency: 'USD' })

      await signIn(page, tenant, rep, baseURL)
      await page.goto(`/backend/customers/deals?search=${encodeURIComponent(tenant.marker)}`)
      const row = page.getByRole('row').filter({ hasText: title })
      await expect(row, 'the deal is listed').toBeVisible({ timeout: 30_000 })
      await expect(row.locator('[data-record-access-masked]'), 'the value renders masked').toBeVisible()
      await expect(row).not.toContainText('4,321')
      await expect(row).not.toContainText('4321')

      const action = row.getByTestId('access-scopes-masked-value-reveal')
      await expect(action, 'the Reveal action sits on the masked value').toBeVisible()
      await expect(action).toHaveAccessibleName('Reveal value')
      await action.click()
      const dialog = page.getByTestId('access-scopes-field-reveal-dialog')
      await expect(dialog).toBeVisible()
      await expect(page, 'opening the dialog does not navigate to the deal').toHaveURL(/\/backend\/customers\/deals(\?|$)/)
      await dialog.getByTestId('field-reveal-submit').click()
      await expect(dialog.getByTestId('field-reveal-value-valueAmount'), 'the clear value').toContainText('4321', { timeout: 15_000 })
      await page.keyboard.press('Escape')
      await expect(dialog, 'Escape closes the dialog').toBeHidden()
      await expect(row.locator('[data-record-access-masked]'), 'the list keeps the mask').toBeVisible()
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('the field policies page saves a masked policy after previewing the mask', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-policy-ui')
    try {
      await signIn(page, tenant, tenant.admin, baseURL)
      await page.goto('/backend/access-scopes/fields')
      const edit = page.getByTestId('field-policy-edit-description')
      await expect(edit, 'the bound description field is listed').toBeVisible({ timeout: 30_000 })
      await edit.click()
      const dialog = page.getByTestId('field-policy-dialog')
      await expect(dialog).toBeVisible()
      await dialog.getByTestId('field-policy-access').click()
      await page.getByRole('option', { name: 'Masked' }).click()
      await dialog.getByTestId('field-policy-mask-kind').click()
      await page.getByRole('option', { name: 'Show the last characters' }).click()
      await dialog.locator('#field-policy-keep-last').fill('4')
      await dialog.locator('#field-policy-sample').fill('4111222233334444')
      await expect(dialog.getByTestId('field-policy-preview'), 'the live mask preview').toHaveText(`${DEFAULT_MASK}4444`)
      await dialog.getByTestId('field-policy-save').click()
      await expect(dialog, 'saving closes the dialog').toBeHidden({ timeout: 15_000 })

      await expect.poll(async () => {
        const response = await tenant.call('GET', `/api/access_scopes/field-policies?entityId=${encodeURIComponent(DEAL_ENTITY)}`)
        const body = await readJsonSafe<{ items?: Array<{ field: string; defaultAccess: string | null; maskRule: unknown }> }>(response)
        const item = body?.items?.find((entry) => entry.field === 'description')
        return item ? { defaultAccess: item.defaultAccess, maskRule: item.maskRule } : null
      }, { message: 'the policy is stored', timeout: 15_000 }).toEqual({ defaultAccess: 'masked', maskRule: { kind: 'keep_last', count: 4 } })
      await expect(page.getByTestId('field-policy-row-description')).toContainText('Masked')
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })
})
