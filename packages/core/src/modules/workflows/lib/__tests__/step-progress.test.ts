/** @jest-environment node */

const emitWorkflowsEvent = jest.fn(async (..._args: unknown[]) => {})
jest.mock('../../events', () => ({
  __esModule: true,
  emitWorkflowsEvent: (...args: unknown[]) => emitWorkflowsEvent(...args),
  eventsConfig: {},
}))

const reportErrorSafely = jest.fn()
jest.mock('../report-error-safely', () => ({
  __esModule: true,
  reportErrorSafely: (...args: unknown[]) => reportErrorSafely(...args),
}))

const {
  reportStepProgress,
  createStepProgressReporter,
  stepProgressBodySchema,
  STEP_PROGRESS_EVENT_TYPE,
} = require('../step-progress') as typeof import('../step-progress')

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const INSTANCE = { id: 'instance-1', ...SCOPE }

type StepRow = {
  id: string
  workflowInstanceId: string
  branchInstanceId: string | null
  stepId: string
  status: string
  subStatus: string | null
  tenantId: string
  organizationId: string
  updatedAt?: Date
}

function makeStep(overrides: Partial<StepRow> = {}): StepRow {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    workflowInstanceId: INSTANCE.id,
    branchInstanceId: null,
    stepId: 'call_customer',
    status: 'ACTIVE',
    subStatus: null,
    ...SCOPE,
    ...overrides,
  }
}

function makeEm(options: { instance?: typeof INSTANCE | null; step?: StepRow | null } = {}) {
  const instance = options.instance === undefined ? INSTANCE : options.instance
  const step = options.step === undefined ? makeStep() : options.step
  const created: Array<Record<string, unknown>> = []
  const em = {
    created,
    flush: jest.fn(async () => {}),
    persist: jest.fn(() => em),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      created.push(data)
      return data
    }),
    findOne: jest.fn(async (entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity.name === 'WorkflowInstance') {
        return instance && where.tenantId === instance.tenantId && where.organizationId === instance.organizationId
          ? instance
          : null
      }
      if (entity.name === 'StepInstance') {
        if (!step || where.id !== step.id) return null
        if (where.stepId !== undefined && where.stepId !== step.stepId) return null
        return step
      }
      return null
    }),
    find: jest.fn(async (entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity.name === 'StepInstance' && step && where.stepId === step.stepId) return [step]
      return []
    }),
  }
  return em
}

function stepChangedPayloads() {
  return emitWorkflowsEvent.mock.calls
    .filter(([eventId]) => eventId === 'workflows.step.changed')
    .map(([, payload]) => payload as Record<string, unknown>)
}

beforeEach(() => {
  emitWorkflowsEvent.mockClear()
  reportErrorSafely.mockClear()
})

describe('reportStepProgress', () => {
  it('sets the sub-status of the running attempt, logs it, and publishes the change', async () => {
    const step = makeStep({ subStatus: 'ringing' })
    const em = makeEm({ step })

    const result = await reportStepProgress(em as never, {
      instanceId: INSTANCE.id,
      stepId: 'call_customer',
      subStatus: 'on_call',
      message: 'Customer picked up',
      ...SCOPE,
    })

    expect(result).toMatchObject({ ok: true, subStatus: 'on_call', subStatusChanged: true, logged: true })
    expect(step.subStatus).toBe('on_call')
    expect(em.created).toHaveLength(1)
    expect(em.created[0]).toMatchObject({
      eventType: STEP_PROGRESS_EVENT_TYPE,
      stepInstanceId: step.id,
      eventData: { stepId: 'call_customer', subStatus: 'on_call', previousSubStatus: 'ringing', message: 'Customer picked up' },
    })
    expect(stepChangedPayloads()).toEqual([
      expect.objectContaining({ status: 'ACTIVE', previousStatus: 'ACTIVE', subStatus: 'on_call', previousSubStatus: 'ringing' }),
    ])
    expect(JSON.stringify(stepChangedPayloads())).not.toContain('Customer picked up')
  })

  it('is a no-op when the same sub-status is reported again without a message', async () => {
    const em = makeEm({ step: makeStep({ subStatus: 'on_call' }) })
    const result = await reportStepProgress(em as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: '22222222-2222-4222-8222-222222222222',
      subStatus: 'on_call',
      ...SCOPE,
    })
    expect(result).toMatchObject({ ok: true, subStatusChanged: false, logged: false })
    expect(em.created).toHaveLength(0)
    expect(em.flush).not.toHaveBeenCalled()
    expect(stepChangedPayloads()).toHaveLength(0)
  })

  it('refuses to change the sub-status of an attempt that is no longer running', async () => {
    const step = makeStep({ status: 'COMPLETED', subStatus: 'on_call' })
    const em = makeEm({ step })
    const result = await reportStepProgress(em as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: step.id,
      subStatus: 'ending',
      ...SCOPE,
    })
    expect(result).toEqual({ ok: false, reason: 'step_not_active' })
    expect(step.subStatus).toBe('on_call')
  })

  it('still logs a message alone against a finished attempt', async () => {
    const step = makeStep({ status: 'COMPLETED', subStatus: 'ending' })
    const em = makeEm({ step })
    const result = await reportStepProgress(em as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: step.id,
      message: 'Call summary stored',
      ...SCOPE,
    })
    expect(result).toMatchObject({ ok: true, subStatusChanged: false, logged: true })
    expect(em.created[0]).toMatchObject({ eventData: { message: 'Call summary stored', subStatus: 'ending' } })
  })

  it('clears the sub-status when null is reported', async () => {
    const step = makeStep({ subStatus: 'on_call' })
    const result = await reportStepProgress(makeEm({ step }) as never, {
      instanceId: INSTANCE.id,
      stepId: 'call_customer',
      subStatus: null,
      ...SCOPE,
    })
    expect(result).toMatchObject({ ok: true, subStatus: null, subStatusChanged: true })
    expect(step.subStatus).toBeNull()
  })

  it('never reaches another organization’s run', async () => {
    const em = makeEm()
    const result = await reportStepProgress(em as never, {
      instanceId: INSTANCE.id,
      stepId: 'call_customer',
      subStatus: 'on_call',
      tenantId: 'tenant-1',
      organizationId: 'org-2',
    })
    expect(result).toEqual({ ok: false, reason: 'instance_not_found' })
  })

  it('answers step_not_found for a step that never ran', async () => {
    const result = await reportStepProgress(makeEm({ step: null }) as never, {
      instanceId: INSTANCE.id,
      stepId: 'never_ran',
      subStatus: 'on_call',
      ...SCOPE,
    })
    expect(result).toEqual({ ok: false, reason: 'step_not_found' })
  })

  it('answers step_not_found when both stepInstanceId and a mismatched stepId are supplied', async () => {
    const step = makeStep({ stepId: 'call_customer' })
    const result = await reportStepProgress(makeEm({ step }) as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: step.id,
      stepId: 'different_step',
      subStatus: 'on_call',
      ...SCOPE,
    })
    expect(result).toEqual({ ok: false, reason: 'step_not_found' })
    expect(step.subStatus).toBeNull()
  })

  it('reuses a matching resolvedInstance without querying WorkflowInstance again', async () => {
    const step = makeStep()
    const em = makeEm({ step })
    const result = await reportStepProgress(
      em as never,
      {
        instanceId: INSTANCE.id,
        stepInstanceId: step.id,
        subStatus: 'ringing',
        ...SCOPE,
      },
      { resolvedInstance: { ...INSTANCE, deletedAt: null } as never },
    )
    expect(result).toMatchObject({ ok: true, subStatus: 'ringing', subStatusChanged: true })
    const workflowInstanceQueries = em.findOne.mock.calls.filter(
      ([entity]) => (entity as { name?: string })?.name === 'WorkflowInstance',
    )
    expect(workflowInstanceQueries).toHaveLength(0)
  })
})

describe('stepProgressBodySchema', () => {
  it('requires a step address and something to report', () => {
    expect(stepProgressBodySchema.safeParse({ subStatus: 'on_call' }).success).toBe(false)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call' }).success).toBe(false)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: 'on_call' }).success).toBe(true)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: null }).success).toBe(true)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', message: 'hello' }).success).toBe(true)
  })

  it('accepts only machine keys as a sub-status', () => {
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: 'On Call' }).success).toBe(false)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: '1st' }).success).toBe(false)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: 'x'.repeat(65) }).success).toBe(false)
    expect(stepProgressBodySchema.safeParse({ stepId: 'call', subStatus: 'voice.on-call_2' }).success).toBe(true)
  })
})

describe('createStepProgressReporter', () => {
  it('reports for the bound attempt and answers false instead of throwing on a bad report', async () => {
    const step = makeStep()
    const em = makeEm({ step })
    const report = createStepProgressReporter(em as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: step.id,
      ...SCOPE,
    })
    await expect(report({ subStatus: 'Not A Key' })).resolves.toBe(false)
    await expect(report({ subStatus: 'processing', message: 'Halfway there' })).resolves.toBe(true)
    expect(step.subStatus).toBe('processing')
  })

  it('reports unexpected errors via reportErrorSafely instead of swallowing them silently', async () => {
    const step = makeStep()
    const em = makeEm({ step })
    const boom = new Error('deadlock detected')
    em.flush.mockRejectedValueOnce(boom)
    const report = createStepProgressReporter(em as never, {
      instanceId: INSTANCE.id,
      stepInstanceId: step.id,
      ...SCOPE,
    })

    await expect(report({ subStatus: 'processing' })).resolves.toBe(false)
    expect(reportErrorSafely).toHaveBeenCalledWith(boom, {
      module: 'workflows',
      code: 'workflows.step_progress.report_failed',
    })
  })
})
