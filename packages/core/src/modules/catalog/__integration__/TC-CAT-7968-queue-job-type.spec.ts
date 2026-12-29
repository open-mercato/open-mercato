import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createModuleQueue } from '@open-mercato/queue'

export const integrationMeta = { dependsOnModules: ['configs', 'progress'] }

const queueName = 'catalog-product-bulk-create'
const jobType = 'catalog:product-bulk-create'
const statusPath = '/api/configs/queues-status'

test('TC-CAT-7968: Queue status filters catalog jobs by their published type', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const tenantId = randomUUID()
  const otherType = `qa-other-${randomUUID()}`
  const queue = createModuleQueue<{ tenantId: string; progressJobId: string }>(queueName)

  try {
    const createJob = (type: string) => queue.enqueue({ tenantId, progressJobId: randomUUID() }, { jobType: type, delayMs: 600_000 })
    const productJobId = await createJob(jobType)
    const otherJobId = await createJob(otherType)

    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.goto('/backend/config/queues-status')
    await page.getByRole('combobox', { name: 'Queue' }).click()
    await page.getByRole('option', { name: queueName, exact: true }).click()
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: queueName, exact: true }) })

    async function applyType(type: string) {
      await page.getByRole('textbox', { name: 'Job type' }).fill(type)
      const response = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === statusPath && url.searchParams.get('queue') === queueName && url.searchParams.get('type') === type
      })
      await page.getByRole('button', { name: 'Apply' }).click()
      expect((await response).ok()).toBe(true)
    }

    await applyType(jobType)
    const productJob = card.getByRole('row').filter({ has: page.getByRole('cell', { name: productJobId, exact: true }) })
    const otherJob = card.getByRole('row').filter({ has: page.getByRole('cell', { name: otherJobId, exact: true }) })
    await expect(productJob.getByRole('cell', { name: jobType, exact: true })).toBeVisible()
    await expect(otherJob).toHaveCount(0)
    await testInfo.attach('catalog-bulk-create-type-filter', { body: await card.screenshot(), contentType: 'image/png' })

    await applyType(otherType)
    await expect(otherJob.getByRole('cell', { name: otherType, exact: true })).toBeVisible()
    await expect(productJob).toHaveCount(0)
  } finally {
    try {
      await queue.removeQueuedJobsByScope?.({ tenantId })
    } finally {
      await queue.close()
    }
  }
})
