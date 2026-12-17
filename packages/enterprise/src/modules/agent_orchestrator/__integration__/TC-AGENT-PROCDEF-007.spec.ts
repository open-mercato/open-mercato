import { expect, test, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import en from '../i18n/en.json' with { type: 'json' }

/**
 * TC-AGENT-PROCDEF-007 — a single-agent definition stays editable from its
 * detail page (issue #12734).
 *
 * `singleAgent` and `grantedFeatures` live on the bound WORKFLOW, not on the
 * definition row. The detail route has to read them back the way the list does;
 * otherwise the detail page re-sends `singleAgent: undefined` with
 * `workflowMode: 'single_agent'` and every Goal & KPIs / Triggers / Milestones
 * save fails validation with 400, and it re-sends `grantedFeatures: []`, which
 * would clear the workflow's execution grant.
 *
 * Self-contained: every definition is created here and removed in `finally`.
 */

const DEFINITIONS = '/api/agent_orchestrator/processes'
const AGENT_ID = 'deals.health_check'
const AGENT_LABEL = 'Deal health check'

type DefinitionDetail = {
  id?: string
  name?: string
  workflowMode?: string
  workflowId?: string | null
  singleAgent?: { agentId?: string } | null
  grantedFeatures?: string[]
  goal?: string | null
  triggers?: Array<{ kind?: string; eventPattern?: string }>
  milestones?: Array<{ key?: string; label?: string }>
  updatedAt?: string | null
}

const label = (key: keyof typeof en): string => en[key]

async function readDefinition(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string,
): Promise<DefinitionDetail> {
  const response = await apiRequest(request, 'GET', `${DEFINITIONS}/${encodeURIComponent(id)}`, { token })
  expect(response.status(), 'definition detail must be readable').toBe(200)
  const body = await readJsonSafe<{ definition?: DefinitionDetail }>(response)
  expect(body?.definition, 'detail carries the definition').toBeTruthy()
  return body!.definition as DefinitionDetail
}

function trackDefinitionWrites(page: Page): Response[] {
  const failures: Response[] = []
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname
    if (pathname.startsWith(DEFINITIONS) && response.status() >= 400) failures.push(response)
  })
  return failures
}

function isDefinitionSave(response: Response, method: 'POST' | 'PUT'): boolean {
  return new URL(response.url()).pathname === DEFINITIONS && response.request().method() === method
}

/**
 * Clicks a detail-page save and waits for both the PUT and the detail re-fetch
 * that follows a successful save. The re-fetch resets every editor draft, so
 * the next edit must start only after it has landed.
 */
async function saveFromDetail(page: Page, id: string, click: () => Promise<void>): Promise<Response> {
  const saved = page.waitForResponse((response) => isDefinitionSave(response, 'PUT'))
  const reloaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${DEFINITIONS}/${id}` && response.request().method() === 'GET',
  )
  await click()
  const response = await saved
  if (response.ok()) await reloaded
  else reloaded.catch(() => undefined)
  return response
}

test.describe('TC-AGENT-PROCDEF-007: single-agent definition detail saves', () => {
  test('GET detail returns the singleAgent and grant read back from the bound workflow', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    let id: string | null = null
    try {
      const created = await apiRequest(request, 'POST', DEFINITIONS, {
        token,
        data: {
          name: `TC-PROCDEF-007 api ${Date.now()}`,
          workflowMode: 'single_agent',
          singleAgent: { agentId: AGENT_ID, onResult: { alwaysAsk: true } },
          grantedFeatures: ['customers.people.view'],
          triggers: [{ kind: 'manual' }],
          enabled: false,
        },
      })
      expect(created.status(), 'create returns 201').toBe(201)
      id = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(id).toBeTruthy()

      const detail = await readDefinition(request, token, id!)
      expect(detail.workflowMode).toBe('single_agent')
      expect(detail.singleAgent?.agentId).toBe(AGENT_ID)
      expect(detail.grantedFeatures).toEqual(['customers.people.view'])

      const saved = await apiRequest(request, 'PUT', DEFINITIONS, {
        token,
        data: {
          id,
          name: detail.name,
          workflowMode: detail.workflowMode,
          workflowId: detail.workflowId ?? undefined,
          singleAgent: detail.singleAgent ?? undefined,
          grantedFeatures: detail.grantedFeatures,
          goal: 'Round-trip from the detail payload',
        },
      })
      expect(saved.status(), 'a write built from the detail payload is accepted').toBe(200)

      const reread = await readDefinition(request, token, id!)
      expect(reread.goal).toBe('Round-trip from the detail payload')
      expect(reread.grantedFeatures, 'the workflow grant survives the save').toEqual(['customers.people.view'])
    } finally {
      if (id) {
        await apiRequest(request, 'DELETE', `${DEFINITIONS}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
      }
    }
  })

  test('goal, triggers and milestones save from the detail page of a definition made with New definition', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const name = `TC-PROCDEF-007 ui ${Date.now()}`
    const goal = 'Resolve every deal health check within a day'
    const eventPattern = 'customers.deal.created'
    const milestoneLabel = 'Health reviewed'
    const milestoneKey = 'health_reviewed'
    let id: string | null = null
    expect(baseURL).toBeTruthy()

    await page.context().addCookies([
      { name: 'auth_token', value: token, url: baseURL! },
      { name: 'locale', value: 'en', url: baseURL! },
      ...(scope.tenantId ? [{ name: 'om_selected_tenant', value: scope.tenantId, url: baseURL! }] : []),
      ...(scope.organizationId ? [{ name: 'om_selected_org', value: scope.organizationId, url: baseURL! }] : []),
    ])
    await acknowledgeGlobalNotices(page)
    const failures = trackDefinitionWrites(page)

    try {
      await page.goto('/backend/processes/definitions')
      await page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.actions.new') }).click()
      const nameLabel = label('agent_orchestrator.processDefinitions.form.name')
      await page.getByRole('textbox', { name: new RegExp(`^${nameLabel}\\b`) }).fill(name)
      const agent = page.getByRole('combobox', { name: label('agent_orchestrator.processDefinitions.form.agent'), exact: true })
      await agent.fill(AGENT_LABEL)
      await page.getByRole('option', { name: AGENT_LABEL, exact: true }).click()
      const createResponse = page.waitForResponse((response) => isDefinitionSave(response, 'POST'))
      await page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.form.submit') }).first().click()
      const created = await createResponse
      expect(created.status(), 'New definition creates the record').toBe(201)
      expect(created.request().postDataJSON()).toMatchObject({
        workflowMode: 'single_agent',
        singleAgent: { agentId: AGENT_ID },
      })
      id = ((await created.json()) as { id?: string }).id ?? null
      expect(id).toBeTruthy()

      await page.goto(`/backend/processes/definitions/${id}`)
      await expect(page.getByRole('heading', { name })).toBeVisible()

      await page.getByRole('button', { name: label('agent_orchestrator.kpi.edit') }).click()
      const drawer = page.getByRole('dialog', { name: label('agent_orchestrator.kpi.editor.title') })
      await drawer.getByLabel(label('agent_orchestrator.kpi.editor.goal')).fill(goal)
      const goalSave = await saveFromDetail(page, id!, () =>
        drawer.getByRole('button', { name: label('agent_orchestrator.kpi.editor.save'), exact: true }).click(),
      )
      expect(goalSave.status(), 'goal save').toBe(200)
      expect(goalSave.request().postDataJSON()).toMatchObject({ goal, workflowMode: 'single_agent', singleAgent: { agentId: AGENT_ID } })
      await expect(drawer).toBeHidden()

      await page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.triggers.addEvent') }).click()
      await page.getByRole('textbox', { name: label('agent_orchestrator.processDefinitions.triggers.event.pattern') }).fill(eventPattern)
      const triggerSave = await saveFromDetail(page, id!, () =>
        page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.triggers.save') }).click(),
      )
      expect(triggerSave.status(), 'triggers save').toBe(200)
      await expect(page.getByText(label('agent_orchestrator.processDefinitions.triggers.saved'))).toBeVisible()

      await page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.milestones.add') }).click()
      await page.getByRole('textbox', { name: label('agent_orchestrator.processDefinitions.milestones.label') }).fill(milestoneLabel)
      await page.getByRole('combobox', { name: label('agent_orchestrator.processDefinitions.milestones.key') }).fill(milestoneKey)
      const milestoneSave = await saveFromDetail(page, id!, () =>
        page.getByRole('button', { name: label('agent_orchestrator.processDefinitions.milestones.save') }).click(),
      )
      expect(milestoneSave.status(), 'milestones save').toBe(200)
      expect(milestoneSave.request().postDataJSON()).toMatchObject({ milestones: [{ key: milestoneKey, label: milestoneLabel }] })
      await expect(page.getByText(label('agent_orchestrator.processDefinitions.milestones.saved'))).toBeVisible()

      await page.reload()
      await expect(page.getByRole('heading', { name })).toBeVisible()
      await expect(page.getByText(goal)).toBeVisible()
      await expect(page.getByRole('textbox', { name: label('agent_orchestrator.processDefinitions.triggers.event.pattern') })).toHaveValue(eventPattern)
      await expect(page.getByRole('combobox', { name: label('agent_orchestrator.processDefinitions.milestones.key') })).toHaveValue(milestoneKey)

      const stored = await readDefinition(request, token, id!)
      expect(stored.goal).toBe(goal)
      expect(stored.triggers?.some((trigger) => trigger.kind === 'event' && trigger.eventPattern === eventPattern)).toBe(true)
      expect(stored.milestones?.map((milestone) => milestone.key)).toEqual([milestoneKey])
      expect(stored.singleAgent?.agentId).toBe(AGENT_ID)
      expect(failures.map((response) => `${response.request().method()} ${response.url()} ${response.status()}`)).toEqual([])
    } finally {
      if (id) {
        await apiRequest(request, 'DELETE', `${DEFINITIONS}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
      }
    }
  })
})
