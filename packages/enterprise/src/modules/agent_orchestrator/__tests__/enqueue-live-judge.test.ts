import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentEvalAssertion, AgentRun } from '../data/entities'
import { AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE } from '../lib/queue'
import { enqueueSampledLiveJudge } from '../lib/eval/enqueueLiveJudge'
import { captureLogs } from './support/captureLogs'

const mockEnqueue = jest.fn(async () => undefined)
const mockGetQueue = jest.fn((_name: string) => ({ enqueue: mockEnqueue }))
const mockReportError = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE: 'agent-orchestrator-llm-judge',
  getAgentOrchestratorQueue: (name: string) => mockGetQueue(name),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const RUN_ID = '018f6f2a-0000-4000-8000-000000000101'
const AGENT_ID = 'deals.health_check'

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  return actual === expected
}

function createFakeEm(seed: {
  runs?: Array<Record<string, unknown>>
  assertions?: Array<Record<string, unknown>>
}) {
  const stores = new Map<unknown, Array<Record<string, unknown>>>([
    [AgentRun, (seed.runs ?? []).map((row) => ({ ...row }))],
    [AgentEvalAssertion, (seed.assertions ?? []).map((row) => ({ ...row }))],
  ])
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => matchValue(row[key], value))

  const findOne = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    return (stores.get(entity) ?? []).find((row) => matches(row, where)) ?? null
  })
  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    return (stores.get(entity) ?? []).filter((row) => matches(row, where))
  })
  const count = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    return (stores.get(entity) ?? []).filter((row) => matches(row, where)).length
  })
  return { em: { findOne, find, count } as unknown as EntityManager, findOne, find, count }
}

function judgeAssertion(overrides: Record<string, unknown> = {}) {
  return {
    id: 'assert-judge-1',
    key: 'llm_judge_helpfulness',
    scorerKey: 'llm_judge',
    severity: 'warn',
    ...SCOPE,
    type: 'llm_judge',
    enabled: true,
    deletedAt: null,
    appliesTo: AGENT_ID,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFindWithDecryption.mockImplementation(
    (em: EntityManager, entity: typeof AgentEvalAssertion, where: Record<string, unknown>) => em.find(entity, where),
  )
  delete process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE
})

afterEach(() => {
  delete process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE
})

describe('enqueueSampledLiveJudge', () => {
  it('does not enqueue when no enabled llm_judge assertion applies', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [
        judgeAssertion({ enabled: false }),
        judgeAssertion({ deletedAt: new Date() }),
        judgeAssertion({ type: 'deterministic' }),
        judgeAssertion({ appliesTo: 'other.agent' }),
        judgeAssertion({ tenantId: 'other-tenant' }),
      ],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(false)
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('enqueues once when an agent-specific llm_judge assertion is enabled and rate is 1', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [judgeAssertion({ appliesTo: AGENT_ID })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(true)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      AgentEvalAssertion,
      expect.objectContaining({ tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId }),
      undefined,
      SCOPE,
    )
    expect(mockGetQueue).toHaveBeenCalledWith(AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE)
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    expect(mockEnqueue).toHaveBeenCalledWith({ runId: RUN_ID, scope: SCOPE })
  })

  it('enqueues when a wildcard (*) llm_judge assertion is enabled', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(true)
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    expect(mockEnqueue).toHaveBeenCalledWith({ runId: RUN_ID, scope: SCOPE })
  })

  it('does not enqueue when an agent-scoped enabled:false row suppresses a wildcard warn judge assertion (G24-A)', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [
        judgeAssertion({ id: 'assert-wild', key: 'llm_judge_helpfulness', appliesTo: '*', severity: 'warn', enabled: true }),
        judgeAssertion({ id: 'assert-agent', key: 'llm_judge_helpfulness', appliesTo: AGENT_ID, severity: 'warn', enabled: false }),
      ],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(false)
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('never enqueues and skips DB queries when sample rate is 0', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '0'
    const { em, findOne, find } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(false)
    expect(findOne).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('skips runs whose persisted AgentRun.source is eval', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em, find } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'eval' }],
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

    expect(enqueued).toBe(false)
    expect(find).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('skips without querying AgentRun when options.source is eval', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em, findOne, find } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'eval' }],
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID, { source: 'eval' })

    expect(enqueued).toBe(false)
    expect(findOne).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('reuses a caller-supplied runtime source without an extra AgentRun query', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const { em, findOne } = createFakeEm({
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })

    const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID, { source: 'runtime' })

    expect(enqueued).toBe(true)
    expect(findOne).not.toHaveBeenCalled()
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
  })

  it('catches queue failures, warns, reports telemetry error, and returns false', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const queueError = new Error('redis down')
    mockEnqueue.mockRejectedValueOnce(queueError)
    const { em } = createFakeEm({
      runs: [{ id: RUN_ID, ...SCOPE, source: 'runtime' }],
      assertions: [judgeAssertion({ appliesTo: '*' })],
    })
    const logs = captureLogs()

    try {
      const enqueued = await enqueueSampledLiveJudge(em, SCOPE, RUN_ID, AGENT_ID)

      expect(enqueued).toBe(false)
      expect(logs.at('warn').map((record) => record.message)).toContain('failed to enqueue llm_judge job')
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(queueError, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.llm_judge_enqueue_failed',
        attributes: { runId: RUN_ID, agentId: AGENT_ID },
      })
    } finally {
      logs.restore()
    }
  })
})
