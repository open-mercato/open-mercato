import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalResult,
  AgentEvalSetSnapshot,
  AgentEvalSuiteRun,
  AgentRun,
} from '../data/entities'
import { runLlmJudgeForRun, type JudgeFn, type JudgeRecordedVerdict } from '../lib/eval/llmJudge'
import { aggregateSuiteRun, compareToBaseline, executeCaseRun, resetEvalSetManifestCache } from '../lib/eval/evalReplayService'
import { manifestFromFile, parseEvalSetFile } from '../lib/eval/evalSetFile'
import { EVAL_SET_FORMAT, EVAL_SET_FORMAT_VERSION } from '../lib/eval/manifest'

const mockModelJudge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>()

jest.mock('../lib/eval/llmJudge', () => {
  const actual = jest.requireActual('../lib/eval/llmJudge')
  return { ...actual, createModelJudge: () => mockModelJudge }
})

jest.mock('../events', () => ({ emitAgentOrchestratorEvent: jest.fn(async () => undefined) }))

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const ASSERTION_IDS: Record<string, string> = {
  faithfulness: '00000000-0000-4000-8000-000000000001',
  tone: '00000000-0000-4000-8000-000000000002',
  present: '00000000-0000-4000-8000-000000000003',
}

type Row = Record<string, unknown>

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

function createFakeEm(seed: Map<unknown, Row[]>) {
  const stores = new Map<unknown, Row[]>()
  for (const [entity, rows] of seed) stores.set(entity, rows.map((row) => ({ ...row })))
  const pending: Row[] = []
  let idSeq = 0
  const storeFor = (entity: unknown) => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity) as Row[]
  }
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  const em = {
    create: (entity: unknown, data: Row) => ({ ...data, __entity: entity }),
    persist(row: Row) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const store = storeFor(row.__entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Row) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Row) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    async refresh() {
      return undefined
    },
    fork: () => em,
    async nativeUpdate(entity: unknown, where: Row, data: Row) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
      for (const row of rows) Object.assign(row, data)
      return rows.length
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

function judgeAssertion(key: string, severity: 'gate' | 'warn' = 'warn') {
  return {
    id: ASSERTION_IDS[key],
    ...SCOPE,
    key,
    title: key,
    scorerKey: 'llm_judge',
    appliesTo: '*',
    type: 'llm_judge',
    enabled: true,
    deletedAt: null,
    severity,
    config: { rubric: `judge ${key}` },
  }
}

function deterministicAssertion(key = 'present', severity: 'gate' | 'warn' = 'gate') {
  return {
    id: ASSERTION_IDS[key],
    ...SCOPE,
    key,
    title: key,
    scorerKey: 'output_present',
    appliesTo: '*',
    type: 'deterministic',
    enabled: true,
    deletedAt: null,
    severity,
    config: {},
  }
}

function agentRun(id: string) {
  return { id, ...SCOPE, agentId: 'agent-a', status: 'completed', output: { answer: id }, evalPassed: true }
}

function caseRun(id: string, suiteRunId: string, status = 'passed') {
  return { id, suiteRunId, ...SCOPE, status, score: 1 }
}

const linkedJudge = (verdicts: Record<string, boolean>): JudgeFn => async ({ rubric }) => {
  const key = rubric.promptTemplate.replace('judge ', '')
  return { passed: verdicts[key] ?? true, score: verdicts[key] === false ? 0 : 1, feedback: key }
}

describe('replayed judge linkage', () => {
  beforeEach(() => {
    mockModelJudge.mockReset()
  })

  it('links judge results to the case run so the suite summary has a judge bucket', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness')]],
        [AgentEvalCaseRun, [caseRun('cr-1', 'suite-1')]],
      ]),
    )

    await runLlmJudgeForRun(em, SCOPE, 'run-1', linkedJudge({}), undefined, { evalCaseRunId: 'cr-1' })

    expect(storeFor(AgentEvalResult)[0].evalCaseRunId).toBe('cr-1')
    const aggregate = await aggregateSuiteRun(em, 'suite-1', SCOPE)
    expect(aggregate.summary.faithfulness).toEqual(
      expect.objectContaining({ judge: true, passed: 1, failed: 0, passRate: 1, severity: 'warn' }),
    )
  })

  it('fills judge deltas against a baseline suite run', async () => {
    const { em } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-base'), agentRun('run-current')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness')]],
        [AgentEvalCaseRun, [caseRun('cr-base', 'suite-base'), caseRun('cr-current', 'suite-current')]],
      ]),
    )

    await runLlmJudgeForRun(em, SCOPE, 'run-base', linkedJudge({ faithfulness: true }), undefined, {
      evalCaseRunId: 'cr-base',
    })
    await runLlmJudgeForRun(em, SCOPE, 'run-current', linkedJudge({ faithfulness: false }), undefined, {
      evalCaseRunId: 'cr-current',
    })

    const baseline = await aggregateSuiteRun(em, 'suite-base', SCOPE)
    const current = await aggregateSuiteRun(em, 'suite-current', SCOPE)
    const comparison = compareToBaseline(current.summary, baseline.summary, 'suite-base')

    expect(comparison.judgeDeltas).toEqual({ faithfulness: -1 })
    expect(comparison.safetyRegressions).toEqual([])
  })

  it('passes the case expected value to the judge', async () => {
    const { em } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness')]],
      ]),
    )
    const judge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>(async () => ({ passed: true, score: 1, feedback: '' }))

    await runLlmJudgeForRun(em, SCOPE, 'run-1', judge, undefined, {
      evalCaseRunId: 'cr-1',
      expected: { answer: 'golden' },
    })

    expect(judge).toHaveBeenCalledWith(
      expect.objectContaining({ runOutput: { answer: 'run-1' }, expected: { answer: 'golden' } }),
    )
  })

  it('applies only the judge assertions the case keeps enabled', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness'), judgeAssertion('tone')]],
      ]),
    )
    const judge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>(linkedJudge({}))

    const outcome = await runLlmJudgeForRun(em, SCOPE, 'run-1', judge, undefined, {
      evalCaseRunId: 'cr-1',
      assertions: [{ assertionId: ASSERTION_IDS.tone, disabled: true }],
    })

    expect(outcome).toEqual({ judged: 1, skipped: 0 })
    expect(judge).toHaveBeenCalledTimes(1)
    expect(storeFor(AgentEvalResult).map((row) => row.assertionKey)).toEqual(['faithfulness'])
  })

  it('leaves the online-plane call unchanged when no linkage is given', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness'), judgeAssertion('tone')]],
      ]),
    )
    const judge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>(linkedJudge({}))

    const outcome = await runLlmJudgeForRun(em, SCOPE, 'run-1', judge)

    expect(outcome).toEqual({ judged: 2, skipped: 0 })
    for (const [args] of judge.mock.calls) expect(Object.keys(args).sort()).toEqual(['rubric', 'runOutput'])
    for (const row of storeFor(AgentEvalResult)) expect(row).not.toHaveProperty('evalCaseRunId')
  })

  it('replays a case and links its judge results with the case expected value', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness'), judgeAssertion('tone')]],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: false }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [
            {
              id: 'case-1',
              ...SCOPE,
              deletedAt: null,
              agentDefinitionId: 'agent-a',
              input: { question: 'q' },
              expected: { answer: 'golden' },
              assertions: [{ assertionId: ASSERTION_IDS.tone, disabled: true }],
            },
          ],
        ],
      ]),
    )
    let statusDuringJudging: unknown
    mockModelJudge.mockImplementation(async () => {
      statusDuringJudging = storeFor(AgentEvalCaseRun)[0].status
      return { passed: false, score: 0, feedback: 'off' }
    })
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : runtime),
    } as unknown as AwilixContainer

    await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(statusDuringJudging).toBe('running')
    expect(storeFor(AgentEvalCaseRun)[0].status).toBe('skipped')

    expect(mockModelJudge).toHaveBeenCalledTimes(1)
    expect(mockModelJudge).toHaveBeenCalledWith(expect.objectContaining({ expected: { answer: 'golden' } }))
    const judged = storeFor(AgentEvalResult)
    expect(judged).toHaveLength(1)
    expect(judged[0]).toEqual(expect.objectContaining({ evalCaseRunId: 'cr-1', assertionKey: 'faithfulness', severity: 'warn' }))

    const aggregate = await aggregateSuiteRun(em, 'suite-1', SCOPE)
    expect(aggregate.summary.faithfulness).toEqual(expect.objectContaining({ judge: true, failed: 1 }))
  })

  it('invokes linkage.onVerdict with effective severity while keeping RunLlmJudgeResult exact', async () => {
    const { em } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness', 'gate'), judgeAssertion('tone', 'warn')]],
      ]),
    )
    const recorded: JudgeRecordedVerdict[] = []
    const result = await runLlmJudgeForRun(
      em,
      SCOPE,
      'run-1',
      async ({ rubric }) =>
        rubric.promptTemplate.includes('faithfulness')
          ? { passed: false, score: 0.2, feedback: 'unfaithful' }
          : { passed: true, score: 0.9, feedback: 'ok' },
      { judgeMayGate: true },
      { evalCaseRunId: 'cr-1', onVerdict: (verdict) => recorded.push(verdict) },
    )

    expect(result).toEqual({ judged: 2, skipped: 0 })
    expect(recorded).toEqual([
      { assertionId: ASSERTION_IDS.faithfulness, assertionKey: 'faithfulness', severity: 'gate', passed: false, score: 0.2 },
      { assertionId: ASSERTION_IDS.tone, assertionKey: 'tone', severity: 'warn', passed: true, score: 0.9 },
    ])
  })

  it('fails the case run and folds judge score when judgeMayGate is true and a gate judge fails', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [deterministicAssertion('present', 'gate'), judgeAssertion('faithfulness', 'gate')]],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: true }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
        ],
      ]),
    )
    mockModelJudge.mockResolvedValue({ passed: false, score: 0.2, feedback: 'hallucinated' })
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : runtime) } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome).toEqual({ caseRunId: 'cr-1', status: 'failed', passed: false, score: 0.6 })
    expect(storeFor(AgentEvalCaseRun)[0]).toMatchObject({ status: 'failed', passed: false, score: 0.6 })
    const judgeRow = storeFor(AgentEvalResult).find((row) => row.assertionKey === 'faithfulness')
    expect(judgeRow).toMatchObject({ severity: 'gate', passed: false, score: 0.2 })
    const aggregate = await aggregateSuiteRun(em, 'suite-1', SCOPE)
    expect(aggregate.passScore).toBe(0)
  })

  it('decides status and score from gate judge assertions even with zero deterministic assertions when judgeMayGate is true', async () => {
    const build = (judgeVerdict: { passed: boolean; score: number }) => {
      const fake = createFakeEm(
        new Map<unknown, Row[]>([
          [AgentRun, [agentRun('run-1')]],
          [AgentEvalAssertion, [judgeAssertion('faithfulness', 'gate')]],
          [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: true }]],
          [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
          [
            AgentEvalCase,
            [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
          ],
        ]),
      )
      mockModelJudge.mockResolvedValueOnce({ ...judgeVerdict, feedback: 'judged' })
      const runtime = {
        run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
          ctx.onRunPersisted?.('run-1')
          return {}
        }),
      }
      const container = { resolve: (name: string) => (name === 'em' ? fake.em : runtime) } as unknown as AwilixContainer
      return { container, ...fake }
    }

    const failed = build({ passed: false, score: 0.3 })
    expect(await executeCaseRun(failed.container, 'cr-1', SCOPE, 'user-1')).toEqual({
      caseRunId: 'cr-1',
      status: 'failed',
      passed: false,
      score: 0.3,
    })

    const passed = build({ passed: true, score: 0.85 })
    expect(await executeCaseRun(passed.container, 'cr-1', SCOPE, 'user-1')).toEqual({
      caseRunId: 'cr-1',
      status: 'passed',
      passed: true,
      score: 0.85,
    })
  })

  it('keeps judgeMayGate: false behavior unchanged even when a gate judge assertion fails', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [deterministicAssertion('present', 'gate'), judgeAssertion('faithfulness', 'gate')]],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: false }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
        ],
      ]),
    )
    mockModelJudge.mockResolvedValue({ passed: false, score: 0, feedback: 'failed' })
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : runtime) } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome).toEqual({ caseRunId: 'cr-1', status: 'passed', passed: true, score: 1 })
    const judgeRow = storeFor(AgentEvalResult).find((row) => row.assertionKey === 'faithfulness')
    expect(judgeRow).toMatchObject({ severity: 'warn', passed: false, score: 0 })
  })

  it('never lets a passing gate judge overwrite a MOCK_REQUIRED_UNUSED failure', async () => {
    resetEvalSetManifestCache()
    const { manifest, version } = manifestFromFile(
      parseEvalSetFile({
        format: EVAL_SET_FORMAT,
        formatVersion: EVAL_SET_FORMAT_VERSION,
        agentId: 'agent-a',
        assertions: [
          {
            key: 'faithfulness',
            scorerKey: 'llm_judge',
            type: 'llm_judge',
            severity: 'gate',
            title: 'Faithfulness',
            config: { rubric: 'judge faithfulness' },
          },
        ],
        cases: [
          {
            key: 'mocked-case',
            name: 'Mocked case',
            input: { question: 'q' },
            mocks: {
              tools: [{ id: 'must-call', tool: 'catalog.lookup', match: 'any', output: { ok: true }, required: true }],
            },
          },
        ],
      }),
    )
    const caseId = manifest.cases[0].id
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [
          AgentEvalSetSnapshot,
          [
            {
              id: 'snap-1',
              ...SCOPE,
              agentDefinitionId: 'agent-a',
              version,
              label: null,
              source: 'file',
              caseCount: 1,
              assertionCount: 1,
              manifest,
            },
          ],
        ],
        [
          AgentEvalSuiteRun,
          [{ id: 'suite-1', ...SCOPE, agentDefinitionId: 'agent-a', judgeMayGate: true, evalSetSnapshotId: 'snap-1', manifestHash: version }],
        ],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: caseId, trialIndex: 0 }]],
      ]),
    )
    mockModelJudge.mockResolvedValue({ passed: true, score: 1, feedback: 'great' })
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : runtime) } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome.status).toBe('failed')
    expect(outcome.passed).toBe(false)
    expect(storeFor(AgentEvalCaseRun)[0]).toMatchObject({
      status: 'failed',
      passed: false,
      errorMessage: '[internal] mock_required_unused: must-call',
    })
  })

  it('flushes each judge verdict inside runtime audit write scope before invoking onVerdict so partial multi-judge failure stays clean', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness', 'gate'), judgeAssertion('tone', 'gate')]],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: true }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
        ],
      ]),
    )
    let flushCount = 0
    const origFlush = em.flush.bind(em)
    em.flush = jest.fn(async () => {
      flushCount += 1
      await origFlush()
    })
    let flushesAtOnVerdict = -1
    const judge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>()
      .mockResolvedValueOnce({ passed: false, score: 0.25, feedback: 'first failed' })
      .mockRejectedValueOnce(new Error('second judge boom'))

    await expect(
      runLlmJudgeForRun(em, SCOPE, 'run-1', judge, { judgeMayGate: true }, {
        evalCaseRunId: 'cr-1',
        onVerdict: () => {
          flushesAtOnVerdict = flushCount
        },
      }),
    ).rejects.toThrow('second judge boom')

    expect(flushesAtOnVerdict).toBe(1)
    expect(storeFor(AgentEvalResult)).toHaveLength(1)
    expect(storeFor(AgentEvalResult)[0]).toMatchObject({
      assertionKey: 'faithfulness',
      severity: 'gate',
      passed: false,
      score: 0.25,
    })
  })

  it('fails closed (status error) when judgeMayGate is true and the judge throws', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [AgentEvalAssertion, [judgeAssertion('faithfulness', 'gate')]],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: true }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
        ],
      ]),
    )
    const providerError = new Error('decrypted prompt secret must not leak')
    providerError.name = 'APICallError'
    mockModelJudge.mockRejectedValue(providerError)
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : runtime) } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome).toEqual({ caseRunId: 'cr-1', status: 'error', passed: false, score: null })
    expect(storeFor(AgentEvalCaseRun)[0]).toMatchObject({
      status: 'error',
      passed: false,
      score: null,
      errorMessage: '[internal] llm_judge_failed: APICallError',
    })
    expect(String(storeFor(AgentEvalCaseRun)[0].errorMessage)).not.toContain('decrypted prompt secret')
  })

  it('keeps best-effort warn behavior when judgeMayGate is false and the judge throws', async () => {
    const { em, storeFor } = createFakeEm(
      new Map<unknown, Row[]>([
        [AgentRun, [agentRun('run-1')]],
        [
          AgentEvalAssertion,
          [
            {
              id: 'det-1',
              ...SCOPE,
              key: 'non_empty',
              type: 'deterministic',
              scorerKey: 'output_present',
              severity: 'gate',
              appliesTo: 'agent-a',
              enabled: true,
              deletedAt: null,
              config: {},
            },
            judgeAssertion('faithfulness', 'gate'),
          ],
        ],
        [AgentEvalSuiteRun, [{ id: 'suite-1', ...SCOPE, judgeMayGate: false }]],
        [AgentEvalCaseRun, [{ ...caseRun('cr-1', 'suite-1', 'pending'), evalCaseId: 'case-1', trialIndex: 0 }]],
        [
          AgentEvalCase,
          [{ id: 'case-1', ...SCOPE, deletedAt: null, agentDefinitionId: 'agent-a', input: { question: 'q' }, expected: null, assertions: null }],
        ],
      ]),
    )
    mockModelJudge.mockRejectedValue(new Error('transient rate limit'))
    const runtime = {
      run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
        ctx.onRunPersisted?.('run-1')
        return {}
      }),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : runtime) } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome).toEqual({ caseRunId: 'cr-1', status: 'passed', passed: true, score: 1 })
    expect(storeFor(AgentEvalCaseRun)[0]).toMatchObject({ status: 'passed', passed: true })
  })
})
