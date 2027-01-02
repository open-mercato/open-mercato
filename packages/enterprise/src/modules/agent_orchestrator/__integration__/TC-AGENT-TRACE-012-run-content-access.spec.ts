import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import { deleteAgentRunsWithTraceByIds, insertAgentRunFixtures, stampAgentRunColumns } from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-TRACE-012: run content is for the person who started the run and for
 * holders of `agent_orchestrator.trace.view_content`.
 *
 * One seeded run, started by the first of three users of the same organization:
 * 1. The starter (`trace.view`) reads input, output and tool payloads.
 * 2. A reader (`trace.view`) gets the same run with its metadata, the content
 *    fields null and `contentRedacted: true` — in the list, the detail and the
 *    file list — and a 403 for a re-run.
 * 3. A content viewer (`trace.view` + `trace.view_content`) reads everything.
 * 4. A filter over a content field is refused for the reader.
 * 5. The trace page shows the reader the "hidden" notice and no content.
 *
 * The run is inserted directly: no public API creates a run without a model call.
 */

const integrationDirectory = path.dirname(fileURLToPath(import.meta.url))
const englishMessages = JSON.parse(
  readFileSync(path.join(integrationDirectory, '../i18n/en.json'), 'utf8'),
) as Record<string, string>

const AGENT_ID = 'support.ticket_triage'
const TOOL_NAME = 'agent_examples.triage_ticket'
const TRACE_VIEW = 'agent_orchestrator.trace.view'
const TRACE_VIEW_CONTENT = 'agent_orchestrator.trace.view_content'
const AGENTS_RUN = 'agent_orchestrator.agents.run'

type Actor = { email: string; userId: string; token: string }
type RunListResponse = { items?: Array<Record<string, unknown>> }
type RunDetailResponse = {
  contentRedacted?: boolean
  run?: Record<string, unknown>
  toolCalls?: Array<Record<string, unknown>>
}

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 5_000 })
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await expect(page).toHaveURL(/\/backend/, { timeout: 10_000 })
}

async function readText(request: APIRequestContext, url: string, token: string): Promise<{ status: number; text: string }> {
  const response = await apiRequest(request, 'GET', url, { token })
  return { status: response.status(), text: await response.text() }
}

test.describe('TC-AGENT-TRACE-012: run content access', () => {
  test('only the starter and content viewers read what a run worked with', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const stamp = uniqueStamp()
    const inputText = `it-run-input-${stamp}`
    const outputText = `it-run-output-${stamp}`
    const toolText = `it-run-tool-${stamp}`
    const contentTexts = [inputText, outputText, toolText]
    const roleIds: string[] = []
    const userIds: string[] = []
    const runIds: string[] = []

    const createActor = async (label: string, features: string[]): Promise<Actor> => {
      const roleId = await createRoleFixture(request, adminToken, { name: `it-run-content-${label}-${stamp}` })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, adminToken, { roleId, features, organizations: null })
      const email = `it-run-content-${label}-${stamp}@example.com`
      const userId = await createUserFixture(request, adminToken, {
        email,
        password: FIXTURE_PASSWORD,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      userIds.push(userId)
      return { email, userId, token: await getAuthToken(request, email, FIXTURE_PASSWORD) }
    }

    try {
      const starter = await createActor('starter', [TRACE_VIEW])
      const reader = await createActor('reader', [TRACE_VIEW, AGENTS_RUN])
      const contentViewer = await createActor('viewer', [TRACE_VIEW, TRACE_VIEW_CONTENT])

      const [runId] = await insertAgentRunFixtures([
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          agentId: AGENT_ID,
          input: { note: inputText },
          latencyMs: 1200,
          createdAt: new Date(),
        },
      ])
      runIds.push(runId)
      await stampAgentRunColumns(runId, { invokerKind: 'user', invokerUserId: starter.userId })
      await withClient(async (client) => {
        await client.query('update agent_runs set output = $2::jsonb where id = $1', [
          runId,
          JSON.stringify({ kind: 'research', data: { note: outputText } }),
        ])
        const spanId = randomUUID()
        const rowScope = [scope.tenantId, scope.organizationId, runId]
        await client.query(
          `insert into agent_spans (id, tenant_id, organization_id, agent_run_id, external_span_id, sequence, name, kind, started_at, duration_ms, status, created_at)
           values ($1, $2, $3, $4, $5, 0, $6, 'tool', now(), 20, 'ok', now())`,
          [spanId, ...rowScope, `it-run-content-${spanId}`, TOOL_NAME],
        )
        await client.query(
          `insert into agent_tool_calls (id, tenant_id, organization_id, agent_run_id, span_id, tool_name, status, request_summary, created_at)
           values ($1, $2, $3, $4, $5, $6, 'ok', $7::jsonb, now())`,
          [randomUUID(), ...rowScope, spanId, TOOL_NAME, JSON.stringify({ note: toolText })],
        )
      })

      const listUrl = `/api/agent_orchestrator/runs?agentId=${encodeURIComponent(AGENT_ID)}&pageSize=100`
      const detailUrl = `/api/agent_orchestrator/runs/${runId}`

      for (const actor of [starter, contentViewer]) {
        const detail = await readText(request, detailUrl, actor.token)
        expect(detail.status, detail.text).toBe(200)
        expect((JSON.parse(detail.text) as RunDetailResponse).contentRedacted).toBe(false)
        for (const text of contentTexts) expect(detail.text).toContain(text)
      }

      const readerDetail = await readText(request, detailUrl, reader.token)
      expect(readerDetail.status, readerDetail.text).toBe(200)
      for (const text of contentTexts) expect(readerDetail.text).not.toContain(text)
      const hidden = JSON.parse(readerDetail.text) as RunDetailResponse
      expect(hidden.contentRedacted).toBe(true)
      expect(hidden.run).toMatchObject({ id: runId, agentId: AGENT_ID, latencyMs: 1200, contentRedacted: true })
      expect(hidden.run?.input).toBeNull()
      expect(hidden.run?.output).toBeNull()
      expect(hidden.toolCalls?.[0]).toMatchObject({ toolName: TOOL_NAME, status: 'ok', contentRedacted: true })
      expect(hidden.toolCalls?.[0]?.requestSummary).toBeNull()

      const readerList = await readText(request, listUrl, reader.token)
      expect(readerList.status, readerList.text).toBe(200)
      for (const text of contentTexts) expect(readerList.text).not.toContain(text)
      const listedRun = (JSON.parse(readerList.text) as RunListResponse).items?.find((item) => item.id === runId)
      expect(listedRun).toMatchObject({ agent_id: AGENT_ID, contentRedacted: true })

      const readerFiles = await apiRequest(request, 'GET', `${detailUrl}/artifacts`, { token: reader.token })
      expect(readerFiles.status()).toBe(200)
      expect(await readJsonSafe(readerFiles)).toMatchObject({ contentRedacted: true })

      const readerRerun = await apiRequest(request, 'POST', `${detailUrl}/rerun`, { token: reader.token })
      expect(readerRerun.status()).toBe(403)
      expect(await readJsonSafe(readerRerun)).toMatchObject({ code: 'run_content_forbidden' })

      const contentFilter = new URLSearchParams({
        'filter[logic]': 'and',
        'filter[conditions][0][field]': 'input',
        'filter[conditions][0][op]': 'contains',
        'filter[conditions][0][value]': inputText,
      })
      const filtered = await readText(request, `${listUrl}&${contentFilter.toString()}`, reader.token)
      expect(filtered.status, filtered.text).toBe(400)

      await loginAs(page, reader.email, FIXTURE_PASSWORD)
      await page.goto(`/backend/traces/${runId}`, { waitUntil: 'domcontentloaded' })
      await expect(
        page.getByText(englishMessages['agent_orchestrator.contentHidden.description'], { exact: true }).first(),
      ).toBeVisible({ timeout: 15_000 })
      for (const text of contentTexts) await expect(page.getByText(text)).toHaveCount(0)
      await test.info().attach('trace-content-hidden', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })
    } finally {
      await deleteAgentRunsWithTraceByIds(runIds).catch(() => undefined)
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId).catch(() => undefined)
      for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId).catch(() => undefined)
    }
  })
})
