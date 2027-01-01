import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteEvalSetRowsForAgent } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-EVAL-MOCK-004: tool mocks are created, replaced and removed through
 * the eval-case API; a real mocks change returns an approved case to draft.
 * Source: spec .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md.
 */

const CASES_PATH = '/api/agent_orchestrator/eval-cases'

type CaseDetail = { status?: string; updated_at?: string; mocks?: { tools?: unknown[] } | null; mock_count?: number }

test('TC-AGENT-EVAL-MOCK-004: case mocks through the API with approval, locking and access rules', async ({ request }) => {
  const token = await getAuthToken(request, 'admin@acme.com', 'secret')
  const agentId = `qa_eval_mock_004_${Date.now()}_${randomInt(1_000_000)}`
  const mocks = { match: 'any', tools: [{ tool: 'customers.get_deal', output: { stage: 'Proposal' } }] }
  let outsider: ScopedActor | null = null
  let viewer: ScopedActor | null = null

  const read = async (id: string): Promise<CaseDetail> => {
    const response = await apiRequest(request, 'GET', `${CASES_PATH}/${id}`, { token })
    expect(response.status(), await response.text()).toBe(200)
    return (await readJsonSafe<CaseDetail>(response)) ?? {}
  }
  const update = (data: Record<string, unknown>) => apiRequest(request, 'PUT', CASES_PATH, { token, data })
  const approve = async (id: string) => {
    const response = await apiRequest(request, 'POST', `${CASES_PATH}/${id}/approve`, { token })
    expect(response.status(), await response.text()).toBe(200)
  }

  try {
    const created = await apiRequest(request, 'POST', CASES_PATH, {
      token,
      data: { agentDefinitionId: agentId, name: 'mocked', input: { dealId: 'd1' }, mocks },
    })
    expect(created.status(), await created.text()).toBe(201)
    const id = (await readJsonSafe<{ id?: string }>(created))?.id ?? ''

    const stored = await read(id)
    expect(stored.mock_count).toBe(1)
    expect(stored.mocks?.tools).toEqual([
      { id: 'customers.get_deal#0', tool: 'customers.get_deal', match: 'any', output: { stage: 'Proposal' }, required: false },
    ])

    await approve(id)
    expect((await update({ id, name: 'renamed' })).status()).toBe(200)
    expect((await read(id)).status).toBe('approved')
    expect((await update({ id, mocks: stored.mocks })).status()).toBe(200)
    expect((await read(id)).status).toBe('approved')

    const replaced = { tools: [{ tool: 'customers.get_deal', match: 'any', error: 'timeout' }] }
    expect((await update({ id, mocks: replaced })).status()).toBe(200)
    const afterReplace = await read(id)
    expect(afterReplace.status).toBe('draft')

    const stale = await apiRequest(request, 'PUT', CASES_PATH, {
      token,
      data: { id, mocks: null },
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': stored.updated_at ?? '' },
    })
    expect(stale.status()).toBe(409)

    expect((await update({ id, mocks: null })).status()).toBe(200)
    expect(await read(id)).toMatchObject({ mocks: null, mock_count: 0 })

    const invalid = await update({ id, mocks: { tools: [] } })
    expect(invalid.status()).toBe(400)

    outsider = await createMinimalRoleUser(request, {
      features: ['agent_orchestrator.eval.manage'],
      label: 'eval-mock-004-org',
      organizations: 'fresh',
    })
    const foreign = await apiRequest(request, 'GET', `${CASES_PATH}/${id}`, { token: outsider.token })
    expect(foreign.status()).toBe(404)

    viewer = await createMinimalRoleUser(request, { features: ['agent_orchestrator.agents.view'], label: 'eval-mock-004-view' })
    const forbidden = await apiRequest(request, 'PUT', CASES_PATH, { token: viewer.token, data: { id, mocks } })
    expect(forbidden.status()).toBe(403)
  } finally {
    await outsider?.cleanup()
    await viewer?.cleanup()
    await deleteEvalSetRowsForAgent(agentId).catch(() => undefined)
  }
})
