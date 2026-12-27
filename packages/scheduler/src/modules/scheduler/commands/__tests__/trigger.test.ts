export {}

const registerCommand = jest.fn()
const mockExternalQueue = jest.fn(() => false)
const mockReserveOccurrence = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/queue/driver-runtime', () => ({
  ...jest.requireActual('@open-mercato/queue/driver-runtime'),
  isExternalQueueSelected: mockExternalQueue,
}))

jest.mock('../../../../trigger-provider/runtime', () => ({
  resolveSchedulerTriggerProviderForOperations: async () => ({ capabilities: { executionTransport: 'routed-queue' } }),
}))

jest.mock('../../lib/postgresTriggerStore', () => ({
  reserveManualOccurrenceInEm: mockReserveOccurrence,
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: mockReportError,
}))

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const enqueue = jest.fn()
const close = jest.fn()
const createQueue = jest.fn(() => ({ enqueue, close }))

// The bare `@open-mercato/queue` specifier is not resolvable under this package's
// jest moduleNameMapper (only its subpaths are), matching how the scheduler worker
// test mocks it.
jest.mock('@open-mercato/queue', () => ({ createQueue }), { virtual: true })

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn(() => 'redis://localhost:6379'),
}))

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'

function loadTriggerCommand() {
  let trigger: any
  jest.isolateModules(() => {
    require('../trigger')
    trigger = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.trigger')?.[0]
  })
  return trigger
}

function makeSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: SCHEDULE_ID,
    name: 'Nightly report',
    scopeType: 'tenant',
    tenantId: 'tenant-a',
    organizationId: null,
    targetType: 'queue',
    targetQueue: 'reports',
    targetCommand: null,
    ...overrides,
  }
}

function makeEm(schedule: Record<string, unknown> | null) {
  return {
    fork: jest.fn().mockReturnThis(),
    findOne: jest.fn().mockResolvedValue(schedule),
    flush: jest.fn().mockResolvedValue(undefined),
  }
}

const userHasAllFeatures = jest.fn()

function makeCtx(auth: Record<string, unknown> | null, em: any, rbacService: any = { userHasAllFeatures }) {
  return {
    auth,
    container: {
      resolve: jest.fn((name: string) => (name === 'rbacService' ? rbacService : em)),
    },
    selectedOrganizationId: null,
<<<<<<< HEAD
=======
    organizationScope: { tenantId: auth?.tenantId, selectedId: null, filterIds: null, allowedIds: null },
    ...overrides,
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  } as any
}

const tenantActor = { sub: ACTOR_ID, userId: ACTOR_ID, tenantId: 'tenant-a', orgId: null, isSuperAdmin: false }

describe('scheduler.jobs.trigger', () => {
  const previousStrategy = process.env.QUEUE_STRATEGY

  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
    process.env.QUEUE_STRATEGY = 'async'
    enqueue.mockResolvedValue('queue-job-1')
    close.mockResolvedValue(undefined)
    userHasAllFeatures.mockResolvedValue(true)
  })

  afterAll(() => {
    if (previousStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = previousStrategy
  })

  it('forbids restricted actors from triggering a tenant-wide schedule', async () => {
    const trigger = loadTriggerCommand()
    const ctx = makeCtx(tenantActor, makeEm(makeSchedule()), undefined, {
      organizationScope: { tenantId: 'tenant-a', selectedId: 'org-a', allowedIds: ['org-a'], filterIds: ['org-a'] },
    })
    expect(await trigger.execute({ id: SCHEDULE_ID }, ctx)).toMatchObject({ outcome: 'forbidden' })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('is not undoable, so a manual trigger mints no undo token', () => {
    const trigger = loadTriggerCommand()
    expect(trigger).toBeDefined()
    expect(trigger.isUndoable).toBe(false)
    expect(trigger.undo).toBeUndefined()
    expect(trigger.redo).toBeUndefined()
  })

  it('enqueues the execution job and reports the queue job id', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())
    const ctx = makeCtx(tenantActor, em)

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result).toMatchObject({
      scheduleId: SCHEDULE_ID,
      scheduleName: 'Nightly report',
      targetType: 'queue',
      target: 'reports',
      outcome: 'enqueued',
      queueJobId: 'queue-job-1',
      error: null,
    })
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: SCHEDULE_ID,
        triggerType: 'manual',
        triggeredByUserId: ACTOR_ID,
      }),
    )
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('reports a command schedule target by its command id', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ targetType: 'command', targetQueue: null, targetCommand: 'scheduler.test.echo' }))

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result).toMatchObject({ targetType: 'command', target: 'scheduler.test.echo', outcome: 'enqueued' })
  })

  it('leaves triggeredByUserId null for a key-only caller on an ungated queue', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())
    const ctx = makeCtx({ sub: 'api-key-1', tenantId: 'tenant-a', orgId: null, isApiKey: true }, em)

    await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ triggeredByUserId: null }))
  })

  it('attributes an API key issued on a user behalf to that user', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())
    // `resolveCommandActorUserId` reads `userId` before it considers `isApiKey`, so
    // a user-bound key acts as its real user rather than falling back to the
    // creator — the run is attributed to whoever it was actually made on behalf of.
    const ctx = makeCtx(
      { sub: 'api-key-1', userId: ACTOR_ID, tenantId: 'tenant-a', orgId: null, isApiKey: true },
      em,
    )

    await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ triggeredByUserId: ACTOR_ID }))
  })

  it('returns not_found for a missing schedule without throwing', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(null)

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result.outcome).toBe('not_found')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns not_found for another tenant schedule, never confirming the id exists', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ tenantId: 'tenant-b' }))

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result.outcome).toBe('not_found')
    expect(result.scheduleName).toBeNull()
    expect(result.target).toBeNull()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns forbidden for a system-scoped schedule without super-admin', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'system', tenantId: null }))

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result.outcome).toBe('forbidden')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('allows a super admin to trigger a system-scoped schedule', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'system', tenantId: null }))
    const ctx = makeCtx({ ...tenantActor, isSuperAdmin: true }, em)

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('enqueued')
  })

<<<<<<< HEAD
=======
  it('allows triggering an org-scoped schedule in a non-home organization included in ctx.organizationScope', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'organization', tenantId: 'tenant-a', organizationId: 'org-b' }))
    const ctx = makeCtx(
      { ...tenantActor, orgId: 'org-b' },
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: 'org-b',
          filterIds: ['org-b'],
          allowedIds: ['org-a', 'org-b'],
        },
        selectedOrganizationId: 'org-b',
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('enqueued')
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('allows triggering an org-scoped schedule under unrestricted All organizations scope', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'organization', tenantId: 'tenant-a', organizationId: 'org-b' }))
    const ctx = makeCtx(
      { ...tenantActor, orgId: null },
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
        selectedOrganizationId: null,
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('enqueued')
  })

  it('returns not_found for an org-scoped schedule outside ctx.organizationScope', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'organization', tenantId: 'tenant-a', organizationId: 'org-b' }))
    const ctx = makeCtx(
      { ...tenantActor, orgId: 'org-a' },
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: 'org-a',
          filterIds: ['org-a'],
          allowedIds: ['org-a'],
        },
        selectedOrganizationId: 'org-a',
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('not_found')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('fails closed with not_found for an org-scoped schedule when organizationScope is omitted and orgId is null', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'organization', tenantId: 'tenant-a', organizationId: 'org-b' }))

    const ctx = makeCtx(tenantActor, em)
    ctx.organizationScope = null
    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('not_found')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('fails closed with not_found when ctx.organizationScope is explicitly empty', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const ctx = makeCtx(
      tenantActor,
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: null,
          filterIds: [],
          allowedIds: [],
        },
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('not_found')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns forbidden when an org-limited admin tries to manually trigger a tenant-wide schedule (#13945)', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const ctx = makeCtx(
      { ...tenantActor, orgId: 'org-a' },
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: 'org-a',
          filterIds: ['org-a'],
          allowedIds: ['org-a'],
        },
        selectedOrganizationId: 'org-a',
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('forbidden')
    expect(result.scheduleName).toBeNull()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns forbidden for a restricted admin even when filterIds is null (forged All organizations)', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const ctx = makeCtx(
      { ...tenantActor, orgId: null },
      em,
      { userHasAllFeatures },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: null,
          filterIds: null,
          allowedIds: ['org-a'],
        },
        selectedOrganizationId: null,
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('forbidden')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('allows an all-organizations admin to manually trigger a tenant-wide schedule from either home org or All organizations', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const scopes = [
      { tenantId: 'tenant-a', selectedId: 'org-a', filterIds: ['org-a'], allowedIds: null },
      { tenantId: 'tenant-a', selectedId: null, filterIds: null, allowedIds: null },
    ]

    for (const organizationScope of scopes) {
      const ctx = makeCtx(
        { ...tenantActor, orgId: organizationScope.selectedId },
        em,
        { userHasAllFeatures },
        { organizationScope, selectedOrganizationId: organizationScope.selectedId },
      )
      const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)
      expect(result.outcome).toBe('enqueued')
    }
  })

  it('refuses a tenant-wide trigger when rbacService.resolveFeatureOrganizationAccess reports restricted feature scope', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const resolveFeatureOrganizationAccess = jest.fn().mockResolvedValue({ unrestricted: false })
    const ctx = makeCtx(
      { ...tenantActor, orgId: 'org-a' },
      em,
      { userHasAllFeatures, resolveFeatureOrganizationAccess },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: 'org-a',
          filterIds: ['org-a'],
          allowedIds: null,
        },
        selectedOrganizationId: 'org-a',
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('forbidden')
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith(ACTOR_ID, ['scheduler.jobs.trigger'], {
      tenantId: 'tenant-a',
    })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('reports failed instead of throwing when resolveFeatureOrganizationAccess errors during tenant-wide trigger', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const resolveFeatureOrganizationAccess = jest.fn().mockRejectedValue(new Error('rbac outage'))
    const ctx = makeCtx(
      { ...tenantActor, orgId: 'org-a' },
      em,
      { userHasAllFeatures, resolveFeatureOrganizationAccess },
      {
        organizationScope: {
          tenantId: 'tenant-a',
          selectedId: 'org-a',
          filterIds: ['org-a'],
          allowedIds: null,
        },
        selectedOrganizationId: 'org-a',
      },
    )

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result).toMatchObject({
      outcome: 'failed',
      queueJobId: null,
      error: 'Tenant-wide trigger organization scope check failed',
    })
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('Tenant-wide trigger organization scope check failed'),
      { module: 'scheduler', code: 'scheduler.tenant_wide_trigger_scope_check_failed' },
    )
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns forbidden for a direct caller without organizationScope when actor is bound to an organization', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ scopeType: 'tenant', tenantId: 'tenant-a', organizationId: null }))
    const ctx = makeCtx({ ...tenantActor, orgId: 'org-a' }, em, undefined, { organizationScope: undefined })

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('forbidden')
    expect(enqueue).not.toHaveBeenCalled()
  })

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  it('refuses a command schedule the triggering user is not authorized to run, instead of enqueueing it', async () => {
    // The worker gates the run with this same assertion and can only throw when it
    // refuses, which BullMQ retries forever while the caller has already been told
    // the run was enqueued. Deciding here turns that into a 403 and an audit row.
    userHasAllFeatures.mockResolvedValue(false)
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ targetType: 'command', targetQueue: null, targetCommand: 'scheduler.test.echo' }))

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result).toMatchObject({
      outcome: 'forbidden',
      queueJobId: null,
      error: 'Scheduled command actor is not authorized',
    })
    // Access to the row was granted, so naming it discloses nothing the refusal withholds.
    expect(result).toMatchObject({ scheduleName: 'Nightly report', target: 'scheduler.test.echo' })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('refuses a key-only command trigger even when the schedule has a creator', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(
      makeSchedule({
        targetType: 'command',
        targetQueue: null,
        targetCommand: 'scheduler.test.echo',
        createdByUserId: 'creator-1',
      }),
    )
    const ctx = makeCtx({ sub: 'api-key-1', tenantId: 'tenant-a', orgId: null, isApiKey: true }, em)

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result.outcome).toBe('forbidden')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('refuses a command schedule with no actor at all rather than enqueueing an unrunnable job', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(
      makeSchedule({ targetType: 'command', targetQueue: null, targetCommand: 'scheduler.test.echo' }),
    )
    const ctx = makeCtx({ sub: 'api-key-1', tenantId: 'tenant-a', orgId: null, isApiKey: true }, em)

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result).toMatchObject({
      outcome: 'forbidden',
      error: 'Scheduled command requires an authenticated actor',
    })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('reports a failing authorization lookup as failed, not as a refusal', async () => {
    // An RBAC store outage is not a decision about the actor. Calling it `forbidden`
    // would tell the caller they lack access they may well hold, and file an audit
    // row claiming a refusal that was never made.
    userHasAllFeatures.mockRejectedValue(new Error('rbac store unavailable'))
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ targetType: 'command', targetQueue: null, targetCommand: 'scheduler.test.echo' }))

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result).toMatchObject({ outcome: 'failed', error: 'rbac store unavailable' })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('reports an unresolvable rbacService as failed rather than throwing away the audit row', async () => {
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule({ targetType: 'command', targetQueue: null, targetCommand: 'scheduler.test.echo' }))
    const ctx = makeCtx(tenantActor, em)
    ctx.container.resolve = jest.fn((name: string) => {
      if (name === 'rbacService') throw new Error('Could not resolve rbacService')
      return em
    })

    const result = await trigger.execute({ id: SCHEDULE_ID }, ctx)

    expect(result).toMatchObject({ outcome: 'failed', error: 'Could not resolve rbacService' })
  })

  it('leaves a queue schedule untouched by the scheduled-command gate', async () => {
    userHasAllFeatures.mockResolvedValue(false)
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result.outcome).toBe('enqueued')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it.each([
    ['routing', 'Failed to resolve scheduler execution queue routing', 'scheduler.execution_routing_failed'],
    ['reservation', 'Manual trigger occurrence reservation failed', 'scheduler.manual_occurrence_reservation_failed'],
  ])('reports a sanitized %s failure without enqueueing', async (stage, message, code) => {
    const failure = new Error('private connection details')
    if (stage === 'routing') {
      mockExternalQueue.mockImplementationOnce(() => { throw failure })
    } else {
      mockExternalQueue.mockReturnValueOnce(true)
      mockReserveOccurrence.mockRejectedValueOnce(failure)
    }
    const trigger = loadTriggerCommand()
    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, makeEm(makeSchedule())))
    expect(result).toMatchObject({ outcome: 'failed', queueJobId: null })
    expect(enqueue).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(new Error(message), { module: 'scheduler', code })
  })

  it('returns strategy_unsupported when the queue strategy is not async', async () => {
    delete process.env.QUEUE_STRATEGY
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result).toMatchObject({ outcome: 'strategy_unsupported', queueJobId: null, error: null })
    // Access was granted, so the schedule's details are safe to record.
    expect(result.scheduleName).toBe('Nightly report')
    expect(createQueue).not.toHaveBeenCalled()
  })

  it('returns failed and still closes the queue when the enqueue rejects', async () => {
    enqueue.mockRejectedValue(new Error('redis unavailable'))
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result).toMatchObject({ outcome: 'failed', queueJobId: null, error: 'redis unavailable' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('does not fail a completed enqueue when closing the queue throws', async () => {
    close.mockRejectedValue(new Error('close failed'))
    const trigger = loadTriggerCommand()
    const em = makeEm(makeSchedule())

    const result = await trigger.execute({ id: SCHEDULE_ID }, makeCtx(tenantActor, em))

    expect(result.outcome).toBe('enqueued')
  })

  describe('buildLog', () => {
    it('records a successful trigger against the actor', async () => {
      const trigger = loadTriggerCommand()
      const ctx = makeCtx({ ...tenantActor, orgId: 'org-a' }, makeEm(makeSchedule()))
      const result = {
        scheduleId: SCHEDULE_ID,
        scheduleName: 'Nightly report',
        targetType: 'queue',
        target: 'reports',
        outcome: 'enqueued',
        queueJobId: 'queue-job-1',
        error: null,
      }

      const log = await trigger.buildLog({ input: { id: SCHEDULE_ID }, result, ctx, snapshots: {} })

      expect(log).toMatchObject({
        actionLabel: 'Trigger schedule',
        resourceKind: 'scheduler.job',
        resourceId: SCHEDULE_ID,
        tenantId: 'tenant-a',
        organizationId: 'org-a',
      })
      expect(log.payload).toEqual({
        scheduleName: 'Nightly report',
        targetType: 'queue',
        target: 'reports',
        outcome: 'enqueued',
        queueJobId: 'queue-job-1',
        error: null,
      })
    })

    it('records a refusal against the actor and discloses nothing about the row', async () => {
      const trigger = loadTriggerCommand()
      const ctx = makeCtx(tenantActor, makeEm(null))
      const result = {
        scheduleId: SCHEDULE_ID,
        scheduleName: null,
        targetType: null,
        target: null,
        outcome: 'not_found',
        queueJobId: null,
        error: null,
      }

      const log = await trigger.buildLog({ input: { id: SCHEDULE_ID }, result, ctx, snapshots: {} })

      // The requested id is recorded so that probing is traceable...
      expect(log.resourceId).toBe(SCHEDULE_ID)
      // ...but the scope is the caller's, never the target's, and no detail of the
      // row leaks into a trail the caller can read.
      expect(log.tenantId).toBe('tenant-a')
      expect(log.payload).toMatchObject({ outcome: 'not_found', scheduleName: null, target: null })
    })

    it('always returns metadata, so no outcome can silently skip the audit row', async () => {
      const trigger = loadTriggerCommand()
      const ctx = makeCtx(tenantActor, makeEm(null))
      const outcomes = ['enqueued', 'not_found', 'forbidden', 'strategy_unsupported', 'failed']

      for (const outcome of outcomes) {
        const log = await trigger.buildLog({
          input: { id: SCHEDULE_ID },
          result: { scheduleId: SCHEDULE_ID, scheduleName: null, targetType: null, target: null, outcome, queueJobId: null, error: null },
          ctx,
          snapshots: {},
        })
        expect(log?.skipLog).toBeUndefined()
        expect(log?.resourceKind).toBe('scheduler.job')
      }
    })
  })
})
