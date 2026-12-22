import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'

test.describe('TC-EXAMPLE-STORAGE-001: Example module storageProviderService demo', () => {
  test('probes local storage, stores private and public objects, verifies anonymous public link, previews, and cleans up', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const createdKeys: string[] = []
    const suffix = Date.now().toString(36).slice(-6)
    const privateFileName = `private-${suffix}.txt`
    const publicFileName = `public-${suffix}.txt`
    const privatePayload = `Private storage demo payload ${suffix}`
    const publicPayload = `Public storage demo payload ${suffix}`

    try {
      await login(page, 'admin')
      await page.goto('/backend/storage-providers')

      // 1. Registered providers list + local ready badge
      await expect(page.getByTestId('storage-demo-provider-local')).toBeVisible()

      // 2. Live connectivity probe
      await page.getByTestId('storage-demo-probe-btn').click()
      await expect(page.getByTestId('storage-demo-probe-result')).toContainText(/OK/i)

      // 3. Store a private object through /api/example/storage-demo
      await page.getByTestId('storage-demo-filename').fill(privateFileName)
      await page.getByTestId('storage-demo-content').fill(privatePayload)
      await page.getByTestId('storage-demo-visibility-private').click()

      const [privStoreRes] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes('/api/example/storage-demo') && res.request().method() === 'POST',
        ),
        page.getByTestId('storage-demo-submit-btn').click(),
      ])
      expect(privStoreRes.status()).toBe(201)
      const privData = (await privStoreRes.json()) as { item: { key: string; visibility: string } }
      createdKeys.push(privData.item.key)
      expect(privData.item.visibility).toBe('private')

      await expect(page.getByTestId('storage-demo-object-list')).toContainText(privateFileName)

      // 4. Preview the private object
      const privateRow = page.getByTestId('storage-demo-object-list').locator('div', { hasText: privateFileName }).first()
      await privateRow.getByTestId('storage-demo-preview-btn').click()
      await expect(page.getByTestId('storage-demo-preview')).toContainText(privatePayload)

      // 5. Store a public object and verify its anonymous public URL works without credentials
      await page.getByTestId('storage-demo-filename').fill(publicFileName)
      await page.getByTestId('storage-demo-content').fill(publicPayload)
      await page.getByTestId('storage-demo-visibility-public').click()

      const [pubStoreRes] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes('/api/example/storage-demo') && res.request().method() === 'POST',
        ),
        page.getByTestId('storage-demo-submit-btn').click(),
      ])
      expect(pubStoreRes.status()).toBe(201)
      const pubData = (await pubStoreRes.json()) as {
        item: { key: string; visibility: string; publicUrl?: string }
      }
      createdKeys.push(pubData.item.key)
      expect(pubData.item.visibility).toBe('public')
      expect(pubData.item.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\//)

      // Anonymous GET (no auth cookie / header) succeeds with nosniff
      const anonResponse = await request.get(pubData.item.publicUrl!)
      expect(anonResponse.status()).toBe(200)
      expect(anonResponse.headers()['x-content-type-options']).toBe('nosniff')
      expect(await anonResponse.text()).toBe(publicPayload)

      // 6. Delete public object via UI
      const publicRow = page.getByTestId('storage-demo-object-list').locator('div', { hasText: publicFileName }).first()
      await expect(publicRow.getByTestId('storage-demo-public-link')).toBeVisible()
      await publicRow.getByTestId('storage-demo-delete-btn').click()
      await expect(page.getByTestId('storage-demo-object-list')).not.toContainText(publicFileName)

      // 7. A delete carrying a stale version is rejected with 409 and keeps the private object
      const staleDeleteRes = await apiRequest(request, 'DELETE', '/api/example/storage-demo', {
        token,
        data: { providerKey: 'local', key: privData.item.key },
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2000-01-01T00:00:00.000Z' },
      })
      expect(staleDeleteRes.status()).toBe(409)
      expect(((await staleDeleteRes.json()) as { code?: string }).code).toBe('optimistic_lock_conflict')
      const listAfterStaleRes = await apiRequest(request, 'GET', '/api/example/storage-demo?provider=local', { token })
      expect(listAfterStaleRes.status()).toBe(200)
      const listAfterStale = (await listAfterStaleRes.json()) as { files: Array<{ key: string }> }
      expect(listAfterStale.files.map((file) => file.key)).toContain(privData.item.key)
    } finally {
      for (const key of createdKeys) {
        await apiRequest(request, 'DELETE', '/api/example/storage-demo', {
          token,
          data: { providerKey: 'local', key },
        }).catch(() => undefined)
      }
    }
  })
})
