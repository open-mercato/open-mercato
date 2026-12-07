import { expect, test, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/catalogFixtures'
import { expectOperation, undoOk, redoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { deleteTranslationIfExists, getLocales, setLocales } from './helpers/translationFixtures'

const ENTITY_TYPE = 'catalog:catalog_product'

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function selectTranslationRecord(
  page: Page,
  entityType: string,
  recordId: string,
  productSearch?: string,
) {
  const entityInput = page.getByPlaceholder('Select an entity')
  await expect(entityInput).toBeEnabled({ timeout: 10_000 })
  await entityInput.click()
  await page.getByRole('option', {
    name: new RegExp(`\\b${escapeForRegex(entityType)}$`),
  }).click()

  const recordInput = page.getByPlaceholder('Search records...')
  await expect(recordInput).toBeEnabled({ timeout: 10_000 })
  if (productSearch) {
    await recordInput.fill(productSearch)
    await page.getByRole('option', { name: new RegExp(escapeForRegex(productSearch)) }).click()
    return
  }
  await recordInput.fill(recordId)
  await recordInput.press('Enter')
}

async function waitForTranslationField(root: Locator, preferredPlaceholder?: string): Promise<Locator> {
  const fieldLocator = root.locator('table').locator('input, textarea')
  await expect.poll(async () => fieldLocator.count(), {
    message: 'Expected at least one translation input to be available',
    timeout: 45_000,
  }).toBeGreaterThan(0)

  const firstEditableField = fieldLocator.first()
  await expect(firstEditableField).toBeVisible()
  await expect(firstEditableField).toBeEnabled()

  const normalizedPlaceholder = preferredPlaceholder?.trim()
  if (!normalizedPlaceholder) return firstEditableField

  const preferredField = root.getByPlaceholder(normalizedPlaceholder).first()
  if (await preferredField.count()) {
    if (await preferredField.isVisible()) return preferredField
  }

  return firstEditableField
}

/**
 * TC-TRANS-009: Translation Command Undo
 * Verifies undo for save (create & update) translation commands via UI.
 */
test.describe('TC-TRANS-009: Translation Command Undo', () => {
  for (const method of ['PUT', 'DELETE'] as const) {
    test(`audit redo reapplies a translation editor ${method} after undo (#7581)`, async ({ request }) => {
      const token = await getAuthToken(request, 'admin')
      const productId = await createProductFixture(request, token, {
        title: 'QA translation redo', sku: `QA-7581-redo-${method}-${Date.now()}`,
      })
      const path = `/api/translations/${ENTITY_TYPE}/${productId}`
      const original = { en: { title: 'Originally saved title' } }
      const edited = { de: { title: 'Neuer Titel' } }
      try {
        expect((await apiRequest(request, 'PUT', path, { token, data: original })).status()).toBe(200)
        const initial = await apiRequest(request, 'GET', path, { token })
        const { editorVersion } = await initial.json()
        const changed = await apiRequest(request, method, path, {
          token, headers: { 'x-om-translation-editor-version': editorVersion },
          ...(method === 'PUT' ? { data: edited } : {}),
        })
        expect(changed.status()).toBe(method === 'PUT' ? 200 : 204)
        const operation = expectOperation(changed, method)
        await undoOk(request, token, operation.undoToken, method)
        const restored = await apiRequest(request, 'GET', path, { token })
        expect((await restored.json()).translations).toEqual(original)
        await redoOk(request, token, operation.logId, method)
        const replayed = await apiRequest(request, 'GET', path, { token })
        expect(replayed.status()).toBe(method === 'PUT' ? 200 : 404)
        if (method === 'PUT') expect((await replayed.json()).translations).toEqual(edited)
      } finally {
        await deleteTranslationIfExists(request, token, ENTITY_TYPE, productId)
        await deleteCatalogProductIfExists(request, token, productId)
      }
    })
  }

  test('only one editor can create the first translation for a record (#7581)', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const productId = await createProductFixture(request, token, {
      title: 'QA concurrent translation', sku: `QA-7581-create-${Date.now()}`,
    })
    const path = `/api/translations/${ENTITY_TYPE}/${productId}`
    try {
      const titles = ['First draft', 'Second draft']
      const edits = await Promise.all(titles.map((title) => apiRequest(request, 'PUT', path, {
        token, data: { en: { title } }, headers: { 'x-om-translation-editor-version': 'absent' },
      })))
      expect(edits.map((response) => response.status()).sort()).toEqual([200, 409])
      const winner = edits.findIndex((response) => response.ok())
      const current = await apiRequest(request, 'GET', path, { token })
      expect((await current.json()).translations).toEqual({ en: { title: titles[winner] } })
    } finally {
      await deleteTranslationIfExists(request, token, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })

  for (const keepOtherLocale of [true, false]) {
    test(`clearing a saved title ${keepOtherLocale ? 'preserves the other locale' : 'deletes the last locale'} and can be undone (#7581)`, async ({ page, request }) => {
      test.slow()
      const token = await getAuthToken(request, 'admin')
      const [locale] = await getLocales(request, token)
      expect(locale).toBeTruthy()
      const otherLocale = locale === 'de' ? 'fr' : 'de'
      const productTitle = `QA translation removal ${Date.now()}`
      const savedTitle = `Translated ${productTitle}`
      const productId = await createProductFixture(request, token, { title: productTitle, sku: `QA-7581-${Date.now()}` })
      const path = `/api/translations/${ENTITY_TYPE}/${productId}`
      const otherValues = keepOtherLocale ? { [otherLocale]: { title: 'Other saved title' } } : {}
      const original = { [locale]: { title: savedTitle }, ...otherValues }
      try {
        expect((await apiRequest(request, 'PUT', path, { token, data: original })).status()).toBe(200)
        await login(page, 'admin')
        await page.goto('/backend/config/translations')
        await selectTranslationRecord(page, ENTITY_TYPE, productId, productTitle)
        const input = page.getByRole('textbox', { name: `Title — Translation (${locale.toUpperCase()})`, exact: true })
        await expect(input).toHaveValue(savedTitle)
        const save = page.getByTestId('translations-save')
        await expect(save).toBeDisabled()
        await input.fill('')
        await expect(save).toBeEnabled()
        const write = page.waitForResponse((response) =>
          decodeURIComponent(new URL(response.url()).pathname) === path &&
          response.request().method() === (keepOtherLocale ? 'PUT' : 'DELETE'))
        await save.click()
        expect((await write).status()).toBe(keepOtherLocale ? 200 : 204)
        await expect(page.getByText('Translations removed', { exact: true }).first()).toBeVisible()
        const after = await apiRequest(request, 'GET', path, { token })
        if (keepOtherLocale) {
          expect(after.status()).toBe(200)
          expect((await after.json()).translations).toEqual(otherValues)
        } else {
          expect(after.status()).toBe(404)
        }
        await page.getByRole('button', { name: /^Undo(?: last action)?$/ }).click()
        await expect.poll(async () => {
          const response = await apiRequest(request, 'GET', path, { token })
          return response.ok() ? (await response.json()).translations : null
        }).toEqual(original)
      } finally {
        await deleteTranslationIfExists(request, token, ENTITY_TYPE, productId)
        await deleteCatalogProductIfExists(request, token, productId)
      }
    })
  }

  test('undo save (create) should remove the translation', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const saToken = await getAuthToken(request, 'superadmin')
    const originalLocales = await getLocales(request, adminToken)
    const productTitle = `QA TC-TRANS-009-1 ${Date.now()}`
    const sku = `QA-TRANS-009-1-${Date.now()}`
    let productId: string | null = null

    try {
      await setLocales(request, adminToken, [...new Set([...originalLocales, 'de'])])
      productId = await createProductFixture(request, adminToken, { title: productTitle, sku })

      await login(page, 'superadmin')
      await page.goto('/backend/config/translations')

      await selectTranslationRecord(page, ENTITY_TYPE, productId)

      const managerCard = page.locator('.bg-card').filter({
        has: page.getByRole('button', { name: 'Save translations' }),
      })
      await managerCard.getByRole('tab', { name: 'DE' }).click()

      const titleInput = await waitForTranslationField(managerCard, 'Deutscher Titel QA')
      await titleInput.click()
      await page.keyboard.type('Deutscher Titel QA')
      await expect.poll(async () => titleInput.inputValue()).toBe('Deutscher Titel QA')

      const saveResponsePromise = page.waitForResponse((response) =>
        response.request().method() === 'PUT'
        && response.url().includes(`/api/translations/${encodeURIComponent(ENTITY_TYPE)}/${productId}`),
      )
      await page.getByRole('button', { name: 'Save translations' }).click()
      const saveResponse = await saveResponsePromise
      expect(saveResponse.ok()).toBeTruthy()
      await expect(page.getByText('Translations saved').first()).toBeVisible()

      // Verify translation was created via API
      const getBeforeUndo = await apiRequest(request, 'GET', `/api/translations/${ENTITY_TYPE}/${productId}`, { token: saToken })
      expect(getBeforeUndo.ok()).toBeTruthy()

      // Click the Undo button in the operation banner
      const undoButton = page.getByRole('button', { name: /^Undo(?: last action)?$/ })
      await expect(undoButton).toBeVisible()
      await undoButton.click()

      // Verify translation is gone via API
      await expect.poll(async () => {
        const resp = await apiRequest(request, 'GET', `/api/translations/${ENTITY_TYPE}/${productId}`, { token: saToken })
        return resp.status()
      }, { timeout: 10_000 }).toBe(404)
    } finally {
      await deleteTranslationIfExists(request, saToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await setLocales(request, adminToken, originalLocales).catch(() => {})
    }
  })

  test('undo save (update) should restore previous translations', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const saToken = await getAuthToken(request, 'superadmin')
    const originalLocales = await getLocales(request, adminToken)
    const productTitle = `QA TC-TRANS-009-2 ${Date.now()}`
    const sku = `QA-TRANS-009-2-${Date.now()}`
    let productId: string | null = null

    try {
      await setLocales(request, adminToken, [...new Set([...originalLocales, 'de'])])
      productId = await createProductFixture(request, adminToken, { title: productTitle, sku })

      // Create initial translation via API
      await apiRequest(request, 'PUT', `/api/translations/${ENTITY_TYPE}/${productId}`, {
        token: saToken,
        data: { de: { title: 'Original Titel' } },
      })

      await login(page, 'superadmin')
      await page.goto('/backend/config/translations')

      await selectTranslationRecord(page, ENTITY_TYPE, productId)

      const managerCard = page.locator('.bg-card').filter({
        has: page.getByRole('button', { name: 'Save translations' }),
      })
      await managerCard.getByRole('tab', { name: 'DE' }).click()

      // Verify the original translation is loaded
      const titleInput = await waitForTranslationField(managerCard, 'Original Titel')
      await expect(titleInput).toHaveValue('Original Titel')

      // Update the translation via UI
      await titleInput.fill('Aktualisierter Titel')
      const saveResponsePromise = page.waitForResponse((response) =>
        response.request().method() === 'PUT'
        && response.url().includes(`/api/translations/${encodeURIComponent(ENTITY_TYPE)}/${productId}`),
      )
      await page.getByRole('button', { name: 'Save translations' }).click()
      const saveResponse = await saveResponsePromise
      expect(saveResponse.ok()).toBeTruthy()
      await expect(page.getByText('Translations saved').first()).toBeVisible()

      // Click the Undo button
      const undoButton = page.getByRole('button', { name: /^Undo(?: last action)?$/ })
      await expect(undoButton).toBeVisible()
      await undoButton.click()

      // Verify original translation restored via API
      await expect.poll(async () => {
        const resp = await apiRequest(request, 'GET', `/api/translations/${ENTITY_TYPE}/${productId}`, { token: saToken })
        if (!resp.ok()) return null
        const body = (await resp.json()) as { translations: Record<string, Record<string, string>> }
        return body.translations?.de?.title ?? null
      }, { timeout: 10_000 }).toBe('Original Titel')
    } finally {
      await deleteTranslationIfExists(request, saToken, ENTITY_TYPE, productId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await setLocales(request, adminToken, originalLocales).catch(() => {})
    }
  })
})
