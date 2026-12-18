import { readFileSync } from 'node:fs'
import { expect } from '@playwright/test'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv'
import { managerFeatures, test } from './helpers/response-boundary'
import type { WebhookTestDeliveryResponse } from './helpers/fixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'integrations'] }

const dictionaries = Object.fromEntries(['en', 'pl'].map((locale) => [
  locale,
  JSON.parse(readFileSync(new URL(`../i18n/${locale}.json`, import.meta.url), 'utf8')) as Record<string, string>,
]))

for (const locale of ['en', 'pl'] as const) {
  for (const width of [1280, 390]) {
    test(`TC-WEBHOOK-020: ${locale} inspector at ${width}px translates status and clipboard feedback without exposing diagnostics`, async ({ page, request, boundary }, testInfo) => {
      test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The local receiver requires private URLs')
      const translations = dictionaries[locale]
      const logsLabel = locale === 'en' ? 'Logs' : 'Logi'
      const scope = await boundary.organization()
      const owner = await boundary.actor(scope, [...managerFeatures, 'webhooks.secrets'])
      const viewer = await boundary.actor(scope, ['webhooks.view', 'integrations.view'])
      const endpoint = await boundary.endpoint(owner)
      const sent = await apiRequestWithSelectedOrg(request, 'POST', `/api/webhooks/${endpoint.id}/test`, {
        token: owner.token,
        selectedOrgId: scope.organizationId,
        data: { payload: { fixture: 'Synthetic inspector payload', note: 'Long synthetic content for the mobile JSON inspector'.repeat(3) } },
      })
      expect(sent.status()).toBe(200)
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(sent)
      expect(body?.delivery).toMatchObject({ status: 'expired', responseBody: boundary.responseBody })

      await page.setViewportSize({ width, height: 900 })
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await boundary.authenticate(page, viewer, locale)
      await page.goto('/backend/integrations/webhook_custom')
      await expect(page.getByText(translations['webhook_custom.description'], { exact: true })).toBeVisible()
      await page.getByRole('tab', { name: logsLabel, exact: true }).click()
      const panel = page.getByRole('tabpanel', { name: logsLabel, exact: true })
      const row = panel.getByRole('row').filter({ hasText: endpoint.name })
      await expect(row.getByRole('cell', { name: translations['webhooks.deliveries.status.expired'], exact: true })).toBeVisible()
      await row.click()
      await expect(panel.getByRole('heading', { name: translations['webhooks.deliveries.detailTitle'], exact: true })).toBeVisible()
      await expect(panel.getByRole('heading', { name: translations['webhooks.deliveries.requestBody'], exact: true })).toBeVisible()
      await expect(panel.getByText(translations['webhooks.deliveries.status.expired'], { exact: true }).last()).toBeVisible()
      await expect(panel.getByText('expired', { exact: true })).toHaveCount(0)
      await expect(panel).not.toContainText(boundary.responseTrace)
      await expect(panel).not.toContainText(endpoint.url)

      await panel.getByRole('button', { name: translations['common.copy'], exact: true }).first().click()
      await expect(panel.getByRole('button', { name: translations['common.copied'], exact: true })).toBeVisible()
      expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual(body?.delivery.payload)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      const screenshot = testInfo.outputPath(`inspector-${locale}-${width}.png`)
      await page.screenshot({ path: screenshot, fullPage: true })
      await testInfo.attach('localized-inspector', { path: screenshot, contentType: 'image/png' })
    })
  }
}
