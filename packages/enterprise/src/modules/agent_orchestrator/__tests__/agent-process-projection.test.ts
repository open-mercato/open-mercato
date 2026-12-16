import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ProcessInstance, AgentProposal, AgentRun } from '../data/entities'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))

import {
  deriveProcessStatus,
  readSubjectStatusFlag,
  recomputeProcessInstance,
  recomputeFromEvent,
  recordMilestoneReached,
} from '../lib/processes/processProjection'
import { emitAgentOrchestratorEvent } from '../events'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '99999999-9999-4999-8999-999999999999'
const PROCESS = '33333333-3333-4333-8333-333333333333'
const RUN_A = '44444444-4444-4444-8444-444444444444'
const RUN_B = '55555555-5555-4555-8555-555555555555'

const SCOPE = { tenantId: TENANT, organizationId: ORG }

function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => (row[key] ?? null) === value)
  }

  const findOneCalls: Array<{ entity: unknown; where: Record<string, unknown>; opts?: unknown }> = []
  const em = {
    fork() {
      return em
    },
    async transactional<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      return work(em)
    },
    create(entity: unknown, data: Record<string, unknown>) {
      const row: Record<string, unknown> = { ...data }
      ;(row as { __entity?: unknown }).__entity = entity
      return row
    },
    persist(row: Record<string, unknown>) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>, opts?: unknown) {
      findOneCalls.push({ entity, where, opts })
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Record<string, unknown>, _opts?: unknown) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    getConnection() {
      return {
        async execute(sql: string, params: unknown[] = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()
          if (normalized.startsWith('update process_instances')) {
            const [entryJson, nowAt, _updatedAt, tenantId, organizationId, workflowInstanceId, key] = params
            const row = storeFor(ProcessInstance).find(
              (candidate) =>
                candidate.tenantId === tenantId &&
                candidate.organizationId === organizationId &&
                candidate.workflowInstanceId === workflowInstanceId &&
                (candidate.deletedAt ?? null) === null,
            )
            if (!row) return []
            const current = Array.isArray(row.milestonesReached)
              ? (row.milestonesReached as Array<{ key: string }>)
              : []
            if (current.some((item) => item.key === key)) return []
            const appended = JSON.parse(String(entryJson)) as Array<{ key: string; at: string; data: unknown }>
            row.milestonesReached = [...current, ...appended]
            const prevTime = row.lastActivityAt instanceof Date ? row.lastActivityAt.getTime() : 0
            const nextTime = nowAt instanceof Date ? nowAt.getTime() : Date.now()
            row.lastActivityAt = new Date(Math.max(prevTime, nextTime))
            row.updatedAt = nowAt
            return [{ id: row.id, status: row.status }]
          }
          if (normalized.startsWith('select id, status from process_instances')) {
            const [tenantId, organizationId, workflowInstanceId] = params
            const row = storeFor(ProcessInstance).find(
              (candidate) =>
                candidate.tenantId === tenantId &&
                candidate.organizationId === organizationId &&
                candidate.workflowInstanceId === workflowInstanceId &&
                (candidate.deletedAt ?? null) === null,
            )
            return row ? [{ id: row.id, status: row.status }] : []
          }
          throw new Error(`Unexpected SQL in test fake: ${sql}`)
        },
      }
    },
  }
  return { em: em as unknown as EntityManager, storeFor, findOneCalls }
}

function seedRun(
  storeFor: ReturnType<typeof createFakeEm>['storeFor'],
  overrides: Record<string, unknown> = {},
) {
  storeFor(AgentRun).push({
    id: RUN_A,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'claims.intake',
    workflowInstanceId: PROCESS,
    stepId: 'intake',
    costMinor: 40,
    currency: 'PLN',
    createdAt: new Date('2026-07-10T09:00:00Z'),
    updatedAt: new Date('2026-07-10T09:00:05Z'),
    ...overrides,
  })
}

function seedProposal(
  storeFor: ReturnType<typeof createFakeEm>['storeFor'],
  overrides: Record<string, unknown> = {},
) {
  storeFor(AgentProposal).push({
    id: `prop-${Math.random().toString(36).slice(2, 8)}`,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'claims.intake',
    runId: RUN_A,
    workflowInstanceId: PROCESS,
    stepId: 'intake',
    disposition: 'pending',
    createdAt: new Date('2026-07-10T09:00:10Z'),
    updatedAt: new Date('2026-07-10T09:00:10Z'),
    ...overrides,
  })
}

describe('deriveProcessStatus — precedence table (first match wins)', () => {
  const base = {
    terminal: null,
    subjectFraud: null,
    docsRequested: false,
    questionOpen: false,
    pendingProposalCount: 0,
    dispositions: [] as string[],
    latestDisposition: null as string | null,
  }

  it('terminal failed / cancelled win over everything', () => {
    expect(deriveProcessStatus({ ...base, terminal: 'failed', pendingProposalCount: 2 })).toBe('failed')
    expect(deriveProcessStatus({ ...base, terminal: 'cancelled', subjectFraud: true })).toBe('cancelled')
  })

  it('fraud facet + pending → fraud_hold (over waiting_on_you)', () => {
    expect(
      deriveProcessStatus({ ...base, subjectFraud: true, pendingProposalCount: 1 }),
    ).toBe('fraud_hold')
  })

  it('column-driven docs_requested / question_open when pending', () => {
    expect(deriveProcessStatus({ ...base, pendingProposalCount: 1, docsRequested: true })).toBe('docs_requested')
    expect(deriveProcessStatus({ ...base, pendingProposalCount: 1, questionOpen: true })).toBe('question_open')
    expect(deriveProcessStatus({ ...base, pendingProposalCount: 0, docsRequested: true })).toBe('running')
  })

  it('reads a subject status flag from its typed field, then facets, else leaves the column alone', () => {
    expect(readSubjectStatusFlag({ docsRequested: true }, 'docsRequested')).toBe(true)
    expect(readSubjectStatusFlag({ docsRequested: false, facets: { docsRequested: true } }, 'docsRequested')).toBe(false)
    expect(readSubjectStatusFlag({ facets: { questionOpen: true } }, 'questionOpen')).toBe(true)
    expect(readSubjectStatusFlag({ facets: { ownerLabel: 'x' } }, 'questionOpen')).toBe(false)
    expect(readSubjectStatusFlag({ subjectType: 'Motor' }, 'questionOpen')).toBeNull()
    expect(readSubjectStatusFlag(null, 'docsRequested')).toBeNull()
  })

  it('pending proposal → waiting_on_you', () => {
    expect(deriveProcessStatus({ ...base, pendingProposalCount: 1 })).toBe('waiting_on_you')
  })

  it('terminal completed: all auto → auto_completed; ≥1 human verdict → completed', () => {
    expect(
      deriveProcessStatus({
        ...base,
        terminal: 'completed',
        dispositions: ['auto_approved', 'auto_approved'],
      }),
    ).toBe('auto_completed')
    expect(
      deriveProcessStatus({
        ...base,
        terminal: 'completed',
        dispositions: ['auto_approved', 'approved'],
      }),
    ).toBe('completed')
  })

  it('latest auto_approved while instance advances → auto_completing, else running', () => {
    expect(
      deriveProcessStatus({
        ...base,
        dispositions: ['auto_approved'],
        latestDisposition: 'auto_approved',
      }),
    ).toBe('auto_completing')
    expect(deriveProcessStatus(base)).toBe('running')
  })
})

describe('recomputeProcessInstance — idempotent upsert', () => {
  beforeEach(() => jest.clearAllMocks())

  it('creates exactly one row with subject, agents, cost, openedAt; recompute updates it', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    seedProposal(storeFor)

    const first = await recomputeProcessInstance(em, SCOPE, PROCESS, {
      subject: {
        subjectType: 'Motor',
        subjectLabel: 'CASE-2026-04417',
        subjectTitle: 'High-value case — settlement adjudication',
        valueMinor: 1840000,
        currency: 'EUR',
        fraud: false,
      },
    })
    expect(first).not.toBeNull()
    const rows = storeFor(ProcessInstance)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      workflowInstanceId: PROCESS,
      tenantId: TENANT,
      organizationId: ORG,
      subjectType: 'Motor',
      subjectLabel: 'CASE-2026-04417',
      subjectValueMinor: 1840000,
      subjectCurrency: 'EUR',
      status: 'waiting_on_you',
      runCount: 1,
      pendingProposalCount: 1,
      costMinor: 40,
      currency: 'PLN',
      agentIds: ['claims.intake'],
    })
    expect((rows[0].openedAt as Date).toISOString()).toBe('2026-07-10T09:00:00.000Z')
    expect(emitAgentOrchestratorEvent).toHaveBeenCalledWith(
      'agent_orchestrator.process.updated',
      expect.objectContaining({ workflowInstanceId: PROCESS, tenantId: TENANT, organizationId: ORG }),
    )

    // A second run + replayed recompute updates the SAME row (no duplicate) and
    // a subject-less event never nulls the stamped subject.
    seedRun(storeFor, {
      id: RUN_B,
      agentId: 'claims.coverage',
      costMinor: 25,
      stepId: 'coverage',
      createdAt: new Date('2026-07-10T09:05:00Z'),
      updatedAt: new Date('2026-07-10T09:05:05Z'),
    })
    const second = await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(second?.executionId).toBe(first?.executionId)
    expect(storeFor(ProcessInstance)).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runCount: 2,
      costMinor: 65,
      currency: 'PLN',
      subjectCurrency: 'EUR',
      subjectLabel: 'CASE-2026-04417',
      agentIds: ['claims.coverage', 'claims.intake'],
      currentStage: 'coverage',
    })
  })

  it('keeps subjectCurrency (EUR) and currency (USD) strictly separate without clobbering', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor, { costMinor: 120, currency: 'USD' })
    seedProposal(storeFor)

    await recomputeProcessInstance(em, SCOPE, PROCESS, {
      subject: {
        subjectType: 'Claim',
        subjectLabel: 'CLM-100',
        valueMinor: 500000,
        currency: 'EUR',
      },
    })

    const [row] = storeFor(ProcessInstance)
    expect(row.subjectValueMinor).toBe(500000)
    expect(row.subjectCurrency).toBe('EUR')
    expect(row.costMinor).toBe(120)
    expect(row.currency).toBe('USD')
  })

  it('stamps docs_requested / question_open on typed columns and keeps them out of subject_facets', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    seedProposal(storeFor)

    await recomputeProcessInstance(em, SCOPE, PROCESS, {
      subject: { subjectType: 'Motor', facets: { docsRequested: true, ownerLabel: 'Adjudication Agent' } },
    })
    const [row] = storeFor(ProcessInstance)
    expect(row).toMatchObject({
      docsRequested: true,
      questionOpen: false,
      status: 'docs_requested',
      subjectFacets: { ownerLabel: 'Adjudication Agent' },
    })

    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(row).toMatchObject({ docsRequested: true, status: 'docs_requested' })

    await recomputeProcessInstance(em, SCOPE, PROCESS, {
      subject: { subjectType: 'Motor', docsRequested: false, questionOpen: true },
    })
    expect(row).toMatchObject({ docsRequested: false, questionOpen: true, status: 'question_open' })
  })

  it('replaying the same event is a no-op on row count and aggregates', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    seedProposal(storeFor)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    const rows = storeFor(ProcessInstance)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ runCount: 1, pendingProposalCount: 1 })
  })

  it('normalizes whitespace-only subjectLabel to null while preserving other subject fields', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)

    await recomputeProcessInstance(em, SCOPE, PROCESS, {
      subject: {
        subjectType: 'Motor',
        subjectId: 'claim-42',
        subjectLabel: '   ',
        subjectTitle: 'Windshield crack',
      },
    })
    const rows = storeFor(ProcessInstance)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      subjectType: 'Motor',
      subjectId: 'claim-42',
      subjectLabel: null,
      subjectTitle: 'Windshield crack',
    })
  })

  it('terminal latch: a late agent recompute never downgrades a terminal status', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    seedProposal(storeFor, { disposition: 'auto_approved' })
    await recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed' })
    expect(storeFor(ProcessInstance)[0].status).toBe('auto_completed')

    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(storeFor(ProcessInstance)[0].status).toBe('auto_completed')
  })

  it('terminal latch via completedAt: pending proposal at workflow completion resolves to completed on human verdict without re-stamping', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    const proposal = {
      id: 'prop-pending-human',
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'claims.intake',
      runId: RUN_A,
      workflowInstanceId: PROCESS,
      stepId: 'intake',
      disposition: 'pending',
      createdAt: new Date('2026-07-10T10:00:00Z'),
      updatedAt: new Date('2026-07-10T10:00:00Z'),
    }
    storeFor(AgentProposal).push(proposal)

    const getWorkflowInstance = jest.fn(async () => ({
      tenantId: TENANT,
      organizationId: ORG,
      context: { outcome: { type: 'claims:settlement', id: 'set-1', label: 'Settlement #1' } },
    }))
    const resolver = { resolve: () => ({ getWorkflowInstance }) }

    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(storeFor(ProcessInstance)[0].status).toBe('waiting_on_you')
    expect(storeFor(ProcessInstance)[0].completedAt).toBeUndefined()

    // Workflow completes while the proposal is still pending: status stays
    // waiting_on_you, while completedAt and outcome are stamped once.
    await recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed', resolver })
    const [row] = storeFor(ProcessInstance)
    expect(row.status).toBe('waiting_on_you')
    expect(row.completedAt).toBeInstanceOf(Date)
    const stampedCompletedAt = row.completedAt as Date
    expect(row.outcomeType).toBe('claims:settlement')
    expect(row.outcomeId).toBe('set-1')
    expect(row.outcomeLabel).toBe('Settlement #1')
    expect(getWorkflowInstance).toHaveBeenCalledTimes(1)

    // A duplicate terminal event while still pending does not re-stamp completedAt or outcome.
    getWorkflowInstance.mockResolvedValueOnce({
      tenantId: TENANT,
      organizationId: ORG,
      context: { outcome: { type: 'claims:settlement', id: 'set-2', label: 'Settlement #2' } },
    })
    await recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed', resolver })
    expect(row.status).toBe('waiting_on_you')
    expect(row.completedAt).toBe(stampedCompletedAt)
    expect(row.outcomeId).toBe('set-1')
    expect(getWorkflowInstance).toHaveBeenCalledTimes(1)

    // Proposal is disposed with a human verdict; recompute has no terminal signal
    // but latches completion from completedAt -> completed (never running).
    proposal.disposition = 'approved'
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(row.status).toBe('completed')
    expect(row.completedAt).toBe(stampedCompletedAt)
    expect(row.outcomeId).toBe('set-1')

    // A later recompute (e.g. rebuild-processes) keeps completed and never re-stamps.
    await recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed', resolver })
    expect(row.status).toBe('completed')
    expect(row.completedAt).toBe(stampedCompletedAt)
    expect(row.outcomeId).toBe('set-1')
    expect(getWorkflowInstance).toHaveBeenCalledTimes(1)
  })

  it('terminal latch via completedAt: pending proposal at workflow completion resolves to auto_completed on auto_approved disposition', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    const proposal = {
      id: 'prop-pending-auto',
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'claims.intake',
      runId: RUN_A,
      workflowInstanceId: PROCESS,
      stepId: 'intake',
      disposition: 'pending',
      createdAt: new Date('2026-07-10T10:00:00Z'),
      updatedAt: new Date('2026-07-10T10:00:00Z'),
    }
    storeFor(AgentProposal).push(proposal)

    await recomputeProcessInstance(em, SCOPE, PROCESS)
    await recomputeProcessInstance(em, SCOPE, PROCESS, { terminal: 'completed' })
    const [row] = storeFor(ProcessInstance)
    expect(row.status).toBe('waiting_on_you')
    expect(row.completedAt).toBeInstanceOf(Date)
    const stampedCompletedAt = row.completedAt as Date

    proposal.disposition = 'auto_approved'
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(row.status).toBe('auto_completed')
    expect(row.completedAt).toBe(stampedCompletedAt)
  })

  it('createIfMissing:false never creates rows (non-agent workflows stay invisible)', async () => {
    const { em, storeFor } = createFakeEm()
    const result = await recomputeProcessInstance(em, SCOPE, PROCESS, {
      createIfMissing: false,
      terminal: 'completed',
    })
    expect(result).toBeNull()
    expect(storeFor(ProcessInstance)).toHaveLength(0)
  })

  it('waitingSince tracks the oldest pending proposal and clears when disposed', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    const proposal = {
      id: 'prop-1',
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'claims.intake',
      runId: RUN_A,
      workflowInstanceId: PROCESS,
      stepId: 'intake',
      disposition: 'pending',
      createdAt: new Date('2026-07-10T10:00:00Z'),
      updatedAt: new Date('2026-07-10T10:00:00Z'),
    }
    storeFor(AgentProposal).push(proposal)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect((storeFor(ProcessInstance)[0].waitingSince as Date).toISOString()).toBe(
      '2026-07-10T10:00:00.000Z',
    )

    proposal.disposition = 'approved'
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    expect(storeFor(ProcessInstance)[0].waitingSince).toBeNull()
  })
})

describe('recomputeFromEvent — payload plumbing', () => {
  beforeEach(() => jest.clearAllMocks())

  it('skips payloads without scope or workflowInstanceId', async () => {
    const { em, storeFor } = createFakeEm()
    expect(await recomputeFromEvent(em, { workflowInstanceId: PROCESS })).toBeNull()
    expect(await recomputeFromEvent(em, { tenantId: TENANT, organizationId: ORG })).toBeNull()
    expect(storeFor(ProcessInstance)).toHaveLength(0)
  })

  it('resolves workflowInstanceId from the run row for run-keyed events (org-scoped)', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    seedProposal(storeFor)
    const result = await recomputeFromEvent(
      em,
      { id: RUN_A, tenantId: TENANT, organizationId: ORG },
      { resolveInstanceIdFromRunId: RUN_A },
    )
    expect(result).not.toBeNull()
    expect(storeFor(ProcessInstance)[0]).toMatchObject({ workflowInstanceId: PROCESS })

    // Cross-org run id resolves nothing — no projection write.
    const crossOrg = await recomputeFromEvent(
      em,
      { id: RUN_A, tenantId: TENANT, organizationId: OTHER_ORG },
      { resolveInstanceIdFromRunId: RUN_A },
    )
    expect(crossOrg).toBeNull()
    expect(storeFor(ProcessInstance)).toHaveLength(1)
  })
})

describe('recordMilestoneReached — atomic JSONB append & recompute isolation', () => {
  beforeEach(() => jest.clearAllMocks())

  it('preserves both milestones under concurrent parallel branch emissions and stays idempotent per key', async () => {
    const { em, storeFor } = createFakeEm()
    seedRun(storeFor)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    ;(emitAgentOrchestratorEvent as jest.Mock).mockClear()

    const [a, b, dup] = await Promise.all([
      recordMilestoneReached(em, SCOPE, PROCESS, { key: 'branch_a', at: '2026-07-10T10:00:00.000Z' }),
      recordMilestoneReached(em, SCOPE, PROCESS, { key: 'branch_b', at: '2026-07-10T10:00:01.000Z' }),
      recordMilestoneReached(em, SCOPE, PROCESS, { key: 'branch_a', at: '2026-07-10T10:00:02.000Z' }),
    ])

    expect(a?.executionId).toBeTruthy()
    expect(b?.executionId).toBe(a?.executionId)
    expect(dup?.executionId).toBe(a?.executionId)

    const [row] = storeFor(ProcessInstance)
    const keys = (row.milestonesReached as Array<{ key: string }>).map((entry) => entry.key)
    expect(keys).toEqual(['branch_a', 'branch_b'])
    // Only the two unique insertions emit process.updated; the duplicate is a silent no-op.
    expect(emitAgentOrchestratorEvent).toHaveBeenCalledTimes(2)
  })

  it('returns null when no live ProcessInstance exists for the scope', async () => {
    const { em } = createFakeEm()
    expect(await recordMilestoneReached(em, SCOPE, PROCESS, { key: 'intake' })).toBeNull()
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
  })

  it('excludes milestonesReached in recomputeProcessInstance so concurrent recomputes never clobber milestones', async () => {
    const { em, storeFor, findOneCalls } = createFakeEm()
    seedRun(storeFor)
    await recomputeProcessInstance(em, SCOPE, PROCESS)
    await recordMilestoneReached(em, SCOPE, PROCESS, { key: 'assessed', at: '2026-07-10T10:05:00.000Z' })

    // Recompute runs after the milestone was appended.
    seedProposal(storeFor)
    await recomputeProcessInstance(em, SCOPE, PROCESS)

    const processInstanceLookups = findOneCalls.filter((call) => call.entity === ProcessInstance)
    expect(processInstanceLookups.length).toBeGreaterThan(0)
    for (const lookup of processInstanceLookups) {
      expect(lookup.opts).toEqual({ exclude: ['milestonesReached'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    }
    const [row] = storeFor(ProcessInstance)
    expect((row.milestonesReached as Array<{ key: string }>).map((m) => m.key)).toEqual(['assessed'])
  })
})
