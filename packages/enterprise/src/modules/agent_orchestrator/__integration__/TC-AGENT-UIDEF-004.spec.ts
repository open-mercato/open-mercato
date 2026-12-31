import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-UIDEF-004: the run route's `clientRunId` correlation contract.
 * Source: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md.
 *
 * Needs no LLM provider and creates no records: the id is validated before the
 * agent is looked up.
 */
test.describe('TC-AGENT-UIDEF-004: agent run progress correlation id', () => {
  const RUN_PATH = '/api/agent_orchestrator/agents/custom.uidef_004_missing/run'

  test('rejects a non-UUID clientRunId and accepts a UUID', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    const invalid = await apiRequest(request, 'POST', RUN_PATH, { token, data: { input: {}, clientRunId: 'nope' } })
    expect(invalid.status(), await invalid.text()).toBe(422)
    const invalidBody = await readJsonSafe<{ fieldErrors?: Record<string, string[]> }>(invalid)
    expect(invalidBody?.fieldErrors?.clientRunId?.length).toBeGreaterThan(0)

    const valid = await apiRequest(request, 'POST', RUN_PATH, {
      token,
      data: { input: {}, clientRunId: '11111111-1111-4111-8111-111111111111' },
    })
    expect(valid.status(), await valid.text()).toBe(404)
  })
})
