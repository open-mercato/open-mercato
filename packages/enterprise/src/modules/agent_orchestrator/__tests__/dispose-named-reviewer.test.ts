import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { UserTask } from '@open-mercato/core/modules/workflows/data/entities'
import { AgentProposal, AgentRun } from '../data/entities'

const emitAgentOrchestratorEvent = jest.fn(async () => {})
const resumeWorkflowForProposal = jest.fn(async () => {})
const closeAgentDispositionTask = jest.fn(async () => 'closed')

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => emitAgentOrchestratorEvent(...args),
}))
jest.mock('../lib/disposition/resume', () => ({
  resumeWorkflowForProposal: (...args: unknown[]) => resumeWorkflowForProposal(...args),
}))
jest.mock('@open-mercato/core/modules/workflows/lib/agent-disposition-task', () => ({
  closeAgentDispositionTask: (...args: unknown[]) => closeAgentDispositionTask(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => `t:${key}`,
  })),
}))

import { PROPOSAL_DISPOSE_OVERRIDE_FEATURE } from '../commands/dispose'
import '../commands/corrections'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222299'
const REVIEWER = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '44444444-4444-4444-8444-444444444444'
const OVERRIDE_USER = '55555555-5555-4555-8555-555555555555'
const PROPOSAL_ID = '66666666-6666-4666-8666-666666666666'
const RUN_ID = '77777777-7777-4777-8777-777777777777'
const TASK_ID = '88888888-8888-4888-8888-888888888888'
const WORKFLOW_INSTANCE_ID = '99999999-9999-4999-8999-999999999999'

const PAYLOAD = {
  options: [
    {
      id: 'opt1',
      label: 'Approve update',
      confidence: 0.65,
      actions: [{ type: 'set_stage', payload: { stage: 'won' } }],
    },
  ],
}

type LoggedEntry = Record<string, unknown> & {
  commandId: string
  actorUserId?: string | null
  context?: Record<string, unknown>
}

function createFakeEm(options: { throwOnUserTask?: Error } = {}) {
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

  const em = {
    fork() {
      return em
    },
    async begin() {},
    async commit() {},
    async rollback() {},
    async nativeUpdate(entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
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
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === UserTask && options.throwOnUserTask) {
        throw options.throwOnUserTask
      }
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    }),
    async find(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
  }
  return { em: em as unknown as EntityManager, storeFor, findOne: em.findOne }
}

function setupFixture(options: {
  proposal?: Record<string, unknown>
  task?: Record<string, unknown> | null
  overrideUsers?: readonly string[]
  overrideGrantsByOrg?: Readonly<Record<string, readonly string[]>>
  throwOnRbac?: Error
  throwOnUserTask?: Error
} = {}) {
  const { em, storeFor, findOne } = createFakeEm({ throwOnUserTask: options.throwOnUserTask })
  const overrideSet = new Set(options.overrideUsers ?? [])

  storeFor(AgentRun).push({
    __entity: AgentRun,
    id: RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    input: {},
  })

  const proposal: Record<string, unknown> = {
    __entity: AgentProposal,
    id: PROPOSAL_ID,
    tenantId: TENANT,
    organizationId: ORG,
    runId: RUN_ID,
    agentId: 'deals.health_check',
    workflowInstanceId: WORKFLOW_INSTANCE_ID,
    stepId: 'review_step',
    userTaskId: TASK_ID,
    source: 'runtime',
    disposition: 'pending',
    dispositionByUserId: null,
    dispositionRule: null,
    dispositionReason: null,
    selectedOptionId: null,
    confidence: 0.65,
    payload: PAYLOAD,
    updatedAt: new Date('2026-12-24T00:00:00.000Z'),
    deletedAt: null,
    ...options.proposal,
  }
  storeFor(AgentProposal).push(proposal)

  if (options.task !== null) {
    storeFor(UserTask).push({
      __entity: UserTask,
      id: TASK_ID,
      tenantId: TENANT,
      organizationId: ORG,
      workflowInstanceId: WORKFLOW_INSTANCE_ID,
      stepInstanceId: WORKFLOW_INSTANCE_ID,
      taskName: 'Dispose agent proposal (deals.health_check)',
      status: 'PENDING',
      assignedTo: REVIEWER,
      assigneeKind: 'user',
      assignedToRoles: null,
      claimedBy: null,
      ...options.task,
    })
  }

  const logged: LoggedEntry[] = []
  const actionLogService = {
    log: jest.fn(async (entry: LoggedEntry) => {
      logged.push(entry)
      return { id: `log-${logged.length}`, ...entry }
    }),
  }

  const userHasAllFeatures = jest.fn(
    async (userId: string, features: string[], scope: { tenantId: string | null; organizationId: string | null }) => {
      if (options.throwOnRbac) throw options.throwOnRbac
      if (!features.includes(PROPOSAL_DISPOSE_OVERRIDE_FEATURE)) return false
      if (options.overrideGrantsByOrg) {
        const orgGrants = scope.organizationId ? options.overrideGrantsByOrg[scope.organizationId] : undefined
        return Boolean(orgGrants?.includes(userId))
      }
      return overrideSet.has(userId)
    },
  )

  const commandBus = new CommandBus()
  const container = {
    hasRegistration(name: string) {
      return name === 'em' || name === 'commandBus' || name === 'actionLogService' || name === 'rbacService'
    },
    resolve(name: string) {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      if (name === 'actionLogService') return actionLogService
      if (name === 'rbacService') return { userHasAllFeatures }
      if (name === 'tenantEncryptionService') return undefined
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }

  const executeDispose = (
    actorUserId: string | null,
    extra: Record<string, unknown> = {},
    opts: { authSub?: string; systemActor?: boolean } = {},
  ) =>
    commandBus.execute('agent_orchestrator.proposals.dispose', {
      input: {
        proposalId: PROPOSAL_ID,
        tenantId: TENANT,
        organizationId: ORG,
        userId: actorUserId,
        disposition: 'approved',
        selectedOptionId: 'opt1',
        ...extra,
      },
      ctx: {
        container: container as unknown as CommandRuntimeContext['container'],
        auth: opts.systemActor
          ? null
          : ({ sub: opts.authSub ?? actorUserId, tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth']),
        organizationScope: null,
        selectedOrganizationId: ORG,
        organizationIds: [ORG],
        ...(opts.systemActor
          ? { systemActor: true }
          : { request: new Request('http://test/dispose', { method: 'POST' }) }),
      } as CommandRuntimeContext,
    })

  return { executeDispose, proposal, storeFor, logged, findOne, userHasAllFeatures }
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('[test] expected dispose command to reject')
}

describe('dispose command — named reviewer authorization (#13895)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('allows the named reviewer (assignedTo) to dispose without override metadata', async () => {
    const { executeDispose, proposal, logged, userHasAllFeatures } = setupFixture()

    const { result } = await executeDispose(REVIEWER)

    expect(result).toMatchObject({
      proposalId: PROPOSAL_ID,
      disposition: 'approved',
      dispositionByUserId: REVIEWER,
      selectedOptionId: 'opt1',
    })
    expect(proposal.disposition).toBe('approved')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(closeAgentDispositionTask).toHaveBeenCalledTimes(1)
    expect(resumeWorkflowForProposal).toHaveBeenCalledTimes(1)
    expect(logged).toHaveLength(1)
    expect(logged[0].context).not.toHaveProperty('reviewerOverride')
  })

  it('rejects a colleague with 403 and leaves the proposal and review task untouched', async () => {
    const { executeDispose, proposal, storeFor, logged, userHasAllFeatures } = setupFixture()

    const error = await captureError(() => executeDispose(COLLEAGUE))

    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({
      status: 403,
      body: {
        error: 'Proposal review is assigned to another reviewer',
        code: 'PROPOSAL_ASSIGNED_TO_ANOTHER_REVIEWER',
      },
    })
    // Never leak the assigned reviewer's userId in the 403 response body.
    expect(JSON.stringify((error as { body: unknown }).body)).not.toContain(REVIEWER)
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      COLLEAGUE,
      [PROPOSAL_DISPOSE_OVERRIDE_FEATURE],
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(proposal.disposition).toBe('pending')
    expect(proposal.dispositionByUserId).toBeNull()
    expect(storeFor(UserTask)[0].status).toBe('PENDING')
    expect(emitAgentOrchestratorEvent).not.toHaveBeenCalled()
    expect(closeAgentDispositionTask).not.toHaveBeenCalled()
    expect(resumeWorkflowForProposal).not.toHaveBeenCalled()
    expect(logged).toHaveLength(0)
  })

  it('allows an authorized override holder and records override audit metadata', async () => {
    const { executeDispose, proposal, logged } = setupFixture({
      overrideUsers: [OVERRIDE_USER],
    })

    const { result } = await executeDispose(OVERRIDE_USER)

    expect(result).toMatchObject({
      proposalId: PROPOSAL_ID,
      disposition: 'approved',
      dispositionByUserId: OVERRIDE_USER,
    })
    expect(proposal.disposition).toBe('approved')
    expect(closeAgentDispositionTask).toHaveBeenCalledTimes(1)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatchObject({
      actorUserId: OVERRIDE_USER,
      context: {
        disposition: 'approved',
        dispositionByUserId: OVERRIDE_USER,
        reviewerOverride: true,
        overriddenReviewerUserId: REVIEWER,
        overrideFeature: PROPOSAL_DISPOSE_OVERRIDE_FEATURE,
        userTaskId: TASK_ID,
      },
    })
  })

  it('enforces claimedBy when a role-queue task has been claimed by a specific user', async () => {
    const deniedFixture = setupFixture({
      task: { assignedTo: null, assignedToRoles: ['employee'], claimedBy: REVIEWER, status: 'IN_PROGRESS' },
    })
    const error = await captureError(() => deniedFixture.executeDispose(COLLEAGUE))
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(deniedFixture.proposal.disposition).toBe('pending')

    const allowedFixture = setupFixture({
      task: { assignedTo: null, assignedToRoles: ['employee'], claimedBy: REVIEWER, status: 'IN_PROGRESS' },
    })
    const { result } = await allowedFixture.executeDispose(REVIEWER)
    expect(result).toMatchObject({ disposition: 'approved', dispositionByUserId: REVIEWER })
  })

  it('preserves existing behavior for role-assigned tasks without a named user or claimant', async () => {
    const { executeDispose, proposal, userHasAllFeatures } = setupFixture({
      task: { assignedTo: null, assignedToRoles: ['employee'], claimedBy: null },
    })

    const { result } = await executeDispose(COLLEAGUE)

    expect(result).toMatchObject({ disposition: 'approved', dispositionByUserId: COLLEAGUE })
    expect(proposal.disposition).toBe('approved')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('preserves existing behavior for unassigned tasks (no assignedTo, no claimedBy, no roles)', async () => {
    const { executeDispose, proposal, userHasAllFeatures } = setupFixture({
      task: { assignedTo: null, assignedToRoles: null, claimedBy: null },
    })

    const { result } = await executeDispose(COLLEAGUE)

    expect(result).toMatchObject({ disposition: 'approved', dispositionByUserId: COLLEAGUE })
    expect(proposal.disposition).toBe('approved')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('preserves existing behavior when proposal has no linked userTaskId', async () => {
    const { executeDispose, proposal, findOne } = setupFixture({
      proposal: { userTaskId: null },
      task: null,
    })

    const { result } = await executeDispose(COLLEAGUE)

    expect(result).toMatchObject({ disposition: 'approved', dispositionByUserId: COLLEAGUE })
    expect(proposal.disposition).toBe('approved')
    expect(findOne.mock.calls.filter(([entity]) => entity === UserTask)).toHaveLength(0)
  })

  it('refuses a backoffice user when the task is assigned to a customer principal with the same id', async () => {
    const { executeDispose, proposal } = setupFixture({
      task: { assignedTo: REVIEWER, assigneeKind: 'customer', claimedBy: null },
    })

    const error = await captureError(() => executeDispose(REVIEWER))

    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(proposal.disposition).toBe('pending')
  })

  it('fails closed with 403 when userTaskId is set but the task row is missing from scope, unless overridden', async () => {
    const denied = setupFixture({ task: null })
    const error = await captureError(() => denied.executeDispose(COLLEAGUE))
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(denied.proposal.disposition).toBe('pending')

    const overridden = setupFixture({ task: null, overrideUsers: [OVERRIDE_USER] })
    const { result } = await overridden.executeDispose(OVERRIDE_USER)
    expect(result).toMatchObject({ disposition: 'approved', dispositionByUserId: OVERRIDE_USER })
    expect(overridden.logged[0].context).toMatchObject({
      reviewerOverride: true,
      overriddenReviewerUserId: null,
      overrideFeature: PROPOSAL_DISPOSE_OVERRIDE_FEATURE,
      userTaskId: TASK_ID,
      missingReviewTask: true,
    })
  })

  it('fails closed with 503 when loading the linked review task throws', async () => {
    const { executeDispose, proposal } = setupFixture({
      throwOnUserTask: new Error('db connection lost'),
    })

    const error = await captureError(() => executeDispose(REVIEWER))

    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({
      status: 503,
      body: { code: 'PROPOSAL_REVIEWER_VERIFICATION_UNAVAILABLE' },
    })
    expect(proposal.disposition).toBe('pending')
  })

  it('fails closed with 403 when RBAC override lookup throws', async () => {
    const { executeDispose, proposal } = setupFixture({
      overrideUsers: [OVERRIDE_USER],
      throwOnRbac: new Error('rbac unavailable'),
    })

    const error = await captureError(() => executeDispose(OVERRIDE_USER))

    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(proposal.disposition).toBe('pending')
  })

  it('still returns 403 to an unauthorized colleague even after the proposal is already disposed or with a bad option', async () => {
    const { executeDispose } = setupFixture({
      proposal: { disposition: 'approved', dispositionByUserId: REVIEWER, selectedOptionId: 'opt1' },
    })

    const replayError = await captureError(() => executeDispose(COLLEAGUE))
    expect(isCrudHttpError(replayError)).toBe(true)
    expect((replayError as { status: number }).status).toBe(403)

    const badOptionFixture = setupFixture()
    const badOptionError = await captureError(() =>
      badOptionFixture.executeDispose(COLLEAGUE, { selectedOptionId: 'nonexistent' }),
    )
    expect(isCrudHttpError(badOptionError)).toBe(true)
    expect((badOptionError as { status: number }).status).toBe(403)
  })

  it('skips the human reviewer check for internal auto_approved verdicts', async () => {
    const { executeDispose, proposal } = setupFixture()

    const { result } = await executeDispose(
      null,
      { disposition: 'auto_approved', dispositionRule: 'threshold', skipResume: true },
      { systemActor: true },
    )

    expect(result).toMatchObject({ disposition: 'auto_approved', dispositionRule: 'threshold' })
    expect(proposal.disposition).toBe('auto_approved')
  })

  it.each([
    ['rejected', { disposition: 'rejected', reason: 'not needed', selectedOptionId: undefined }],
    [
      'edited',
      {
        disposition: 'edited',
        reason: 'adjusted payload',
        selectedOptionId: 'opt1',
        payload: {
          options: [
            { id: 'opt1', label: 'Adjusted', confidence: 0.65, actions: [{ type: 'set_stage', payload: { stage: 'lost' } }] },
          ],
        },
      },
    ],
  ])('also rejects colleague %s verdicts with 403 and leaves proposal untouched', async (_label, extra) => {
    const { executeDispose, proposal, storeFor } = setupFixture()

    const error = await captureError(() => executeDispose(COLLEAGUE, extra))

    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(proposal.disposition).toBe('pending')
    expect(storeFor(UserTask)[0].status).toBe('PENDING')
  })

  it('evaluates dispose_override against the proposal organization rather than another organization', async () => {
    const { executeDispose, proposal, userHasAllFeatures } = setupFixture({
      overrideGrantsByOrg: {
        [OTHER_ORG]: [OVERRIDE_USER],
        [ORG]: [],
      },
    })

    const error = await captureError(() => executeDispose(OVERRIDE_USER))

    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      OVERRIDE_USER,
      [PROPOSAL_DISPOSE_OVERRIDE_FEATURE],
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(proposal.disposition).toBe('pending')
  })

  it('does not let an API key principal match a named human reviewer without explicit override', async () => {
    const denied = setupFixture()
    const error = await captureError(() =>
      denied.executeDispose(REVIEWER, {}, { authSub: 'api_key:00000000-0000-4000-8000-000000000001' }),
    )
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
    expect(denied.proposal.disposition).toBe('pending')

    const allowed = setupFixture({
      overrideUsers: ['api_key:00000000-0000-4000-8000-000000000001'],
    })
    const { result } = await allowed.executeDispose(
      REVIEWER,
      {},
      { authSub: 'api_key:00000000-0000-4000-8000-000000000001' },
    )
    expect(result).toMatchObject({ disposition: 'approved' })
    expect(allowed.logged[0].context).toMatchObject({
      reviewerOverride: true,
      overriddenReviewerUserId: REVIEWER,
      overrideFeature: PROPOSAL_DISPOSE_OVERRIDE_FEATURE,
    })
  })

  it('forwards dispositionReason to resumeWorkflowForProposal on reject, edit, and approve', async () => {
    const rejected = setupFixture()
    await rejected.executeDispose(REVIEWER, {
      disposition: 'rejected',
      reason: 'Duplicate request',
      selectedOptionId: undefined,
    })
    expect(resumeWorkflowForProposal).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        disposition: 'rejected',
        reason: 'Duplicate request',
      }),
    )

    const edited = setupFixture()
    await edited.executeDispose(REVIEWER, {
      disposition: 'edited',
      payload: PAYLOAD,
      reason: 'Adjusted amount',
      selectedOptionId: 'opt1',
    })
    expect(resumeWorkflowForProposal).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        disposition: 'edited',
        reason: 'Adjusted amount',
      }),
    )

    const approved = setupFixture()
    await approved.executeDispose(REVIEWER)
    expect(resumeWorkflowForProposal).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        disposition: 'approved',
        reason: null,
      }),
    )
  })
})
