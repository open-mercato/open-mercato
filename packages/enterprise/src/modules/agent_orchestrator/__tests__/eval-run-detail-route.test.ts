/** @jest-environment node */
import { GET } from '../api/eval-runs/[id]/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}
const { findOneWithDecryption, findWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find') as {
  findOneWithDecryption: jest.Mock
  findWithDecryption: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const SUITE_RUN_ID = '33333333-3333-4333-8333-333333333333'

const SNAPSHOT_ID = '44444444-4444-4444-8444-444444444444'

const snapshotFindOne = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG })
  const em = { fork: () => em, findOne: snapshotFindOne }
  createRequestContainer.mockResolvedValue({
    resolve: (key: string) => (key === 'em' ? em : null),
  })
  snapshotFindOne.mockResolvedValue({
    id: SNAPSHOT_ID,
    version: 'sha256:abc',
    label: 'release-1',
    source: 'file',
    caseCount: 2,
    assertionCount: 1,
  })
  findWithDecryption.mockResolvedValue([])
  findOneWithDecryption.mockResolvedValue({
    id: SUITE_RUN_ID,
    agentDefinitionId: 'deals.health_check',
    trigger: 'manual',
    status: 'completed',
    judgeMayGate: true,
    repeatCount: 1,
    caseCount: 2,
    errorCount: 0,
    evalSetVersion: 'release-1',
    evalSetSnapshotId: SNAPSHOT_ID,
    manifestHash: 'sha256:abc',
    agentVersion: 'v7',
    callSettings: { seed: 3 },
    toolSummary: null,
    mockSummary: null,
    modelMode: 'scripted',
    summary: { no_pii: { passed: 2, total: 2 }, __judgeDeltas: {} },
    createdAt: new Date('2026-10-26T10:00:00.000Z'),
    updatedAt: new Date('2026-10-26T10:05:00.000Z'),
  })
})

describe('GET /api/agent_orchestrator/eval-runs/:id', () => {
  it('returns the run metadata columns and the snapshot metadata, never the manifest body', async () => {
    const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-runs/${SUITE_RUN_ID}`), {
      params: Promise.resolve({ id: SUITE_RUN_ID }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { run: Record<string, unknown> }
    expect(payload.run).toMatchObject({
      eval_set_snapshot_id: SNAPSHOT_ID,
      manifest_hash: 'sha256:abc',
      agent_version: 'v7',
      call_settings: { seed: 3 },
      model_mode: 'scripted',
      updated_at: '2026-10-26T10:05:00.000Z',
      summary: { no_pii: { passed: 2, total: 2 }, __judgeDeltas: {} },
      eval_set: { id: SNAPSHOT_ID, version: 'sha256:abc', label: 'release-1', source: 'file', case_count: 2, assertion_count: 1 },
    })
    const [, where, options] = snapshotFindOne.mock.calls[0]
    expect(where).toEqual({ tenantId: TENANT, organizationId: ORG, id: SNAPSHOT_ID })
    expect(options.fields).not.toContain('manifest')
  })

  it('returns a null eval_set for a run without a snapshot', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: SUITE_RUN_ID,
      agentDefinitionId: 'deals.health_check',
      trigger: 'manual',
      status: 'completed',
      evalSetSnapshotId: null,
      summary: { passed: 1, __evalSet: { body: { cases: [] } } },
      createdAt: new Date('2026-10-26T10:00:00.000Z'),
    })
    const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-runs/${SUITE_RUN_ID}`), {
      params: Promise.resolve({ id: SUITE_RUN_ID }),
    })
    const payload = (await response.json()) as { run: Record<string, unknown> }
    expect(payload.run.eval_set).toBeNull()
    expect(payload.run.summary).toEqual({ passed: 1 })
    expect(snapshotFindOne).not.toHaveBeenCalled()
  })
})
