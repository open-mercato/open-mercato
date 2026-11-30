import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'channel_imap', 'dashboards'],
  requiredEnvVars: ['OM_PRESET_BOOT'],
}

test.beforeEach(() => {
  test.skip(process.env.OM_PRESET_BOOT !== 'crm', 'Covers the CRM starter preset')
})

test('the CRM preset can create a linked company, person, and deal and move the deal', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID().slice(0, 8)
  let companyId: string | null = null
  let personId: string | null = null
  let pipelineId: string | null = null
  let initialStageId: string | null = null
  let nextStageId: string | null = null
  let dealId: string | null = null

  try {
    companyId = await createCompanyFixture(request, token, `QA CRM Company ${stamp}`)
    personId = await createPersonFixture(request, token, {
      firstName: 'QA',
      lastName: stamp,
      displayName: `QA ${stamp}`,
      companyEntityId: companyId,
    })
    pipelineId = await createPipelineFixture(request, token, { name: `QA CRM Pipeline ${stamp}` })
    initialStageId = await createPipelineStageFixture(request, token, { pipelineId, label: 'Qualify', order: 0 })
    nextStageId = await createPipelineStageFixture(request, token, { pipelineId, label: 'Negotiate', order: 1 })
    dealId = await createDealFixture(request, token, {
      title: `QA CRM Deal ${stamp}`,
      companyIds: [companyId],
      personIds: [personId],
      pipelineId,
      pipelineStageId: initialStageId,
    })
    const move = await apiRequest(request, 'PUT', '/api/customers/deals', {
      token,
      data: { id: dealId, pipelineStageId: nextStageId },
    })
    expect(move.status()).toBe(200)
    const detail = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}`, { token })
    expect(detail.status()).toBe(200)
    expect(await detail.json()).toMatchObject({ deal: { pipelineStageId: nextStageId } })
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', nextStageId)
    await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', initialStageId)
    await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
    await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
  }
})

test('the CRM preset offers a mailbox provider on the communication channels page', async ({ page }) => {
  await login(page, 'admin')
  await page.goto('/backend/profile/communication-channels')
  await page.getByRole('button', { name: 'Connect channel', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Connect IMAP', exact: true })).toBeVisible()
})

test('the CRM preset lists analytics widgets contributed by Customers', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const response = await apiRequest(request, 'GET', '/api/dashboards/widgets/catalog', { token })
  expect(response.status()).toBe(200)
  const { items } = await response.json() as { items: Array<{ id: string; moduleId: string }> }
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'dashboards.analytics.pipelineSummary', moduleId: 'customers' }),
  ]))
  expect(items.map((item) => item.id)).not.toContain('dashboards.analytics.revenueKpi')
})
