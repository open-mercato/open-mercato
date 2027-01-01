import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'
import {
  buildMinimalFormSchema,
  createDistributionFixture,
  createInvitationsFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
} from '@open-mercato/core/helpers/integration/formsFixtures'

export const integrationMeta = {
  dependsOnModules: ['messages', 'configs'],
}

const polish = JSON.parse(readFileSync(new URL('../i18n/pl.json', import.meta.url), 'utf8')) as Record<string, string>

/**
 * TC-FORMS-UI-011: a personal invitation opens in the invitation's locale (#12044).
 *
 * The recipient's browser asks for English and carries no `locale` cookie, yet the
 * invitation was sent in Polish: the field labels, the runner chrome and the page
 * language must follow the invitation, and the tab is named after the form rather
 * than the route's loading message.
 */
test.describe('TC-FORMS-UI-011: personal invitation locale', () => {
  useRaisedExternalEmailBudget()
  test.use({ locale: 'en-US' })

  test('renders the runner in the invitation locale and names the tab after the form', async ({ page, request }) => {
    test.slow()
    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const schema = buildMinimalFormSchema()
      const properties = schema.properties as Record<string, Record<string, unknown>>
      properties.full_name['x-om-label'] = { en: 'Full name', pl: 'Imię i nazwisko' }
      const formName = `QA UI011 ankieta ${Date.now()}`
      const published = await createPublishedFormFixture(request, adminToken, {
        name: formName,
        supportedLocales: ['en', 'pl'],
        defaultLocale: 'en',
        schema,
      })
      formId = published.formId
      const distribution = await createDistributionFixture(request, adminToken, formId, { mode: 'personal' })
      distributionId = distribution.id
      const [invitation] = await createInvitationsFixture(request, adminToken, distributionId, [
        { name: 'QA UI011 recipient', locale: 'pl' },
      ])
      expect(invitation?.rawToken, 'the invitation create returns its raw token once').toBeTruthy()

      await page.context().clearCookies()
      await page.goto(`/i/${invitation.rawToken}`, { waitUntil: 'domcontentloaded' })

      const resume = page.getByRole('button', { name: polish['forms.runner.resume.continue'], exact: true })
      await expect(resume).toBeVisible({ timeout: 60_000 })
      await expect(page.locator('html')).toHaveAttribute('lang', 'pl')
      await expect(page).toHaveTitle(formName)
      expect(
        (await page.context().cookies()).find((cookie) => cookie.name === 'locale')?.value,
        'the invitation locale becomes the visitor language',
      ).toBe('pl')

      await resume.click()
      await expect(page.getByRole('textbox', { name: 'Imię i nazwisko' })).toBeVisible()
      await expect(page.getByRole('button', { name: polish['forms.runner.section.actions.review'], exact: true })).toBeVisible()
      await expect(page).toHaveTitle(formName)
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
