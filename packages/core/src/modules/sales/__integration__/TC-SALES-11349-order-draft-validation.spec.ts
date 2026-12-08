import { expect, test, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

const missingLinesMessage = 'Add at least one line item before creating the order.'

async function addDraftLine(page: Page) {
  await page.getByRole('button', { name: 'Add item', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add line' })
  await dialog.getByRole('button', { name: 'Custom line' }).click()
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Draft service')
  await dialog.getByPlaceholder('0.00').fill('10.00')
  await dialog.getByRole('button', { name: 'Add item', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('row', { name: /Draft service/ })).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/sales/document-numbers', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { kind } = route.request().postDataJSON() as { kind: string }
    await route.fulfill({ json: { number: `QA-${kind}` } })
  })
  await login(page)
  await page.goto('/backend/sales/documents/create?kind=order')
  await expect(page.locator('[data-crud-field-id="documentNumber"]').getByRole('textbox')).toHaveValue(/\S/)
})

test('adding a draft line does not submit or invalidate the sales document', async ({ page }) => {
  const documentWrites: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && ['/api/sales/orders', '/api/sales/order-lines', '/api/sales/quotes'].includes(path)) {
      documentWrites.push(path)
    }
  })

  await addDraftLine(page)
  await expect(page.locator('[data-crud-form-error]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Quote', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Line Items' })).toBeHidden()
  await expect(page.locator('[data-crud-form-error]')).toHaveCount(0)
  expect(documentWrites).toEqual([])
})

for (const resolution of ['adding a line', 'switching to Quote'] as const) {
  test(`clears a real missing-lines rejection after ${resolution}`, async ({ page }) => {
    await page.getByRole('button', { name: 'Create', exact: true }).last().click()
    const linesError = page.locator('[data-crud-field-id="lines"]').getByRole('alert')
    await expect(linesError).toHaveText(missingLinesMessage)
    await expect(page.locator('[data-crud-form-error]')).toBeVisible()

    if (resolution === 'adding a line') {
      await addDraftLine(page)
    } else {
      await page.getByRole('button', { name: 'Quote', exact: true }).click()
    }

    await expect(linesError).toBeHidden()
    await expect(page.locator('[data-crud-form-error]')).toHaveCount(0)
  })
}
