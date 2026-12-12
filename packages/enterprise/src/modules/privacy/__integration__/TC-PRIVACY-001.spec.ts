import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers'],
}

test('TC-PRIVACY-001: staff privacy inbox intake, verify, impact preview, Escape cancel, double confirmation, and no hydration errors', async ({
  page,
  request,
}) => {
  const token = await getAuthToken(request, 'superadmin')
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const controllerRef = `DSAR-E2E-${suffix}`.padEnd(160, 'X')
  let createdRequestId: string | null = null
  let createdRunId: string | null = null
  let subjectId: string | null = null

  const consoleErrors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => consoleErrors.push(String(err)))

  try {
    await login(page, 'superadmin')
    await page.goto('/backend/config/privacy/requests')
    await expect(page.getByTestId('privacy-record-request-btn')).toBeVisible()

    // Record a new access/export request via UI modal
    await page.getByTestId('privacy-record-request-btn').click()
    await page.getByTestId('privacy-intake-controller-ref').fill(controllerRef)
    const createRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/privacy/requests') && res.request().method() === 'POST',
    )
    await page.getByTestId('privacy-intake-submit').click()
    const createResp = await createRespPromise
    expect(createResp.status()).toBe(201)
    const created = (await createResp.json()) as { id: string; receipt: string }
    createdRequestId = created.id

    // Filter by receipt sends one bounded list request and displays the recorded row
    await page.getByTestId('privacy-filter-receipt').fill(created.receipt)
    await expect(page.getByText(created.receipt)).toBeVisible()

    // Open detail page
    await page.goto(`/backend/config/privacy/requests/${created.id}`)
    await expect(page.getByTestId('privacy-detail-receipt')).toHaveText(created.receipt)

    // Evidence disclosure loads only on demand
    await expect(page.getByTestId('privacy-evidence-panel')).toHaveCount(0)
    await page.getByTestId('privacy-toggle-evidence').click()
    await expect(page.getByTestId('privacy-evidence-panel')).toBeVisible()
    await expect(page.getByTestId('privacy-evidence-panel')).toContainText(controllerRef)
    const desktopViewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    const evidencePanel = page.getByTestId('privacy-evidence-panel')
    await expect(evidencePanel.getByText(controllerRef, { exact: true })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    await expect.poll(() => page.locator('main section:visible').evaluateAll((sections) => sections.every((section) => section.scrollWidth <= section.clientWidth))).toBe(true)
    await expect.poll(() => evidencePanel.evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(0)
    if (desktopViewport) await page.setViewportSize(desktopViewport)
    await page.getByTestId('privacy-toggle-evidence').click()
    await expect(page.getByTestId('privacy-evidence-panel')).toHaveCount(0)

    // Verify subject
    subjectId = await createPersonFixture(request, token, {
      firstName: 'Privacy',
      lastName: suffix,
      displayName: `Privacy ${suffix}`,
      primaryEmail: `privacy-${suffix}@example.com`,
    })
    await page.getByTestId('privacy-verify-kind').fill('customers:person')
    await page.getByTestId('privacy-verify-id').fill(subjectId)
    await page.getByTestId('privacy-verify-submit').click()
    await expect(page.getByTestId('privacy-preview-btn')).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    await expect.poll(() => page.locator('main section:visible').evaluateAll((sections) => sections.every((section) => section.scrollWidth <= section.clientWidth))).toBe(true)
    await page.getByTestId('privacy-toggle-evidence').click()
    await expect(evidencePanel.getByText(controllerRef, { exact: true })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    await expect.poll(() => page.locator('main section:visible').evaluateAll((sections) => sections.every((section) => section.scrollWidth <= section.clientWidth))).toBe(true)
    await expect.poll(() => evidencePanel.evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(0)
    await page.getByTestId('privacy-toggle-evidence').click()
    if (desktopViewport) await page.setViewportSize(desktopViewport)

    // Preview impact
    await page.getByTestId('privacy-preview-btn').click()
    await expect(page.getByTestId('privacy-continue-confirm-btn')).toBeVisible()

    // Open final confirmation dialog and cancel via Escape -> no run queued, focus returns
    await page.getByTestId('privacy-continue-confirm-btn').click()
    await expect(page.getByTestId('privacy-confirm-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('privacy-confirm-dialog')).toHaveCount(0)
    await expect(page.getByTestId('privacy-continue-confirm-btn')).toBeFocused()

    const afterCancelRes = await apiRequest(request, 'GET', `/api/privacy/requests/${created.id}`, { token })
    const afterCancel = await readJsonSafe<{ linkedRunId?: string | null }>(afterCancelRes)
    expect(afterCancel?.linkedRunId ?? null).toBeNull()

    // Open final confirmation again, verify submit disabled for wrong phrase, then confirm
    await page.getByTestId('privacy-continue-confirm-btn').click()
    const phrase = (await page.getByTestId('privacy-confirm-phrase').textContent())?.trim() ?? ''
    expect(phrase.length).toBeGreaterThan(0)
    await page.getByTestId('privacy-confirm-input').fill('WRONG')
    await expect(page.getByTestId('privacy-confirm-submit')).toBeDisabled()
    await page.getByTestId('privacy-confirm-input').fill(phrase)
    await expect(page.getByTestId('privacy-confirm-submit')).toBeEnabled()

    const confirmRespPromise = page.waitForResponse(
      (res) => res.url().includes('/actions/confirm') && res.request().method() === 'POST',
    )
    await page.getByTestId('privacy-confirm-submit').click()
    const confirmResp = await confirmRespPromise
    expect(confirmResp.status()).toBe(202)
    const confirmBody = (await confirmResp.json()) as { runId?: string | null }
    createdRunId = confirmBody.runId ?? null
    expect(createdRunId).toBeTruthy()

    // Verify refusal closure flow on a second self-contained request
    const refuseCreate = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token,
      headers: { 'Idempotency-Key': `e2e-refuse-${suffix}` },
      data: { requestedRight: 'access_export', controllerReference: `REFUSE-${suffix}` },
    })
    expect(refuseCreate.status()).toBe(201)
    const refuseBody = (await refuseCreate.json()) as { id: string }
    const refuseId = refuseBody.id
    try {
      await page.goto(`/backend/config/privacy/requests/${refuseId}`)
      await expect(page.getByTestId('privacy-close-submit')).toBeEnabled()
      await page.getByTestId('privacy-close-submit').click()
      await expect(page.getByTestId('privacy-close-submit')).toHaveCount(0)
    } finally {
      if (process.env.DATABASE_URL) {
        await withClient(async (client) => {
          await client.query('delete from privacy_request_events where request_id = $1', [refuseId])
          await client.query('delete from privacy_request_actions where request_id = $1', [refuseId])
          await client.query('delete from privacy_requests where id = $1', [refuseId])
        }).catch(() => undefined)
      }
    }

    const hydrationErrors = consoleErrors.filter((line) => /hydration|mismatch/i.test(line))
    expect(hydrationErrors).toEqual([])
  } finally {
    await deletePersonIfExists(request, token, subjectId)
    if (process.env.DATABASE_URL && (createdRequestId || createdRunId)) {
      await withClient(async (client) => {
        if (createdRequestId) {
          await client.query('delete from privacy_request_events where request_id = $1', [createdRequestId])
          await client.query('delete from privacy_request_actions where request_id = $1', [createdRequestId])
          await client.query('delete from privacy_requests where id = $1', [createdRequestId])
        }
        if (createdRunId) {
          await client.query('delete from data_exit_run_items where run_id = $1', [createdRunId])
          await client.query('delete from data_exit_runs where id = $1', [createdRunId])
        }
      }).catch(() => undefined)
    }
  }
})
