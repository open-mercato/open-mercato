import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createPipelineFixture, deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteEntityByPathIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const stagesPath = '/api/customers/pipeline-stages'
const dictionaryPath = '/api/customers/dictionaries/pipeline-stages'

async function readStageColor(request: APIRequestContext, token: string, pipelineId: string, stageId: string) {
  const response = await apiRequest(request, 'GET', `${stagesPath}?pipelineId=${pipelineId}`, { token })
  expect(response.ok()).toBe(true)
  const body = await readJsonSafe<{ items: { id: string; color: string | null }[] }>(response)
  return body?.items.find((stage) => stage.id === stageId)?.color
}

async function openPipelineViaPicker(page: Page, pipelineName: string) {
  const pipelinesLoaded = page.waitForResponse(
    (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/customers/pipelines',
    { timeout: 10_000 },
  )
  await page.goto('/backend/customers/deals/pipeline', { waitUntil: 'domcontentloaded' })
  expect((await pipelinesLoaded).ok()).toBe(true)

  const trigger = page.getByRole('button', { name: /^Pipeline:/ })
  const radio = page.getByRole('radio', { name: pipelineName, exact: true })
  const dialog = page.getByRole('dialog').filter({ has: radio })
  await expect(trigger).toBeVisible({ timeout: 10_000 })
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await dialog.isVisible().catch(() => false)) break
    await trigger.click({ timeout: 2_000 }).catch(() => {})
    if (await expect(dialog).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break
  }
  await expect(dialog).toBeVisible({ timeout: 5_000 })
  await radio.click()
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(page.getByRole('button', { name: `Pipeline: ${pipelineName}`, exact: true })).toBeVisible({ timeout: 10_000 })
}

async function reloadPipeline(page: Page, pipelineId: string, pipelineName: string) {
  const stagesLoaded = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname === stagesPath
      && url.searchParams.get('pipelineId') === pipelineId
  }, { timeout: 10_000 })
  await page.goto(`/backend/customers/deals/pipeline?pipelineId=${encodeURIComponent(pipelineId)}`, { waitUntil: 'domcontentloaded' })
  expect((await stagesLoaded).ok()).toBe(true)
  await expect(page.getByRole('button', { name: `Pipeline: ${pipelineName}`, exact: true })).toBeVisible({ timeout: 10_000 })
}

test('TC-CRM-8383: stage colors persist and render on the Kanban board', async ({ page, request, baseURL }) => {
  const token = await getAuthToken(request, 'admin')
  const suffix = crypto.randomUUID().slice(0, 8)
  const pipelineName = `Color pipeline ${suffix}`
  const stageLabel = `Color stage ${suffix}`
  const pipelineId = await createPipelineFixture(request, token, { name: pipelineName })
  let stageId: string | null = null
  let entryPath: string | null = null

  try {
    const created = await apiRequest(request, 'POST', stagesPath, { token, data: { pipelineId, label: stageLabel, color: 'pink' } })
    expect(created.status()).toBe(201)
    stageId = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'Pipeline stage ID')

    const dictionary = await apiRequest(request, 'GET', `${dictionaryPath}?labels=base`, { token })
    expect(dictionary.ok()).toBe(true)
    const entries = await readJsonSafe<{ items: { id: string; value: string }[] }>(dictionary)
    const entryId = expectId(entries?.items.find((entry) => entry.value === stageLabel)?.id, 'Pipeline-stage dictionary entry ID')
    entryPath = `${dictionaryPath}/${entryId}`

    expect(await readStageColor(request, token, pipelineId, stageId)).toBe('pink')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await openPipelineViaPicker(page, pipelineName)
    await expect(page.getByText(stageLabel, { exact: true })).toBeVisible()
    const accentSelector = 'div[aria-hidden="true"][class~="h-1.5"][class~="rounded-sm"]'
    const accent = page.locator(`div:has(> ${accentSelector})`)
      .filter({ has: page.getByText(stageLabel, { exact: true }) })
      .locator(`:scope > ${accentSelector}`)
    await expect(accent).toHaveClass(/bg-status-pink-icon/)

    const toneEdit = await apiRequest(request, 'PUT', stagesPath, { token, data: { id: stageId, color: 'brand' } })
    expect(toneEdit.ok()).toBe(true)
    expect(await readStageColor(request, token, pipelineId, stageId)).toBe('brand')

    const edited = await apiRequest(request, 'PUT', stagesPath, { token, data: { id: stageId, color: '#22D3BB' } })
    expect(edited.ok()).toBe(true)
    expect(await readStageColor(request, token, pipelineId, stageId)).toBe('#22d3bb')
    await reloadPipeline(page, pipelineId, pipelineName)
    await expect(accent).toHaveCSS('background-color', 'rgb(34, 211, 187)')

    const patched = await apiRequest(request, 'PATCH', entryPath, { token, data: { color: 'warning' } })
    expect(patched.ok()).toBe(true)
    expect(await readStageColor(request, token, pipelineId, stageId)).toBe('warning')
    await reloadPipeline(page, pipelineId, pipelineName)
    await expect(accent).toHaveClass(/bg-status-warning-icon/)

    const cleared = await apiRequest(request, 'PUT', stagesPath, { token, data: { id: stageId, color: null } })
    expect(cleared.ok()).toBe(true)
    expect(await readStageColor(request, token, pipelineId, stageId)).toBeNull()
    await reloadPipeline(page, pipelineId, pipelineName)
    await expect(accent).toHaveClass(/bg-status-success-icon/)
  } finally {
    await Promise.all([
      deleteEntityByBody(request, token, stagesPath, stageId).catch(() => {}),
      deleteEntityByPathIfExists(request, token, entryPath).catch(() => {}),
    ])
    await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId).catch(() => {})
  }
})
