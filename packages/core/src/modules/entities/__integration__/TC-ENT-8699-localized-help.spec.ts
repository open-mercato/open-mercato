import { expect, test, type Locator } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import english from '../i18n/en.json' with { type: 'json' }
import polish from '../i18n/pl.json' with { type: 'json' }
import { createCustomEntity, saveFieldDefinitions, uniqueEntityId } from './helpers/entitiesApi'

const apiHelpText = ['environment', 'list', 'read', 'readNote', 'create', 'createNote', 'update', 'delete', 'scope', 'rotate', 'protect'] as const

async function setHelpExpanded(help: Locator, expected: 'true' | 'false') {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if ((await help.getAttribute('aria-expanded').catch(() => null)) === expected) return
    await help.click({ timeout: 2_000 }).catch(() => {})
    if (await expect(help).toHaveAttribute('aria-expanded', expected, { timeout: 1_500 }).then(() => true).catch(() => false)) {
      return
    }
  }
  await expect(help).toHaveAttribute('aria-expanded', expected, { timeout: 5_000 })
}

for (const [locale, dictionary] of [['en', english], ['pl', polish]] as const) {
  test(`custom entity help is localized in ${locale} on desktop and mobile`, async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/backend/entities/user', { waitUntil: 'domcontentloaded' })
    const help = page.getByRole('button', { name: new RegExp(dictionary['entities.userEntities.help.title']) })
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await expect(help).toBeVisible({ timeout: 10_000 })
      await setHelpExpanded(help, 'true')
      for (const key of ['description', 'fields', 'create', 'api'] as const) {
        await expect(page.getByText(dictionary[`entities.userEntities.help.${key}`], { exact: true })).toBeVisible()
      }
      if (locale === 'pl') await expect(page.getByText(english['entities.userEntities.help.title'], { exact: true })).toHaveCount(0)
      if (width === 1280) {
        await setHelpExpanded(help, 'false')
      }
    }
  })

  test(`record list API help is localized in ${locale} on desktop and mobile`, async ({ page, request, baseURL }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const entityId = uniqueEntityId('localized_help')
    const fieldKey = 'status'

    let entityCreated = false
    let fieldCreated = false

    try {
      const entityResponse = await createCustomEntity(request, token, { entityId, label: 'Localized help fixture' })
      entityCreated = entityResponse.ok()
      expect(entityCreated).toBe(true)
      const fieldResponse = await saveFieldDefinitions(request, token, entityId, [
        { key: fieldKey, kind: 'text', configJson: { label: 'Status' } },
      ])
      fieldCreated = fieldResponse.ok()
      expect(fieldCreated).toBe(true)

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale })
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records`, { waitUntil: 'domcontentloaded' })
      const heading = dictionary['entities.userEntities.records.title'].replace('{{entityId}}', entityId)
      const recordHeading = page.getByRole('heading', { name: heading, exact: true })
      const help = page.getByRole('button').filter({ hasText: dictionary['entities.userEntities.records.apiHelp.title'] })

      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 900 })
        await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 }).toBe(width)
        await expect(recordHeading).toBeVisible({ timeout: 10_000 })
        await expect.poll(() => recordHeading.evaluate((element) => (
          element.getBoundingClientRect().right - element.ownerDocument.documentElement.clientWidth
        )), { timeout: 5_000 }).toBeLessThanOrEqual(1)
        await expect(page.getByRole('link', { name: dictionary['entities.userEntities.records.actions.editDefinition'], exact: true })).toBeVisible()
        await expect(page.getByRole('link', { name: dictionary['entities.userEntities.records.form.submitCreate'], exact: true })).toBeVisible()
        await expect(help).toHaveAttribute('aria-expanded', 'false')
        await setHelpExpanded(help, 'true')
        await expect.poll(() => help.evaluate((button) => button.scrollWidth - button.clientWidth), { timeout: 5_000 }).toBeLessThanOrEqual(1)
        for (const key of ['intro', 'keyHelp', 'security'] as const) {
          await expect(page.getByText(dictionary[`entities.userEntities.records.apiHelp.${key}`])).toBeVisible()
        }
        for (const key of apiHelpText) {
          await expect(page.getByText(dictionary[`entities.userEntities.records.apiHelp.${key}`], { exact: true })).toBeVisible()
        }
        await expect(page.getByRole('link', { name: dictionary['entities.userEntities.records.apiHelp.guide'], exact: true })).toHaveAttribute('href', 'https://docs.openmercato.com/user-guide/api-keys')
        await expect(page.getByRole('link', { name: dictionary['entities.userEntities.records.apiHelp.cli'], exact: true })).toHaveAttribute('href', 'https://docs.openmercato.com/cli/api-keys')
        await expect(page.getByText(`export ENTITY_ID="${entityId}"`)).toBeVisible()
        if (locale === 'pl') {
          await expect(page.getByText(english['entities.userEntities.records.apiHelp.title'], { exact: true })).toHaveCount(0)
        }
        if (width !== 320) {
          await setHelpExpanded(help, 'false')
        }
      }
    } finally {
      const cleanupFailures: string[] = []
      await Promise.all([
        { path: '/api/entities/definitions', data: { entityId, key: fieldKey }, created: fieldCreated },
        { path: '/api/entities/entities', data: { entityId }, created: entityCreated },
      ].map(async (fixture) => {
        try {
          const response = await apiRequest(request, 'DELETE', fixture.path, { token, data: fixture.data })
          const status = response.status()
          if (!response.ok() && (status !== 404 || fixture.created)) {
            cleanupFailures.push(`DELETE ${fixture.path} returned HTTP ${status}`)
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message.split('\n')[0] : String(error)
          cleanupFailures.push(`DELETE ${fixture.path} failed: ${detail}`)
        }
      }))
      if (testInfo.status === testInfo.expectedStatus) {
        expect.soft(cleanupFailures, 'Temporary entity fixtures must be removed').toEqual([])
      }
    }
  })
}
