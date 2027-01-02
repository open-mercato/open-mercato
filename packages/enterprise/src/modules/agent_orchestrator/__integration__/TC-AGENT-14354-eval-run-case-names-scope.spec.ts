import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  RequestCostUnavailableError,
  expectWithinBudget,
  measureRequest,
  type MeasuredRequestCost,
  type RequestBudget,
} from '@open-mercato/core/helpers/integration/requestBudget'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteAgentEvalCasesByIds } from './helpers/agentPerfFixtures'
import { deleteEvalSuiteRunsByIds, firstRegisteredAgentId } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-14354-eval-run-case-names-scope: live API scope and request-budget
 * coverage for the batched `AgentEvalCase` name lookup on
 * `GET /api/agent_orchestrator/eval-runs/[id]`.
 *
 * Verifies with a non-superadmin multi-org actor targeting its selected
 * organization (`otherOrgId !== homeOrgId`):
 * - `eval_case_name` resolves for cases in the selected organization;
 * - unnamed DB cases return `null`;
 * - cases outside the selected organization (another org in the same tenant)
 *   and cases in another tenant stay `null`;
 * - file-backed suite runs return the case key and skip the `agent_eval_cases` lookup completely;
 * - statement counts stay within a tight budget and prove a single batched
 *   `agent_eval_cases` fetch across multiple case runs (no N+1).
 */

// `statements` excludes encryption-policy reads and the query-index bridge reads described below.
// - DB-backed suite run (5 case runs): 13 = 4 route reads (suite run, case runs, snapshot, 1 batched
//   `agent_eval_cases`) + 8 auth/RBAC/organization-scope reads + 1 MFA enforcement read, which only
//   runs with the `security` module (on in CI; 12 without it).
//   The frozen manifest is read once per process and then cached; the unmeasured request warms it.
// - File-backed suite run: 12, the same without the `agent_eval_cases` read.
// - `encryptionPolicyReads` is the highest count seen: 3-4 without `security`, 6 in CI.
const DETAIL_BUDGETS = {
  dbSuiteRun: { statements: 13, encryptionPolicyReads: 6, containers: 3 },
  fileSuiteRun: { statements: 12, encryptionPolicyReads: 6, containers: 3 },
} satisfies Record<string, RequestBudget>

/**
 * Every request container built without `OM_PROCESS_CONTAINER_ROOT` wires the query-index CRUD
 * bridge from a 10 ms timer (`query_index/di.ts`), and that reads `custom_field_defs` once. The
 * read counts toward the request only when the request outlives the timer (0 locally, 2 on CI
 * runners), so it is capped at one per container instead of being part of the exact budget.
 */
const QUERY_INDEX_BRIDGE_TABLE = 'custom_field_defs'

function expectDetailWithinBudget(label: string, cost: MeasuredRequestCost, budget: RequestBudget): void {
  const bridgeReads = cost.byTable[QUERY_INDEX_BRIDGE_TABLE] ?? 0
  expect(bridgeReads, `${label}: at most one query-index bridge read per container`).toBeLessThanOrEqual(cost.containers)
  expectWithinBudget(label, { ...cost, statements: cost.statements - bridgeReads }, budget)
}

type EvalRunDetailResponse = {
  run?: {
    id?: string
    eval_set?: { id?: string; source?: string | null } | null
  }
  caseRuns?: Array<{
    id: string
    eval_case_id: string
    eval_case_name: string | null
    eval_case_key: string | null
    eval_case_deleted: boolean
  }>
}

async function measureOrSkip(label: string, send: Parameters<typeof measureRequest>[1]) {
  try {
    return await measureRequest(label, send)
  } catch (error) {
    if (error instanceof RequestCostUnavailableError && parseBooleanToken(process.env.OM_INTEGRATION_TEST) !== true) {
      test.skip(true, error.message)
    }
    throw error
  }
}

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
      [id, params.tenantId, params.organizationId, params.agentDefinitionId, params.name, JSON.stringify({ seededBy: 'TC-AGENT-14354' })],
    )
  })
  return id
}

async function insertEvalSnapshotAndSuiteRun(params: {
  tenantId: string
  organizationId: string
  agentDefinitionId: string
  source: 'db' | 'file'
  caseIds: string[]
  manifestCases?: Array<{ id: string; key: string; name: string | null }>
}): Promise<{ snapshotId: string; suiteRunId: string }> {
  const snapshotId = randomUUID()
  const suiteRunId = randomUUID()
  const version = `sha256:tc14354-${randomUUID().replace(/-/g, '')}`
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
        `tc-14354-${params.source}`,
        params.source,
        params.caseIds.length,
        params.caseIds,
        JSON.stringify({ version: 1, source: params.source, cases: params.manifestCases ?? [] }),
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
         values ($1, $2, $3, $4, $5, 0, 'passed', 1, true, 120, $6, $6)`,
        [randomUUID(), params.tenantId, params.organizationId, suiteRunId, params.caseIds[index], createdAt],
      )
    }
  })
  return { snapshotId, suiteRunId }
}

test.describe('TC-AGENT-14354: eval-runs detail case-name scope and statement budget', () => {
  test('returns names only for cases in the selected org/tenant and measures batch statement count', async ({
    request,
  }) => {
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let actor: ScopedActor | null = null
    const evalCaseIds: string[] = []
    const suiteRunIds: string[] = []

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['agent_orchestrator.eval.manage', 'agent_orchestrator.agents.view'],
        label: 'eval-case-name-scope',
      })
      expect(actor.otherOrgId, 'multi-org actor must have a distinct selected organization').toBeTruthy()
      const selectedOrgId = actor.otherOrgId!
      const homeOrgId = actor.homeOrgId
      const tenantId = actor.tenantId
      const agentId = await firstRegisteredAgentId(request, actor.token)

      const selectedNamedLabelA = `Selected Org Case A ${stamp}`
      const selectedNamedLabelB = `Selected Org Case B ${stamp}`
      const crossOrgLabel = `Cross-Org Secret Case ${stamp}`
      const crossTenantLabel = `Cross-Tenant Secret Case ${stamp}`

      const selectedNamedCaseA = await insertEvalCaseRow({
        tenantId,
        organizationId: selectedOrgId,
        agentDefinitionId: agentId,
        name: selectedNamedLabelA,
      })
      const selectedUnnamedCase = await insertEvalCaseRow({
        tenantId,
        organizationId: selectedOrgId,
        agentDefinitionId: agentId,
        name: null,
      })
      const selectedNamedCaseB = await insertEvalCaseRow({
        tenantId,
        organizationId: selectedOrgId,
        agentDefinitionId: agentId,
        name: selectedNamedLabelB,
      })
      const crossOrgCase = await insertEvalCaseRow({
        tenantId,
        organizationId: homeOrgId,
        agentDefinitionId: agentId,
        name: crossOrgLabel,
      })
      const crossTenantCase = await insertEvalCaseRow({
        tenantId: randomUUID(),
        organizationId: randomUUID(),
        agentDefinitionId: agentId,
        name: crossTenantLabel,
      })
      evalCaseIds.push(selectedNamedCaseA, selectedUnnamedCase, selectedNamedCaseB, crossOrgCase, crossTenantCase)

      const dbSuite = await insertEvalSnapshotAndSuiteRun({
        tenantId,
        organizationId: selectedOrgId,
        agentDefinitionId: agentId,
        source: 'db',
        caseIds: [selectedNamedCaseA, selectedUnnamedCase, selectedNamedCaseB, crossOrgCase, crossTenantCase],
      })
      suiteRunIds.push(dbSuite.suiteRunId)

      const fileManifestCaseId = randomUUID()
      const fileManifestCaseLabel = `File Manifest Case ${stamp}`
      const fileSuite = await insertEvalSnapshotAndSuiteRun({
        tenantId,
        organizationId: selectedOrgId,
        agentDefinitionId: agentId,
        source: 'file',
        caseIds: [selectedNamedCaseA, fileManifestCaseId],
        manifestCases: [{ id: fileManifestCaseId, key: 'file-manifest-case', name: fileManifestCaseLabel }],
      })
      suiteRunIds.push(fileSuite.suiteRunId)

      // 1. Selected-organization request resolves in-org names and masks cross-org/cross-tenant cases.
      const dbDetailPath = `/api/agent_orchestrator/eval-runs/${encodeURIComponent(dbSuite.suiteRunId)}`
      const dbRes = await apiRequest(request, 'GET', dbDetailPath, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(dbRes.status(), await dbRes.text()).toBe(200)
      const dbBody = await readJsonSafe<EvalRunDetailResponse>(dbRes)
      expect(dbBody?.run?.eval_set?.source).toBe('db')
      const namesByCaseId = new Map((dbBody?.caseRuns ?? []).map((row) => [row.eval_case_id, row.eval_case_name]))
      expect(namesByCaseId.get(selectedNamedCaseA)).toBe(selectedNamedLabelA)
      expect(namesByCaseId.get(selectedNamedCaseB)).toBe(selectedNamedLabelB)
      expect(namesByCaseId.get(selectedUnnamedCase)).toBeNull()
      expect(namesByCaseId.get(crossOrgCase), 'case from another organization must not leak its name').toBeNull()
      expect(namesByCaseId.get(crossTenantCase), 'case from another tenant must not leak its name').toBeNull()

      const deletedByCaseId = new Map((dbBody?.caseRuns ?? []).map((row) => [row.eval_case_id, row.eval_case_deleted]))
      expect(deletedByCaseId.get(selectedUnnamedCase)).toBe(false)
      expect(deletedByCaseId.get(crossOrgCase), 'an out-of-scope case is indistinguishable from a deleted one').toBe(true)
      expect(deletedByCaseId.get(crossTenantCase)).toBe(true)

      // 2. Querying the selected-org suite run from the actor's home organization returns 404.
      const wrongOrgRes = await apiRequest(request, 'GET', dbDetailPath, {
        token: actor.token,
        headers: { Cookie: `om_selected_org=${homeOrgId}` },
      })
      expect(wrongOrgRes.status()).toBe(404)

      // 3. File-backed suite run resolves manifest case names while skipping DB lookup for unlisted ids.
      const fileDetailPath = `/api/agent_orchestrator/eval-runs/${encodeURIComponent(fileSuite.suiteRunId)}`
      const fileRes = await apiRequest(request, 'GET', fileDetailPath, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(fileRes.status(), await fileRes.text()).toBe(200)
      const fileBody = await readJsonSafe<EvalRunDetailResponse>(fileRes)
      expect(fileBody?.run?.eval_set?.source).toBe('file')
      const fileNamesByCaseId = new Map((fileBody?.caseRuns ?? []).map((row) => [row.eval_case_id, row.eval_case_name]))
      expect(fileNamesByCaseId.get(selectedNamedCaseA)).toBeNull()
      expect(fileNamesByCaseId.get(fileManifestCaseId)).toBe(fileManifestCaseLabel)
      expect(fileBody?.caseRuns?.find((row) => row.eval_case_id === fileManifestCaseId)?.eval_case_key).toBe('file-manifest-case')

      // 4. Statement-count budget verifies single batched `agent_eval_cases` query (not N+1) and 0 for file sets.
      const dbCost = await measureOrSkip('GET /api/agent_orchestrator/eval-runs/[id] (db)', () =>
        apiRequest(request, 'GET', dbDetailPath, {
          token: actor!.token,
          headers: actor!.selectedOrgHeaders,
        }),
      )
      expect(
        dbCost.byTable.agent_eval_cases ?? 0,
        'DB-backed eval run should batch-load agent_eval_cases in a single query across 5 case runs',
      ).toBe(1)
      expectDetailWithinBudget('GET /api/agent_orchestrator/eval-runs/[id] (db)', dbCost, DETAIL_BUDGETS.dbSuiteRun)

      const fileCost = await measureOrSkip('GET /api/agent_orchestrator/eval-runs/[id] (file)', () =>
        apiRequest(request, 'GET', fileDetailPath, {
          token: actor!.token,
          headers: actor!.selectedOrgHeaders,
        }),
      )
      expect(
        fileCost.byTable.agent_eval_cases ?? 0,
        'file-backed eval run must skip querying agent_eval_cases',
      ).toBe(0)
      expectDetailWithinBudget('GET /api/agent_orchestrator/eval-runs/[id] (file)', fileCost, DETAIL_BUDGETS.fileSuiteRun)
    } finally {
      await deleteEvalSuiteRunsByIds(suiteRunIds).catch(() => {})
      await deleteAgentEvalCasesByIds(evalCaseIds).catch(() => {})
      if (actor) await actor.cleanup().catch(() => {})
    }
  })
})
