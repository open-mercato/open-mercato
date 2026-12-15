import {
  REVIEW_REQUESTED_RUN_ID_LIMIT,
  findNotApplicableRunIds,
  findReviewRequestedRunIds,
} from '../lib/guardrails/integrity/reviewRequestedRuns'

type CheckRow = {
  agent_run_id: string
  tenant_id: string
  organization_id: string
  kind: string
  result: string
  evidence?: Record<string, unknown> | null
}

type ReviewRow = {
  id: string
  agent_run_id: string
  tenant_id: string
  organization_id: string
}

type RunRow = {
  id: string
  tenant_id: string
  organization_id: string
  agent_id: string
  source: string
  status: string
  result_kind: string | null
  agent_type: string | null
  flagged_at: Date | null
  created_at: Date
  deleted_at: Date | null
}

type JoinedRow = Record<string, unknown>
type Condition = { column: unknown; op: string; value: unknown }

function columnValue(row: JoinedRow, column: unknown): unknown {
  if (typeof column === 'string') return row[column]
  const evidence = row['agent_guardrail_checks.evidence'] as Record<string, unknown> | null | undefined
  return evidence?.outcome ?? null
}

function matches(row: JoinedRow, condition: Condition): boolean {
  const actual = columnValue(row, condition.column)
  const toComparable = (value: unknown) => (value instanceof Date ? value.getTime() : value)
  switch (condition.op) {
    case '=':
      return actual === condition.value
    case 'in':
      return (condition.value as unknown[]).includes(actual)
    case 'is':
      return actual === condition.value
    case 'is not':
      return actual !== condition.value
    case '>=':
      return (toComparable(actual) as number) >= (toComparable(condition.value) as number)
    case '<=':
      return (toComparable(actual) as number) <= (toComparable(condition.value) as number)
    case '<':
      return (toComparable(actual) as number) < (toComparable(condition.value) as number)
    default:
      throw new Error(`[internal] unsupported op ${condition.op}`)
  }
}

function createFakeEm(checks: CheckRow[], runs: RunRow[], reviews: ReviewRow[] = []) {
  const conditions: Condition[] = []
  let limitValue = Number.POSITIVE_INFINITY
  let orderColumn: string | null = null
  let orderDesc = false
  let joinedReviews = false
  const joined: JoinedRow[] = []
  for (const check of checks) {
    const run = runs.find((candidate) => candidate.id === check.agent_run_id)
    if (!run) continue
    const review = reviews.find(
      (candidate) =>
        candidate.agent_run_id === run.id &&
        candidate.tenant_id === run.tenant_id &&
        candidate.organization_id === run.organization_id,
    )
    const row: JoinedRow = {}
    for (const [key, value] of Object.entries(check)) row[`agent_guardrail_checks.${key}`] = value
    for (const [key, value] of Object.entries(run)) row[`agent_runs.${key}`] = value
    row['agent_run_reviews.id'] = review?.id ?? null
    joined.push(row)
  }
  const builder = {
    selectFrom: jest.fn(() => builder),
    innerJoin: jest.fn(() => builder),
    leftJoin: jest.fn((table: string) => {
      if (table === 'agent_run_reviews') joinedReviews = true
      return builder
    }),
    select: jest.fn(() => builder),
    where: jest.fn((column: unknown, op: string, value: unknown) => {
      conditions.push({ column, op, value })
      return builder
    }),
    groupBy: jest.fn(() => builder),
    orderBy: jest.fn((column: string, direction: string) => {
      orderColumn = column
      orderDesc = direction === 'desc'
      return builder
    }),
    limit: jest.fn((value: number) => {
      limitValue = value
      return builder
    }),
    execute: jest.fn(async () => {
      const filtered = joined.filter((row) => conditions.every((condition) => matches(row, condition)))
      const seen = new Set<string>()
      const grouped: JoinedRow[] = []
      for (const row of filtered) {
        const id = row['agent_runs.id'] as string
        if (seen.has(id)) continue
        seen.add(id)
        grouped.push(row)
      }
      if (orderColumn) {
        const column = orderColumn
        grouped.sort((left, right) => {
          const delta = (left[column] as Date).getTime() - (right[column] as Date).getTime()
          return orderDesc ? -delta : delta
        })
      }
      return grouped.slice(0, limitValue).map((row) => ({ runId: row['agent_runs.id'] as string }))
    }),
  }
  const em = { getKysely: jest.fn(() => builder) }
  return { em: em as never, builder, conditions, hasReviewJoin: () => joinedReviews }
}

const TENANT = 'tenant-1'
const ORG = 'org-1'

function run(id: string, overrides: Partial<RunRow> = {}): RunRow {
  return {
    id,
    tenant_id: TENANT,
    organization_id: ORG,
    agent_id: 'agent.other',
    source: 'runtime',
    status: 'ok',
    result_kind: 'research',
    agent_type: null,
    flagged_at: null,
    created_at: new Date('2026-11-10T00:00:00Z'),
    deleted_at: null,
    ...overrides,
  }
}

function warnCheck(runId: string, overrides: Partial<CheckRow> = {}): CheckRow {
  return {
    agent_run_id: runId,
    tenant_id: TENANT,
    organization_id: ORG,
    kind: 'abstain_or_review',
    result: 'warn',
    ...overrides,
  }
}

describe('findReviewRequestedRunIds', () => {
  it('does not let more than the cap of other-agent checks crowd out the filtered agent run', async () => {
    const runs: RunRow[] = []
    const checks: CheckRow[] = []
    const targetRun = run('run-target', { agent_id: 'agent.x', created_at: new Date('2026-11-01T00:00:00Z') })
    runs.push(targetRun)
    checks.push(warnCheck(targetRun.id))
    for (let index = 0; index < REVIEW_REQUESTED_RUN_ID_LIMIT + 100; index += 1) {
      const other = run(`run-other-${index}`, { created_at: new Date(Date.UTC(2026, 10, 5, 0, 0, index)) })
      runs.push(other)
      checks.push(warnCheck(other.id))
    }
    const { em } = createFakeEm(checks, runs)

    const ids = await findReviewRequestedRunIds(em, {
      tenantId: TENANT,
      organizationIds: [ORG],
      agentId: 'agent.x',
      createdBefore: new Date('2026-11-02T00:00:00Z'),
    })

    expect(ids).toEqual(['run-target'])
  })

  it('applies run-side filters and returns each run once, newest first', async () => {
    const runs = [
      run('run-old', { agent_id: 'agent.x', created_at: new Date('2026-11-01T00:00:00Z') }),
      run('run-new', { agent_id: 'agent.x', created_at: new Date('2026-11-03T00:00:00Z') }),
      run('run-too-new', { agent_id: 'agent.x', created_at: new Date('2026-11-09T00:00:00Z') }),
      run('run-deleted', { agent_id: 'agent.x', deleted_at: new Date('2026-11-04T00:00:00Z') }),
      run('run-pass', { agent_id: 'agent.x' }),
    ]
    const checks = [
      warnCheck('run-old'),
      warnCheck('run-new'),
      warnCheck('run-new'),
      warnCheck('run-too-new'),
      warnCheck('run-deleted'),
      warnCheck('run-pass', { result: 'pass' }),
    ]
    const { em } = createFakeEm(checks, runs)

    const ids = await findReviewRequestedRunIds(em, {
      tenantId: TENANT,
      organizationIds: [ORG],
      agentId: 'agent.x',
      createdBefore: new Date('2026-11-05T00:00:00Z'),
    })

    expect(ids).toEqual(['run-new', 'run-old'])
  })

  it('scopes both tables to the caller tenant and organizations', async () => {
    const runs = [
      run('run-mine', { agent_id: 'agent.x' }),
      run('run-other-org', { agent_id: 'agent.x', organization_id: 'org-2' }),
      run('run-other-tenant', { agent_id: 'agent.x', tenant_id: 'tenant-2' }),
      run('run-mixed', { agent_id: 'agent.x', organization_id: 'org-2' }),
    ]
    const checks = [
      warnCheck('run-mine'),
      warnCheck('run-other-org', { organization_id: 'org-2' }),
      warnCheck('run-other-tenant', { tenant_id: 'tenant-2' }),
      warnCheck('run-mixed'),
    ]
    const { em, conditions } = createFakeEm(checks, runs)

    const ids = await findReviewRequestedRunIds(em, { tenantId: TENANT, organizationIds: [ORG], agentId: 'agent.x' })

    expect(ids).toEqual(['run-mine'])
    expect(conditions).toEqual(
      expect.arrayContaining([
        { column: 'agent_guardrail_checks.tenant_id', op: '=', value: TENANT },
        { column: 'agent_runs.tenant_id', op: '=', value: TENANT },
        { column: 'agent_guardrail_checks.organization_id', op: 'in', value: [ORG] },
        { column: 'agent_runs.organization_id', op: 'in', value: [ORG] },
      ]),
    )
  })

  it('stays tenant-scoped when the caller may see every organization', async () => {
    const { em, conditions, builder } = createFakeEm([], [])
    await findReviewRequestedRunIds(em, { tenantId: TENANT, organizationIds: null })
    const columns = conditions.map((condition) => condition.column)
    expect(columns).toContain('agent_guardrail_checks.tenant_id')
    expect(columns).toContain('agent_runs.tenant_id')
    expect(columns).not.toContain('agent_guardrail_checks.organization_id')
    expect(columns).not.toContain('agent_runs.organization_id')
    expect(builder.limit).toHaveBeenCalledWith(REVIEW_REQUESTED_RUN_ID_LIMIT)
  })

  it('returns nothing without a tenant or with an empty organization scope', async () => {
    const { em, builder } = createFakeEm([], [])
    expect(await findReviewRequestedRunIds(em, { tenantId: null, organizationIds: null })).toEqual([])
    expect(await findReviewRequestedRunIds(em, { tenantId: TENANT, organizationIds: [] })).toEqual([])
    expect(builder.execute).not.toHaveBeenCalled()
  })

  it('filters review-requested runs by source before applying the cap', async () => {
    const runs = [
      run('run-runtime', { source: 'runtime', created_at: new Date('2026-11-01T00:00:00Z') }),
      run('run-eval', { source: 'eval', created_at: new Date('2026-11-05T00:00:00Z') }),
    ]
    const checks = [warnCheck('run-runtime'), warnCheck('run-eval')]

    expect(
      await findReviewRequestedRunIds(createFakeEm(checks, runs).em, { tenantId: TENANT, organizationIds: [ORG], source: 'runtime' }, 1),
    ).toEqual(['run-runtime'])
    expect(
      await findReviewRequestedRunIds(createFakeEm(checks, runs).em, { tenantId: TENANT, organizationIds: [ORG], source: 'eval' }, 1),
    ).toEqual(['run-eval'])
  })

  it('keeps an older open run visible behind more than 500 reviewed runs', async () => {
    const reviews = Array.from({ length: REVIEW_REQUESTED_RUN_ID_LIMIT + 1 }, (_, index) => ({
      id: `review-${index}`,
      agent_run_id: `reviewed-${index}`,
      tenant_id: TENANT,
      organization_id: ORG,
    }))
    const runs = [...reviews.map((review) => run(review.agent_run_id)), run('open', { created_at: new Date(0) })]
    const { em } = createFakeEm(runs.map((row) => warnCheck(row.id)), runs, reviews)
    await expect(findReviewRequestedRunIds(em, { tenantId: TENANT, organizationIds: [ORG] })).resolves.toEqual(['open'])
  })

  it('excludes reviewed runs by default and includes them when includeReviewed is true', async () => {
    const runs = [run('run-open'), run('run-reviewed')]
    const checks = [warnCheck('run-open'), warnCheck('run-reviewed')]
    const reviews: ReviewRow[] = [
      { id: 'rev-1', agent_run_id: 'run-reviewed', tenant_id: TENANT, organization_id: ORG },
    ]

    const defaultFake = createFakeEm(checks, runs, reviews)
    expect(
      await findReviewRequestedRunIds(defaultFake.em, { tenantId: TENANT, organizationIds: [ORG] }),
    ).toEqual(['run-open'])
    expect(defaultFake.hasReviewJoin()).toBe(true)

    const includeFake = createFakeEm(checks, runs, reviews)
    expect(
      await findReviewRequestedRunIds(includeFake.em, {
        tenantId: TENANT,
        organizationIds: [ORG],
        includeReviewed: true,
      }),
    ).toEqual(['run-open', 'run-reviewed'])
    expect(includeFake.hasReviewJoin()).toBe(false)
  })
})

describe('runs route needs-review facet', () => {
  const findReviewRequestedRunIdsMock = jest.fn(async () => ['run-target'])
  const findNotApplicableRunIdsMock = jest.fn(async (): Promise<string[]> => ['run-na'])
  const loadRunReviewStatusMapMock = jest.fn(async () => new Map())
  let capturedJoins: unknown
  let capturedBuildFilters:
    | ((query: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>)
    | null = null

  beforeAll(async () => {
    jest.resetModules()
    jest.doMock('@open-mercato/shared/lib/crud/factory', () => ({
      makeCrudRoute: (config: { list: { joins: unknown; buildFilters: typeof capturedBuildFilters } }) => {
        capturedJoins = config.list.joins
        capturedBuildFilters = config.list.buildFilters
        return { GET: jest.fn() }
      },
    }))
    jest.doMock('../lib/guardrails/integrity/reviewRequestedRuns', () => ({
      findReviewRequestedRunIds: (...args: unknown[]) => findReviewRequestedRunIdsMock(...(args as [])),
      findNotApplicableRunIds: (...args: unknown[]) => findNotApplicableRunIdsMock(...(args as [])),
    }))
    jest.doMock('../lib/guardrails/integrity/reviewAcknowledgement', () => ({
      loadRunReviewStatusMap: (...args: unknown[]) => loadRunReviewStatusMapMock(...(args as [])),
    }))
    await import('../api/runs/route')
  })

  afterAll(() => {
    jest.dontMock('@open-mercato/shared/lib/crud/factory')
    jest.dontMock('../lib/guardrails/integrity/reviewRequestedRuns')
    jest.dontMock('../lib/guardrails/integrity/reviewAcknowledgement')
  })

  beforeEach(() => {
    findReviewRequestedRunIdsMock.mockClear()
    findNotApplicableRunIdsMock.mockClear()
  })

  it('passes the agent and created-before filters to the review-requested lookup', async () => {
    const fork = jest.fn(() => ({ forked: true }))
    const ctx = {
      container: { resolve: jest.fn(() => ({ fork })) },
      auth: { tenantId: TENANT },
      organizationIds: [ORG],
    }
    const createdBefore = '2026-11-02T00:00:00.000Z'

    const filters = await capturedBuildFilters!(
      { filter: 'needs-review', agentId: 'agent.x', createdBefore, status: 'ok' },
      ctx,
    )

    expect(findReviewRequestedRunIdsMock).toHaveBeenCalledWith(
      { forked: true },
      expect.objectContaining({
        tenantId: TENANT,
        organizationIds: [ORG],
        agentId: 'agent.x',
        status: 'ok',
        createdBefore: new Date(createdBefore),
      }),
    )
    expect(filters.agent_id).toEqual({ $eq: 'agent.x' })
    expect(filters.$or).toEqual(expect.arrayContaining([{ id: { $in: ['run-target'] } }]))
  })

  it('narrows the not-applicable facet to the matching run ids, keeping the caller scope', async () => {
    const fork = jest.fn(() => ({ forked: true }))
    const ctx = { container: { resolve: jest.fn(() => ({ fork })) }, auth: { tenantId: TENANT }, organizationIds: null }

    const filters = await capturedBuildFilters!({ filter: 'not-applicable', agentId: 'agent.x', idPrefix: 'abcdef12' }, ctx)

    expect(findNotApplicableRunIdsMock).toHaveBeenCalledWith(
      { forked: true },
      expect.objectContaining({ tenantId: TENANT, organizationIds: null, agentId: 'agent.x' }),
    )
    expect(filters.$and).toEqual([{ id: { $in: ['run-na'] } }])
    expect(filters.id).toBeDefined()
    expect(filters.$or).toBeUndefined()
  })

  it('matches no run when nothing was not applicable', async () => {
    findNotApplicableRunIdsMock.mockResolvedValueOnce([])
    const ctx = { container: { resolve: jest.fn(() => ({ fork: () => ({}) })) }, auth: { tenantId: TENANT }, organizationIds: [ORG] }

    const filters = await capturedBuildFilters!({ filter: 'not-applicable' }, ctx)

    expect(filters.$and).toEqual([{ id: { $eq: '00000000-0000-0000-0000-000000000000' } }])
  })

  it('applies source filter to the list query and forwards it to facet lookups', async () => {
    const fork = jest.fn(() => ({ forked: true }))
    const ctx = {
      container: { resolve: jest.fn(() => ({ fork })) },
      auth: { tenantId: TENANT },
      organizationIds: [ORG],
    }

    const noSourceFilters = await capturedBuildFilters!({}, ctx)
    expect(noSourceFilters.source).toBeUndefined()

    const reviewFilters = await capturedBuildFilters!({ filter: 'needs-review', source: 'eval' }, ctx)
    expect(reviewFilters.source).toEqual({ $eq: 'eval' })
    expect(findReviewRequestedRunIdsMock).toHaveBeenCalledWith(
      { forked: true },
      expect.objectContaining({ tenantId: TENANT, organizationIds: [ORG], source: 'eval' }),
    )

    const notApplicableFilters = await capturedBuildFilters!({ filter: 'not-applicable', source: 'runtime' }, ctx)
    expect(notApplicableFilters.source).toEqual({ $eq: 'runtime' })
    expect(findNotApplicableRunIdsMock).toHaveBeenCalledWith(
      { forked: true },
      expect.objectContaining({ tenantId: TENANT, organizationIds: [ORG], source: 'runtime', includeReviewed: false }),
    )
  })

  it('excludes reviewed run ids on needs-review by default and skips exclusion when includeReviewed is true', async () => {
    const fork = jest.fn(() => ({ forked: true }))
    const ctx = {
      container: { resolve: jest.fn(() => ({ fork })) },
      auth: { tenantId: TENANT },
      organizationIds: [ORG],
    }

    const defaultFilters = await capturedBuildFilters!({ filter: 'needs-review' }, ctx)
    expect(capturedJoins).toContainEqual({
      alias: 'run_reviews',
      table: 'agent_run_reviews',
      from: { field: 'id' },
      to: { field: 'agent_run_id' },
    })
    expect(defaultFilters['run_reviews.id']).toEqual({ $exists: false })
    expect(defaultFilters.$and).toBeUndefined()

    const includedFilters = await capturedBuildFilters!({ filter: 'needs-review', includeReviewed: true }, ctx)
    expect(includedFilters['run_reviews.id']).toBeUndefined()
    expect(findReviewRequestedRunIdsMock).toHaveBeenCalledWith(
      { forked: true },
      expect.objectContaining({ includeReviewed: true }),
    )
  })
})

describe('findNotApplicableRunIds', () => {
  it('lists runs whose abstain_or_review check recorded not_applicable, not warn or other outcomes', async () => {
    const runs = [
      run('na'),
      run('review'),
      run('none'),
      run('other-kind'),
      run('other-tenant', { tenant_id: 'tenant-2' }),
      run('blocked'),
      run('would-block'),
    ]
    const checks: CheckRow[] = [
      warnCheck('na', { result: 'pass', evidence: { outcome: 'not_applicable' } }),
      warnCheck('blocked', { result: 'block', evidence: { outcome: 'not_applicable' } }),
      warnCheck('would-block', { result: 'warn', evidence: { outcome: 'not_applicable', shadow: true, wouldBlock: true } }),
      warnCheck('review', { evidence: { outcome: 'needs_review' } }),
      warnCheck('none', { result: 'pass', evidence: { outcome: 'none' } }),
      warnCheck('other-kind', { kind: 'evidence_quote', result: 'pass', evidence: { outcome: 'not_applicable' } }),
      warnCheck('other-tenant', { tenant_id: 'tenant-2', result: 'pass', evidence: { outcome: 'not_applicable' } }),
    ]
    const { em, conditions } = createFakeEm(checks, runs)
    const ids = await findNotApplicableRunIds(em, { tenantId: TENANT, organizationIds: [ORG] })
    expect(ids).toEqual(['na'])
    expect(conditions.some((condition) => typeof condition.column !== 'string' && condition.value === 'not_applicable')).toBe(true)
    expect(conditions).toEqual(expect.arrayContaining([{ column: 'agent_guardrail_checks.result', op: '=', value: 'pass' }]))
  })

  it('yields nothing without a tenant or with an empty organization scope', async () => {
    const { em } = createFakeEm([warnCheck('na', { result: 'pass', evidence: { outcome: 'not_applicable' } })], [run('na')])
    expect(await findNotApplicableRunIds(em, { tenantId: null, organizationIds: null })).toEqual([])
    expect(await findNotApplicableRunIds(em, { tenantId: TENANT, organizationIds: [] })).toEqual([])
  })

  it('filters not-applicable runs by source', async () => {
    const runs = [
      run('na-runtime', { source: 'runtime' }),
      run('na-eval', { source: 'eval' }),
    ]
    const checks = [
      warnCheck('na-runtime', { result: 'pass', evidence: { outcome: 'not_applicable' } }),
      warnCheck('na-eval', { result: 'pass', evidence: { outcome: 'not_applicable' } }),
    ]
    expect(
      await findNotApplicableRunIds(createFakeEm(checks, runs).em, { tenantId: TENANT, organizationIds: [ORG], source: 'eval' }),
    ).toEqual(['na-eval'])
    expect(
      await findNotApplicableRunIds(createFakeEm(checks, runs).em, { tenantId: TENANT, organizationIds: [ORG], source: 'runtime' }),
    ).toEqual(['na-runtime'])
  })
})

it.each([
  { runId: 'target-1' },
  { runIdRange: { from: 'target-0', to: 'target-9' } },
])('applies the not-applicable ID constraint before the triage cap (%j)', async (idScope) => {
  const olderRun = run('target-1', { created_at: new Date('2026-11-01T00:00:00Z') })
  const newerRun = run('other-1')
  const checks = [olderRun, newerRun].map(({ id }) =>
    warnCheck(id, { result: 'pass', evidence: { outcome: 'not_applicable' } }),
  )
  const { em } = createFakeEm(checks, [olderRun, newerRun])

  await expect(findNotApplicableRunIds(em, { tenantId: TENANT, organizationIds: [ORG], ...idScope }, 1))
    .resolves.toEqual(['target-1'])
})
