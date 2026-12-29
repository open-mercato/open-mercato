/** @jest-environment node */
import { GET } from '../api/eval-runs/[id]/route'
import { AgentEvalCase } from '../data/entities'
import { mapEvalCaseRun } from '../components/evalRunTypes'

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
    minPassScore: 0.9,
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
      min_pass_score: 0.9,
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
    expect(payload.run.min_pass_score).toBeNull()
    expect(payload.run.summary).toEqual({ passed: 1 })
    expect(snapshotFindOne).not.toHaveBeenCalled()
  })

  it('batch-loads plaintext eval case names for DB-backed runs and deduplicates case ids across trials (G25)', async () => {
    const CASE_A = '55555555-5555-4555-8555-555555555551'
    const CASE_B = '55555555-5555-4555-8555-555555555552'
    const CASE_MISSING = '55555555-5555-4555-8555-555555555553'
    snapshotFindOne.mockResolvedValueOnce({
      id: SNAPSHOT_ID,
      version: 'sha256:abc',
      label: 'release-1',
      source: 'db',
      caseCount: 3,
      assertionCount: 1,
    })
    findWithDecryption
      .mockResolvedValueOnce([
        {
          id: 'cr-1',
          evalCaseId: CASE_A,
          agentRunId: 'run-1',
          trialIndex: 0,
          status: 'passed',
          passed: true,
          score: 1,
          createdAt: new Date('2026-10-26T10:01:00.000Z'),
        },
        {
          id: 'cr-2',
          evalCaseId: CASE_A,
          agentRunId: 'run-2',
          trialIndex: 1,
          status: 'passed',
          passed: true,
          score: 1,
          createdAt: new Date('2026-10-26T10:02:00.000Z'),
        },
        {
          id: 'cr-3',
          evalCaseId: CASE_B,
          agentRunId: 'run-3',
          trialIndex: 0,
          status: 'failed',
          passed: false,
          score: 0,
          createdAt: new Date('2026-10-26T10:03:00.000Z'),
        },
        {
          id: 'cr-4',
          evalCaseId: CASE_MISSING,
          agentRunId: 'run-4',
          trialIndex: 0,
          status: 'passed',
          passed: true,
          score: 1,
          createdAt: new Date('2026-10-26T10:04:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        { id: CASE_A, name: 'Refund within 30 days' },
        { id: CASE_B, name: null },
      ])

    const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-runs/${SUITE_RUN_ID}`), {
      params: Promise.resolve({ id: SUITE_RUN_ID }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { caseRuns: Array<Record<string, unknown>> }
    expect(payload.caseRuns.map((row) => ({ id: row.id, eval_case_name: row.eval_case_name }))).toEqual([
      { id: 'cr-1', eval_case_name: 'Refund within 30 days' },
      { id: 'cr-2', eval_case_name: 'Refund within 30 days' },
      { id: 'cr-3', eval_case_name: null },
      { id: 'cr-4', eval_case_name: null },
    ])

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(findWithDecryption.mock.calls[1]).toEqual([
      expect.anything(),
      AgentEvalCase,
      { id: { $in: [CASE_A, CASE_B, CASE_MISSING] }, tenantId: TENANT, organizationId: ORG },
      { fields: ['id', 'name'] },
      { tenantId: TENANT, organizationId: ORG },
    ])
  })

  it('returns eval_case_name null without querying AgentEvalCase for file-backed eval sets (G25)', async () => {
    const FILE_CASE_ID = '66666666-6666-4666-8666-666666666661'
    findWithDecryption.mockResolvedValueOnce([
      {
        id: 'cr-file-1',
        evalCaseId: FILE_CASE_ID,
        agentRunId: 'run-file-1',
        trialIndex: 0,
        status: 'passed',
        passed: true,
        score: 1,
        createdAt: new Date('2026-10-26T10:01:00.000Z'),
      },
    ])

    const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-runs/${SUITE_RUN_ID}`), {
      params: Promise.resolve({ id: SUITE_RUN_ID }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { caseRuns: Array<Record<string, unknown>> }
    expect(payload.caseRuns).toHaveLength(1)
    expect(payload.caseRuns[0].eval_case_name).toBeNull()
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('maps eval_case_name in mapEvalCaseRun (G25)', () => {
    const named = mapEvalCaseRun({
      id: 'cr-1',
      eval_case_id: 'case-1',
      eval_case_name: 'Escalation threshold',
      status: 'passed',
    })
    expect(named?.evalCaseName).toBe('Escalation threshold')

    const unnamed = mapEvalCaseRun({
      id: 'cr-2',
      eval_case_id: 'case-2',
      eval_case_name: null,
      status: 'passed',
    })
    expect(unnamed?.evalCaseName).toBeNull()
  })
})
