import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createFixedTemplateInput, createLinkFixture, readPublicPayLink } from './helpers/fixtures'

test('public pay link localizes saved default labels and validation when the buyer switches language', async ({
  page, request, baseURL,
}) => {
  const token = await getAuthToken(request, 'admin')
  const customPhoneLabel = 'Mobile number for the courier'
  const customerFieldsSchema = [
    { key: 'firstName', label: 'Imię', kind: 'text', required: true, sortOrder: 0 },
    { key: 'lastName', label: 'Apellido', kind: 'text', required: true, sortOrder: 1 },
    { key: 'email', label: 'Email', kind: 'text', required: true, sortOrder: 2 },
    { key: 'phone', label: customPhoneLabel, kind: 'text', required: false, sortOrder: 3 },
    { key: 'companyName', label: 'Company name', kind: 'text', required: false, sortOrder: 4 },
    { key: 'companyId', label: 'Company ID', kind: 'text', required: false, sortOrder: 5 },
    { key: 'address', label: 'Address', kind: 'multiline', required: false, sortOrder: 6 },
  ]
  const input = { ...createFixedTemplateInput({ status: 'active' }), customerFieldsSchema }
  const link = await createLinkFixture(request, token, input)

  try {
    await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL('/', baseURL).href }])
    const response = await page.goto(`/pay/${link.slug}`)
    expect(response?.ok()).toBe(true)

    for (const label of ['First name', 'Last name', 'Email', customPhoneLabel, 'Company name', 'Company ID', 'Address']) {
      await expect(page.getByLabel(label)).toBeVisible()
    }
    await page.getByRole('button', { name: 'Pay now', exact: true }).click()
    await expect(page.getByLabel('First name')).toHaveAccessibleDescription('Enter First name.')

    await page.getByRole('combobox', { name: 'Language' }).click()
    await page.getByRole('option', { name: 'Polski', exact: true }).click()

    for (const label of ['Imię', 'Nazwisko', 'E-mail', customPhoneLabel, 'Nazwa firmy', 'NIP / ID firmy', 'Adres']) {
      await expect(page.getByLabel(label)).toBeVisible()
    }
    await expect(page.getByLabel('First name')).toHaveCount(0)
    await expect(page.getByLabel('Imię')).toHaveAccessibleDescription('Uzupełnij pole Imię.')

    const stored = await readPublicPayLink(request, link.slug)
    expect(stored.ok()).toBe(true)
    expect(await stored.json()).toMatchObject({ customerFieldsSchema })
  } finally {
    const response = await apiRequest(request, 'DELETE', `/api/checkout/links/${link.id}`, { token })
    expect(response.ok(), 'Delete the checkout link fixture').toBe(true)
  }
})
