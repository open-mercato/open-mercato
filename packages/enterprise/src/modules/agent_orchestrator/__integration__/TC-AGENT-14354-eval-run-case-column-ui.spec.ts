import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteAgentEvalCasesByIds } from './helpers/agentPerfFixtures'
import { deleteEvalSuiteRunsByIds, firstRegisteredAgentId } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-14354-eval-run-case-column-ui: browser UI coverage for the Case
 * column on `/backend/eval-runs/[id]`.
 *
 * Verifies:
 * - DB-backed eval runs render named cases, long-named truncating cells with
 *   full `title`, and the `Unnamed case` fallback for unnamed cases;
 * - expanding a case run renders the detail cell spanning all 9 columns
 *   (`colspan="9"`);
 * - file-backed eval runs render `—` in the Case column alongside the
 *   `File case` badge instead of `Unnamed case`.
 */

async function insertEvalCaseRow(params: {
  tenantId: string
  organizationId: string
  agentDefinitionId: string
  name: string | null
}): Promise<string> {
  const id = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into agent_eval_cases
         (id, tenant_id, organization_id, source_type, agent_definition_id, name, input, status, created_at, updated_at)
       values ($1, $2, $3, 'manual', $4, $5, $6::jsonb, 'approved', now(), now())`,
      [id, params.tenantId, params.organizationId, params.agentDefinitionId, params.name, JSON.stringify({ seededBy: 'TC-AGENT-14354-UI' })],
    )
  })
  return id
}

async function insertSuiteRunWithCases(params: {
  tenantId: string
  organizationId: string
  agentDefinitionId: string
  source: 'db' | 'file'
  caseIds: string[]
}): Promise<string> {
  const snapshotId = randomUUID()
  const suiteRunId = randomUUID()
  const version = `sha256:tc14354ui-${randomUUID().replace(/-/g, '')}`
  await withClient(async (client) => {
    await client.query(
      `insert into agent_eval_set_snapshots
         (id, tenant_id, organization_id, agent_definition_id, version, label, source, case_count, assertion_count, case_ids, manifest, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9::text[], $10::jsonb, now())`,
      [
        snapshotId,
        params.tenantId,
        params.organizationId,
        params.agentDefinitionId,
        version,
        `tc-14354-ui-${params.source}`,
        params.source,
        params.caseIds.length,
        params.caseIds,
        JSON.stringify({ version: 1, source: params.source, cases: [] }),
      ],
    )
    await client.query(
      `insert into agent_eval_suite_runs
         (id, tenant_id, organization_id, agent_definition_id, trigger, status, outcome, judge_may_gate, repeat_count, case_count, error_count, eval_set_snapshot_id, started_at, finished_at, created_at, updated_at)
       values ($1, $2, $3, $4, 'manual', 'completed', 'pass', false, 1, $5, 0, $6, now(), now(), now(), now())`,
      [suiteRunId, params.tenantId, params.organizationId, params.agentDefinitionId, params.caseIds.length, snapshotId],
    )
    for (let index = 0; index < params.caseIds.length; index += 1) {
      const createdAt = new Date(Date.now() + index * 1000)
      await client.query(
        `insert into agent_eval_case_runs
           (id, tenant_id, organization_id, suite_run_id, eval_case_id, trial_index, status, score, passed, latency_ms, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 0, 'passed', 1, true, 150, $6, $6)`,
        [randomUUID(), params.tenantId, params.organizationId, suiteRunId, params.caseIds[index], createdAt],
      )
    }
  })
  return suiteRunId
}

test.describe('TC-AGENT-14354: eval-runs detail Case column UI', () => {
  test('renders named, long-named, and unnamed DB cases, colSpan=9 expansion, and file-backed fallback', async ({
    page,
    request,
  }) => {
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let actor: ScopedActor | null = null
    const evalCaseIds: string[] = []
    const suiteRunIds: string[] = []

    try {
      actor = await createMinimalRoleUser(request, {
        features: ['agent_orchestrator.eval.manage', 'agent_orchestrator.agents.view'],
        label: 'eval-run-case-ui',
      })
      const agentId = await firstRegisteredAgentId(request, actor.token)

      const namedCaseLabel = `Refund within 30 days ${stamp}`
      const longCaseLabel = `Very long evaluation case title ${stamp} verifying truncation with full tooltip preservation in the eval results table`

      const namedCaseId = await insertEvalCaseRow({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        agentDefinitionId: agentId,
        name: namedCaseLabel,
      })
      const longCaseId = await insertEvalCaseRow({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        agentDefinitionId: agentId,
        name: longCaseLabel,
      })
      const unnamedCaseId = await insertEvalCaseRow({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        agentDefinitionId: agentId,
        name: null,
      })
      evalCaseIds.push(namedCaseId, longCaseId, unnamedCaseId)

      const dbSuiteRunId = await insertSuiteRunWithCases({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        agentDefinitionId: agentId,
        source: 'db',
        caseIds: [namedCaseId, longCaseId, unnamedCaseId],
      })
      const fileSuiteRunId = await insertSuiteRunWithCases({
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        agentDefinitionId: agentId,
        source: 'file',
        caseIds: [randomUUID()],
      })
      suiteRunIds.push(dbSuiteRunId, fileSuiteRunId)

      await actor.openSession(page, { locale: 'en' })

      // 1. DB-backed suite run: Case header, named, long-named with title, unnamed fallback, and colSpan=9 expand.
      await page.goto(`/backend/eval-runs/${encodeURIComponent(dbSuiteRunId)}`, { waitUntil: 'domcontentloaded' })
      const table = page.getByRole('table')
      await expect(table.getByRole('columnheader', { name: 'Case', exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(table.getByText(namedCaseLabel, { exact: true })).toBeVisible()
      const longSpan = table.getByTitle(longCaseLabel)
      await expect(longSpan).toBeVisible()
      await expect(longSpan).toHaveText(longCaseLabel)
      await expect(table.getByText('Unnamed case', { exact: true })).toBeVisible()

      const expandButton = table.getByRole('button', { name: 'Show assertion results' }).first()
      await expandButton.click()
      await expect(table.locator('td[colspan="9"]')).toBeVisible({ timeout: 10_000 })

      // 2. File-backed suite run: renders `—` alongside `File case` badge, never `Unnamed case`.
      await page.goto(`/backend/eval-runs/${encodeURIComponent(fileSuiteRunId)}`, { waitUntil: 'domcontentloaded' })
      await expect(table.getByRole('columnheader', { name: 'Case', exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(table.getByText('File case', { exact: true })).toBeVisible()
      const firstBodyRow = table.locator('tbody tr').first()
      await expect(firstBodyRow.locator('td').nth(1)).toHaveText('—')
      await expect(table.getByText('Unnamed case', { exact: true })).toHaveCount(0)
    } finally {
      await deleteEvalSuiteRunsByIds(suiteRunIds).catch(() => {})
      await deleteAgentEvalCasesByIds(evalCaseIds).catch(() => {})
      if (actor) await actor.cleanup().catch(() => {})
    }
  })
})
