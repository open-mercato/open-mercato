import { randomUUID } from 'node:crypto'
import { expect, test as base, type Locator, type Page, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import en from '../i18n/en.json' with { type: 'json' }
import pl from '../i18n/pl.json' with { type: 'json' }

export const integrationMeta = { dependsOnModules: ['agent_orchestrator', 'workflows'] }

const definitionsPath = '/api/agent_orchestrator/processes'
const listPath = '/backend/processes/definitions'

const test = base.extend<{ definition: { name: string; token: string } }>({
  definition: async ({ request }, use) => {
    const token = await getAuthToken(request, 'admin')
    const name = `TC-PROCDEF-008 ${randomUUID()}`
    const workflow = buildMinimalDefinitionPayload(Date.now(), `-procdef-008-${randomUUID()}`)
    const workflowDefinitionId = await createWorkflowDefinitionFixture(request, token, workflow)
    const created = await apiRequest(request, 'POST', definitionsPath, {
      token,
      data: { name, workflowMode: 'workflow', workflowId: workflow.workflowId, enabled: false, triggers: [{ kind: 'manual' }] },
    })
    expect(created.status()).toBe(201)
    const body = await readJsonSafe<{ id?: string }>(created)
    const id = expectId(body?.id, 'Process definition id')

    try {
      await use({ name, token })
    } finally {
      const deleted = await apiRequest(request, 'DELETE', `${definitionsPath}?id=${encodeURIComponent(id)}`, { token })
      expect(deleted.ok(), 'owned definition is deleted').toBe(true)
      await deleteWorkflowDefinitionIfExists(request, token, workflowDefinitionId)
    }
  },
})

async function openEditor(page: Page, row: Locator, actionsLabel: string, labels: typeof en | typeof pl) {
  await row.getByRole('button', { name: actionsLabel }).click()
  await page.getByRole('menuitem', { name: labels['agent_orchestrator.processDefinitions.list.actions.edit'], exact: true }).click()
  await expect(page.getByRole('heading', { name: labels['agent_orchestrator.processDefinitions.form.editTitle'] })).toBeVisible()
}

const cases = [
  { place: 'header', locale: 'en', labels: en, cancelLabel: 'Cancel', actionsLabel: 'Open actions', width: 1440, height: 900 },
  { place: 'footer', locale: 'pl', labels: pl, cancelLabel: 'Anuluj', actionsLabel: 'Otwórz akcje', width: 390, height: 844 },
] as const

for (const { place, locale, labels, cancelLabel, actionsLabel, width, height } of cases) {
  test(`TC-AGENT-PROCDEF-008: ${place} Cancel discards create and edit drafts (${locale})`, async ({ page, definition, baseURL }, testInfo) => {
    const { token, name } = definition
    await page.setViewportSize({ width, height })
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale })
    const writes: string[] = []
    page.on('request', (pending) => {
      if (new URL(pending.url()).pathname === definitionsPath && pending.method() !== 'GET') {
        writes.push(pending.method())
      }
    })

    await page.goto(listPath, { waitUntil: 'domcontentloaded' })
    const list = page.getByRole('heading', { name: labels['agent_orchestrator.processDefinitions.list.title'] })
    const create = page.getByRole('button', { name: labels['agent_orchestrator.processDefinitions.actions.new'] })
    const row = page.getByRole('row').filter({ hasText: name })
    const nameField = page.getByRole('textbox', { name: new RegExp(`^${labels['agent_orchestrator.processDefinitions.form.name']}\\b`) })
    const cancelActions = page.getByRole('button', { name: cancelLabel, exact: true })
      .or(page.getByRole('link', { name: cancelLabel, exact: true }))
    const cancel = place === 'header' ? cancelActions.first() : cancelActions.last()

    await create.click()
    await expect(page.getByRole('heading', { name: labels['agent_orchestrator.processDefinitions.form.createTitle'] })).toBeVisible()
    await nameField.fill('Discard this new definition')
    await expect(cancelActions).toHaveCount(2)
    await cancel.scrollIntoViewIfNeeded()
    await testInfo.attach(`process-${place}-create-before-cancel`, { body: await page.screenshot(), contentType: 'image/png' })
    await cancel.click()
    await expect(list).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`${listPath}$`))

    await create.click()
    await expect(nameField).toHaveValue('')
    await cancel.click()
    await expect(list).toBeVisible()

    await openEditor(page, row, actionsLabel, labels)
    await nameField.fill('Discard this edit')
    await expect(cancelActions).toHaveCount(2)
    await cancel.click()
    await expect(list).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`${listPath}$`))
    await list.scrollIntoViewIfNeeded()
    await testInfo.attach(`process-${place}-edit-canceled`, { body: await page.screenshot(), contentType: 'image/png' })

    await openEditor(page, row, actionsLabel, labels)
    await expect(nameField).toHaveValue(name)
    await cancel.click()
    await expect(row).toBeVisible()
    expect(writes).toEqual([])
  })
}

test('TC-AGENT-PROCDEF-008: an earlier save leaves a reopened draft intact', async ({ page, definition, baseURL }, testInfo) => {
  await setAuthSessionCookies(page, definition.token, { baseUrl: baseURL, locale: 'en' })
  await page.goto(listPath, { waitUntil: 'domcontentloaded' })
  const row = page.getByRole('row').filter({ hasText: definition.name })
  await openEditor(page, row, 'Open actions', en)

  let releaseSave = () => {}
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
  const isDefinitionSave = (request: Request) => (
    new URL(request.url()).pathname === definitionsPath && request.method() === 'PUT'
  )
  await page.route(`**${definitionsPath}`, async (route) => {
    if (!isDefinitionSave(route.request())) return route.fallback()
    const response = await route.fetch()
    await saveGate
    await route.fulfill({ response })
  })

  try {
    const nameField = page.getByRole('textbox', { name: /^Name\b/ })
    await nameField.fill(`${definition.name} saved`)
    const saveStarted = page.waitForRequest(isDefinitionSave)
    await page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.form.submit'] }).first().click()
    await saveStarted
    await page.getByRole('button', { name: 'Cancel', exact: true }).first().click()
    await page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.actions.new'] }).click()
    await nameField.fill('Keep this reopened draft')

    const saved = page.waitForResponse((response) => isDefinitionSave(response.request()))
    releaseSave()
    expect((await saved).ok()).toBe(true)
    await expect(page.getByText(en['agent_orchestrator.processDefinitions.flash.saved'])).toBeVisible()
    await expect(nameField).toHaveValue('Keep this reopened draft')
    await testInfo.attach('process-reopened-draft-preserved', { body: await page.screenshot(), contentType: 'image/png' })
  } finally {
    releaseSave()
  }
})
