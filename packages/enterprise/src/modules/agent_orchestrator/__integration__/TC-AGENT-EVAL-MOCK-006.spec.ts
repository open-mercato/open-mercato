import { expect, test } from '@playwright/test'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  deleteFakeLlmUsageInDb,
  startFakeLlmServer,
  withFakeLlmEnvironment,
  type RecordedLlmRequest,
} from '@open-mercato/ai-assistant/modules/ai_assistant/__integration__/helpers/fakeLlmServer'
import { deleteEvalSuiteRunsByIds } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-EVAL-MOCK-006: mocks stored on database cases answer the agent's tool
 * calls in a suite run started without any file.
 * Source: spec .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md.
 */

export const integrationMeta = { dependsOnModules: ['agent_orchestrator', 'customers', 'ai_assistant'] }

const AGENT = 'deals.health_check'
const CASES_PATH = '/api/agent_orchestrator/eval-cases'

const RESULT = {
  kind: 'proposal',
  proposal: {
    options: [{ actions: [{ type: 'set_stage', payload: { stage: 'Qualified' } }], confidence: 0.9 }],
    rationale: 'mocked deal',
  },
}

const SCENARIOS = {
  answered: {
    calls: ['customers__get_deal'],
    mocks: [{ tool: 'customers.get_deal', match: 'any', output: { id: 'mocked', stage: 'Proposal' } }],
  },
  unmocked: {
    calls: ['customers__get_deal', 'customers__analyze_deals'],
    mocks: [{ tool: 'customers.get_deal', match: 'any', output: { id: 'mocked' } }],
  },
  unused: {
    calls: ['customers__get_deal'],
    mocks: [
      { tool: 'customers.get_deal', match: 'any', output: { id: 'mocked' } },
      { id: 'analysis', tool: 'customers.analyze_deals', match: 'any', output: {}, required: true },
    ],
  },
} as const

type Scenario = keyof typeof SCENARIOS

function scriptedToolCalls(recorded: RecordedLlmRequest) {
  const messages = Array.isArray(recorded.body.messages) ? (recorded.body.messages as Array<{ role?: string }>) : []
  if (messages.some((message) => message.role === 'tool')) return null
  const scenario = (Object.keys(SCENARIOS) as Scenario[]).find((name) => recorded.raw.includes(`scenario-${name}`))
  const tools = Array.isArray(recorded.body.tools) ? (recorded.body.tools as Array<{ function?: { name?: string } }>) : []
  const offered = new Set(tools.map((tool) => tool.function?.name))
  if (!scenario) return null
  return SCENARIOS[scenario].calls
    .filter((name) => offered.has(name))
    .map((name) => ({ name, args: name === 'customers__get_deal' ? { dealId: '00000000-0000-4000-8000-000000000006' } : {} }))
}

test('TC-AGENT-EVAL-MOCK-006: database mocks drive the agent run', async ({ request }) => {
  test.setTimeout(120_000)
  let actor: ScopedActor | null = null
  let suiteRunId: string | null = null
  const llm = await startFakeLlmServer({ object: () => RESULT, text: JSON.stringify(RESULT), toolCalls: scriptedToolCalls })

  try {
    actor = await createMinimalRoleUser(request, {
      features: [
        'agent_orchestrator.eval.manage',
        'agent_orchestrator.eval.run',
        'agent_orchestrator.agents.run',
        'customers.deals.view',
      ],
      label: 'eval-mock-006',
      organizations: 'fresh',
    })
    const scope = { tenantId: actor.tenantId, organizationId: actor.homeOrgId }
    const caseIds = new Map<Scenario, string>()
    for (const name of Object.keys(SCENARIOS) as Scenario[]) {
      const created = await apiRequest(request, 'POST', CASES_PATH, {
        token: actor.token,
        data: { agentDefinitionId: AGENT, name, input: { note: `scenario-${name}` }, mocks: { tools: SCENARIOS[name].mocks } },
      })
      expect(created.status(), await created.text()).toBe(201)
      const id = (await readJsonSafe<{ id?: string }>(created))?.id ?? ''
      const approved = await apiRequest(request, 'POST', `${CASES_PATH}/${id}/approve`, { token: actor.token })
      expect(approved.status(), await approved.text()).toBe(200)
      caseIds.set(name, id)
    }

    const { installNextSubpathResolveHook } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    installNextSubpathResolveHook()
    const [bootstrap, di, replay] = await Promise.all([
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
      importFromAppRuntime<typeof import('../lib/eval/evalReplayService')>('@open-mercato/enterprise/modules/agent_orchestrator/lib/eval/evalReplayService'),
    ])
    await bootstrap.bootstrapFromAppRoot(resolveAppRoot())
    const userId = actor.userId

    await withFakeLlmEnvironment(llm, async () => {
      const container = await di.createRequestContainer()
      try {
        const commandBus = container.resolve('commandBus') as CommandBus
        const ctx: CommandRuntimeContext = {
          container,
          auth: { sub: userId, tenantId: scope.tenantId, orgId: scope.organizationId } as CommandRuntimeContext['auth'],
          organizationScope: null,
          selectedOrganizationId: scope.organizationId,
          organizationIds: [scope.organizationId],
          request: undefined,
        }
        const started = await commandBus.execute<Record<string, unknown>, { suiteRunId: string }>(
          'agent_orchestrator.evalRuns.start',
          { input: { ...scope, agentDefinitionId: AGENT, evalCaseIds: [...caseIds.values()], judgeMayGate: false }, ctx },
        )
        suiteRunId = started.result.suiteRunId
        await replay.replaySuiteRun(container, suiteRunId, scope, userId)
        await commandBus.execute('agent_orchestrator.evalRuns.complete', { input: { ...scope, suiteRunId }, ctx })
      } finally {
        await container.dispose()
      }
    })

    const detail = await apiRequest(request, 'GET', `/api/agent_orchestrator/eval-runs/${suiteRunId}`, { token: actor.token })
    expect(detail.status(), await detail.text()).toBe(200)
    const body = await readJsonSafe<{
      run?: { mock_summary?: { totals?: { cases?: number; used?: number; requiredUnused?: number; unmatched?: number } } }
      caseRuns?: Array<{ eval_case_id: string; status: string; error_message: string | null }>
    }>(detail)
    const caseRun = (name: Scenario) => body?.caseRuns?.find((entry) => entry.eval_case_id === caseIds.get(name))

    expect(caseRun('answered')?.error_message ?? '').toBe('')
    expect(caseRun('answered')?.status).not.toBe('error')
    expect(caseRun('unmocked')?.status).toBe('error')
    expect(caseRun('unmocked')?.error_message).toContain('tool_fixture_missing')
    expect(caseRun('unused')?.status).toBe('failed')
    expect(caseRun('unused')?.error_message).toContain('mock_required_unused')
    expect(body?.run?.mock_summary?.totals).toMatchObject({ cases: 3, used: 3, requiredUnused: 1, unmatched: 1 })
  } finally {
    await llm.close()
    if (suiteRunId) await deleteEvalSuiteRunsByIds([suiteRunId])
    if (actor) {
      const organizationId = actor.homeOrgId
      await withClient(async (client) => {
        await client.query('delete from agent_eval_cases where organization_id = $1', [organizationId])
        await client.query('delete from agent_runs where organization_id = $1', [organizationId])
      })
      await actor.cleanup()
    }
    await deleteFakeLlmUsageInDb()
  }
})
