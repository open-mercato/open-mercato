import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { DEFAULT_CHECKOUT_CUSTOMER_FIELDS } from '../lib/defaults'
import { createFixedTemplateInput, createLinkFixture, readPublicPayLink } from './helpers/fixtures'

test('public pay link localizes saved default labels and validation when the buyer switches language', async ({
  page, request, baseURL,
}) => {
  const token = await getAuthToken(request, 'admin')
  const customPhoneLabel = 'Mobile number for the courier'
  const savedLabels: Record<string, string> = {
    firstName: 'Imię',
    lastName: 'Apellido',
    phone: customPhoneLabel,
  }
  const customerFieldsSchema = DEFAULT_CHECKOUT_CUSTOMER_FIELDS.map((field) => ({
    ...field,
    label: savedLabels[field.key] ?? field.label,
  }))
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
