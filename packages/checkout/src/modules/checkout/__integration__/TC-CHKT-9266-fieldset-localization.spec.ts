import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { CHECKOUT_ENTITY_IDS } from '../lib/constants'
import { CHECKOUT_LINK_CUSTOM_FIELDS, CHECKOUT_LINK_FIELDSETS } from '../lib/customFields'

const editors = [
  { path: '/backend/checkout/pay-links/create', entityId: CHECKOUT_ENTITY_IDS.link },
  { path: '/backend/checkout/templates/create', entityId: CHECKOUT_ENTITY_IDS.template },
]
const trackedFieldsets = ['donation_campaign', 'event_ticket']
const targetFields = CHECKOUT_LINK_CUSTOM_FIELDS.filter((field) => (
  (field.fieldset && trackedFieldsets.includes(field.fieldset))
  || field.fieldsets?.some((code) => trackedFieldsets.includes(code))
))
const fieldsets = CHECKOUT_LINK_FIELDSETS.filter((fieldset) => trackedFieldsets.includes(fieldset.code))

for (const editor of editors) {
  test.describe(`TC-CHKT-9266: Polish and English Donation campaign & Event ticket fieldsets on ${editor.path}`, () => {
    let token: string
    let tenantId: string | null
    let organizationId: string | null

    test.beforeEach(async ({ request }) => {
      tenantId = null
      organizationId = null
      token = await getAuthToken(request, 'superadmin')
      const marker = `checkout-fieldset-i18n-${randomUUID()}`
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token,
        data: { name: marker },
      })
      expect(tenantResponse.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Owned tenant id')
      const organizationResponse = await apiRequest(request, 'POST', '/api/directory/organizations', {
        token,
        data: { tenantId, name: marker },
      })
      expect(organizationResponse.status()).toBe(201)
      organizationId = expectId((await readJsonSafe<{ id?: string }>(organizationResponse))?.id, 'Owned organization id')
      const response = await apiRequest(request, 'POST', '/api/entities/definitions.batch', {
        token,
        headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
        data: {
          entityId: editor.entityId,
          definitions: targetFields.map(({ key, kind, ...configJson }) => ({ key, kind, configJson })),
          fieldsets,
          singleFieldsetPerRecord: true,
        },
      })
      expect(response.ok(), 'Create owned Donation campaign & Event ticket definitions').toBeTruthy()
    })

    test.afterEach(async ({ request }) => {
      try {
        if (tenantId && organizationId) {
          const response = await apiRequest(request, 'POST', '/api/entities/definitions.batch', {
            token,
            headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
            data: {
              entityId: editor.entityId,
              definitions: targetFields.map(({ key, kind }) => ({ key, kind, isActive: false })),
              fieldsets: [],
            },
          })
          expect(response.ok(), 'Remove owned definitions and fieldsets').toBeTruthy()
        }
      } finally {
        try {
          if (organizationId) {
            const response = await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${organizationId}`, { token })
            expect(response.ok(), 'Delete owned organization').toBeTruthy()
          }
        } finally {
          if (tenantId) {
            const response = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${tenantId}`, { token })
            expect(response.ok(), 'Delete owned tenant').toBeTruthy()
          }
        }
      }
    })

    test('translates Donation campaign and Event ticket metadata in Polish and preserves English', async ({ page, baseURL }) => {
      await acknowledgeGlobalNotices(page)
      await page.context().addCookies([
        { name: 'auth_token', value: token, url: baseURL! },
        { name: 'om_selected_tenant', value: tenantId!, url: baseURL! },
        { name: 'om_selected_org', value: organizationId!, url: baseURL! },
        { name: 'locale', value: 'pl', url: baseURL! },
      ])
      await page.goto(editor.path)

      const plCombo = page.getByRole('combobox').filter({ hasText: 'Kampania darowizn' })
      await expect(plCombo).toBeVisible()
      await expect(page.getByText('Publiczne informacje wyjaśniające cel darowizny i dalszy przebieg.', { exact: true })).toBeVisible()
      await expect(page.getByText('Podsumowanie wpływu', { exact: true })).toHaveCount(2)
      await expect(page.getByText('Podsumowanie wpływu', { exact: true }).first()).toBeVisible()
      await expect(page.getByText('Podsumowanie wpływu', { exact: true }).last()).toBeVisible()
      await expect(page.getByText('Informacje o wsparciu', { exact: true })).toBeVisible()
      await expect(page.getByText('Na co przeznaczana jest darowizna', { exact: true })).toBeVisible()
      await expect(page.getByText('Informacja o potwierdzeniu podatkowym', { exact: true })).toBeVisible()

      await plCombo.click()
      await page.getByRole('option', { name: 'Bilet na wydarzenie', exact: true }).click()
      await expect(page.getByRole('combobox').filter({ hasText: 'Bilet na wydarzenie' })).toBeVisible()
      await expect(page.getByText('Informacje o wydarzeniu wyświetlane uczestnikom przed dokonaniem płatności.', { exact: true })).toBeVisible()
      await expect(page.getByText('Szczegóły wydarzenia', { exact: true })).toBeVisible()
      await expect(page.getByText('Szczegóły biletu', { exact: true })).toBeVisible()
      await expect(page.getByText('Data wydarzenia', { exact: true })).toBeVisible()
      await expect(page.getByText('Lokalizacja wydarzenia', { exact: true })).toBeVisible()
      await expect(page.getByText('Bilet obejmuje', { exact: true })).toBeVisible()

      await page.context().addCookies([{ name: 'locale', value: 'en', url: baseURL! }])
      await page.reload()
      const enCombo = page.getByRole('combobox').filter({ hasText: 'Donation campaign' })
      await expect(enCombo).toBeVisible()
      await expect(page.getByText('Impact summary', { exact: true }).first()).toBeVisible()
      await expect(page.getByText('How the donation is used', { exact: true })).toBeVisible()
      await expect(page.getByText('Tax receipt note', { exact: true })).toBeVisible()
      await enCombo.click()
      await page.getByRole('option', { name: 'Event ticket', exact: true }).click()
      await expect(page.getByText('Event date', { exact: true })).toBeVisible()
      await expect(page.getByText('Event location', { exact: true })).toBeVisible()
      await expect(page.getByText('Ticket includes', { exact: true })).toBeVisible()
    })
  })
}
