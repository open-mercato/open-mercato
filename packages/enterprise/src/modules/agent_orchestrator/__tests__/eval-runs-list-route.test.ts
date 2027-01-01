/** @jest-environment node */
import { GET } from '../api/eval-runs/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: null, filterIds: null, allowedIds: null, tenantId: null })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: jest.fn(),
}))

jest.mock('../lib/eval/evalReplayService', () => ({
  replaySuiteRun: jest.fn(async () => undefined),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_EVAL_SUITE_QUEUE: 'agent-orchestrator-eval-suite',
  getAgentOrchestratorQueue: () => ({ enqueue: jest.fn() }),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}
const { findAndCountWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find') as {
  findAndCountWithDecryption: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

function suiteRunRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    agentDefinitionId: 'deals.health_check',
    trigger: 'manual',
    status: 'completed',
    outcome: 'passed',
    caseCount: 2,
    errorCount: 0,
    passScore: 1,
    scoreVariance: null,
    repeatCount: 1,
    judgeMayGate: false,
    triggeredBy: null,
    evalSetVersion: null,
    summary: null,
    startedAt: null,
    finishedAt: null,
    createdAt: new Date('2026-10-26T10:00:00.000Z'),
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG })
  createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })
})

describe('GET /api/agent_orchestrator/eval-runs', () => {
  it('lists the pin, snapshot and agent version columns without loading the encrypted summary', async () => {
    findAndCountWithDecryption.mockResolvedValue([
      [
        suiteRunRow('run-pinned', {
          evalSetVersion: 'sha256:known-one',
          evalSetSnapshotId: '55555555-5555-4555-8555-555555555555',
          manifestHash: 'sha256:known-one',
          agentVersion: 'v2',
          minPassScore: 0.85,
        }),
        suiteRunRow('run-legacy', { evalSetVersion: 'release-1' }),
      ],
      2,
    ])

    const response = await GET(
      new Request('http://localhost/api/agent_orchestrator/eval-runs?agentDefinitionId=deals.health_check&pageSize=100'),
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<Record<string, unknown>>; total: number }

    expect(body.total).toBe(2)
    expect(body.items[0]).toMatchObject({
      id: 'run-pinned',
      min_pass_score: 0.85,
      eval_set_version: 'sha256:known-one',
      eval_set_snapshot_id: '55555555-5555-4555-8555-555555555555',
      manifest_hash: 'sha256:known-one',
      agent_version: 'v2',
    })
    expect(body.items[1]).toMatchObject({ id: 'run-legacy', min_pass_score: null, eval_set_version: 'release-1', manifest_hash: null, agent_version: null })
    const [, , where, options, scope] = findAndCountWithDecryption.mock.calls[0]
    expect(options.fields).toEqual(expect.arrayContaining(['minPassScore', 'manifestHash', 'agentVersion', 'evalSetSnapshotId']))
    expect(options.fields).not.toContain('summary')
    expect(options.fields).not.toContain('mockSummary')
    expect(where).toMatchObject({ tenantId: TENANT, organizationId: ORG, agentDefinitionId: 'deals.health_check' })
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
  })
})
