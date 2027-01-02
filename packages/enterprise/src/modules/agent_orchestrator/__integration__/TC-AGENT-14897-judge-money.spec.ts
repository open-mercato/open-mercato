import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe as readResponseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  startFakeLlmServer,
  withFakeLlmEnvironment,
} from '@open-mercato/ai-assistant/modules/ai_assistant/__integration__/helpers/fakeLlmServer'
import {
  deleteAgentRunsWithTraceByIds,
  insertAgentRunFixtures,
  stampAgentRunColumns,
} from './helpers/agentPerfFixtures'
import { deleteEvalSuiteRunsByIds, insertEvalSuiteRunFixture } from './helpers/evalReportFixtures'

export const integrationMeta = { dependsOnModules: ['agent_orchestrator', 'currencies', 'ai_assistant'] }

test('TC-AGENT-14897: judge money stays exact through preview, persisted evidence and the evaluation UI', async ({ request, page }) => {
  let actor: ScopedActor | null = null
  let suiteRunId: string | null = null
  const runIds: string[] = []
  const priceId = randomUUID()
  const currencyId = randomUUID()
  const caseRunId = randomUUID()
  const assertionId = randomUUID()
  const agentId = `judge.money.${randomUUID()}`
  const llm = await startFakeLlmServer({ object: () => ({ reasoning: 'valid', choice: 'PASS' }) })

  try {
    actor = await createMinimalRoleUser(request, {
      features: ['agent_orchestrator.eval.manage', 'agent_orchestrator.agents.view'],
      label: 'judge-money',
      organizations: 'fresh',
    })
    const scope = { tenantId: actor.tenantId, organizationId: actor.homeOrgId }
    await withClient(async (client) => {
      await client.query(
        `insert into currencies (id, tenant_id, organization_id, code, name, decimal_places, is_base, is_active, created_at, updated_at)
         values ($1, $2, $3, 'USD', 'Judge money fixture', 4, false, true, now(), now())`,
        [currencyId, scope.tenantId, scope.organizationId],
      )
      await client.query(
        `insert into agent_model_price_schedules
          (id, tenant_id, organization_id, provider, model, source, effective_from, currency, rules, created_at, updated_at)
         values ($1, $2, $3, 'litellm', 'om-fake-model', 'override', now(), 'USD', $4::jsonb, now(), now())`,
        [priceId, scope.tenantId, scope.organizationId, JSON.stringify([
          { meter: 'input', usdPerMillion: '1' },
          { meter: 'output', usdPerMillion: '1' },
        ])],
      )
    })
    runIds.push(...await insertAgentRunFixtures([{ ...scope, agentId, createdAt: new Date(), input: { fixture: 'judge-money' } }]))
    await stampAgentRunColumns(runIds[0], { invokerKind: 'user', invokerUserId: actor.userId })
    suiteRunId = await insertEvalSuiteRunFixture({ ...scope, agentDefinitionId: agentId, status: 'completed' })
    await withClient(async (client) => {
      await client.query(
        `insert into agent_eval_case_runs
          (id, tenant_id, organization_id, suite_run_id, eval_case_id, agent_run_id, trial_index, status, passed, score, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, 0, 'passed', true, 1, now(), now())`,
        [caseRunId, scope.tenantId, scope.organizationId, suiteRunId, randomUUID(), runIds[0]],
      )
      await client.query("update agent_eval_suite_runs set case_count = 1, pass_score = 1, outcome = 'passed', finished_at = now() where id = $1", [suiteRunId])
    })

    const { installNextSubpathResolveHook } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    installNextSubpathResolveHook()
    const [bootstrap, nextServer, di, judges, rubrics, preview] = await Promise.all([
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
      importFromAppRuntime<typeof import('next/server.js')>('next/server.js'),
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
      importFromAppRuntime<typeof import('../lib/eval/llmJudge')>('@open-mercato/enterprise/modules/agent_orchestrator/lib/eval/llmJudge'),
      importFromAppRuntime<typeof import('../lib/eval/judgeRubric')>('@open-mercato/enterprise/modules/agent_orchestrator/lib/eval/judgeRubric'),
      importFromAppRuntime<typeof import('../api/eval-assertions/preview/route')>('@open-mercato/enterprise/modules/agent_orchestrator/api/eval-assertions/preview/route'),
    ])
    await bootstrap.bootstrapFromAppRoot(resolveAppRoot())
    const token = actor.token
    await withFakeLlmEnvironment(llm, async () => {
      const previewResponse = await preview.POST(new nextServer.NextRequest(
        new URL('/api/agent_orchestrator/eval-assertions/preview', process.env.BASE_URL?.trim() || 'http://localhost:3000'),
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scorerKey: 'llm_judge', runId: runIds[0], config: { rubric: 'Return PASS for this fixture.' } }),
        },
      ))
      expect(previewResponse.status).toBe(200)
      const previewBody = await readResponseJsonSafe<{ telemetry?: { cost?: unknown } }>(previewResponse)
      expect(previewBody?.telemetry?.cost).toEqual({ amount: '0.000002', currencyCode: 'USD' })

      const container = await di.createRequestContainer()
      const em = container.resolve<EntityManager>('em').fork()
      try {
        const rubric = rubrics.judgeRubricSchema.parse({
          promptTemplate: 'Return PASS for this fixture.',
          scoring: { kind: 'binary', passDescription: 'Valid', failDescription: 'Invalid' },
        })
        await judges.runLlmJudgeForRun(em, scope, runIds[0], judges.createModelJudge(container, scope), { judgeMayGate: false }, {
          evalCaseRunId: caseRunId,
          expected: null,
          frozenAssertions: [{ id: assertionId, key: 'judge_money', severity: 'warn', rubric }],
        })
      } finally {
        em.clear()
        await container.dispose()
      }
    })

    const resultsPath = `/api/agent_orchestrator/eval-runs/${suiteRunId}/case-runs/${caseRunId}/results`
    const response = await apiRequest(request, 'GET', resultsPath, { token: actor.token })
    expect(response.status(), await response.text()).toBe(200)
    const result = await readJsonSafe<{ items?: Array<{ evidence?: { cost?: unknown } }> }>(response)
    expect(result?.items?.[0]?.evidence?.cost).toEqual({
      amount: '0.000002', currencyCode: 'USD', currencyDecimalPlaces: 4, pricingSource: 'override',
    })
    await actor.openSession(page, { locale: 'en' })
    await page.goto(`/backend/eval-runs/${suiteRunId}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Show assertion results', exact: true }).click()
    await expect(page.getByText('Cost $0.000002', { exact: true })).toBeVisible()
  } finally {
    await llm.close()
    await deleteAgentRunsWithTraceByIds(runIds)
    if (suiteRunId) await deleteEvalSuiteRunsByIds([suiteRunId])
    await withClient(async (client) => {
      await client.query('delete from agent_model_price_schedules where id = $1', [priceId])
      await client.query('delete from currencies where id = $1', [currencyId])
    })
    if (actor) await actor.cleanup()
  }
})
