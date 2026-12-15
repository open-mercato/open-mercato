import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { attachRequestCost, cleanupRun, createRun, futureIso, getRunDetail, runAction, createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['dictionaries'] }

test('TC-DATAEXIT-005: cancels a scheduled run in the detail page and resumes it through the API', async ({ page, request }, testInfo) => {
  const token = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, token)
  const cleanup: Array<() => Promise<unknown>> = [organization.remove]
  const input = {
    organizationId: organization.id,
    includeFiles: false,
    moduleIds: ['dictionaries'],
    scheduledFor: futureIso(),
  }
  try {
    const created = await createRun(request, token, input)
    const runId = created.body?.runId
    if (runId) cleanup.unshift(() => cleanupRun(request, token, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected a data exit run ID')

    const duplicate = await createRun(request, token, input)
    const duplicateId = duplicate.body?.runId
    if (duplicateId && duplicateId !== runId) cleanup.unshift(() => cleanupRun(request, token, duplicateId))
    expect(duplicate.status).toBe(409)
    expect(duplicate.body?.code).toBe('run_limit')

    await login(page, 'superadmin')
    await page.goto(`/backend/config/data-exit/${runId}`, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('data-exit-cancel').click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel data exit' }).click()
    await expect.poll(async () => (await getRunDetail(request, token, runId)).body?.run)
      .toMatchObject({ status: 'cancelled', resumable: true })

    const cancelAgain = await runAction(request, token, runId, 'cancel')
    expect(cancelAgain.status).toBe(200)
    await attachRequestCost(testInfo, cancelAgain.response, 'cancel')

    const resumed = await runAction(request, token, runId, 'resume')
    expect(resumed.status).toBe(200)
    expect(resumed.body?.status).toBe('queued')
    await attachRequestCost(testInfo, resumed.response, 'resume')

    const resumeAgain = await runAction(request, token, runId, 'resume')
    expect(resumeAgain.status).toBe(409)
  } finally {
    await removeFixtures(cleanup)
  }
})
