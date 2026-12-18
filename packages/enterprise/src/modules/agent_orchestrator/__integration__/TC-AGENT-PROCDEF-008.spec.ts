import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import en from '../i18n/en.json' with { type: 'json' }
import pl from '../i18n/pl.json' with { type: 'json' }

const definitionsPath = '/api/agent_orchestrator/processes'
const listPath = '/backend/processes/definitions'

const cases = [
  { place: 'header', locale: 'en', labels: en, cancelLabel: 'Cancel', actionsLabel: 'Open actions', width: 1440, height: 900 },
  { place: 'footer', locale: 'pl', labels: pl, cancelLabel: 'Anuluj', actionsLabel: 'Otwórz akcje', width: 390, height: 844 },
] as const

for (const { place, locale, labels, cancelLabel, actionsLabel, width, height } of cases) {
  test(`TC-AGENT-PROCDEF-008: ${place} Cancel discards create and edit drafts (${locale})`, async ({ page, request, baseURL }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const name = `TC-PROCDEF-008 ${randomUUID()}`
    const created = await apiRequest(request, 'POST', definitionsPath, {
      token,
      data: { name, workflowMode: 'workflow', workflowId: 'tc-procdef-008', enabled: false, triggers: [{ kind: 'manual' }] },
    })
    expect(created.status()).toBe(201)
    const body = await readJsonSafe<{ id?: string }>(created)
    const id = expectId(body?.id, 'Process definition id')

    try {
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

      const openEditor = async () => {
        await row.getByRole('button', { name: actionsLabel }).click()
        await page.getByRole('menuitem', { name: labels['agent_orchestrator.processDefinitions.list.actions.edit'], exact: true }).click()
        await expect(page.getByRole('heading', { name: labels['agent_orchestrator.processDefinitions.form.editTitle'] })).toBeVisible()
      }

      await openEditor()
      await nameField.fill('Discard this edit')
      await expect(cancelActions).toHaveCount(2)
      await cancel.click()
      await expect(list).toBeVisible()
      await expect(page).toHaveURL(new RegExp(`${listPath}$`))
      await list.scrollIntoViewIfNeeded()
      await testInfo.attach(`process-${place}-edit-canceled`, { body: await page.screenshot(), contentType: 'image/png' })

      await openEditor()
      await expect(nameField).toHaveValue(name)
      await cancel.click()
      await expect(row).toBeVisible()
      expect(writes).toEqual([])
    } finally {
      const deleted = await apiRequest(request, 'DELETE', `${definitionsPath}?id=${encodeURIComponent(id)}`, { token })
      expect(deleted.ok(), 'owned definition is deleted').toBe(true)
    }
  })
}
