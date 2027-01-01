import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteEvalSetRowsForAgent } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-EVAL-MOCK-005: export then import changes nothing, a file without
 * mocks keeps the database mocks, and undoing an import restores them.
 * Source: spec .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md.
 */

const IMPORT_PATH = '/api/agent_orchestrator/eval-sets/import'
const CASES_PATH = '/api/agent_orchestrator/eval-cases'

type EvalSetFile = { cases: Array<Record<string, unknown>> } & Record<string, unknown>
type ImportResponse = {
  updated?: { cases?: number }
  unchanged?: { cases?: number }
  warnings?: Array<{ code?: string }>
}
type CaseDetail = { status?: string; mock_count?: number; mocks?: { tools?: Array<{ tool?: string }> } | null }

test('TC-AGENT-EVAL-MOCK-005: export, re-import, kept mocks and undo', async ({ request }) => {
  const token = await getAuthToken(request, 'admin@acme.com', 'secret')
  const agentId = `qa_eval_mock_005_${Date.now()}_${randomInt(1_000_000)}`
  const mocks = { match: 'any', tools: [{ tool: 'customers.get_deal', output: { stage: 'Proposal' } }] }

  const importFile = async (file: EvalSetFile, approve = false) => {
    const response = await apiRequest(request, 'POST', IMPORT_PATH, { token, data: { file, approve } })
    expect(response.status(), await response.text()).toBe(200)
    return { body: (await readJsonSafe<ImportResponse>(response)) ?? {} }
  }

  try {
    const created = await apiRequest(request, 'POST', CASES_PATH, {
      token,
      data: { agentDefinitionId: agentId, name: 'mocked', input: { dealId: 'd1' }, mocks },
    })
    expect(created.status(), await created.text()).toBe(201)
    const id = (await readJsonSafe<{ id?: string }>(created))?.id ?? ''
    const read = async () =>
      (await readJsonSafe<CaseDetail>(await apiRequest(request, 'GET', `${CASES_PATH}/${id}`, { token }))) ?? {}
    expect((await apiRequest(request, 'POST', `${CASES_PATH}/${id}/approve`, { token })).status()).toBe(200)

    const exported = await apiRequest(
      request,
      'GET',
      `/api/agent_orchestrator/eval-sets/current/export?${new URLSearchParams({ agentDefinitionId: agentId, format: 'json' })}`,
      { token },
    )
    expect(exported.status(), await exported.text()).toBe(200)
    const file = (await readJsonSafe<EvalSetFile>(exported))!

    expect((await importFile(file)).body.unchanged?.cases).toBe(1)
    expect((await read()).status).toBe('approved')

    const withoutMocks: EvalSetFile = {
      ...file,
      cases: file.cases.map(({ mocks: _mocks, updatedAt: _updatedAt, ...entry }) => entry),
    }
    const kept = await importFile(withoutMocks)
    expect(kept.body.warnings?.map((warning) => warning.code)).toContain('mocks_kept')
    expect(await read()).toMatchObject({ status: 'approved', mock_count: 1 })

    expect((await apiRequest(request, 'PUT', CASES_PATH, { token, data: { id, input: { dealId: 'd2' } } })).status()).toBe(200)
    expect((await read()).status).toBe('draft')
    const reapproved = await importFile(
      { ...withoutMocks, cases: withoutMocks.cases.map((entry) => ({ ...entry, input: { dealId: 'd2' } })) },
      true,
    )
    expect(reapproved.body.warnings?.map((warning) => warning.code)).toContain('mocks_kept')
    expect(await read()).toMatchObject({ status: 'approved', mock_count: 1 })

    const replaced = await importFile({
      ...withoutMocks,
      cases: withoutMocks.cases.map((entry) => ({
        ...entry,
        input: { dealId: 'd2' },
        mocks: { tools: [{ tool: 'other.tool', match: 'any', output: 1 }] },
      })),
    })
    expect(replaced.body.updated?.cases).toBe(1)
    expect((await read()).mocks?.tools?.[0]?.tool).toBe('other.tool')

    const actionsQuery = new URLSearchParams({
      resourceKind: 'agent_orchestrator.eval_set',
      resourceId: agentId,
      undoableOnly: 'true',
    }).toString()
    const actions = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${actionsQuery}`, { token })
    expect(actions.status(), await actions.text()).toBe(200)
    const items = (await readJsonSafe<{ items?: Array<{ undoToken?: string | null }> }>(actions))?.items ?? []
    const latestToken = items.find((item) => item.undoToken)?.undoToken
    expect(latestToken, 'the import must be undoable').toBeTruthy()
    const undone = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token,
      data: { undoToken: latestToken },
    })
    expect(undone.status(), await undone.text()).toBe(200)
    expect((await read()).mocks?.tools?.[0]?.tool).toBe('customers.get_deal')
  } finally {
    await deleteEvalSetRowsForAgent(agentId).catch(() => undefined)
  }
})
