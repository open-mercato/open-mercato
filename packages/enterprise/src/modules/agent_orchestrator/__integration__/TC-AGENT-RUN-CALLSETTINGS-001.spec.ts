import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteAgentRunsWithTraceByIds,
  insertAgentRunFixtures,
  stampAgentRunColumns,
} from './helpers/agentPerfFixtures'
import {
  createExternalAgentClient,
  deleteExternalAgentClient,
  mintAgentToken,
  type ExternalAgentClient,
} from './helpers/agentIdentityFixtures'
import {
  hasConfiguredLlmProvider,
  isModelUnavailableResponse,
  NO_LLM_PROVIDER_SKIP_REASON,
} from './helpers/llmProvider'

/**
 * TC-AGENT-RUN-CALLSETTINGS-001: call-time model settings on the AO run doors (B-10).
 *
 * - `POST /agents/:id/run` and `POST /runs/:id/rerun` accept an optional
 *   `callSettings` with the run-object HTTP contract (strict keys, capped values,
 *   no `providerOptions`); a bad value is a 422 before any model work.
 * - An external-runtime agent refuses non-empty `callSettings` with
 *   `agent_call_settings_unsupported` instead of silently running on its defaults.
 * - Live (LLM provider required): a native run records the sent
 *   `maxOutputTokens` on its llm spans, and `seed` either as sent or, when the
 *   provider dropped it, in `om.params.ignored` (never both).
 */

type AgentListItem = { id?: string; sampleInput?: unknown; runtime?: string; invocable?: boolean }
type RunDetail = { spans?: Array<{ kind?: string; attributes?: Record<string, unknown> }> }

async function listAgents(request: Parameters<typeof apiRequest>[0], token: string): Promise<AgentListItem[]> {
  const response = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<{ items?: AgentListItem[] }>(response)
  return body?.items ?? []
}

function runPath(agentId: string): string {
  return `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}/run`
}

test.describe('TC-AGENT-RUN-CALLSETTINGS-001: call-time model settings on AO run doors', () => {
  test('accepts portable reasoning effort on run and rerun before unknown-record lookup', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    for (const reasoningEffort of ['none', 'low', 'medium', 'high']) {
      const callSettings = { reasoningEffort, maxOutputTokens: 256 }
      const run = await apiRequest(request, 'POST', runPath(`qa_missing_module.reasoning_${randomUUID().replaceAll('-', '')}`), {
        token,
        data: { input: {}, callSettings },
      })
      expect(run.status(), `${reasoningEffort}: ${await run.text()}`).toBe(404)

      const rerun = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${randomUUID()}/rerun`, {
        token,
        data: { callSettings },
      })
      expect(rerun.status(), `${reasoningEffort}: ${await rerun.text()}`).toBe(404)
    }
  })

  test('rejects native-only tiers and raw provider options on both run doors', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    for (const callSettings of [
      ...['minimal', 'xhigh', 'max', 'ultra', ''].map((reasoningEffort) => ({ reasoningEffort })),
      { reasoningEffort: 'none', providerOptions: { openai: { reasoningEffort: 'high' } } },
    ]) {
      const run = await apiRequest(request, 'POST', runPath(`qa_missing_module.reasoning_${randomUUID().replaceAll('-', '')}`), {
        token,
        data: { input: {}, callSettings },
      })
      expect(run.status(), await run.text()).toBe(422)

      const rerun = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${randomUUID()}/rerun`, {
        token,
        data: { callSettings },
      })
      expect(rerun.status(), await rerun.text()).toBe(422)
    }
  })

  test('rejects invalid callSettings with 422 before running', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const agents = await listAgents(request, token)
    const agent = agents.find((item) => typeof item.id === 'string' && item.invocable !== false)
    expect(agent, 'a registered agent is required').toBeTruthy()

    for (const callSettings of [
      { providerOptions: { openai: { store: true } } },
      { temperature: 0.2, notARealSetting: true },
      { maxOutputTokens: 1_000_000 },
    ]) {
      const response = await apiRequest(request, 'POST', runPath(agent!.id!), {
        token,
        data: { input: agent!.sampleInput ?? {}, callSettings },
      })
      expect(response.status(), `${JSON.stringify(callSettings)} → ${await response.text()}`).toBe(422)
    }

    const rerun = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${randomUUID()}/rerun`, {
      token,
      data: { callSettings: { topP: 5 } },
    })
    expect(rerun.status(), await rerun.text()).toBe(422)
  })

  test('an external-runtime agent refuses callSettings instead of ignoring them', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const agents = await listAgents(request, token)
    const externalAgent = agents.find((item) => item.runtime === 'external' && item.invocable !== false)
    if (process.env.OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS === 'true') {
      expect(
        externalAgent,
        'an invocable external-runtime agent is required when OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true',
      ).toBeTruthy()
    } else {
      test.skip(!externalAgent, 'no invocable external-runtime agent is registered in this app')
    }

    const response = await apiRequest(request, 'POST', runPath(externalAgent!.id!), {
      token,
      data: { input: externalAgent!.sampleInput ?? {}, callSettings: { temperature: 0 } },
    })
    expect(response.status(), await response.text()).toBe(422)
    const body = await readJsonSafe<{ code?: string }>(response)
    expect(body?.code).toBe('agent_call_settings_unsupported')
  })

  test('a pinned SDK agent rejects callSettings through the run endpoints', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    const agentId = 'support.integration_pinned_triage'
    const feature = 'agent_orchestrator.agents.run'
    const name = `qa-runtime-override-${randomUUID()}`
    const password = `Aa1!${randomUUID()}`
    const email = `${name}@example.com`
    const callSettings = { temperature: 0.2 }
    const data = { input: { subject: 'Policy regression', body: 'Test fixture' }, callSettings }
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let client: ExternalAgentClient | null = null
    let token: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, superadminToken, { name, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          feature,
          'auth.roles.manage',
          'auth.acl.manage',
          'auth.users.create',
          'auth.users.delete',
          'api_keys.create',
          'api_keys.delete',
        ],
        organizations: [organizationId],
      })
      userId = await createUserFixture(request, superadminToken, { email, password, organizationId, roles: [roleId] })
      token = await getAuthToken(request, email, password)
      const [sourceRunId] = await insertAgentRunFixtures([{ tenantId, organizationId, agentId, createdAt: new Date() }])
      await stampAgentRunColumns(sourceRunId, { invokerKind: 'user', invokerUserId: userId })

      const run = await apiRequest(request, 'POST', runPath(agentId), { token, data })
      expect(run.status(), await run.text()).toBe(400)
      expect(await readJsonSafe(run)).toMatchObject({ code: 'runtime_override_disabled' })

      const rerun = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${sourceRunId}/rerun`, {
        token,
        data: { callSettings },
      })
      expect(rerun.status(), await rerun.text()).toBe(400)
      expect(await readJsonSafe(rerun)).toMatchObject({ code: 'runtime_override_disabled' })

      const agentApiPath = `/api/agent_orchestrator/agent-api/agents/${agentId}/run`
      const probe = await apiRequest(request, 'POST', agentApiPath, { token: 'invalid-test-token', data })
      if (probe.status() !== 404) {
        client = await createExternalAgentClient(request, token, { tenantId, organizationId }, {
          label: 'runtime-override',
          roleFeatures: [feature],
          scopes: [`agent:${agentId}`],
          organizations: [organizationId],
        })
        const minted = await mintAgentToken(request, client)
        expect(minted.status).toBe(200)
        expect(minted.accessToken).toBeTruthy()
        const externalRun = await apiRequest(request, 'POST', agentApiPath, { token: minted.accessToken!, data })
        expect(externalRun.status(), await externalRun.text()).toBe(400)
        expect(await readJsonSafe(externalRun)).toMatchObject({ code: 'runtime_override_disabled' })
      }
    } finally {
      if (organizationId) {
        const runIds = await withClient(async (connection) => {
          const result = await connection.query<{ id: string }>(
            'select id from agent_runs where tenant_id = $1 and organization_id = $2 and agent_id = $3',
            [tenantId, organizationId, agentId],
          )
          return result.rows.map((row) => row.id)
        })
        await deleteAgentRunsWithTraceByIds(runIds)
      }
      await deleteExternalAgentClient(request, token, client)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  })

  test('chat gives the canonical runtime override flag precedence', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const query = 'agent=agent_examples.integration_runtime_precedence&provider=integration-test-unknown'
    const response = await apiRequest(request, 'POST', `/api/ai_assistant/ai/chat?${query}`, {
      token,
      data: { messages: [{ role: 'user', content: 'Hello' }] },
    })
    expect(response.status(), await response.text()).toBe(400)
    expect(await readJsonSafe(response)).toMatchObject({ code: 'provider_unknown' })
  })

  test('a native run applies and records the sent callSettings', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await hasConfiguredLlmProvider(request, token)), NO_LLM_PROVIDER_SKIP_REASON)
    const agents = await listAgents(request, token)
    const agent = agents.find(
      (item) => typeof item.id === 'string' && item.sampleInput !== undefined && item.runtime !== 'external' && item.invocable !== false,
    )
    expect(agent, 'a registered native agent with a declared sampleInput is required').toBeTruthy()

    const runIds: string[] = []
    try {
      const response = await apiRequest(request, 'POST', runPath(agent!.id!), {
        token,
        data: { input: agent!.sampleInput, callSettings: { maxOutputTokens: 4096, seed: 7 } },
      })
      test.skip(isModelUnavailableResponse(response.status()), NO_LLM_PROVIDER_SKIP_REASON)
      expect(response.status(), await response.text()).toBe(200)
      const run = await readJsonSafe<{ runId?: string | null }>(response)
      expect(typeof run?.runId).toBe('string')
      runIds.push(run!.runId!)

      const detail = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${run!.runId}`, { token })
      expect(detail.status()).toBe(200)
      const llmSpans = ((await readJsonSafe<RunDetail>(detail))?.spans ?? []).filter((span) => span.kind === 'llm')
      expect(llmSpans.length).toBeGreaterThan(0)
      for (const span of llmSpans) {
        expect(span.attributes?.['gen_ai.request.max_tokens']).toBe(4096)
        // A provider may drop a setting it does not support (the OpenAI Responses API drops `seed`);
        // the trace then names it in om.params.ignored instead of claiming it was applied.
        const ignored = (span.attributes?.['om.params.ignored'] as string[] | undefined) ?? []
        if (ignored.includes('seed')) {
          expect(span.attributes).not.toHaveProperty('gen_ai.request.seed')
        } else {
          expect(span.attributes?.['gen_ai.request.seed']).toBe(7)
        }
      }
    } finally {
      await deleteAgentRunsWithTraceByIds(runIds).catch(() => undefined)
    }
  })
})
