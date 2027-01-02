import { randomUUID } from 'node:crypto'
import { expect, test, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-SALES-14052: Regression coverage for issue #14052.
 *
 * Ctrl+Enter must submit a `CrudForm` whose custom field definitions are still
 * loading, exactly like the enabled Save button. The definitions requested when
 * the dialog opens are held back until the tax rate is saved, so the single key
 * press always lands while they load, on a machine of any speed. Requests made
 * after the key press pass through, because the submit handler loads the
 * definitions itself to validate the custom fields.
 */
const collection = '/api/sales/tax-rates'

test('TC-SALES-14052: one Ctrl+Enter saves the tax rate while custom field definitions load', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const name = `Shortcut while loading ${stamp}`
  const code = `shortcut-${stamp}`
  const findSaved = async () => {
    const response = await apiRequest(request, 'GET', `${collection}?search=${stamp}&pageSize=100`, { token })
    expect(response.status()).toBe(200)
    const body = await readJsonSafe<{ items?: Array<{ id: string; name: string; code: string; rate: number | string }> }>(response)
    return (body?.items ?? []).filter((item) => item.code === code)
  }

  let releaseDefinitions = () => {}
  const definitionsReleased = new Promise<void>((resolve) => { releaseDefinitions = resolve })
  let shortcutPressed = false
  let heldRequests = 0
  const createRequests: Request[] = []

  try {
    await page.route('**/api/entities/definitions?**', async (route) => {
      const url = new URL(route.request().url())
      if (!shortcutPressed && url.searchParams.getAll('entityId').includes('sales.sales_tax_rate')) {
        heldRequests += 1
        await definitionsReleased
      }
      await route.continue()
    })
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && new URL(sent.url()).pathname === collection) createRequests.push(sent)
    })

    await login(page, 'admin')
    await page.goto('/backend/config/sales')
    await page.getByRole('button', { name: 'Add tax rate', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add tax rate', exact: true })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('textbox', { name: 'Name *', exact: true }).fill(name)
    await dialog.getByRole('textbox', { name: 'Code *', exact: true }).fill(code)
    const rateInput = dialog.getByRole('textbox', { name: 'Rate (%) *', exact: true })
    await rateInput.fill('7.5')
    await expect(rateInput).toHaveValue('7.5')

    await expect.poll(() => heldRequests).toBeGreaterThan(0)
    await expect(dialog.locator('form')).toHaveAttribute('aria-busy', 'true')
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()

    shortcutPressed = true
    await rateInput.press('Control+Enter')

    await expect.poll(() => createRequests.length, { message: 'the key press must send the create request', timeout: 8_000 }).toBe(1)
    await expect(dialog).toHaveCount(0)
    releaseDefinitions()

    const saved = await findSaved()
    expect(saved).toHaveLength(1)
    expectId(saved[0].id, 'the saved tax rate has an id')
    expect(saved[0].name).toBe(name)
    expect(Number(saved[0].rate)).toBe(7.5)
    expect(createRequests).toHaveLength(1)
  } finally {
    releaseDefinitions()
    await Promise.allSettled(createRequests.map((sent) => sent.response()))
    for (const item of await findSaved()) {
      const removed = await apiRequest(request, 'DELETE', `${collection}?id=${item.id}`, { token })
      expect(removed.status(), 'owned tax rate cleanup').toBe(200)
    }
  }
})
