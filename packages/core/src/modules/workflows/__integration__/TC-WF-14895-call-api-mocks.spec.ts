import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['workflows'] }

test('TC-WF-14895: test-step resolves inline CALL_API mocks and preserves refusal on missing mocks', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  let definitionId: string | null = null

  try {
    definitionId = await createWorkflowDefinitionFixture(
      request,
      token,
      buildMinimalDefinitionPayload(Date.now(), `-api-mocks-${randomUUID()}`),
    )
    const route = `/api/workflows/definitions/${definitionId}/test-step`
    const input = {
      stepId: 'start',
      activityId: 'mock-call',
      activityType: 'CALL_API',
      config: { endpoint: '/api/workflows/mock-probe/{{context.recordId}}', method: 'GET' },
      context: { recordId: 'probe' },
    }
    const rule = {
      method: 'GET',
      url: '/api/workflows/mock-probe/probe',
      stepId: 'start',
      activityId: 'mock-call',
      response: { status: 201, body: { probe: true } },
    }

    const mocked = await apiRequest(request, 'POST', route, {
      token,
      data: { ...input, apiMocks: [rule] },
    })
    expect(mocked.status()).toBe(200)
    expect(await readJsonSafe(mocked)).toMatchObject({
      simulated: true,
      activityType: 'CALL_API',
      output: { status: 201, body: { probe: true }, simulated: true, mocked: true },
      interpolatedConfig: { endpoint: '/api/workflows/mock-probe/probe' },
    })

    const missed = await apiRequest(request, 'POST', route, {
      token,
      data: { ...input, activityId: 'another-call', apiMocks: [rule] },
    })
    expect(missed.status()).toBe(200)
    expect(await readJsonSafe(missed)).toMatchObject({
      mockFailed: true,
      code: 'workflow_api_mock_miss',
      activityType: 'CALL_API',
    })

    const invalid = await apiRequest(request, 'POST', route, {
      token,
      data: { ...input, apiMocks: [{ ...rule, error: 'conflicting outcome' }] },
    })
    expect(invalid.status()).toBe(400)

    const oversized = await apiRequest(request, 'POST', route, {
      token,
      data: {
        ...input,
        config: { endpoint: `/api/workflows/mock-probe/${'a'.repeat(5000)}`, method: 'GET' },
        apiMocks: [{ method: 'GET', urlPattern: '/api/workflows/mock-probe/*', response: { status: 200, body: {} } }],
      },
    })
    expect(oversized.status()).toBe(200)
    expect(await readJsonSafe(oversized)).toMatchObject({
      mockFailed: true,
      code: 'workflow_api_mock_error',
      activityType: 'CALL_API',
    })

    for (const data of [input, { ...input, apiMocks: [] }]) {
      const refused = await apiRequest(request, 'POST', route, { token, data })
      expect(refused.status()).toBe(200)
      expect(await readJsonSafe(refused)).toMatchObject({
        refused: true,
        reason: 'refused',
        activityType: 'CALL_API',
      })
    }
  } finally {
    await deleteWorkflowDefinitionIfExists(request, token, definitionId)
  }
})
