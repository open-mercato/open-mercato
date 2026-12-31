import { expect, test, type Request as PlaywrightRequest } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-UIDEF-002: Authoring UI flows — create, Visual Field Builder <-> JSON
 * Schema sync, inline Tools inspector filter/selection, draft-only detail redirect,
 * publish and archive confirmation with workflow warning.
 * Source: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md (Phase 3, AC-7).
 */

const BASE_PATH = '/api/agent_orchestrator/agent-definitions'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function uniqueSlug(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`.toLowerCase()
}

async function cleanupAgentDefinition(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  agentId: string,
): Promise<void> {
  try {
    const getRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    if (getRes.status() !== 200) return
    const detail = await readJsonSafe<{
      published?: { updatedAt?: string } | null
      draft?: { updatedAt?: string } | null
      latestArchived?: { updatedAt?: string } | null
    }>(getRes)
    if (detail?.published?.updatedAt) {
      await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/archive`, {
        token,
        headers: { [LOCK_HEADER]: detail.published.updatedAt },
        data: { includeDraft: true },
      })
    } else if (detail?.draft?.updatedAt) {
      await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token,
        headers: { [LOCK_HEADER]: detail.draft.updatedAt },
      })
    }
    const afterRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    if (afterRes.status() === 200) {
      const after = await readJsonSafe<{ latestArchived?: { updatedAt?: string } | null }>(afterRes)
      if (after?.latestArchived?.updatedAt) {
        await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token,
          headers: { [LOCK_HEADER]: after.latestArchived.updatedAt },
        })
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

test.describe('TC-AGENT-UIDEF-002: UI-defined agent authoring UI', () => {
  test('creates a draft via /backend/agents/new, syncs visual builder with JSON Schema, redirects draft detail to /edit, and publishes/archives', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const probeRes = await apiRequest(request, 'GET', `${BASE_PATH}/catalog`, { token: adminToken })
    test.skip(probeRes.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')

    const slug = uniqueSlug('ui_e2e')
    const agentId = `custom.${slug}`
    const consoleErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /hydration/i.test(msg.text())) consoleErrors.push(msg.text())
    })

    try {
      await login(page, 'admin')

      // 1. Agents list shows active New agent button
      await page.goto('/backend/agents', { waitUntil: 'domcontentloaded' })
      const newBtn = page.getByTestId('new-agent-button')
      await expect(newBtn).toBeVisible({ timeout: 15_000 })
      await newBtn.click()
      await expect(page).toHaveURL(/\/backend\/agents\/new/)

      // 2. Fill identity & behavior fields (clicking slot tiles in the 10-slot orb stage)
      await expect(page.getByTestId('agent-definition-editor')).toBeVisible({ timeout: 15_000 })
      const catalog = await readJsonSafe<{ tools: unknown[]; skills: unknown[] }>(probeRes)
      const availableTools = Math.min(catalog?.tools.length ?? 0, 50)
      const availableSkills = Math.min(catalog?.skills.length ?? 0, 20)
      await expect(page.getByTestId('agent-slot-tools')).toContainText(`0 of ${availableTools}`)
      await expect(page.getByTestId('agent-slot-skills')).toContainText(`0 of ${availableSkills}`)
      await page.locator('#agent-def-label').fill('E2E UI Agent')
      await page.locator('#agent-def-slug').fill(slug)
      await page.locator('#agent-def-description').fill('Created via Playwright UI test')
      await page.getByTestId('agent-slot-instructions').click()
      await page.locator('#agent-def-instructions').fill('Analyze input and return structured summary.')

      // 3. Visual Field Builder -> add field and verify JSON Schema tab reflects it
      await page.getByTestId('agent-slot-output').click()
      await page.getByTestId('visual-field-add').click()
      const fieldName = page.getByRole('textbox', { name: 'Field name', exact: true }).last()
      await fieldName.fill('')
      await expect(fieldName).toBeFocused()
      await fieldName.pressSequentially('customer_summary')
      await expect(fieldName).toHaveValue('customer_summary')
      await expect(fieldName).toBeFocused()
      const fieldDescription = page.getByPlaceholder('Description (optional)', { exact: true }).last()
      await fieldDescription.pressSequentially('Detailed summary text')
      await expect(fieldDescription).toHaveValue('Detailed summary text')
      await expect(fieldDescription).toBeFocused()
      await page.getByTestId('outcome-tab-json').click()
      const jsonVal = await page.getByTestId('outcome-json-textarea').inputValue()
      expect(jsonVal).toContain('customer_summary')
      expect(jsonVal).toContain('Detailed summary text')
      let invalidSchemaWrites = 0
      const trackInvalidSchemaWrite = (request: PlaywrightRequest) => {
        if (['POST', 'PUT'].includes(request.method()) && new URL(request.url()).pathname.startsWith(BASE_PATH)) invalidSchemaWrites += 1
      }
      page.on('request', trackInvalidSchemaWrite)
      await page.getByTestId('outcome-json-textarea').fill('{"type":')
      await page.getByTestId('save-draft-button').click()
      await expect(page.getByTestId('outcome-schema-errors')).toBeVisible()
      await page.waitForTimeout(250)
      expect(invalidSchemaWrites).toBe(0)
      page.off('request', trackInvalidSchemaWrite)
      await page.getByTestId('outcome-json-textarea').fill(jsonVal)
      await page.getByTestId('outcome-tab-visual').click()

      // 4. Open inline Tools inspector, test module filter select + Escape, search, and toggle a tool inline if available
      await page.getByTestId('agent-slot-tools').click()
      await expect(page.getByTestId('inspector-tools')).toBeVisible()
      const moduleFilter = page.getByTestId('tools-module-filter')
      await moduleFilter.click()
      await expect(moduleFilter).toHaveAttribute('aria-expanded', 'true')
      await page.keyboard.press('Escape')
      await expect(moduleFilter).toHaveAttribute('aria-expanded', 'false')
      const firstToolCheckbox = page.getByTestId('tools-catalog-list').getByRole('checkbox').first()
      if ((await firstToolCheckbox.count()) > 0) {
        await firstToolCheckbox.click()
        await expect(page.getByTestId('selected-tools-list')).toBeVisible()
        await firstToolCheckbox.click()
      }

      // 5. Save draft -> promotes the URL to /backend/agents/custom.<slug>/edit in place, keeping the selected slot
      await page.getByTestId('save-draft-button').click()
      await expect(page).toHaveURL(new RegExp(`/backend/agents/${encodeURIComponent(agentId)}/edit`), {
        timeout: 15_000,
      })

      // 5a. Stale optimistic-lock conflict surfaces banner, reloads concurrent edit, and successful retry clears banner
      await page.getByTestId('agent-slot-identity').click()
      await expect(page.locator('#agent-def-label')).toHaveValue('E2E UI Agent', { timeout: 15_000 })
      const currentRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
      })
      expect(currentRes.status()).toBe(200)
      const currentDetail = await readJsonSafe<{
        draft?: {
          updatedAt?: string
          description?: string | null
          agentType?: string
          resultKind?: string
          instructions?: string
          tools?: string[]
          skills?: string[]
          allowedActions?: string[]
          outcomeSchema?: Record<string, unknown>
        } | null
      }>(currentRes)
      expect(currentDetail?.draft?.updatedAt).toBeTruthy()
      const concurrentPut = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: currentDetail!.draft!.updatedAt! },
        data: {
          label: 'E2E UI Agent (Concurrent)',
          description: currentDetail!.draft!.description ?? 'Created via Playwright UI test',
          agentType: currentDetail!.draft!.agentType ?? 'researcher',
          resultKind: currentDetail!.draft!.resultKind ?? 'research',
          instructions: currentDetail!.draft!.instructions ?? 'Analyze input and return structured summary.',
          tools: currentDetail!.draft!.tools ?? [],
          skills: currentDetail!.draft!.skills ?? [],
          allowedActions: currentDetail!.draft!.allowedActions ?? [],
          outcomeSchema: currentDetail!.draft!.outcomeSchema ?? {
            type: 'object',
            properties: { summary: { type: 'string' } },
            required: ['summary'],
            additionalProperties: false,
          },
        },
      })
      expect(concurrentPut.status()).toBe(200)

      // 5a. Stale optimistic-lock conflict preserves user edits until Refresh is clicked, then reloads concurrent edit and retry succeeds
      await page.locator('#agent-def-description').fill('Retried author description')
      await page.getByTestId('save-draft-button').click()
      const conflictBanner = page.getByTestId('record-conflict-banner')
      await expect(conflictBanner).toBeVisible({ timeout: 15_000 })
      await expect(page.locator('#agent-def-description')).toHaveValue('Retried author description')
      await expect(page.locator('#agent-def-label')).toHaveValue('E2E UI Agent')

      await conflictBanner.getByRole('button', { name: 'Refresh' }).click()
      await expect(conflictBanner).toBeHidden({ timeout: 15_000 })
      await expect(page.locator('#agent-def-label')).toHaveValue('E2E UI Agent (Concurrent)', { timeout: 15_000 })

      await page.locator('#agent-def-description').fill('Retried author description')
      const [retryPutRes] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === 'PUT' &&
            new URL(response.url()).pathname === `${BASE_PATH}/${encodeURIComponent(agentId)}`,
        ),
        page.getByTestId('save-draft-button').click(),
      ])
      expect(retryPutRes.status(), await retryPutRes.text()).toBe(200)
      await expect(conflictBanner).toBeHidden({ timeout: 15_000 })
      await expect(page.getByTestId('unsaved-changes-badge')).toBeHidden({ timeout: 15_000 })
      const afterRetryRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
      })
      expect(afterRetryRes.status()).toBe(200)
      const afterRetryDetail = await readJsonSafe<{ draft?: { label?: string; description?: string } | null }>(
        afterRetryRes,
      )
      expect(afterRetryDetail?.draft?.label).toBe('E2E UI Agent (Concurrent)')
      expect(afterRetryDetail?.draft?.description).toBe('Retried author description')

      // 5b. Agents list renders UI · Draft v1 badge (never UI · Published) for draft-only definitions
      await page.goto('/backend/agents', { waitUntil: 'domcontentloaded' })
      const draftListRow = page.locator('tr', { hasText: 'E2E UI Agent (Concurrent)' }).first()
      await expect(draftListRow).toBeVisible({ timeout: 15_000 })
      await expect(draftListRow.getByTestId('agent-source-badge')).toContainText('UI · Draft v1')

      // 6. Visiting /backend/agents/custom.<slug> as author while draft-only redirects to /edit
      await page.goto(`/backend/agents/${encodeURIComponent(agentId)}`, { waitUntil: 'domcontentloaded' })
      await expect(page).toHaveURL(new RegExp(`/backend/agents/${encodeURIComponent(agentId)}/edit`), {
        timeout: 15_000,
      })

      // 7. Unsaved changes block publishing until saved, then publish succeeds
      await page.locator('#agent-def-description').fill('Retried author description with unsaved edit')
      await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible()
      await expect(page.getByTestId('publish-draft-button')).toBeDisabled()
      await page.getByTestId('publish-draft-tooltip-trigger').hover()
      await expect(page.getByRole('tooltip')).toContainText('Save your draft changes before publishing.')
      const [saveBeforePublishRes] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === 'PUT' &&
            new URL(response.url()).pathname === `${BASE_PATH}/${encodeURIComponent(agentId)}`,
        ),
        page.getByTestId('save-draft-button').click(),
      ])
      expect(saveBeforePublishRes.status(), await saveBeforePublishRes.text()).toBe(200)
      await expect(page.getByTestId('unsaved-changes-badge')).toBeHidden({ timeout: 15_000 })
      await expect(page.getByTestId('publish-draft-button')).toBeEnabled({ timeout: 15_000 })

      await page.getByTestId('publish-draft-button').click()
      await expect(page.getByTestId('authoring-confirm-publish')).toBeVisible()
      await page.getByTestId('authoring-confirm-submit-publish').click()
      await expect(page.getByTestId('archive-agent-button')).toBeVisible({ timeout: 15_000 })

      // 8. Archive shows INVOKE_AGENT breakage warning and transitions editor to archived_only with Delete action
      await page.getByTestId('archive-agent-button').click()
      const archiveDialog = page.getByTestId('authoring-confirm-archive')
      await expect(archiveDialog).toBeVisible()
      await expect(archiveDialog).toContainText(/INVOKE_AGENT/i)
      await page.getByTestId('authoring-confirm-submit-archive').click()
      await expect(archiveDialog).toBeHidden({ timeout: 15_000 })
      await expect(page.getByTestId('delete-archived-button')).toBeVisible({ timeout: 15_000 })

      // 9. Agents list renders UI · Archived badge for archived-only definitions
      await page.goto('/backend/agents', { waitUntil: 'domcontentloaded' })
      const archivedListRow = page.locator('tr', { hasText: 'E2E UI Agent (Concurrent)' }).first()
      await expect(archivedListRow).toBeVisible({ timeout: 15_000 })
      await expect(archivedListRow.getByTestId('agent-source-badge')).toContainText('UI · Archived')

      // 10. Deleting archived-only definition from /edit redirects cleanly to /backend/agents
      await page.goto(`/backend/agents/${encodeURIComponent(agentId)}/edit`, { waitUntil: 'domcontentloaded' })
      await page.getByTestId('delete-archived-button').click()
      const deleteDialog = page.getByTestId('authoring-confirm-delete')
      await expect(deleteDialog).toBeVisible()
      await page.getByTestId('authoring-confirm-submit-delete').click()
      await expect(page).toHaveURL(/\/backend\/agents$/, { timeout: 15_000 })

      expect(consoleErrors, 'No React hydration errors during authoring UI flow').toEqual([])
    } finally {
      await cleanupAgentDefinition(request, adminToken, agentId)
    }
  })
})


test('TC-AGENT-UIDEF-002: keeps constrained schemas JSON-only and preserves hidden model settings on label save', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const slug = uniqueSlug('ui_lossless')
  const agentId = `custom.${slug}`
  const outcomeSchema = {
    type: 'object',
    properties: {
      summary: { type: 'string', minLength: 3 },
      kind: { type: 'string', const: 'summary' },
      tags: { type: 'array', minItems: 1, items: { type: 'string', enum: ['kept'] } },
    },
    required: ['summary', 'kind', 'tags'],
    additionalProperties: false,
  }
  const modelSettings = { topP: 0.65, seed: 42, stopSequences: ['COMPLETE'], temperature: 0.25 }
  try {
    const created = await apiRequest(request, 'POST', BASE_PATH, {
      token,
      data: { slug, label: 'Lossless schema fixture', agentType: 'researcher', resultKind: 'research', instructions: 'Return the requested schema.', tools: [], skills: [], outcomeSchema, modelSettings },
    })
    test.skip(created.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')
    expect(created.status(), await created.text()).toBe(201)
    await login(page, 'admin')
    await page.goto(`/backend/agents/${encodeURIComponent(agentId)}/edit`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#agent-def-label')).toHaveValue('Lossless schema fixture')
    await page.getByTestId('agent-slot-output').click()
    await expect(page.getByText('Advanced schema (JSON-only mode)', { exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Field name', exact: true })).toHaveCount(0)
    await page.getByTestId('outcome-tab-json').click()
    expect(JSON.parse(await page.getByTestId('outcome-json-textarea').inputValue())).toEqual(outcomeSchema)
    await page.getByTestId('agent-slot-identity').click()
    await page.locator('#agent-def-label').fill('Only the label changed')
    const [saved] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === `${BASE_PATH}/${encodeURIComponent(agentId)}`),
      page.getByTestId('save-draft-button').click(),
    ])
    expect(saved.status(), await saved.text()).toBe(200)
    const detail = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    const body = await readJsonSafe<{ draft: { label: string; outcomeSchema: unknown; modelSettings: unknown } }>(detail)
    expect(body?.draft.label).toBe('Only the label changed')
    expect(body?.draft.outcomeSchema).toEqual(outcomeSchema)
    expect(body?.draft.modelSettings).toEqual(modelSettings)
  } finally {
    await cleanupAgentDefinition(request, token, agentId)
  }
})

test('TC-AGENT-UIDEF-002: saves attachment limits and shows the inline Save & Test result', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const probeRes = await apiRequest(request, 'GET', `${BASE_PATH}/catalog`, { token })
  test.skip(probeRes.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')
  const slug = uniqueSlug('ui_save_test')
  const agentId = `custom.${slug}`
  const runId = '7d0f6f0e-3a53-4b52-9d0c-0c6a3f0f6b11'
  const runRequests: unknown[] = []
  try {
    await login(page, 'admin')
    // The model call is the only stubbed part, so the flow needs no LLM provider.
    await page.route('**/api/agent_orchestrator/agents/*/run', async (route) => {
      runRequests.push(route.request().postDataJSON())
      await route.fulfill({ json: { kind: 'research', data: { summary: 'Inline result' }, runId, proposalId: null, integrity: null } })
    })
    await page.goto('/backend/agents/new', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('agent-definition-editor')).toBeVisible({ timeout: 15_000 })
    await page.locator('#agent-def-label').fill('Save and test agent')
    await page.locator('#agent-def-slug').fill(slug)
    await page.getByTestId('agent-slot-instructions').click()
    await page.locator('#agent-def-instructions').fill('Return a structured summary.')

    await page.getByTestId('agent-slot-output').click()
    await page.getByTestId('visual-field-add').click()
    await page.getByRole('textbox', { name: 'Field name', exact: true }).last().fill('')
    await expect(page.getByTestId('save-and-test-button')).toBeDisabled()
    await page.getByTestId('agent-slot-attachments').click()
    await expect(page.getByTestId('save-and-test-button')).toBeDisabled()
    await page.getByTestId('agent-slot-output').click()
    await expect(page.getByRole('textbox', { name: 'Field name', exact: true }).last()).toHaveValue('')
    await expect(page.getByTestId('outcome-schema-errors')).toBeVisible()
    await expect(page.getByTestId('save-and-test-button')).toBeDisabled()
    await page.getByRole('textbox', { name: 'Field name', exact: true }).last().fill('notes')
    await expect(page.getByTestId('outcome-schema-errors')).toBeHidden()
    await expect(page.getByTestId('save-and-test-button')).toBeEnabled()

    await page.getByTestId('agent-slot-attachments').click()
    await page.getByTestId('attachment-media-pdf').click()
    await page.locator('#agent-att-max-count').fill('2')
    await page.locator('#agent-att-max-pdf').fill('1.5')

    await page.getByTestId('save-and-test-button').click()
    const result = page.getByTestId('inline-draft-test-result')
    await expect(result).toContainText('Inline result', { timeout: 15_000 })
    await expect(result.getByRole('link', { name: 'Trace' })).toHaveAttribute('href', `/backend/traces/${runId}`)
    await expect(page).toHaveURL(new RegExp(`/backend/agents/${encodeURIComponent(agentId)}/edit`))
    expect(runRequests).toEqual([
      {
        input: {},
        lifecycle: 'draft',
        clientRunId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      },
    ])

    const detail = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    const body = await readJsonSafe<{ draft: Record<string, unknown> }>(detail)
    expect(body?.draft).toMatchObject({
      acceptedMediaTypes: ['pdf'],
      attachmentLimits: { maxCount: 2, maxPdfBytes: 1.5 * 1024 * 1024 },
      outcomeSchema: {
        properties: {
          summary: { type: 'string' },
          notes: { type: 'string' },
        },
      },
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByTestId('agent-slot-attachments').click()
    await expect(page.locator('#agent-att-max-pdf')).toHaveValue('1.5')
  } finally {
    await cleanupAgentDefinition(request, token, agentId)
  }
})

for (const failingDependency of ['detail', 'catalog'] as const) {
  test(`TC-AGENT-UIDEF-002: fails closed for ${failingDependency} load errors and recovers after reload`, async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const slug = uniqueSlug(`ui_${failingDependency}_failure`)
    const agentId = `custom.${slug}`
    const outcomeSchema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false }
    const modelSettings = { temperature: 0.25, topP: 0.65, seed: 42, stopSequences: ['COMPLETE'] }
    const dependencyPath = failingDependency === 'catalog' ? `${BASE_PATH}/catalog` : `${BASE_PATH}/${encodeURIComponent(agentId)}`
    let authoringWrites = 0
    const trackWrite = (request: PlaywrightRequest) => {
      if (['POST', 'PUT'].includes(request.method()) && new URL(request.url()).pathname.startsWith(BASE_PATH)) authoringWrites += 1
    }
    try {
      const created = await apiRequest(request, 'POST', BASE_PATH, {
        token,
        data: { slug, label: 'Load failure fixture', agentType: 'researcher', resultKind: 'research', instructions: 'Return a structured summary.', tools: [], skills: [], outcomeSchema, modelSettings },
      })
      test.skip(created.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')
      expect(created.status(), await created.text()).toBe(201)
      await login(page, 'admin')
      await page.route(`**${dependencyPath}`, (route) => route.fulfill({ status: 503, json: { error: 'Controlled integration dependency unavailability' } }))
      page.on('request', trackWrite)
      await page.goto(`/backend/agents/${encodeURIComponent(agentId)}/edit`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Failed to load the agent definition.', { exact: true })).toBeVisible()
      await expect(page.getByTestId('agent-definition-editor')).toBeHidden()
      await expect(page.getByTestId('save-draft-button')).toBeHidden()
      await page.keyboard.press('Control+Enter')
      await page.waitForTimeout(250)
      expect(authoringWrites).toBe(0)
      page.off('request', trackWrite)
      await page.unroute(`**${dependencyPath}`)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('#agent-def-label')).toHaveValue('Load failure fixture')
      await expect(page.getByText('Failed to load the agent definition.', { exact: true })).toBeHidden()
      await page.getByTestId('agent-slot-model').click()
      await expect(page.locator('#agent-def-temp')).toHaveValue('0.25')
      await page.getByTestId('agent-slot-identity').click()
      await page.locator('#agent-def-label').fill('Recovered load fixture')
      const [saved] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === `${BASE_PATH}/${encodeURIComponent(agentId)}`),
        page.getByTestId('save-draft-button').click(),
      ])
      expect(saved.status(), await saved.text()).toBe(200)
      const detail = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
      const body = await readJsonSafe<{ draft: { label: string; outcomeSchema: unknown; modelSettings: unknown } }>(detail)
      expect(body?.draft.label).toBe('Recovered load fixture')
      expect(body?.draft.outcomeSchema).toEqual(outcomeSchema)
      expect(body?.draft.modelSettings).toEqual(modelSettings)
    } finally {
      page.off('request', trackWrite)
      await page.unroute(`**${dependencyPath}`)
      await cleanupAgentDefinition(request, token, agentId)
    }
  })
}
