import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createModelFactory } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { withCaseModelFixtures } from '../lib/eval/modelFixtures'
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
import type { JudgeFn } from '../lib/eval/llmJudge'
import {
  aggregateSuiteRun,
  executeCaseRun,
  replaySuiteRun,
  resetEvalSetManifestCache,
} from '../lib/eval/evalReplayService'
import * as manifestModule from '../lib/eval/manifest'
import { freezeManifest, type EvalSetManifest } from '../lib/eval/manifest'

const mockModelJudge = jest.fn<ReturnType<JudgeFn>, Parameters<JudgeFn>>()

jest.mock('../lib/eval/llmJudge', () => {
  const actual = jest.requireActual('../lib/eval/llmJudge')
  return { ...actual, createModelJudge: () => mockModelJudge }
})

jest.mock('../events', () => ({ emitAgentOrchestratorEvent: jest.fn(async () => undefined) }))

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const AGENT = 'content_review.validator'
const CASE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REGEX_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const JUDGE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CARRIER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const FOLLOWER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const SNAPSHOT_ID = '99999999-9999-4999-8999-999999999999'

type Row = Record<string, unknown>

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

function createFakeEm(seed: Map<unknown, Row[]>) {
  const stores = new Map<unknown, Row[]>(seed)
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

function liveSeed(): Map<unknown, Row[]> {
  return new Map<unknown, Row[]>([
    [
      AgentEvalCase,
      [
        {
          id: CASE_ID,
          ...SCOPE,
          agentDefinitionId: AGENT,
          name: 'pinned case',
          input: { question: 'frozen question' },
          expected: { answer: 'frozen expected' },
          assertions: null,
          status: 'approved',
          deletedAt: null,
        },
      ],
    ],
    [
      AgentEvalAssertion,
      [
        {
          id: REGEX_ID,
          ...SCOPE,
          key: 'mentions_golden',
          scorerKey: 'regex',
          title: 'Mentions golden',
          description: null,
          appliesTo: AGENT,
          type: 'deterministic',
          severity: 'gate',
          config: { pattern: 'golden' },
          enabled: true,
          deletedAt: null,
        },
        {
          id: JUDGE_ID,
          ...SCOPE,
          key: 'tone',
          scorerKey: 'llm_judge',
          title: 'Tone',
          description: null,
          appliesTo: '*',
          type: 'llm_judge',
          severity: 'warn',
          config: { rubric: 'frozen rubric' },
          enabled: true,
          deletedAt: null,
        },
      ],
    ],
    [AgentRun, [{ id: 'run-1', ...SCOPE, agentId: AGENT, status: 'completed', output: { answer: 'a golden answer' } }]],
  ])
}

function editLiveRows(storeFor: (entity: unknown) => Row[]): void {
  const liveCase = storeFor(AgentEvalCase)[0]
  liveCase.input = { question: 'edited question' }
  liveCase.expected = { answer: 'edited expected' }
  const regex = storeFor(AgentEvalAssertion).find((row) => row.id === REGEX_ID) as Row
  regex.config = { pattern: 'never-present' }
  const judge = storeFor(AgentEvalAssertion).find((row) => row.id === JUDGE_ID) as Row
  judge.config = { rubric: 'edited rubric' }
}

function suiteRun(id: string, evalSetSnapshotId: string | null, status = 'running'): Row {
  return {
    id,
    ...SCOPE,
    agentDefinitionId: AGENT,
    status,
    judgeMayGate: false,
    evalSetSnapshotId,
    summary: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
  }
}

function snapshotRow(manifest: EvalSetManifest, version: string): Row {
  return {
    id: SNAPSHOT_ID,
    ...SCOPE,
    agentDefinitionId: AGENT,
    version,
    label: null,
    source: 'db',
    caseCount: manifest.cases.length,
    assertionCount: manifest.assertions.length,
    manifest,
  }
}

function pendingCaseRun(id: string, suiteRunId: string): Row {
  return { id, suiteRunId, ...SCOPE, evalCaseId: CASE_ID, status: 'pending', trialIndex: 0 }
}

function harness(em: EntityManager) {
  const runtime = {
    run: jest.fn(async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (runId: string) => void }) => {
      ctx.onRunPersisted?.('run-1')
      return {}
    }),
  }
  const container = {
    resolve: (name: string) => (name === 'em' ? em : runtime),
  } as unknown as AwilixContainer
  return { runtime, container }
}

describe('replay from the frozen eval-set manifest', () => {
  beforeEach(() => {
    resetEvalSetManifestCache()
    mockModelJudge.mockReset()
    mockModelJudge.mockImplementation(async () => ({ passed: true, score: 1, feedback: '' }))
  })

  it('replays the frozen input, expected value and assertion configs after the live rows were edited', async () => {
    const seed = liveSeed()
    const { em, storeFor } = createFakeEm(seed)
    const { manifest, version } = await freezeManifest(em, SCOPE, { agentId: AGENT })
    storeFor(AgentEvalSetSnapshot).push(snapshotRow(manifest, version))
    storeFor(AgentEvalSuiteRun).push(suiteRun(CARRIER_ID, SNAPSHOT_ID))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', CARRIER_ID))
    editLiveRows(storeFor)
    const { runtime, container } = harness(em)

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(runtime.run).toHaveBeenCalledWith(AGENT, { question: 'frozen question' }, expect.anything())
    expect(outcome.status).toBe('passed')
    expect(mockModelJudge).toHaveBeenCalledTimes(1)
    const [judgeArgs] = mockModelJudge.mock.calls[0]
    expect(judgeArgs.rubric.promptTemplate).toBe('frozen rubric')
    expect(judgeArgs.expected).toEqual({ answer: 'frozen expected' })

    const results = storeFor(AgentEvalResult)
    expect(results.map((row) => row.assertionKey).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([
      'mentions_golden',
      'tone',
    ])
    expect(results.find((row) => row.assertionKey === 'mentions_golden')?.passed).toBe(true)

    storeFor(AgentEvalAssertion).splice(0)
    const aggregate = await aggregateSuiteRun(em, CARRIER_ID, SCOPE)
    expect(aggregate.summary.tone).toEqual(expect.objectContaining({ judge: true, passed: 1 }))
    expect(aggregate.summary.mentions_golden).toEqual(expect.objectContaining({ judge: false, passed: 1 }))
  })

  it.each(['missing', 'mismatch'])('A-3 errors the case when a judge %s fixture is swallowed by best-effort scoring', async (kind) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-eval-judge-'))
    const { em, storeFor } = createFakeEm(liveSeed())
    storeFor(AgentEvalSuiteRun).push(suiteRun(CARRIER_ID, null))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-judge', CARRIER_ID))
    const { container } = harness(em)
    try {
      await withCaseModelFixtures({ mode: 'record', directory }, { agentId: AGENT, caseKey: CASE_ID, fixturePath: null, trialIndex: 0 }, async () => undefined)
      if (kind === 'mismatch') {
        const file = path.join(directory, AGENT, `${CASE_ID}.0.model.json`)
        const contents = JSON.parse(fs.readFileSync(file, 'utf8'))
        contents.recordings = [{ inputKey: '0'.repeat(64), providerId: 'synthetic', modelId: 'synthetic', sdkProvider: 'synthetic', source: 'provider_default', downloads: [], calls: [] }]
        fs.writeFileSync(file, JSON.stringify(contents))
      }
      mockModelJudge.mockImplementation(async () => {
        createModelFactory(container).resolveModel({ moduleId: 'agent_orchestrator' })
        return { passed: true, score: 1, feedback: '' }
      })
      const outcome = await executeCaseRun(container, 'cr-judge', SCOPE, 'user-1', undefined, {
        modelFixtures: { mode: 'replay', directory },
        toolFixtures: { mode: 'replay', onMiss: 'error', store: { load: async () => ({ ok: true, fixtures: [], fidelity: 'full' }), save: async () => undefined } },
      })
      expect(mockModelJudge).toHaveBeenCalled()
      expect(outcome.status).toBe('error')
      expect(storeFor(AgentEvalCaseRun).find((row) => row.id === 'cr-judge')?.errorMessage).toContain(kind === 'missing' ? 'model_fixture_missing' : 'model_fixture_input_mismatch')
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  it('uses the live rows for a suite run without a frozen eval set', async () => {
    const { em, storeFor } = createFakeEm(liveSeed())
    storeFor(AgentEvalSuiteRun).push(suiteRun(CARRIER_ID, null))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', CARRIER_ID))
    editLiveRows(storeFor)
    const { runtime, container } = harness(em)

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(runtime.run).toHaveBeenCalledWith(AGENT, { question: 'edited question' }, expect.anything())
    expect(outcome.status).toBe('failed')
    const [judgeArgs] = mockModelJudge.mock.calls[0]
    expect(judgeArgs.rubric.promptTemplate).toBe('edited rubric')
    expect(judgeArgs.expected).toEqual({ answer: 'edited expected' })
  })

  it.each([
    { manifestHash: `sha256:${'a'.repeat(64)}` },
    { summary: { __evalSet: { version: `sha256:${'b'.repeat(64)}` } } },
  ])('never substitutes live cases for a pre-migration frozen suite %j', async (legacy) => {
    const { em, storeFor } = createFakeEm(liveSeed())
    storeFor(AgentEvalSuiteRun).push({ ...suiteRun(CARRIER_ID, null), ...legacy })
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', CARRIER_ID))
    editLiveRows(storeFor)
    const { runtime, container } = harness(em)

    await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(runtime.run).not.toHaveBeenCalled()
    expect(storeFor(AgentEvalCaseRun)[0].errorMessage).toContain('eval_set_unresolved')
  })

  it('stops using a warm manifest after another worker erases the snapshot', async () => {
    const { em, storeFor } = createFakeEm(liveSeed())
    const { manifest, version } = await freezeManifest(em, SCOPE, { agentId: AGENT })
    storeFor(AgentEvalSetSnapshot).push(snapshotRow(manifest, version))
    storeFor(AgentEvalSuiteRun).push(suiteRun(CARRIER_ID, SNAPSHOT_ID), suiteRun(FOLLOWER_ID, SNAPSHOT_ID))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', CARRIER_ID), pendingCaseRun('cr-2', FOLLOWER_ID))
    const { runtime, container } = harness(em)

    await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')
    storeFor(AgentEvalSetSnapshot).splice(0)
    await executeCaseRun(container, 'cr-2', SCOPE, 'user-1')

    expect(runtime.run).toHaveBeenCalledTimes(1)
    expect(storeFor(AgentEvalCaseRun)[1].errorMessage).toContain('eval_set_unresolved')
  })

  it('errors the case with eval_set_unresolved when the snapshot cannot be loaded', async () => {
    const { em, storeFor } = createFakeEm(liveSeed())
    storeFor(AgentEvalSuiteRun).push(suiteRun(FOLLOWER_ID, SNAPSHOT_ID))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', FOLLOWER_ID))
    const { runtime, container } = harness(em)

    const outcome = await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')

    expect(outcome.status).toBe('error')
    expect(runtime.run).not.toHaveBeenCalled()
    expect(storeFor(AgentEvalCaseRun)[0].errorMessage).toContain('eval_set_unresolved')
    expect(storeFor(AgentEvalResult)).toHaveLength(0)
  })

  it('looks the snapshot up once per suite run when it cannot be loaded', async () => {
    const { em, storeFor } = createFakeEm(liveSeed())
    storeFor(AgentEvalSuiteRun).push(suiteRun(FOLLOWER_ID, SNAPSHOT_ID))
    storeFor(AgentEvalCaseRun).push(
      pendingCaseRun('cr-1', FOLLOWER_ID),
      pendingCaseRun('cr-2', FOLLOWER_ID),
      pendingCaseRun('cr-3', FOLLOWER_ID),
    )
    const { runtime, container } = harness(em)
    const resolveSpy = jest.spyOn(manifestModule, 'loadSnapshotManifest')

    try {
      await replaySuiteRun(container, FOLLOWER_ID, SCOPE, 'user-1')

      expect(resolveSpy).toHaveBeenCalledTimes(1)
      expect(runtime.run).not.toHaveBeenCalled()
      const caseRuns = storeFor(AgentEvalCaseRun)
      expect(caseRuns).toHaveLength(3)
      for (const caseRun of caseRuns) {
        expect(caseRun.status).toBe('error')
        expect(caseRun.errorMessage).toContain('eval_set_unresolved')
      }
    } finally {
      resolveSpy.mockRestore()
    }
  })

  it('shares one snapshot load across suite runs that reference the same snapshot', async () => {
    const { em, storeFor } = createFakeEm(liveSeed())
    const { manifest, version } = await freezeManifest(em, SCOPE, { agentId: AGENT })
    storeFor(AgentEvalSetSnapshot).push(snapshotRow(manifest, version))
    storeFor(AgentEvalSuiteRun).push(suiteRun(CARRIER_ID, SNAPSHOT_ID, 'failed'), suiteRun(FOLLOWER_ID, SNAPSHOT_ID))
    storeFor(AgentEvalCaseRun).push(pendingCaseRun('cr-1', CARRIER_ID), pendingCaseRun('cr-2', FOLLOWER_ID))
    editLiveRows(storeFor)
    const { runtime, container } = harness(em)
    const loadSpy = jest.spyOn(manifestModule, 'loadSnapshotManifest')

    try {
      await executeCaseRun(container, 'cr-1', SCOPE, 'user-1')
      const outcome = await executeCaseRun(container, 'cr-2', SCOPE, 'user-1')

      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(runtime.run).toHaveBeenLastCalledWith(AGENT, { question: 'frozen question' }, expect.anything())
      expect(outcome.status).toBe('passed')
    } finally {
      loadSpy.mockRestore()
    }
  })
})
