import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createAccountFixture, createAccountTypeFixture } from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

const EXPECTED_REFUSAL_MESSAGE =
  'Change the sales invoice posting settings or disable posting before deleting this account.'

test.describe('TC-GL-018: ledger account delete refusal message', () => {
  test('shows the server 409 refusal explanation when deleting an account used in invoice posting settings', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow()
    const fixture = await createLedgerBrowserFixture(request, baseURL)
    let accountTypeId: string | null = null
    let receivableAccountId: string | null = null
    let vatAccountId: string | null = null
    let unusedAccountId: string | null = null

    try {
      const { scope, token, headers } = fixture
      accountTypeId = await createAccountTypeFixture(
        request,
        token,
        { ...scope, number: '200', name: 'QA Delete Refusal Receivables', normalBalance: 'DEBIT' },
        { headers },
      )
      receivableAccountId = await createAccountFixture(
        request,
        token,
        { ...scope, accountTypeId, number: '200-10', description: 'QA Receivable in posting settings' },
        { headers },
      )
      vatAccountId = await createAccountFixture(
        request,
        token,
        { ...scope, accountTypeId, number: '200-20', description: 'QA Output VAT in posting settings' },
        { headers },
      )
      unusedAccountId = await createAccountFixture(
        request,
        token,
        { ...scope, accountTypeId, number: '200-30', description: 'QA Unused deletable account' },
        { headers },
      )

      const saveSettings = await apiRequest(request, 'PUT', '/api/ledger_invoices/settings', {
        token,
        headers,
        data: {
          receivableAccountId,
          vatOutputAccountId: vatAccountId,
          roundingAccountId: null,
          postingEnabled: true,
          updatedAt: null,
        },
      })
      expect(saveSettings.status(), 'saving sales invoice posting settings should return 200').toBe(200)

      await fixture.login(page, ['ledger.accounts.view', 'ledger.accounts.manage'])
      await page.goto('/backend/ledger/accounts')

      const main = page.getByRole('main')
      const receivableRow = main.getByRole('row', { name: /QA Receivable in posting settings/ })
      await expect(receivableRow).toBeVisible({ timeout: 15_000 })

      await receivableRow.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()

      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toBeVisible()
      const [deleteResponse] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/ledger/accounts' &&
            response.request().method() === 'DELETE',
        ),
        dialog.getByRole('button', { name: 'Confirm', exact: true }).click(),
      ])

      expect(deleteResponse.status()).toBe(409)
      await expect(page.getByText(EXPECTED_REFUSAL_MESSAGE)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Could not delete this account')).toHaveCount(0)
      await expect(receivableRow).toBeVisible()

      // Verify deleting an unreferenced account still succeeds cleanly.
      const unusedRow = main.getByRole('row', { name: /QA Unused deletable account/ })
      await expect(unusedRow).toBeVisible()
      await unusedRow.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
      const confirmUnusedDialog = page.getByRole('alertdialog')
      await expect(confirmUnusedDialog).toBeVisible()
      const [deleteUnusedResponse] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/ledger/accounts' &&
            response.request().method() === 'DELETE',
        ),
        confirmUnusedDialog.getByRole('button', { name: 'Confirm', exact: true }).click(),
      ])
      expect(deleteUnusedResponse.status()).toBe(200)
      await expect(page.getByText('Account deleted')).toBeVisible({ timeout: 10_000 })
      await expect(unusedRow).toHaveCount(0)
      unusedAccountId = null
    } finally {
      await withClient((client) =>
        client.query('delete from module_configs where module_id = $1 and tenant_id = $2', [
          'ledger_invoices',
          fixture.scope.tenantId,
        ]),
      )
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/ledger/accounts', unusedAccountId, {
        headers: fixture.headers,
      })
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/ledger/accounts', receivableAccountId, {
        headers: fixture.headers,
      })
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/ledger/accounts', vatAccountId, {
        headers: fixture.headers,
      })
      await deleteGeneralEntityIfExists(request, fixture.token, '/api/ledger/account-types', accountTypeId, {
        headers: fixture.headers,
      })
      await fixture.cleanup()
    }
  })
})
