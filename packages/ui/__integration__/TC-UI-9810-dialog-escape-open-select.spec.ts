import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

function isoDayFromToday(daysAhead: number): string {
  const date = new Date(Date.now() + daysAhead * 86_400_000)
  return date.toISOString().slice(0, 10)
}

test.describe('TC-UI-9810: Escape inside an open select closes only the select and preserves dialog edits', () => {
  test('AdjustmentDialog Kind select: 1st Escape closes only the select with edits preserved, 2nd Escape closes the dialog', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = Date.now()
    const draftLabel = `QA Escape Draft ${suffix}`
    let orderId: string | null = null

    try {
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: {
          currencyCode: 'USD',
          lines: [{ currencyCode: 'USD', name: `Escape Item ${suffix}`, quantity: 1, unitPriceNet: 100, unitPriceGross: 100 }],
        },
      })
      expect(orderRes.status()).toBe(201)
      const orderBody = await readJsonSafe<{ id?: unknown }>(orderRes)
      orderId = expectId(orderBody?.id, 'Expected order id')

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })

      const adjustmentsTab = page.getByRole('button', { name: 'Adjustments', exact: true })
      await expect(adjustmentsTab).toBeVisible()
      await adjustmentsTab.click()

      const addAdjustmentButton = page.getByRole('button', { name: 'Add adjustment', exact: true }).first()
      await expect(addAdjustmentButton).toBeVisible()
      await addAdjustmentButton.click()

      const dialog = page.getByRole('dialog', { name: 'Add adjustment' })
      await expect(dialog).toBeVisible()

      const labelInput = dialog.locator('[data-crud-field-id="label"] input')
      const amountInput = dialog.locator('[data-crud-field-id="amountNet"] input')
      await expect(labelInput).toBeVisible()
      await labelInput.fill(draftLabel)
      await amountInput.fill('42')

      const kindTrigger = dialog.locator('[data-crud-field-id="kind"] [role="combobox"]')
      await expect(kindTrigger).toBeVisible()
      await expect(kindTrigger).toBeEnabled()
      await kindTrigger.click()

      const listbox = page.getByRole('listbox')
      await expect(listbox).toBeVisible()

      // First Escape closes only the open Select popup and keeps dialog + edits intact.
      await page.keyboard.press('Escape')
      await expect(listbox).toBeHidden()
      await expect(dialog).toBeVisible()
      await expect(labelInput).toHaveValue(draftLabel)
      await expect(amountInput).toHaveValue('42')

      // Second Escape closes the dialog.
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()

      // Selecting an option and immediately pressing Escape closes the dialog without getting stuck on exit animation.
      await addAdjustmentButton.click()
      await expect(dialog).toBeVisible()
      await expect(kindTrigger).toBeVisible()
      await kindTrigger.click()
      await expect(listbox).toBeVisible()
      await page.getByRole('option', { name: 'Discount' }).click()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('Recurring schedule dialog Frequency select: 1st Escape closes only the select with edits preserved, 2nd Escape closes the dialog', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = Date.now()
    let orderId: string | null = null

    try {
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: {
          currencyCode: 'USD',
          lines: [{ currencyCode: 'USD', name: `Recurring Escape Item ${suffix}`, quantity: 1, unitPriceNet: 100, unitPriceGross: 100 }],
          recurrence: { frequency: 'monthly', startsOn: isoDayFromToday(20), periodCount: 6 },
        },
      })
      expect(orderRes.status()).toBe(201)
      const orderBody = await readJsonSafe<{ id?: unknown }>(orderRes)
      orderId = expectId(orderBody?.id, 'Expected order id')

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })

      const editScheduleButton = page.getByTestId('sales-recurrence-edit')
      await expect(editScheduleButton).toBeVisible()
      await editScheduleButton.click()

      const dialog = page.getByRole('dialog', { name: 'Recurring schedule' })
      await expect(dialog).toBeVisible()

      const periodCount = dialog.getByTestId('sales-recurrence-period-count')
      await expect(periodCount).toHaveValue('6')
      await periodCount.fill('9')

      const frequencyTrigger = dialog.getByTestId('sales-recurrence-frequency')
      await frequencyTrigger.click()

      const listbox = page.getByRole('listbox')
      await expect(listbox).toBeVisible()

      // First Escape closes only the Frequency list and keeps the dialog + edited period count.
      await page.keyboard.press('Escape')
      await expect(listbox).toBeHidden()
      await expect(dialog).toBeVisible()
      await expect(periodCount).toHaveValue('9')

      // Second Escape closes the dialog.
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
