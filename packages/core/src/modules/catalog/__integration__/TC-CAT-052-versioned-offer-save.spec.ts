import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  CONFLICT_BANNER_TESTID,
  CONFLICT_DIALOG_TESTID,
  expectConflictBanner,
  expectConflictBody,
} from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { offerChangesHeader, offerChangesProtocol, offerChangesResultSchema } from '../lib/offerChangesProtocol'

export const integrationMeta = { dependsOnModules: ['sales'] }

test('a stale standalone offer edit blocks a product save and refresh allows consecutive versioned saves', async ({ page, request }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const runId = randomUUID().slice(0, 8)
  const originalTitle = `Offer set ${runId}`
  const productId = await createProductFixture(request, token, {
    title: originalTitle,
    sku: `SKU-${runId}`,
    handle: `offer-set-${runId}`,
  })
  try {
    const created = await apiRequest(request, 'POST', '/api/catalog/offers', {
      token,
      data: { productId, channelId: randomUUID(), title: 'Initial offer' },
    })
    expect(created.status()).toBe(201)
    const { id: offerId } = (await created.json()) as { id: string }
    await login(page, 'admin')

    await page.route(/\/api\/catalog\/products\?/, async (route) => {
      const response = await route.fetch()
      const payload = (await response.json()) as { items?: Array<Record<string, unknown>> }
      for (const item of payload.items ?? []) {
        if (item.id === productId) item.offerChangesProtocol = offerChangesProtocol
      }
      await route.fulfill({ response, json: payload })
    })

    let separateDeletes = 0
    page.on('request', (outbound) => {
      if (outbound.method() === 'DELETE' && new URL(outbound.url()).pathname === '/api/catalog/offers') separateDeletes += 1
    })
    await page.goto('/backend/catalog/products/' + productId)
    const title = page.getByPlaceholder('e.g., Summer sneaker')
    await expect(title).toHaveValue(originalTitle)
    const standalone = await apiRequest(request, 'PUT', '/api/catalog/offers', {
      token, data: { id: offerId, title: 'Standalone offer edit' },
    })
    expect(standalone.status()).toBe(200)
    const standaloneVersion = ((await standalone.json()) as { updatedAt: string }).updatedAt

    const saveButton = page.getByRole('button', { name: /save changes/i }).first()
    const save = async (value: string) => {
      await expect(saveButton).toBeEnabled()
      await fillControlledInput(title, value)
      const pending = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/catalog/products',
      )
      await saveButton.click()
      const response = await pending
      expect(response.request().headers()[offerChangesHeader]).toBe(offerChangesProtocol)
      expect(response.request().postDataJSON()).not.toHaveProperty('offers')
      return response
    }
    const stale = await save(`Losing product edit ${runId}`)
    await expectConflictBody(stale)
    await expectConflictBanner(page)
    await expect(page.getByTestId(CONFLICT_BANNER_TESTID).or(page.getByTestId(CONFLICT_DIALOG_TESTID))).toHaveCount(1)
    await page.screenshot({ path: testInfo.outputPath('offer-conflict.png') })

    await page.reload()
    await expect(title).toHaveValue(originalTitle)
    const first = await save(`First saved product edit ${runId}`)
    expect(first.status()).toBe(200)
    const firstResult = offerChangesResultSchema.parse(await first.json())
    expect(firstResult.offers).toEqual([
      expect.objectContaining({ id: offerId, title: 'Standalone offer edit' }),
    ])
    expect(firstResult.offers[0].updatedAt).not.toBe(standaloneVersion)
    // Wait for CrudForm's post-save lock refresh (onAfterSave -> /api/record_locks/acquire)
    // and form pending state to settle before issuing the second consecutive save.
    await expect(saveButton).toBeEnabled()
    const second = await save(`Second saved product edit ${runId}`)
    expect(second.status()).toBe(200)
    const secondResult = offerChangesResultSchema.parse(await second.json())
    expect(secondResult.offers[0]).toMatchObject({ id: offerId, title: 'Standalone offer edit' })
    expect(Date.parse(secondResult.offers[0].updatedAt)).toBeGreaterThan(Date.parse(firstResult.offers[0].updatedAt))
    expect(separateDeletes).toBe(0)
    await expect(saveButton).toBeEnabled()
    await page.screenshot({ path: testInfo.outputPath('offer-consecutive-saves.png') })
  } finally {
    await deleteCatalogProductIfExists(request, token, productId)
  }
})
