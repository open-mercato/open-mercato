import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ordersPath, readOrder, readSalesRecords, test, undoPath, waitForWrite } from './helpers/orderUndoFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs', 'customers'] }

const statusesPath = '/api/sales/order-statuses'
const statusButton = (page: Page) => page.getByRole('main').getByRole('button', { name: /^Status .+ Edit$/ })

async function changeOrderStatus(page: Page, label: string) {
  const main = page.getByRole('main')
  await statusButton(page).click()
  await main.getByRole('link', { name: 'Manage statuses', exact: true })
    .locator('../..').getByRole('combobox').click()
  await page.getByRole('option', { name: label, exact: true }).click()
  const [saved] = await Promise.all([
    waitForWrite(page, ordersPath, 'PUT'),
    main.getByRole('button', { name: /^Save\b/ }).click(),
  ])
  expect(saved.status(), 'Save order status').toBe(200)
  await expect(statusButton(page)).toContainText(label)
}

test('TC-SALES-10567: Version History restores a canceled order with its original line and totals', async (
  { page, request, fixtures },
  testInfo,
) => {
  test.slow()
  const marker = 'Undo history ' + randomUUID()
  const companyId = await createCompanyFixture(request, fixtures.admin, marker)
  fixtures.own('/api/customers/companies', companyId)
  const channelId = await fixtures.create('/api/sales/channels', { name: marker, code: randomUUID() })
  const canceled = await fixtures.status(statusesPath, 'canceled', 'Canceled')
  const confirmed = await fixtures.status(statusesPath, 'confirmed', 'Confirmed')

  await login(page, 'admin')
  await page.goto('/backend/sales/documents/create?kind=order')
  const main = page.getByRole('main')
  await main.getByRole('combobox', { name: /Search customers/ }).fill(marker)
  await page.getByRole('option', { name: new RegExp(marker) }).click()
  await main.getByRole('combobox', { name: 'Sales channel', exact: true }).fill(marker)
  await page.getByRole('option', { name: new RegExp(marker) }).click()

  await main.getByRole('button', { name: 'Add item', exact: true }).first().click()
  const line = page.getByRole('dialog', { name: 'Add line' })
  await line.getByRole('button', { name: /Custom line/ }).click()
  await line.getByLabel('Name', { exact: false }).fill(marker)
  await line.getByPlaceholder('0.00').fill('10')
  await line.getByRole('textbox', { name: 'Quantity', exact: true }).fill('1')
  await line.getByRole('button', { name: 'Add item', exact: true }).click()
  await expect(line).toBeHidden()

  const [created] = await Promise.all([
    waitForWrite(page, ordersPath, 'POST'),
    main.getByRole('button', { name: 'Create', exact: true }).first().click(),
  ])
  expect(created.status(), 'Create the order through the browser').toBe(201)
  const body = await created.json() as { id?: string }
  const orderId = expectId(body.id, 'Created order ID')
  fixtures.own(ordersPath, orderId)
  await expect(page).toHaveURL(new RegExp('/' + orderId + '(?:\\?kind=order)?$'))

  await changeOrderStatus(page, canceled.label)
  const readLines = async () => {
    const records = await readSalesRecords(request, fixtures.admin, '/api/sales/order-lines?orderId=' + orderId)
    return records.map(({ created_at, updated_at, ...line }) => line)
  }
  const taxRates = await readSalesRecords(request, fixtures.admin, '/api/sales/tax-rates?pageSize=100')
  const defaultTax = taxRates.find((entry) => entry.is_default === true || entry.isDefault === true)
  const defaultTaxRate = Number(defaultTax?.rate ?? 0)
  const expectedNetAmount = Number((10 / (1 + defaultTaxRate / 100)).toFixed(4))

  const before = await readOrder(request, fixtures.admin, orderId)
  const beforeLines = await readLines()
  expect(before).toMatchObject({
    customerEntityId: companyId, channelId, currencyCode: 'USD', status: 'canceled',
    statusEntryId: canceled.id, grandTotalNetAmount: expectedNetAmount, grandTotalGrossAmount: 10, outstandingAmount: 10,
  })
  expect(beforeLines).toHaveLength(1)

  await changeOrderStatus(page, confirmed.label)
  await page.getByRole('button', { name: 'Version History', exact: true }).click()
  const history = page.getByRole('dialog', { name: 'Version History' })
  const [undone] = await Promise.all([
    waitForWrite(page, undoPath, 'POST'),
    history.getByRole('button', { name: 'Undo last action', exact: true }).click(),
  ])
  expect(undone.status(), 'Restore the canceled status from Version History').toBe(200)
  await expect(history).toBeHidden()
  await expect(statusButton(page)).toContainText(canceled.label)
  await page.reload()
  await expect(statusButton(page)).toContainText(canceled.label)
  await expect(main.getByRole('row').filter({ hasText: marker })).toContainText('$10.00')
  await expect(main.getByRole('row', { name: /Grand total \(gross\)/ })).toContainText('$10.00')
  await expect(page.getByText('This change can no longer be undone because the order was changed afterwards.')).toBeHidden()

  const restored = await readOrder(request, fixtures.admin, orderId)
  expect(restored).toEqual({ ...before, updatedAt: restored.updatedAt })
  const restoredLines = await readLines()
  expect(restoredLines).toEqual(beforeLines)
  await page.screenshot({ path: testInfo.outputPath('restored-canceled-order.png') })
})
