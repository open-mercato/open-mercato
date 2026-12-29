import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  buildMinimalFormSchema,
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
} from '@open-mercato/core/helpers/integration/formsFixtures'

const SCALE_LABEL = 'How likely are you to recommend us?'

/**
 * TC-FORMS-UI-012: the chosen value of a scale field stays visible in dark mode (#12045).
 *
 * Public respondents usually cannot switch the theme, so the selected value must stand
 * out under `prefers-color-scheme: dark`, and the buttons behave as one radio group.
 */
test.describe('TC-FORMS-UI-012: scale field selection in dark mode', () => {
  test.use({ colorScheme: 'dark' })

  test('highlights the chosen value and supports radio-group keyboard use', async ({ page, request }) => {
    test.slow()
    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const schema = buildMinimalFormSchema()
      const properties = schema.properties as Record<string, Record<string, unknown>>
      properties.satisfaction = {
        type: 'integer',
        'x-om-type': 'scale',
        'x-om-min': 0,
        'x-om-max': 10,
        'x-om-label': { en: SCALE_LABEL },
        'x-om-editable-by': ['participant'],
        'x-om-visible-to': ['admin', 'participant'],
      }
      schema['x-om-sections'] = [
        { key: 'feedback', title: { en: 'Feedback' }, fieldKeys: ['satisfaction', 'full_name'] },
      ]
      const published = await createPublishedFormFixture(request, adminToken, {
        name: `QA UI012 scale ${Date.now()}`,
        schema,
        uiSchema: { full_name: { 'ui:widget': 'text' }, satisfaction: { 'ui:widget': 'scale' } },
      })
      formId = published.formId
      const distribution = await createDistributionFixture(request, adminToken, formId, { mode: 'open' })
      distributionId = distribution.id
      expect(distribution.publicSlug, 'an open distribution mints a public slug').toBeTruthy()

      await page.goto(`/f/${distribution.publicSlug}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('html')).toHaveClass(/\bdark\b/, { timeout: 60_000 })
      const scale = page.getByRole('radiogroup', { name: SCALE_LABEL })
      await expect(scale).toBeVisible({ timeout: 60_000 })

      const seven = scale.getByRole('radio', { name: '7', exact: true })
      const six = scale.getByRole('radio', { name: '6', exact: true })
      await seven.click()
      await page.mouse.move(0, 0)
      await expect(seven).toHaveAttribute('aria-checked', 'true')
      await expect(six).toHaveAttribute('aria-checked', 'false')

      const background = (radio: typeof seven) => radio.evaluate((element) => getComputedStyle(element).backgroundColor)
      await expect.poll(async () => (await background(seven)) !== (await background(six))).toBe(true)

      await seven.press('ArrowRight')
      const eight = scale.getByRole('radio', { name: '8', exact: true })
      await expect(eight).toHaveAttribute('aria-checked', 'true')
      await expect(eight).toBeFocused()
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
