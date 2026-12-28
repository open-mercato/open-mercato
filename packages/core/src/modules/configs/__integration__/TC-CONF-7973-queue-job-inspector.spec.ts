import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  QUEUE_STATUS_TEST_QUEUE,
  cleanupTestJobs,
  createInspectorUser,
  openTestQueue,
  uniqueMarker,
} from './helpers/queueStatusFixtures'

export const integrationMeta = { dependsOnModules: ['audit_logs', 'customers'] }

test('browses recent jobs, limits results and shows a failed job’s details (#7973)', async ({ page, request, baseURL }, testInfo) => {
  const inspector = await createInspectorUser(request, 'tc-conf-7973')
  const queue = openTestQueue()
  const type = uniqueMarker('recent-fixture')
  const foreignTenantId = randomUUID()
  const inspectorPath = '/api/configs/queues-status/jobs'
  try {
    const enqueue = (tenantId: string, note: string) => queue.enqueue(
      { tenantId, jobType: type, note },
      { delayMs: 600_000 },
    )
    const firstJob = await enqueue(inspector.tenantId, 'First fixture job')
    const secondJob = await enqueue(inspector.tenantId, 'Second fixture job')
    await enqueue(foreignTenantId, 'Foreign fixture job')

    await setAuthSessionCookies(page, inspector.token, { baseUrl: baseURL, locale: 'en' })
    await page.goto('/backend/config/queues-status')
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: QUEUE_STATUS_TEST_QUEUE, exact: true }) })
    await page.getByRole('combobox', { name: 'Queue', exact: true }).click()
    await page.getByRole('option', { name: QUEUE_STATUS_TEST_QUEUE, exact: true }).click()
    await page.getByRole('textbox', { name: 'Job type' }).fill(type)
    const applied = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/configs/queues-status' && url.searchParams.get('type') === type
    })
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    expect((await applied).ok()).toBe(true)

    const browse = card.getByRole('button', { name: `Recent jobs in ${QUEUE_STATUS_TEST_QUEUE}`, exact: true })
    await browse.click()
    const dialog = page.getByRole('dialog', { name: 'Job Inspector' })
    const list = dialog.getByRole('list', { name: 'Recent jobs' })
    await expect(list.getByRole('button')).toHaveCount(2)
    await expect(dialog.getByText("Showing only your tenant's jobs.", { exact: true })).toBeVisible()
    const secondEntry = list.getByRole('button', { name: new RegExp(secondJob) })
    await secondEntry.click()
    await expect(secondEntry).toHaveAttribute('aria-pressed', 'true')
    await dialog.getByText('Payload (redacted)', { exact: true }).click()
    await expect(dialog.getByText(/Second fixture job/)).toBeVisible()
    await expect(dialog.getByText(/Foreign fixture job/)).toHaveCount(0)
    await dialog.screenshot({ path: testInfo.outputPath('7973-recent-jobs.png') })

    await dialog.getByRole('spinbutton', { name: 'Number of jobs' }).fill('1')
    await dialog.getByRole('button', { name: 'Refresh' }).click()
    await expect(list.getByRole('button')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(browse).toBeFocused()

    await page.route((url) => url.pathname === inspectorPath && url.searchParams.get('id') === firstJob, async (route) => {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      const body = await response.json() as { jobs: Array<Record<string, unknown>> }
      expect(body.jobs).toHaveLength(1)
      const job = body.jobs[0]
      await route.fulfill({ response, json: {
        ...body,
        jobs: [{
          ...job,
          state: 'failed', attemptsMade: 3,
          timestamp: Date.UTC(2026, 11, 19, 10), processedOn: Date.UTC(2026, 11, 19, 11), finishedOn: Date.UTC(2026, 11, 19, 12),
          failedReason: 'Synthetic worker failure; password=«redacted»',
        }],
      } })
    })

    await page.setViewportSize({ width: 390, height: 844 })
    await card.getByRole('button', { name: new RegExp(firstJob) }).click()
    await expect(dialog.getByText('failed', { exact: true })).toBeVisible()
    await expect(dialog.getByText('3', { exact: true })).toBeVisible()
    for (const label of ['Enqueued at', 'Started at', 'Finished at']) {
      const field = dialog.getByText(label, { exact: true }).locator('..').locator('dd')
      await expect(field).not.toBeEmpty()
    }
    await expect(dialog.getByText('Synthetic worker failure; password=«redacted»', { exact: true })).toBeVisible()
    await dialog.screenshot({ path: testInfo.outputPath('7973-failed-job-mobile.png') })
  } finally {
    try {
      await cleanupTestJobs(queue, [inspector.tenantId, foreignTenantId], [type])
    } finally {
      await inspector.cleanup()
    }
  }
})
