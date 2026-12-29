import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

/**
 * TC-CRM-14777: the Kanban quick-add dialog finds a company that is not among the ones the page
 * preloaded (the first 100 by name). The preload is answered with an empty list here, so the test
 * does not need more than 100 companies; the search itself runs against the real API.
 */
test('TC-CRM-14777: quick deal finds a company outside the preloaded list', async ({ page, request, baseURL }) => {
  const stamp = randomUUID().slice(0, 8)
  const token = await getAuthToken(request, 'admin')
  const companyName = `Zenith ${stamp}`
  const title = `Quick deal ${stamp}`
  let companyId: string | null = null
  let pipelineId: string | null = null
  let stageId: string | null = null
  let dealId: string | null = null

  try {
    companyId = await createCompanyFixture(request, token, companyName)
    pipelineId = await createPipelineFixture(request, token, { name: `QA 14777 ${stamp}` })
    stageId = await createPipelineStageFixture(request, token, { pipelineId, label: `Stage ${stamp}`, order: 0 })

    await page.route(
      (url) => url.pathname === '/api/customers/companies' && !url.searchParams.has('search'),
      (route) => route.fulfill({ json: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 0 } }),
    )
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.goto(`/backend/customers/deals/pipeline?pipelineId=${encodeURIComponent(pipelineId)}`, {
      waitUntil: 'domcontentloaded',
    })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
    await page.getByRole('button', { name: `Quickly add a deal to Stage ${stamp}`, exact: true }).click()

    const dialog = page.getByRole('dialog', { name: 'Quick deal', exact: true })
    await dialog.getByRole('textbox', { name: /^Deal title\b/ }).fill(title)
    const company = dialog.getByPlaceholder('Pick a company or add new…')
    await company.fill(companyName)
    await page.getByRole('option', { name: companyName }).click()
    await expect(company).toHaveValue(companyName)

    const created = page.waitForResponse(
      (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/customers/deals',
    )
    await dialog.getByRole('button', { name: 'Add deal', exact: true }).click()
    const response = await created
    expect(response.status()).toBe(201)
    dealId = ((await response.json()) as { id: string }).id

    const detail = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}`, { token })
    const body = await readJsonSafe<{ linkedCompanyIds?: string[] }>(detail)
    expect(body?.linkedCompanyIds).toEqual([companyId])
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', stageId)
    await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
  }
})
