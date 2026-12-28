import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['sales', 'auth', 'directory'] }

const missingLinesMessage = 'Add at least one line item before creating the order.'

test('TC-SALES-12420: highlights the single missing-lines hint in place without repeating it on submit', async ({ page }) => {
  await page.route('**/api/sales/document-numbers', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { kind } = route.request().postDataJSON() as { kind: string }
    await route.fulfill({ json: { number: `QA-${kind}` } })
  })

  await login(page, 'admin')
  await page.request.get('/api/auth/locale?locale=en&redirect=/backend/sales/documents/create?kind=order', {
    maxRedirects: 0,
  })
  await page.goto('/backend/sales/documents/create?kind=order')
  await expect(page.locator('[data-crud-field-id="documentNumber"]').getByRole('textbox')).toHaveValue(/\S/)

  const linesField = page.locator('[data-crud-field-id="lines"]')
  await expect(linesField).toBeVisible()

  // Before submit: the hint appears once as a muted hint, not duplicated in the empty state and not an alert
  await expect(page.getByText(missingLinesMessage, { exact: true })).toHaveCount(1)
  await expect(linesField.getByRole('alert')).toHaveCount(0)

  // Click Create without items: the single existing hint turns into an alert in place, and the card gets an error outline
  await page.getByRole('button', { name: 'Create', exact: true }).last().click()

  await expect(page.getByText(missingLinesMessage, { exact: true })).toHaveCount(1)
  const alert = linesField.getByRole('alert')
  await expect(alert).toHaveCount(1)
  await expect(alert).toHaveText(missingLinesMessage)
  await expect(alert).toHaveClass(/text-status-error-text/)

  const groupCard = linesField.locator('xpath=ancestor::div[contains(@class, "rounded-lg") and contains(@class, "bg-card")][1]')
  await expect(groupCard).toHaveClass(/border-status-error-border/)

  // Recovery: adding a line item clears both the alert and the card error border
  await linesField.getByRole('button', { name: 'Add item', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add line' })
  await dialog.getByRole('button', { name: 'Custom line' }).click()
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Recovery item')
  await dialog.getByPlaceholder('0.00').fill('15.00')
  await dialog.getByRole('button', { name: 'Add item', exact: true }).click()
  await expect(dialog).toBeHidden()

  await expect(linesField.getByRole('alert')).toHaveCount(0)
  await expect(groupCard).not.toHaveClass(/border-status-error-border/)
})
