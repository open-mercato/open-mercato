import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type StatusBody = {
  configured: boolean
  missing: string[]
  foreignArchiveCount?: number
  target: {
    kind: string
    providerId?: string
    mode?: 'local' | 'remote'
    label: string
  } | null
  destination?: {
    kind: string | null
    providerId?: string | null
    mode?: 'local' | 'remote' | null
    label: string | null
    bucket: string | null
    container?: string | null
    host?: string | null
    prefix: string | null
    directoryName: string | null
  }
}

/**
 * TC-BACKUPS-PROVIDERS-001: verifies pluggable backup storage provider API contract and Admin UI rendering.
 */
test.describe('TC-BACKUPS-PROVIDERS-001: pluggable backup storage providers UI & API', () => {
  test('exposes additive provider metadata on /api/backups/status and renders destination card + restore hint', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<StatusBody>(statusRes)
    expect(status).toBeTruthy()
    expect(status?.destination).toBeDefined()
    expect(typeof status?.foreignArchiveCount === 'number' || status?.foreignArchiveCount === undefined).toBe(true)

    await login(page, 'superadmin')
    await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backups-page')).toBeVisible()
    await expect(page.getByTestId('backups-destination-card')).toBeVisible()
    await expect(page.getByTestId('backups-restore-hint')).toBeVisible()

    if (status?.target?.providerId) {
      await expect(page.getByTestId('backups-destination-provider-badge')).toHaveText(status.target.providerId)
      await expect(page.getByTestId('backups-kpi-target-provider')).toHaveText(status.target.providerId)
    }

    if (status?.target?.mode === 'remote' && status.target.providerId) {
      await expect(page.getByTestId('backups-restore-hint')).toContainText(
        `OM_BACKUP_STORAGE_PROVIDER=${status.target.providerId}`,
      )
    }

    // Verify no secret values appear in rendered DOM
    const bodyText = await page.locator('body').innerText()
    expect(bodyText).not.toContain('AGE-SECRET-KEY-')
    expect(bodyText).not.toContain('BEGIN OPENSSH PRIVATE KEY')
  })
})
