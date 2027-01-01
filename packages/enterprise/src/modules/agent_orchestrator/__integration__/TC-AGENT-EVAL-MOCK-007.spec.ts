import { randomInt } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteEvalSetRowsForAgent, loginAs } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-EVAL-MOCK-007: tool mocks are authored, reviewed, edited and
 * imported in the backend.
 * Source: spec .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md.
 */

const AGENT = 'deals.health_check'
const CASES_PATH = '/api/agent_orchestrator/eval-cases'
const ADMIN_EMAIL = 'admin@acme.com'
const ADMIN_PASSWORD = 'secret'

type CaseDetail = { status?: string; mock_count?: number; mocks?: { tools?: Array<{ id: string; tool: string }> } | null }

const casesUrl = (agentId: string) => `/backend/agents/${encodeURIComponent(agentId)}?tab=evaluation&section=cases`

async function addMock(page: Page, tool: string) {
  const editor = page.getByTestId('eval-case-mocks-editor')
  await editor.getByRole('button', { name: 'Add mock' }).click()
  const row = editor.getByTestId('eval-case-mock-row').last()
  await row.getByLabel('Tool').fill(tool)
  await row.getByLabel('Tool').press('Tab')
}

test('TC-AGENT-EVAL-MOCK-007: author, edit, review and import eval case mocks', async ({ page, request }) => {
  const token = await getAuthToken(request, ADMIN_EMAIL, ADMIN_PASSWORD)
  const agentId = `qa_eval_mock_007_${Date.now()}_${randomInt(1_000_000)}`
  const createdIds: string[] = []
  const caseName = `mock-ui-${randomInt(1_000_000)}`
  const importKey = `ui-import-${Date.now()}-${randomInt(1_000_000)}`
  let limited: ScopedActor | null = null
  const toolSuggestionsGate = Promise.withResolvers<void>()
  const toolSuggestionsRequested = Promise.withResolvers<void>()
  const agentDetailRoute = `**/api/agent_orchestrator/agents/${AGENT}`

  const read = async (id: string): Promise<CaseDetail> =>
    (await readJsonSafe<CaseDetail>(await apiRequest(request, 'GET', `${CASES_PATH}/${id}`, { token }))) ?? {}

  try {
    await loginAs(page, ADMIN_EMAIL, ADMIN_PASSWORD)
    await page.goto(casesUrl(AGENT), { waitUntil: 'domcontentloaded' })
    const newCase = page.getByRole('button', { name: /new case/i })
    await expect(newCase).toBeVisible()
    await page.route(agentDetailRoute, async (route) => {
      toolSuggestionsRequested.resolve()
      await toolSuggestionsGate.promise
      await route.continue()
    })
    await newCase.click()
    const drawer = page.getByRole('dialog')
    await drawer.getByLabel('Name').fill(caseName)
    await drawer.getByLabel('Input').fill('{"dealId":"d1"}')

    await drawer.getByTestId('eval-case-mocks-editor').getByRole('button', { name: 'Add mock' }).click()
    await toolSuggestionsRequested.promise
    const firstTool = drawer.getByLabel('Tool', { exact: true })
    await firstTool.fill('customers.get_deal')
    const toolSuggestionsResponse = page.waitForResponse((response) => response.url().endsWith(`/api/agent_orchestrator/agents/${AGENT}`))
    toolSuggestionsGate.resolve()
    await toolSuggestionsResponse
    const unmocked = drawer.getByTestId('eval-case-mocks-unmocked')
    await expect(unmocked).toContainText('customers.analyze_deals')
    await expect(firstTool).toBeFocused()
    await expect(firstTool).toHaveValue('customers.get_deal')
    await firstTool.press('Tab')
    await page.unroute(agentDetailRoute)
    await addMock(page, 'qa.not_declared')
    await expect(drawer.getByText('The agent does not declare this tool.')).toBeVisible()
    await drawer.getByTestId('eval-case-mock-row').last().getByRole('button', { name: 'Remove mock' }).click()
    await addMock(page, 'customers.analyze_deals')
    await expect(unmocked).toContainText(/All declared tools are mocked|agent_orchestrator|Without a mock/)

    const argsField = drawer.getByTestId('eval-case-mock-row').last().getByLabel('Arguments (JSON)')
    await argsField.fill('{')
    await drawer.getByRole('button', { name: /create|add case|save/i }).last().click()
    await expect(drawer.getByText('Enter valid JSON.')).toBeVisible()
    await argsField.fill('{"password":"made-up"}')
    await expect(drawer.getByTestId('eval-case-mocks-secret-warning')).toBeVisible()

    await drawer.getByRole('radio', { name: 'JSON' }).click()
    await expect(drawer.getByTestId('eval-case-mocks-json')).toContainText('customers.analyze_deals')
    await drawer.getByRole('radio', { name: 'Visual' }).click()

    const createResponse = page.waitForResponse((response) => response.url().endsWith(CASES_PATH) && response.request().method() === 'POST')
    await drawer.getByRole('button', { name: /create|add case|save/i }).last().click()
    const created = (await (await createResponse).json()) as { id: string }
    createdIds.push(created.id)
    const stored = await read(created.id)
    expect(stored.mock_count).toBe(2)
    expect(new Set(stored.mocks?.tools?.map((mock) => mock.id)).size).toBe(2)

    const row = page.getByRole('row', { name: new RegExp(caseName) })
    await expect(row.getByTestId('eval-case-mock-count')).toHaveText('2')

    expect((await apiRequest(request, 'POST', `${CASES_PATH}/${created.id}/approve`, { token })).status()).toBe(200)

    await page.goto(`/backend/eval-cases/${created.id}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('eval-case-mocks-summary')).toContainText('customers.get_deal')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editDrawer = page.getByRole('dialog')
    await expect(editDrawer.getByTestId('eval-case-mocks-editor')).toBeVisible()
    await editDrawer.getByRole('textbox').first().fill(`${caseName}-renamed`)
    await editDrawer.getByRole('button', { name: 'Save' }).click()
    await expect(editDrawer.getByTestId('eval-case-mocks-editor')).toBeHidden()
    expect((await read(created.id)).status).toBe('approved')

    await editDrawer.getByRole('button', { name: 'Edit', exact: true }).click()
    await editDrawer.getByTestId('eval-case-mock-row').first().getByRole('button', { name: 'Remove mock' }).click()
    expect((await apiRequest(request, 'PUT', CASES_PATH, { token, data: { id: created.id, name: 'changed elsewhere' } })).status()).toBe(200)
    await editDrawer.getByRole('button', { name: 'Save' }).click()
    await expect(editDrawer.getByTestId('eval-case-mock-row')).toHaveCount(1)
    expect((await read(created.id)).mock_count).toBe(2)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await editDrawer.getByTestId('eval-case-mock-row').first().getByRole('button', { name: 'Remove mock' }).click()
    await editDrawer.getByRole('button', { name: 'Save' }).click()
    await expect(editDrawer.getByTestId('eval-case-mocks-editor')).toBeHidden()
    expect(await read(created.id)).toMatchObject({ status: 'draft', mock_count: 1 })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const remaining = editDrawer.getByTestId('eval-case-mock-row').first()
    await remaining.getByRole('button', { name: 'customers.analyze_deals' }).click()
    await remaining.getByLabel('Tool').fill('customers.get_deal')
    await remaining.getByLabel('Tool').press('ControlOrMeta+Enter')
    await expect(editDrawer.getByTestId('eval-case-mocks-editor')).toBeHidden()
    expect((await read(created.id)).mocks?.tools).toEqual([
      expect.objectContaining({ id: 'customers.get_deal#0', tool: 'customers.get_deal' }),
    ])

    expect((await apiRequest(request, 'POST', `${CASES_PATH}/${created.id}/archive`, { token })).status()).toBe(200)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('eval-case-mocks-summary')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeHidden()

    const importCase = (mocks?: unknown) => JSON.stringify({
      format: 'open-mercato.agent-eval-set',
      formatVersion: 1,
      agentId,
      assertions: [],
      cases: [{ key: importKey, input: { q: 1 }, ...(mocks ? { mocks } : {}) }],
    })
    await page.goto(casesUrl(AGENT), { waitUntil: 'domcontentloaded' })
    const importSet = async (text: string) => {
      await page.getByTestId('eval-set-import-trigger').click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox').fill(text.replace(agentId, AGENT))
      return dialog
    }
    const first = await importSet(importCase({ tools: [{ tool: 'customers.get_deal', match: 'any', output: 1 }] }))
    await expect(first.getByTestId('eval-set-import-mocks')).toContainText('customers.get_deal')
    await first.getByTestId('eval-set-import-submit').click()
    await expect(first).toBeHidden()
    const second = await importSet(importCase())
    await second.getByTestId('eval-set-import-submit').click()
    await expect(page.getByText(/Mocks already stored in the database were kept/)).toBeVisible()

    limited = await createMinimalRoleUser(request, { features: ['agent_orchestrator.eval.manage'], label: 'eval-mock-007' })
    await page.context().clearCookies()
    await limited.openSession(page, { locale: 'en' })
    await page.goto(`/backend/eval-cases/${created.id}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('eval-case-mocks-summary')).toBeVisible()
  } finally {
    toolSuggestionsGate.resolve()
    await page.unroute(agentDetailRoute)
    for (const id of createdIds) {
      await apiRequest(request, 'POST', `${CASES_PATH}/${id}/archive`, { token }).catch(() => undefined)
    }
    const listed = await apiRequest(request, 'GET', `${CASES_PATH}?agentDefinitionId=${AGENT}&sourceType=file&pageSize=100`, { token })
    const imported = (await readJsonSafe<{ items?: Array<{ id: string; external_key?: string }> }>(listed))?.items ?? []
    for (const item of imported.filter((entry) => entry.external_key === importKey)) {
      await apiRequest(request, 'POST', `${CASES_PATH}/${item.id}/archive`, { token }).catch(() => undefined)
    }
    await limited?.cleanup()
    await deleteEvalSetRowsForAgent(agentId).catch(() => undefined)
  }
})
