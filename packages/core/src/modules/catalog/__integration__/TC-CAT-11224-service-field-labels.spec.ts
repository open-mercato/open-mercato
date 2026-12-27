import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['catalog'] }

const servicesPath = '/api/catalog/services'
const fieldControl = '[data-slot="input-wrapper"], [role="combobox"]'
const labels = ['Target', 'Label', 'Reference', 'Mode', 'Value', 'Default price', 'Currency']

function fieldWithLabel(page: Page, name: string) {
  return page.locator('label').filter({ has: page.getByText(name, { exact: true }) })
}

async function measureField(field: Locator, textSelector: string) {
  return field.evaluate((element, { textSelector, fieldControl }) => {
    const text = element.querySelector(textSelector)
    const control = element.querySelector(fieldControl)
    if (!text || !control) throw new Error('Expected a visible label and input in the field')
    const style = window.getComputedStyle(text)
    return {
      gap: control.getBoundingClientRect().top - text.getBoundingClientRect().bottom,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      color: style.color,
    }
  }, { textSelector, fieldControl })
}

async function checkFormLabels(page: Page) {
  const target = fieldWithLabel(page, 'Target')
  await target.getByRole('combobox').click()
  await page.getByRole('option', { name: 'Staff role', exact: true }).click()

  const titleField = page.locator('[data-crud-field-id="title"]')
  await expect(titleField.locator('label')).toBeVisible()
  const { gap: titleGap, ...titleTypography } = await measureField(titleField, 'label')
  expect(titleGap).toBeGreaterThan(0)

  for (const name of labels) {
    const field = fieldWithLabel(page, name)
    await expect(field.locator(fieldControl), name).toBeVisible()
    const { gap, ...typography } = await measureField(field, ':scope > span')
    expect.soft(typography, `${name} label typography`).toEqual(titleTypography)
    expect.soft(gap, `${name} label spacing`).toBeCloseTo(titleGap, 0)
  }
}

async function setEnglish(page: Page) {
  await login(page, 'admin')
  await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL(page.url()).origin }])
}

test('create service labels match other form fields on desktop', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await setEnglish(page)
  await page.goto('/backend/catalog/services/create')
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await checkFormLabels(page)
  if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('service-field-labels-create.png'), fullPage: true })
  }
})

test('edit service labels match other form fields on mobile', async ({ page, request }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const response = await apiRequest(request, 'POST', servicesPath, {
    token,
    data: {
      title: `QA Service ${randomUUID().slice(0, 8)}`,
      workRequirements: [{ targetType: 'generic', labelSnapshot: 'QA technician', allocationMode: 'ratio', allocationValue: 1 }],
    },
  })
  expect(response.ok()).toBe(true)
  const serviceId = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'catalog service')
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await setEnglish(page)
    await page.goto(`/backend/catalog/services/${serviceId}/edit`)
    await checkFormLabels(page)
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('service-field-labels-edit.png'), fullPage: true })
    }
  } finally {
    await deleteGeneralEntityIfExists(request, token, servicesPath, serviceId)
  }
})
