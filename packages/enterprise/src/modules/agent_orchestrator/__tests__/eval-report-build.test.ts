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
import type { RunContentViewer } from '../lib/access/runContentAccess'
import { buildEvalReport, EvalRunNotFinishedError, percentile } from '../lib/eval/report/buildEvalReport'
import { evalReportSchema } from '../lib/eval/report/reportSchema'
import { hashManifest, normalizeManifest, type EvalSetManifest } from '../lib/eval/manifest'

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const OTHER_SCOPE = { tenantId: 'tenant-2', organizationId: 'org-2' }
const FIXED_NOW = () => new Date('2026-10-22T12:00:00.000Z')

type Row = Record<string, unknown>

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
    if ('$in' in (expected as object)) return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
    if ('$ne' in (expected as object)) return actual !== (expected as { $ne: unknown }).$ne
    if ('$lt' in (expected as object)) {
      return actual instanceof Date && actual < ((expected as { $lt: Date }).$lt)
    }
  }
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

function createFakeEm(seed: Map<unknown, Row[]>) {
  const queried: Array<{ entity: unknown; where: Row }> = []
  const storeFor = (entity: unknown) => seed.get(entity) ?? []
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  const em = {
    async findOne(entity: unknown, where: Row) {
      queried.push({ entity, where })
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Row, options?: { limit?: number }) {
      queried.push({ entity, where })
      const rows = storeFor(entity).filter((row) => matches(row, where))
      return options?.limit ? rows.slice(0, options.limit) : rows
    },
    fork: () => em,
  }
  return { em: em as unknown as EntityManager, queried }
}

function suiteRun(id: string, overrides: Row = {}): Row {
  return {
    id,
    ...SCOPE,
    agentDefinitionId: 'agent-a',
    releaseId: null,
    trigger: 'ci',
    status: 'completed',
    outcome: 'passed',
    judgeMayGate: false,
    repeatCount: 1,
    caseCount: 2,
    errorCount: 0,
    evalSetVersion: 'release-1',
    passScore: 1,
    scoreVariance: null,
    baselineSuiteRunId: null,
    summary: null,
    startedAt: new Date('2026-10-22T10:00:00.000Z'),
    finishedAt: new Date('2026-10-22T10:05:00.000Z'),
    createdAt: new Date('2026-10-22T10:00:00.000Z'),
    ...overrides,
  }
}

function caseRun(id: string, suiteRunId: string, evalCaseId: string, overrides: Row = {}): Row {
  return {
    id,
    ...SCOPE,
    suiteRunId,
    evalCaseId,
    agentRunId: `run-${id}`,
    trialIndex: 0,
    status: 'passed',
    score: 1,
    passed: true,
    latencyMs: 100,
    costMinor: 10,
    errorMessage: null,
    createdAt: new Date('2026-10-22T10:01:00.000Z'),
    ...overrides,
  }
}

function result(caseRunId: string, assertionId: string, assertionKey: string, passed: boolean | null, overrides: Row = {}): Row {
  return {
    id: `res-${caseRunId}-${assertionKey}`,
    ...SCOPE,
    agentRunId: `run-${caseRunId}`,
    evalCaseRunId: caseRunId,
    assertionId,
    assertionKey,
    passed,
    score: passed === null ? null : passed ? 1 : 0,
    severity: 'gate',
    evidence: passed === null ? { reason: 'not_applicable' } : { matched: passed },
    ...overrides,
  }
}

function agentRun(id: string, overrides: Row = {}): Row {
  return {
    id,
    ...SCOPE,
    agentId: 'agent-a',
    model: 'model-x',
    currency: 'USD',
    inputTokens: 100,
    outputTokens: 20,
    output: { answer: `secret output of ${id}` },
    ...overrides,
  }
}

const ASSERTIONS: Row[] = [
  { id: 'a-exact', ...SCOPE, key: 'exact', scorerKey: 'exact_match', type: 'deterministic', severity: 'gate' },
  { id: 'a-judge', ...SCOPE, key: 'faithfulness', scorerKey: 'llm_judge', type: 'llm_judge', severity: 'warn' },
]

const CASES: Row[] = [
  { id: 'case-1', ...SCOPE, name: 'First case', input: { prompt: 'secret input 1' }, expected: { answer: 'one' } },
  { id: 'case-2', ...SCOPE, name: null, input: { prompt: 'secret input 2' }, expected: null },
]

function baseSeed(): Map<unknown, Row[]> {
  return new Map<unknown, Row[]>([
    [AgentEvalSuiteRun, [suiteRun('suite-1')]],
    [
      AgentEvalCaseRun,
      [
        caseRun('cr-1', 'suite-1', 'case-1', { latencyMs: 100, costMinor: 10 }),
        caseRun('cr-2', 'suite-1', 'case-2', { status: 'failed', passed: false, score: 0, latencyMs: 300, costMinor: 30 }),
        caseRun('cr-x', 'suite-1', 'case-foreign', { ...OTHER_SCOPE }),
      ],
    ],
    [
      AgentEvalResult,
      [
        result('cr-1', 'a-exact', 'exact', true),
        result('cr-1', 'a-judge', 'faithfulness', true, { severity: 'warn', evidence: { feedback: 'well grounded' } }),
        result('cr-2', 'a-exact', 'exact', false),
        result('cr-2', 'a-judge', 'faithfulness', null, { severity: 'warn', evidence: { reason: 'invalid_config' } }),
        result('cr-x', 'a-exact', 'exact', false, { ...OTHER_SCOPE }),
      ],
    ],
    [AgentEvalAssertion, ASSERTIONS],
    [AgentEvalCase, [...CASES, { id: 'case-foreign', ...OTHER_SCOPE, name: 'foreign', input: {} }]],
    [AgentRun, [agentRun('run-cr-1'), agentRun('run-cr-2', { model: 'model-y' }), agentRun('run-cr-x', { ...OTHER_SCOPE })]],
  ])
}

describe('buildEvalReport', () => {
  it('reports the stored tool mode of a record/replay suite run', async () => {
    const seed = baseSeed()
    seed.set(AgentEvalSuiteRun, [
      suiteRun('suite-1', {
        toolSummary: {
          mode: 'mixed',
          requested: 'replay',
          onMiss: 'live',
          cases: { live: 0, replay: 1, record: 0, mixed: 1, unsupported_runtime: 0 },
          misses: 1,
          summaryFidelityCases: 0,
        },
      }),
    ])
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', now: FIXED_NOW, env: {} })
    expect(report?.environment.toolMode).toBe('mixed')
    expect(() => evalReportSchema.parse(report)).not.toThrow()
  })

  it('A-4 reports per-trial mock usage and the mock totals from the suite summary', async () => {
    const usage = {
      used: [{ id: 'search', tool: 'customers.search_companies', match: 'strict', calls: 1 }],
      unused: [{ id: 'stock', tool: 'catalog.get_stock', required: true }],
      unmatched: [],
      unmatchedTruncated: false,
    }
    const seed = baseSeed()
    seed.set(AgentEvalSuiteRun, [
      suiteRun('suite-1', {
        mockSummary: { byCaseRun: { 'cr-2': usage }, totals: { cases: 1, used: 1, unused: 1, requiredUnused: 1, unmatched: 0 } },
      }),
    ])
    const report = await buildEvalReport(createFakeEm(seed).em, SCOPE, 'suite-1', { viewer: 'operator', now: FIXED_NOW, env: {} })
    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.environment.mocks).toEqual({ cases: 1, requiredUnused: 1 })
    expect(report?.environment.warnings).toBeUndefined()
    const trials = report?.cases.flatMap((entry) => entry.trials) ?? []
    expect(trials.find((entry) => entry.caseRunId === 'cr-2')?.mocks).toEqual(usage)
    expect(trials.find((entry) => entry.caseRunId === 'cr-1')).not.toHaveProperty('mocks')
  })

  it('A-4 warns when the mock usage was truncated', async () => {
    const seed = baseSeed()
    seed.set(AgentEvalSuiteRun, [
      suiteRun('suite-1', {
        mockSummary: { totals: { cases: 3, used: 0, unused: 0, requiredUnused: 0, unmatched: 0 }, truncated: true },
      }),
    ])
    const report = await buildEvalReport(createFakeEm(seed).em, SCOPE, 'suite-1', { viewer: 'operator', now: FIXED_NOW, env: {} })
    expect(report?.environment.warnings).toEqual(['mock_usage_truncated'])
    expect(report?.cases.flatMap((entry) => entry.trials).some((entry) => 'mocks' in entry)).toBe(false)
  })

  it('produces a report that validates against the versioned schema', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', now: FIXED_NOW, env: {} })

    expect(report).not.toBeNull()
    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.schema).toBe('open-mercato.agent-eval-report')
    expect(report?.schemaVersion).toBe(1)
    expect(report?.generatedAt).toBe('2026-10-22T12:00:00.000Z')
    expect(report?.status).toBe('completed')
    expect(report?.suiteRun).toMatchObject({ id: 'suite-1', agentId: 'agent-a', trigger: 'ci', outcome: 'passed' })
    expect(report?.evalSet).toEqual({
      version: 'release-1',
      pinKind: 'label',
      manifestHash: null,
      label: 'release-1',
      source: 'db',
      caseCount: 2,
      assertionCount: 2,
    })
    expect(report?.environment).toEqual({
      models: ['model-x', 'model-y'],
      modelSettings: {},
      toolMode: 'live',
      modelMode: 'live',
      gitSha: null,
      cliVersion: null,
    })
    expect(report?.totals).toEqual({
      cases: 2,
      trials: 2,
      passed: 1,
      failed: 1,
      errored: 0,
      skipped: 0,
      flakyCases: 0,
      costMinor: 40,
      currency: 'USD',
      latencyMs: { p50: 100, p95: 300, max: 300 },
      tokens: { input: 200, output: 40 },
    })
  })

  it('reports per-trial assertion results with judge feedback and skip reasons', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })
    const first = report?.cases.find((entry) => entry.id === 'case-1')
    const second = report?.cases.find((entry) => entry.id === 'case-2')

    expect(first?.name).toBe('First case')
    expect(first?.trials[0]).toMatchObject({ caseRunId: 'cr-1', agentRunId: 'run-cr-1', tracePath: '/backend/traces/run-cr-1' })
    expect(first?.trials[0].results.find((entry) => entry.assertionKey === 'faithfulness')).toMatchObject({
      scorerKey: 'llm_judge',
      type: 'llm_judge',
      judgeFeedback: 'well grounded',
      skipReason: null,
    })
    expect(second?.trials[0].results.find((entry) => entry.assertionKey === 'faithfulness')).toMatchObject({
      passed: null,
      skipReason: 'invalid_config',
    })
  })

  it('stays inside the caller tenant and organization', async () => {
    const { em, queried } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.cases.map((entry) => entry.id)).toEqual(['case-1', 'case-2'])
    expect(report?.totals.trials).toBe(2)
    expect(JSON.stringify(report)).not.toContain('cr-x')
    for (const query of queried) {
      expect(query.where).toMatchObject(SCOPE)
    }
    expect(await buildEvalReport(em, OTHER_SCOPE, 'suite-1', { viewer: 'operator', env: {} })).toBeNull()
  })

  it('excludes case inputs and agent outputs by default', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })
    const serialized = JSON.stringify(report)

    expect(serialized).not.toContain('secret input')
    expect(serialized).not.toContain('secret output')
    for (const reportCase of report?.cases ?? []) {
      expect('input' in reportCase).toBe(false)
      expect('expected' in reportCase).toBe(false)
      for (const trial of reportCase.trials) expect('output' in trial).toBe(false)
    }
  })

  it('includes payloads only on explicit opt-in', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', includePayloads: true, env: {} })
    const first = report?.cases.find((entry) => entry.id === 'case-1')

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(first?.input).toEqual({ prompt: 'secret input 1' })
    expect(first?.expected).toEqual({ answer: 'one' })
    expect(first?.trials[0].output).toEqual({ answer: 'secret output of run-cr-1' })
  })

  it('hides the payloads and the evidence from a viewer who may not read the content of the runs', async () => {
    const reader: RunContentViewer = {
      tenantId: SCOPE.tenantId,
      userId: null,
      subject: 'viewer-1',
      holdsContentFeature: async () => false,
      mayReviewProposals: async () => false,
      isStarterOf: () => false,
    }
    const report = await buildEvalReport(createFakeEm(baseSeed()).em, SCOPE, 'suite-1', {
      viewer: reader,
      includePayloads: true,
      env: {},
    })

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.cases.map((entry) => entry.trials.map((trial) => trial.contentRedacted))).toEqual([[true], [true]])
    expect(JSON.stringify(report)).not.toMatch(/secret output|well grounded/)
  })

  it('truncates evidence to the configured excerpt length', async () => {
    const seed = baseSeed()
    const results = seed.get(AgentEvalResult) as Row[]
    results[0] = { ...results[0], evidence: { detail: 'x'.repeat(500) } }
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', evidenceMaxChars: 120, env: {} })
    const evidence = report?.cases[0].trials[0].results.find((entry) => entry.assertionKey === 'exact')?.evidence

    expect(evidence).toMatchObject({ truncated: true })
    expect(JSON.stringify(evidence).length).toBeLessThan(200)
  })

  it('compares against the stored baseline including judge deltas', async () => {
    const seed = baseSeed()
    ;(seed.get(AgentEvalSuiteRun) as Row[]).push(
      suiteRun('suite-0', { createdAt: new Date('2026-10-21T10:00:00.000Z') }),
    )
    ;(seed.get(AgentEvalSuiteRun) as Row[])[0].baselineSuiteRunId = 'suite-0'
    ;(seed.get(AgentEvalCaseRun) as Row[]).push(
      caseRun('cb-1', 'suite-0', 'case-1'),
      caseRun('cb-2', 'suite-0', 'case-2'),
    )
    ;(seed.get(AgentEvalResult) as Row[]).push(
      result('cb-1', 'a-exact', 'exact', true),
      result('cb-2', 'a-exact', 'exact', true),
      result('cb-1', 'a-judge', 'faithfulness', false, { severity: 'warn' }),
      result('cb-2', 'a-judge', 'faithfulness', false, { severity: 'warn' }),
    )
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.baseline).toEqual({ suiteRunId: 'suite-0', manifestHash: null, sameDataset: null, warnings: [] })
    expect(report?.regressions).toEqual(['exact'])
    expect(report?.assertions.find((entry) => entry.key === 'exact')).toMatchObject({
      passRate: 0.5,
      baselinePassRate: 1,
      delta: -0.5,
      regressed: true,
    })
    expect(report?.assertions.find((entry) => entry.key === 'faithfulness')).toMatchObject({
      type: 'llm_judge',
      passRate: 1,
      baselinePassRate: 0,
      delta: 1,
      regressed: false,
    })
    expect(report?.cases.map((entry) => entry.baselineStatus)).toEqual(['passed', 'passed'])
  })

  it('flags a regressed gate judge assertion in report.regressions when suiteRun.judgeMayGate is true', async () => {
    const seed = baseSeed()
    const runs = seed.get(AgentEvalSuiteRun) as Row[]
    runs[0].judgeMayGate = true
    runs[0].baselineSuiteRunId = 'suite-0'
    runs.push(suiteRun('suite-0', { judgeMayGate: true, createdAt: new Date('2026-10-21T10:00:00.000Z') }))
    ;(seed.get(AgentEvalCaseRun) as Row[]).push(caseRun('cb-1', 'suite-0', 'case-1'))
    const results = seed.get(AgentEvalResult) as Row[]
    results[1] = result('cr-1', 'a-judge', 'faithfulness', false, { severity: 'gate', evidence: { feedback: 'dropped' } })
    results.push(
      result('cb-1', 'a-exact', 'exact', true),
      result('cb-1', 'a-judge', 'faithfulness', true, { severity: 'gate', evidence: { feedback: 'good' } }),
    )
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.regressions).toContain('faithfulness')
    expect(report?.assertions.find((entry) => entry.key === 'faithfulness')).toMatchObject({
      type: 'llm_judge',
      severity: 'gate',
      regressed: true,
    })
  })

  it('marks every case absent and leaves deltas null without a baseline', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.baseline.suiteRunId).toBeNull()
    expect(report?.regressions).toEqual([])
    expect(report?.cases.every((entry) => entry.baselineStatus === 'absent')).toBe(true)
    expect(report?.assertions.every((entry) => entry.delta === null && entry.baselinePassRate === null)).toBe(true)
  })

  it('refuses an unfinished run unless a partial report is requested', async () => {
    const seed = baseSeed()
    const suite = (seed.get(AgentEvalSuiteRun) as Row[])[0]
    suite.status = 'running'
    suite.outcome = null
    suite.finishedAt = null
    ;(seed.get(AgentEvalCaseRun) as Row[])[1].status = 'pending'
    const { em } = createFakeEm(seed)

    await expect(buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })).rejects.toBeInstanceOf(EvalRunNotFinishedError)

    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', partial: true, env: {} })
    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.status).toBe('running')
    expect(report?.suiteRun.finishedAt).toBeNull()
    expect(report?.totals).toMatchObject({ trials: 2, passed: 1, failed: 0 })
  })

  it('derives the pin kind from the stored eval set version', async () => {
    const hashVersion = `sha256:${'a'.repeat(64)}`
    for (const [version, pinKind, label] of [
      [hashVersion, 'hash', null],
      [null, 'none', null],
    ] as const) {
      const seed = baseSeed()
      ;(seed.get(AgentEvalSuiteRun) as Row[])[0].evalSetVersion = version
      const { em } = createFakeEm(seed)
      const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })
      expect(report?.evalSet).toMatchObject({ version, pinKind, label, manifestHash: null })
    }
  })

  it('fills the eval set from the snapshot metadata without the body', async () => {
    const seed = baseSeed()
    const suite = (seed.get(AgentEvalSuiteRun) as Row[])[0]
    suite.evalSetVersion = 'sha256:frozen-one'
    suite.evalSetSnapshotId = 'snap-1'
    suite.manifestHash = 'sha256:frozen-one'
    seed.set(AgentEvalSetSnapshot, [
      {
        id: 'snap-1',
        ...SCOPE,
        agentDefinitionId: 'agent-a',
        version: 'sha256:frozen-one',
        label: null,
        source: 'file',
        caseCount: 7,
        assertionCount: 3,
        manifest: { cases: ['secret manifest body'] },
      },
    ])
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.evalSet).toEqual({
      version: 'sha256:frozen-one',
      pinKind: 'hash',
      manifestHash: 'sha256:frozen-one',
      label: null,
      source: 'file',
      caseCount: 7,
      assertionCount: 3,
    })
    expect(JSON.stringify(report)).not.toContain('secret manifest body')
  })

  it('reports a label pin hash from the manifest_hash column and keeps the label', async () => {
    const seed = baseSeed()
    const suite = (seed.get(AgentEvalSuiteRun) as Row[])[0]
    suite.evalSetSnapshotId = 'snap-missing'
    suite.manifestHash = 'sha256:label-run'
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.evalSet).toMatchObject({ pinKind: 'label', label: 'release-1', manifestHash: 'sha256:label-run' })
    expect(report?.baseline).toEqual({ suiteRunId: null, manifestHash: null, sameDataset: null, warnings: [expect.stringContaining('eval_set_unresolved')] })
  })

  function seedWithBaseline(currentHash: string | null, baselineHash: string | null, evalSetVersion: string | null) {
    const seed = baseSeed()
    const runs = seed.get(AgentEvalSuiteRun) as Row[]
    runs[0].evalSetVersion = evalSetVersion
    runs[0].baselineSuiteRunId = 'suite-0'
    runs[0].manifestHash = currentHash
    runs.push(suiteRun('suite-0', { evalSetVersion, manifestHash: baselineHash }))
    return seed
  }

  it('marks the same dataset when the baseline froze the identical manifest', async () => {
    const { em } = createFakeEm(seedWithBaseline('sha256:same', 'sha256:same', 'release-1'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.baseline).toEqual({
      suiteRunId: 'suite-0',
      manifestHash: 'sha256:same',
      sameDataset: true,
      warnings: [expect.stringContaining('eval_set_unresolved')],
    })
  })

  it('warns about dataset drift when a label pin froze different manifests', async () => {
    const { em } = createFakeEm(seedWithBaseline('sha256:current', 'sha256:previous', 'release-1'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.baseline.sameDataset).toBe(false)
    expect(report?.baseline.manifestHash).toBe('sha256:previous')
    expect(report?.baseline.warnings).toHaveLength(2)
    expect(report?.baseline.warnings[0]).toContain('dataset_drift')
    expect(report?.baseline.warnings[0]).toContain('release-1')
    expect(report?.baseline.warnings[0]).toContain('sha256:previous')
    expect(report?.baseline.warnings[0]).toContain('sha256:current')
  })

  it('does not warn about drift when the pin is not a label', async () => {
    const { em } = createFakeEm(seedWithBaseline('sha256:current', 'sha256:previous', null))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.baseline.sameDataset).toBe(false)
    expect(report?.baseline.warnings).toEqual([expect.stringContaining('eval_set_unresolved')])
  })

  it('leaves sameDataset null when the legacy baseline has no manifest hash', async () => {
    const { em } = createFakeEm(seedWithBaseline('sha256:current', null, 'release-1'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.evalSet.manifestHash).toBe('sha256:current')
    expect(report?.baseline).toEqual({ suiteRunId: 'suite-0', manifestHash: null, sameDataset: null, warnings: [expect.stringContaining('eval_set_unresolved')] })
  })

  const FROZEN_CASE_ID = '6f1c2a3e-1111-4b5a-8611-000000000001'
  const FROZEN_MANIFEST: EvalSetManifest = normalizeManifest({
    format: 'open-mercato.agent-eval-set',
    formatVersion: 1,
    agentId: 'agent-a',
    label: null,
    source: 'db',
    assertions: [],
    cases: [
      {
        id: FROZEN_CASE_ID,
        key: FROZEN_CASE_ID,
        name: 'Original name',
        input: { prompt: 'original input' },
        expected: { answer: 'original answer' },
        assertions: null,
      },
    ],
  })

  type FrozenState = 'stored' | 'missing' | 'legacy'

  function seedWithFrozenCase(state: FrozenState): Map<unknown, Row[]> {
    const version = hashManifest(FROZEN_MANIFEST)
    const pinned = state === 'legacy' ? {} : { evalSetSnapshotId: 'snap-frozen', manifestHash: version }
    const snapshots: Row[] = state === 'stored'
      ? [{
          id: 'snap-frozen',
          ...SCOPE,
          agentDefinitionId: 'agent-a',
          version,
          label: null,
          source: 'db',
          caseCount: 1,
          assertionCount: 0,
          manifest: FROZEN_MANIFEST,
        }]
      : []
    return new Map<unknown, Row[]>([
      [AgentEvalSuiteRun, [suiteRun('suite-1', { evalSetVersion: version, ...pinned })]],
      [AgentEvalSetSnapshot, snapshots],
      [AgentEvalCaseRun, [caseRun('cr-1', 'suite-1', FROZEN_CASE_ID)]],
      [AgentEvalResult, [result('cr-1', 'a-exact', 'exact', true)]],
      [AgentEvalAssertion, ASSERTIONS],
      [
        AgentEvalCase,
        [{ id: FROZEN_CASE_ID, ...SCOPE, name: 'Edited name', input: { prompt: 'edited input' }, expected: { answer: 'edited answer' } }],
      ],
      [AgentRun, [agentRun('run-cr-1')]],
    ])
  }

  it('shows the frozen case content of a pinned run even after the live case was edited', async () => {
    const { em } = createFakeEm(seedWithFrozenCase('stored'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {}, includePayloads: true })

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.cases[0]).toMatchObject({
      id: FROZEN_CASE_ID,
      name: 'Original name',
      input: { prompt: 'original input' },
      expected: { answer: 'original answer' },
    })
    expect(report?.baseline.warnings).toEqual([])
  })

  it('keeps frozen payloads opt-in for a pinned run', async () => {
    const { em } = createFakeEm(seedWithFrozenCase('stored'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.cases[0].name).toBe('Original name')
    expect(report?.cases[0]).not.toHaveProperty('input')
    expect(JSON.stringify(report)).not.toContain('original input')
  })

  it('falls back to live case content with a warning when the frozen eval set cannot be resolved', async () => {
    const { em } = createFakeEm(seedWithFrozenCase('missing'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {}, includePayloads: true })

    expect(() => evalReportSchema.parse(report)).not.toThrow()
    expect(report?.cases[0]).toMatchObject({
      name: 'Edited name',
      input: { prompt: 'edited input' },
      expected: { answer: 'edited answer' },
    })
    expect(report?.baseline.warnings).toEqual([expect.stringContaining('eval_set_unresolved')])
  })

  it('shows live case content for a legacy run without a frozen eval set', async () => {
    const { em } = createFakeEm(seedWithFrozenCase('legacy'))
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {}, includePayloads: true })

    expect(report?.cases[0]).toMatchObject({
      name: 'Edited name',
      input: { prompt: 'edited input' },
      expected: { answer: 'edited answer' },
    })
    expect(report?.baseline.warnings).toEqual([])
  })

  it('flags flaky cases and assertions across repeated trials', async () => {
    const seed = baseSeed()
    ;(seed.get(AgentEvalSuiteRun) as Row[])[0].repeatCount = 2
    ;(seed.get(AgentEvalCaseRun) as Row[]).push(caseRun('cr-1b', 'suite-1', 'case-1', { trialIndex: 1, status: 'failed' }))
    ;(seed.get(AgentEvalResult) as Row[]).push(result('cr-1b', 'a-exact', 'exact', false))
    ;(seed.get(AgentRun) as Row[]).push(agentRun('run-cr-1b'))
    const { em } = createFakeEm(seed)
    const report = await buildEvalReport(em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })

    expect(report?.totals.flakyCases).toBe(1)
    expect(report?.cases.find((entry) => entry.id === 'case-1')?.flaky).toBe(true)
    expect(report?.cases.find((entry) => entry.id === 'case-1')?.trials.map((entry) => entry.trialIndex)).toEqual([0, 1])
    expect(report?.assertions.find((entry) => entry.key === 'exact')?.flaky).toBe(true)
    expect(report?.assertions.find((entry) => entry.key === 'faithfulness')?.flaky).toBe(false)
  })

  it('stamps the environment from CI variables and the caller', async () => {
    const { em } = createFakeEm(baseSeed())
    const report = await buildEvalReport(em, SCOPE, 'suite-1', {
      viewer: 'operator',
      cliVersion: '1.2.3',
      env: { OM_EVAL_GIT_SHA: 'abc123', OM_AI_PROVIDER: 'scripted' },
    })
    expect(report?.environment).toMatchObject({ gitSha: 'abc123', cliVersion: '1.2.3', modelMode: 'live' })
    const seed = baseSeed()
    ;(seed.get(AgentEvalSuiteRun) as Row[])[0].modelMode = 'scripted'
    const offline = await buildEvalReport(createFakeEm(seed).em, SCOPE, 'suite-1', { viewer: 'operator', env: {} })
    expect(offline?.environment.modelMode).toBe('scripted')
  })

  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(20)
    expect(percentile([10, 20, 30, 40], 0.95)).toBe(40)
  })
})
