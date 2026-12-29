import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createDealFixture,
  createPipelineFixture,
  deleteEntityByBody,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { contrastRatio } from '@open-mercato/shared/lib/branding/brand-style'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'auth'] }

const dealsPath = '/api/customers/deals'
const pipelinesPath = '/api/customers/pipelines'
const viewFeatures = ['customers.deals.view', 'customers.people.view', 'customers.companies.view', 'customers.pipelines.view']

test('a view-only Deals list has no create action in its header or empty state', async ({ page, request }, testInfo) => {
  const viewer = await createMinimalRoleUser(request, {
    label: 'deals-create-view-only',
    features: viewFeatures,
    organizations: 'home+other',
  })

  try {
    await viewer.openSession(page, { locale: 'en' })
    await page.goto('/backend/customers/deals')
    await expect(page.getByText('No deals yet', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'New deal', exact: true })).toHaveCount(0)
    await testInfo.attach('deals-view-only', { body: await page.screenshot(), contentType: 'image/png' })
  } finally {
    await viewer.cleanup()
  }
})

test('Deal writes reject a missing owner and leave the existing owner intact', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const ownerUserId = getTokenScope(token).userId
  const missingOwnerUserId = randomUUID()
  const title = `QA deal owner ${randomUUID()}`
  let rejectedCreateId: string | null = null
  let dealId: string | null = null

  try {
    const invalidCreate = await apiRequest(request, 'POST', dealsPath, {
      token,
      data: { title, ownerUserId: missingOwnerUserId },
    })
    const invalidBody = await readJsonSafe<{ id?: string; dealId?: string }>(invalidCreate)
    rejectedCreateId = invalidBody?.dealId ?? invalidBody?.id ?? null
    expect(invalidCreate.status()).toBe(400)

    dealId = await createDealFixture(request, token, { title, ownerUserId })
    const before = await apiRequest(request, 'GET', `${dealsPath}?id=${dealId}`, { token })
    expect(before.ok()).toBe(true)
    const stored = await readJsonSafe<{ items: Array<{ owner_user_id: string; updated_at: string }> }>(before)
    const record = stored?.items[0]
    if (!record) throw new Error('Expected the created deal in the list response')
    expect(record.owner_user_id).toBe(ownerUserId)
    expect(record.updated_at).toBeTruthy()

    const invalidUpdate = await apiRequest(request, 'PUT', dealsPath, {
      token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: record.updated_at },
      data: { id: dealId, ownerUserId: missingOwnerUserId },
    })
    expect(invalidUpdate.status()).toBe(400)

    const after = await apiRequest(request, 'GET', `${dealsPath}?id=${dealId}`, { token })
    expect(after.ok()).toBe(true)
    expect(await readJsonSafe(after)).toMatchObject({ items: [{ owner_user_id: ownerUserId }] })
  } finally {
    await deleteEntityByBody(request, token, dealsPath, rejectedCreateId)
    await deleteEntityByBody(request, token, dealsPath, dealId)
  }
})

test('the pipeline stage loading error meets WCAG AA text contrast', async ({ baseURL, page, request }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const pipelineName = `QA stage contrast ${randomUUID()}`
  const pipelineId = await createPipelineFixture(request, token, { name: pipelineName })

  try {
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.route('**/api/customers/pipeline-stages?*', async (route) => {
      const currentPipelineId = new URL(route.request().url()).searchParams.get('pipelineId')
      if (currentPipelineId === pipelineId) {
        await route.fulfill({ status: 503, json: { error: 'Pipeline stages unavailable' } })
        return
      }
      await route.continue()
    })
    await page.goto('/backend/customers/deals/create')
    await page.getByRole('combobox', { name: 'Pipeline', exact: true }).click()
    await page.getByRole('option', { name: pipelineName, exact: true }).click()

    const label = page.getByText('Could not load the stages of this pipeline.', { exact: true })
    await expect(label).toBeVisible()
    const colors = await label.evaluate((element) => {
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      if (!context) throw new Error('[internal] Canvas context unavailable')
      const colorAt = () => `#${Array.from(context.getImageData(0, 0, 1, 1).data)
        .slice(0, 3).map((channel) => channel.toString(16).padStart(2, '0')).join('')}`

      const backgrounds: Array<string> = []
      for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
        backgrounds.push(getComputedStyle(ancestor).backgroundColor)
      }
      for (const background of backgrounds.reverse()) {
        context.fillStyle = background
        context.fillRect(0, 0, 1, 1)
      }
      const background = colorAt()
      context.fillStyle = getComputedStyle(element).color
      context.fillRect(0, 0, 1, 1)
      return { foreground: colorAt(), background }
    })
    expect(contrastRatio(colors.foreground, colors.background)).toBeGreaterThanOrEqual(4.5)
    await testInfo.attach('deal-stage-load-error', { body: await page.screenshot(), contentType: 'image/png' })
  } finally {
    await deleteEntityByBody(request, token, pipelinesPath, pipelineId)
  }
})
