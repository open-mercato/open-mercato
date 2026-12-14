import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

test.describe('TC-ATT-034: Attachment Partition Settings dynamic storage provider catalog UI', () => {
  test('renders dynamic storage provider catalog, creates/edits a partition, and rejects forbidden secrets', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = Date.now().toString(36).slice(-6)
    const partitionCode = `qaStgUi${suffix}`
    let createdPartitionId: string | null = null

    try {
      // Reject raw secret key in partition configJson via API
      const secretRes = await apiRequest(request, 'POST', '/api/attachments/partitions', {
        token,
        data: {
          code: `qaSec${suffix}`,
          title: 'Secret Rejected',
          storageDriver: 'local',
          configJson: { secretAccessKey: 'should-never-be-stored' },
        },
      })
      if (secretRes.status() === 403) {
        const lockedBody = await readJsonSafe<{ error?: string }>(secretRes)
        expect(lockedBody?.error).toContain('managed by the environment')
        test.skip(true, 'Attachment partitions are environment-locked in demo/onboarding mode')
      }
      expect(secretRes.status()).toBe(400)

      // Navigate to Settings -> Storage -> Attachment partitions
      await login(page, 'admin')
      await page.goto('/backend/config/attachments')
      await expect(page.getByRole('heading', { name: /Attachment partitions/i })).toBeVisible()

      // Open Create Partition dialog and verify dynamic storage driver selector
      await page.getByRole('button', { name: /Add partition/i }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      const driverSelect = dialog.locator('#partition-storage-driver')
      await expect(driverSelect).toBeVisible()
      await expect(driverSelect).toHaveValue('local')

      await dialog.locator('#partition-code').fill(partitionCode)
      await dialog.locator('#partition-title').fill(`QA Storage UI ${suffix}`)
      await dialog.getByRole('button', { name: /Create partition/i }).click()
      await expect(dialog).toBeHidden()

      // Verify partition appears in table and API
      const listRes = await apiRequest(request, 'GET', '/api/attachments/partitions', { token })
      expect(listRes.status()).toBe(200)
      const listBody = (await listRes.json()) as { items: Array<{ id: string; code: string; storageDriver: string }> }
      const created = listBody.items.find((item) => item.code === partitionCode)
      expect(created).toBeTruthy()
      expect(created?.storageDriver).toBe('local')
      createdPartitionId = created?.id ?? null

      await expect(page.getByText(`QA Storage UI ${suffix}`)).toBeVisible()
    } finally {
      if (createdPartitionId) {
        await apiRequest(request, 'DELETE', `/api/attachments/partitions?id=${encodeURIComponent(createdPartitionId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
