import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { cancelIfActive, createRun, futureIso, getRunDetail, runAction, tokenOrganizationId } from './helpers/dataExit'

/**
 * TC-DATAEXIT-005: cancel and resume a data exit.
 */
test.describe('TC-DATAEXIT-005: cancel and resume', () => {
  test.describe.configure({ timeout: 120_000 })

  test('a scheduled run is cancelled, resumed, refused while active and cancelled from the detail page', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const organizationId = tokenOrganizationId(token)
    let runId: string | null = null
    try {
      const created = await createRun(request, token, {
        organizationId,
        includeFiles: false,
        moduleIds: ['dictionaries'],
        scheduledFor: futureIso(),
      })
      expect(created.status).toBe(202)
      runId = created.body?.runId ?? null
      expect(runId).toBeTruthy()

      const duplicate = await createRun(request, token, { organizationId, scheduledFor: futureIso() })
      expect(duplicate.status).toBe(409)
      expect(duplicate.body?.code).toBe('run_limit')

      const cancelled = await runAction(request, token, runId as string, 'cancel')
      expect(cancelled.status).toBe(200)
      expect(cancelled.body?.status).toBe('cancelled')
      expect((await getRunDetail(request, token, runId as string)).body?.run.resumable).toBe(true)

      const cancelAgain = await runAction(request, token, runId as string, 'cancel')
      expect(cancelAgain.status).toBe(200)

      const resumed = await runAction(request, token, runId as string, 'resume')
      expect(resumed.status).toBe(200)
      expect(resumed.body?.status).toBe('queued')

      const resumeAgain = await runAction(request, token, runId as string, 'resume')
      expect(resumeAgain.status).toBe(409)

      await login(page, 'superadmin')
      await page.goto(`/backend/config/data-exit/${runId}`, { waitUntil: 'domcontentloaded' })
      const status = (await getRunDetail(request, token, runId as string)).body?.run.status
      if (status === 'queued' || status === 'running') {
        await page.getByTestId('data-exit-cancel').click()
        await page.getByRole('button', { name: 'Cancel data exit' }).last().click()
        await expect
          .poll(async () => (await getRunDetail(request, token, runId as string)).body?.run.status, { timeout: 60_000 })
          .toMatch(/^(cancelled|completed)$/)
      }
    } finally {
      await cancelIfActive(request, token, runId)
    }
  })
})
