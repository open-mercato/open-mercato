import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { AgentProposal, AgentRun } from '../data/entities'

// PR #9648 row 13: a verdict on a proposal and the correction it records are data
// changes, so each must leave an audit-log entry naming the actor and the
// proposal / run / agent behind it. The REAL command bus runs both commands, so
// the assertions read exactly what reaches `actionLogService.log`.
jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => {}),
}))
jest.mock('../lib/disposition/resume', () => ({
  resumeWorkflowForProposal: jest.fn(async () => {}),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => `t:${key}`,
  })),
}))
import '../commands/dispose'
import '../commands/corrections'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const WORKFLOW_INSTANCE_ID = '66666666-6666-4666-8666-666666666666'
const AGENT_ID = 'deals.health_check'

const OPTION_ID = 'primary'
const ORIGINAL_PAYLOAD = {
  options: [
    { id: OPTION_ID, label: 'Close won', confidence: 0.4, actions: [{ type: 'set_stage', payload: { stage: 'won' } }] },
  ],
}
const EDITED_PAYLOAD = {
  options: [
    { id: OPTION_ID, label: 'Close won', confidence: 0.4, actions: [{ type: 'set_stage', payload: { stage: 'lost' } }] },
  ],
}

type LoggedEntry = Record<string, unknown> & {
  commandId: string
  context?: Record<string, unknown> & { correlation?: Record<string, string> }
  snapshotBefore?: Record<string, unknown>
  snapshotAfter?: Record<string, unknown>
  changes?: Record<string, unknown>
}

function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => row[key] === value)
  }

  const em = {
    fork() {
      return em
    },
    async begin() {},
    async commit() {},
    async rollback() {},
    async nativeUpdate(entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) {
      const rows = storeFor(entity).filter((row) =>
        Object.entries(where).every(([key, value]) => (row[key] ?? null) === value),
      )
      for (const row of rows) Object.assign(row, data)
      return rows.length
    },
    async transactional<T>(work: (trx: unknown) => Promise<T>): Promise<T> {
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
        if (!row.id) row.id = `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) =>
      storeFor(entity).find((row) => matches(row, where)) ?? null,
    ),
    async find(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
  }
  return { em: em as unknown as EntityManager, storeFor, findOne: em.findOne }
}

function seed(
  storeFor: (entity: unknown) => Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  storeFor(AgentRun).push({
    __entity: AgentRun,
    id: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    input: { dealId: 'deal-1' },
  })
  storeFor(AgentProposal).push({
    __entity: AgentProposal,
    id: PROPOSAL_ID,
    tenantId: TENANT,
    organizationId: ORG,
    runId: RUN_ID,
    agentId: AGENT_ID,
    workflowInstanceId: null,
    stepId: null,
    source: 'runtime',
    disposition: 'pending',
    dispositionByUserId: null,
    dispositionRule: null,
    dispositionReason: null,
    selectedOptionId: null,
    confidence: 0.4,
    payload: ORIGINAL_PAYLOAD,
    updatedAt: new Date('2026-06-24T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  })
}

function setup(overrides: Record<string, unknown> = {}) {
  const { em, storeFor, findOne } = createFakeEm()
  seed(storeFor, overrides)
  const logged: LoggedEntry[] = []
  const actionLogService = {
    log: jest.fn(async (entry: LoggedEntry) => {
      logged.push(entry)
      return { id: `log-${logged.length}`, ...entry }
    }),
  }
  const commandBus = new CommandBus()
  const container = {
    hasRegistration(name: string) {
      return name === 'em' || name === 'commandBus' || name === 'actionLogService'
    },
    resolve(name: string) {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      if (name === 'actionLogService') return actionLogService
      if (name === 'tenantEncryptionService') return undefined
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }
  const ctxFor = (systemActor = false): CommandRuntimeContext => ({
    container: container as unknown as CommandRuntimeContext['container'],
    auth: systemActor ? null : ({ sub: USER, tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth']),
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    ...(systemActor ? { systemActor: true } : { request: new Request('http://test/dispose', { method: 'POST' }) }),
  })
  const dispose = (input: Record<string, unknown>, systemActor = false) =>
    commandBus.execute('agent_orchestrator.proposals.dispose', {
      input: { proposalId: PROPOSAL_ID, tenantId: TENANT, organizationId: ORG, ...input },
      ctx: ctxFor(systemActor),
    })
  const entriesFor = (commandId: string) => logged.filter((entry) => entry.commandId === commandId)
  return { dispose, logged, entriesFor, findOne }
}

const DISPOSE = 'agent_orchestrator.proposals.dispose'
const CORRECTION = 'agent_orchestrator.corrections.create'

describe('proposal disposition audit log (PR #9648 row 13)', () => {
  it('records a reject with the operator, the proposal/run/agent correlation and the verdict', async () => {
    const { dispose, entriesFor } = setup()

    await dispose({ userId: USER, disposition: 'rejected', reason: 'not actionable' })

    const [entry] = entriesFor(DISPOSE)
    expect(entriesFor(DISPOSE)).toHaveLength(1)
    expect(entry).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      actorUserId: USER,
      resourceKind: 'agent_orchestrator.proposal',
      resourceId: PROPOSAL_ID,
    })
    expect(entry.context).toMatchObject({ disposition: 'rejected', dispositionByUserId: USER, dispositionRule: null })
    expect(entry.context?.correlation).toEqual({
      proposalId: PROPOSAL_ID,
      agentRunId: RUN_ID,
      agentId: AGENT_ID,
    })
    expect(entry.snapshotBefore).toMatchObject({ disposition: 'pending', dispositionReason: null })
    expect(entry.snapshotAfter).toMatchObject({ disposition: 'rejected', dispositionReason: 'not actionable' })
    expect(entry.snapshotBefore).not.toHaveProperty('payload')
    expect(entry).not.toHaveProperty('commandPayload')
    expect(entry).not.toHaveProperty('undoToken')
  })

  it('records the correction a reject creates, attributed to the operator', async () => {
    const { dispose, entriesFor } = setup()

    await dispose({ userId: USER, disposition: 'rejected', reason: 'not actionable' })

    const corrections = entriesFor(CORRECTION)
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      actorUserId: USER,
      resourceKind: 'agent_orchestrator.correction',
      relatedResourceKind: 'agent_orchestrator.eval_case',
    })
    expect(typeof corrections[0].resourceId).toBe('string')
    expect(typeof corrections[0].relatedResourceId).toBe('string')
    expect(corrections[0].context).toMatchObject({
      action: 'reject',
      correlation: { proposalId: PROPOSAL_ID, agentRunId: RUN_ID, agentId: AGENT_ID },
    })
    expect(corrections[0]).not.toHaveProperty('commandPayload')
  })

  it('records the before/after payload of an edit so the change is visible', async () => {
    const { dispose, entriesFor } = setup()

    await dispose({
      userId: USER,
      disposition: 'edited',
      payload: EDITED_PAYLOAD,
      reason: 'wrong stage',
      selectedOptionId: OPTION_ID,
    })

    const [entry] = entriesFor(DISPOSE)
    expect(entry.snapshotBefore).toMatchObject({ disposition: 'pending', payload: ORIGINAL_PAYLOAD })
    expect(entry.snapshotAfter).toMatchObject({
      disposition: 'edited',
      payload: EDITED_PAYLOAD,
      dispositionReason: 'wrong stage',
      selectedOptionId: OPTION_ID,
    })
    expect(Object.keys(entry.changes ?? {}).some((key) => key.startsWith('payload'))).toBe(true)
    expect(entriesFor(CORRECTION)[0].context).toMatchObject({ action: 'edit' })
  })

  it('records an approve without a payload snapshot and without a correction', async () => {
    const { dispose, entriesFor } = setup()

    await dispose({ userId: USER, disposition: 'approved', selectedOptionId: OPTION_ID })

    const [entry] = entriesFor(DISPOSE)
    expect(entriesFor(DISPOSE)).toHaveLength(1)
    expect(entry.actorUserId).toBe(USER)
    expect(entry.context).toMatchObject({ disposition: 'approved' })
    expect(entry.snapshotAfter).not.toHaveProperty('payload')
    expect(entriesFor(CORRECTION)).toHaveLength(0)
  })

  it('records an auto-approve as a system write attributed to the rule', async () => {
    const { dispose, entriesFor } = setup()

    await dispose(
      {
        userId: null,
        disposition: 'auto_approved',
        dispositionRule: 'threshold',
        selectedOptionId: OPTION_ID,
        skipResume: true,
      },
      true,
    )

    const [entry] = entriesFor(DISPOSE)
    expect(entriesFor(DISPOSE)).toHaveLength(1)
    expect(entry.actorUserId).toBeUndefined()
    expect(entry.context).toMatchObject({
      systemActor: 'system:command',
      disposition: 'auto_approved',
      dispositionByUserId: null,
      dispositionRule: 'threshold',
      correlation: { proposalId: PROPOSAL_ID, agentRunId: RUN_ID, agentId: AGENT_ID },
    })
  })

  it('stores a human verdict on the user column and a rule verdict on the rule column', async () => {
    const human = setup()
    await human.dispose({ userId: USER, disposition: 'rejected', reason: 'not actionable' })
    expect(human.entriesFor(DISPOSE)[0].snapshotAfter).toMatchObject({ dispositionByUserId: USER, dispositionRule: null })

    const rule = setup()
    await rule.dispose(
      { userId: null, disposition: 'auto_approved', selectedOptionId: OPTION_ID, skipResume: true },
      true,
    )
    expect(rule.entriesFor(DISPOSE)[0].snapshotAfter).toMatchObject({ dispositionByUserId: null, dispositionRule: 'threshold' })
  })

  it('links a workflow-originated verdict to its workflow instance', async () => {
    const { dispose, entriesFor } = setup({ workflowInstanceId: WORKFLOW_INSTANCE_ID, stepId: 'review' })

    await dispose({ userId: USER, disposition: 'rejected', reason: 'not actionable' })

    expect(entriesFor(DISPOSE)[0].context?.correlation).toMatchObject({ workflowInstanceId: WORKFLOW_INSTANCE_ID })
    expect(entriesFor(CORRECTION)[0].context?.correlation).toMatchObject({ workflowInstanceId: WORKFLOW_INSTANCE_ID })
  })

  it.each([
    ['approved', { selectedOptionId: OPTION_ID }, 'agent_orchestrator.audit.proposals.approve'],
    ['rejected', { reason: 'not actionable' }, 'agent_orchestrator.audit.proposals.reject'],
    [
      'edited',
      { payload: EDITED_PAYLOAD, reason: 'wrong stage', selectedOptionId: OPTION_ID },
      'agent_orchestrator.audit.proposals.edit',
    ],
  ])('titles a %s verdict with a translated action label', async (disposition, extra, labelKey) => {
    const { dispose, entriesFor } = setup()

    await dispose({ userId: USER, disposition, ...extra })

    expect(entriesFor(DISPOSE)[0].actionLabel).toBe(`t:${labelKey}`)
  })

  it('titles an auto-approve and a correction with translated action labels', async () => {
    const autoApprove = setup()
    await autoApprove.dispose(
      { userId: null, disposition: 'auto_approved', dispositionRule: 'threshold', selectedOptionId: OPTION_ID, skipResume: true },
      true,
    )
    expect(autoApprove.entriesFor(DISPOSE)[0].actionLabel).toBe('t:agent_orchestrator.audit.proposals.autoApprove')

    const reject = setup()
    await reject.dispose({ userId: USER, disposition: 'rejected', reason: 'not actionable' })
    expect(reject.entriesFor(CORRECTION)[0].actionLabel).toBe('t:agent_orchestrator.audit.corrections.create')
  })

  it('ships every action label key in every locale', () => {
    const i18nDir = path.join(__dirname, '..', 'i18n')
    const keys = [
      'agent_orchestrator.audit.proposals.approve',
      'agent_orchestrator.audit.proposals.edit',
      'agent_orchestrator.audit.proposals.reject',
      'agent_orchestrator.audit.proposals.autoApprove',
      'agent_orchestrator.audit.corrections.create',
    ]
    for (const file of fs.readdirSync(i18nDir).filter((name) => /^[a-z]{2}\.json$/.test(name))) {
      const dictionary = JSON.parse(fs.readFileSync(path.join(i18nDir, file), 'utf8')) as Record<string, unknown>
      for (const key of keys) expect([file, typeof dictionary[key]]).toEqual([file, 'string'])
    }
  })

  it('writes no entry for an idempotent re-dispose of an already-disposed proposal', async () => {
    const { dispose, logged, findOne } = setup()

    await dispose({ userId: USER, disposition: 'approved', selectedOptionId: OPTION_ID })
    const afterFirst = logged.length
    await dispose({ userId: USER, disposition: 'approved', selectedOptionId: OPTION_ID })

    expect(logged).toHaveLength(afterFirst)
    expect(findOne.mock.calls.filter(([entity]) => entity === AgentProposal)).toHaveLength(2)
  })
})
