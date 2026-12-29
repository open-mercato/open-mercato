/** @jest-environment node */

const emitWorkflowsEvent = jest.fn(async (..._args: unknown[]) => {})
jest.mock('../../events', () => ({
  __esModule: true,
  emitWorkflowsEvent: (...args: unknown[]) => emitWorkflowsEvent(...args),
  eventsConfig: {},
}))

const { enterStep, exitStep, markStepInstanceFailed } = require('../step-handler') as typeof import('../step-handler')
const { buildStepChangedPayload } = require('../step-state-events') as typeof import('../step-state-events')

const INSTANCE = {
  id: 'instance-1',
  definitionId: 'definition-1',
  workflowId: 'live.run',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

function makeEm() {
  const em: Record<string, unknown> = {
    flush: jest.fn(async () => {}),
    persist: jest.fn(() => em),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'step-instance-new', ...data })),
    findOne: jest.fn(async (entity: unknown) => {
      const name = (entity as { name?: string })?.name ?? ''
      if (name === 'WorkflowInstance') return INSTANCE
      if (name === 'WorkflowDefinition') {
        return {
          id: INSTANCE.definitionId,
          workflowId: INSTANCE.workflowId,
          definition: { steps: [{ stepId: 'call', stepName: 'Call', stepType: 'AUTOMATED' }] },
        }
      }
      return null
    }),
  }
  return em as never
}

function activeStep(overrides: Record<string, unknown> = {}) {
  return {
    id: 'step-instance-1',
    workflowInstanceId: INSTANCE.id,
    branchInstanceId: null,
    stepId: 'call',
    status: 'ACTIVE',
    subStatus: 'on_call',
    enteredAt: new Date('2026-12-21T10:00:00.000Z'),
    outputData: null,
    tenantId: INSTANCE.tenantId,
    organizationId: INSTANCE.organizationId,
    ...overrides,
  } as never
}

function stepChangedCalls() {
  return emitWorkflowsEvent.mock.calls.filter(([eventId]) => eventId === 'workflows.step.changed')
}

beforeEach(() => {
  emitWorkflowsEvent.mockClear()
})

describe('workflows.step.changed', () => {
  it('is published when a step is entered, with no previous status', async () => {
    await enterStep(makeEm(), INSTANCE as never, 'call', { workflowContext: {} } as never)
    const calls = stepChangedCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toMatchObject({
      instanceId: 'instance-1',
      stepInstanceId: 'step-instance-new',
      stepId: 'call',
      status: 'ACTIVE',
      previousStatus: null,
      subStatus: null,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(calls[0][2]).toMatchObject({ persistent: false, tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('is published when a step completes, carrying the status it left', async () => {
    await exitStep(makeEm(), activeStep())
    const calls = stepChangedCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toMatchObject({ status: 'COMPLETED', previousStatus: 'ACTIVE', subStatus: 'on_call' })
  })

  it('is published when a step fails, and only once for an idempotent second failure', async () => {
    const step = activeStep()
    const em = makeEm()
    await markStepInstanceFailed(em, step, { error: 'boom' })
    await markStepInstanceFailed(em, step, { error: 'boom' })
    const calls = stepChangedCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toMatchObject({ status: 'FAILED', previousStatus: 'ACTIVE' })
  })

  it('never fails the transition when the bus throws', async () => {
    emitWorkflowsEvent.mockImplementationOnce(async () => {
      throw new Error('bus down')
    })
    await expect(exitStep(makeEm(), activeStep())).resolves.toBeUndefined()
  })

  it('keeps the broadcast payload to identity and state — no step data', () => {
    const payload = buildStepChangedPayload(
      { ...(activeStep() as object), outputData: { secret: true } } as never,
      { previousStatus: 'ACTIVE', previousSubStatus: 'ringing' },
      new Date('2026-12-21T10:05:00.000Z'),
    )
    expect(Object.keys(payload).sort()).toEqual(
      [
        'branchInstanceId',
        'instanceId',
        'occurredAt',
        'organizationId',
        'previousStatus',
        'previousSubStatus',
        'status',
        'stepId',
        'stepInstanceId',
        'subStatus',
        'tenantId',
      ].sort(),
    )
    expect(payload.previousSubStatus).toBe('ringing')
    expect(payload.occurredAt).toBe('2026-12-21T10:05:00.000Z')
  })
})

describe('events.ts declaration', () => {
  it('declares the step event as a client broadcast whose payload allowlist matches the builder', () => {
    jest.isolateModules(() => {
      jest.unmock('../../events')
      const { eventsConfig } = jest.requireActual('../../events') as typeof import('../../events')
      const declared = eventsConfig.events.find((event) => event.id === 'workflows.step.changed') as
        | { clientBroadcast?: boolean; excludeFromTriggers?: boolean; clientPayloadFields?: readonly string[] }
        | undefined
      expect(declared?.clientBroadcast).toBe(true)
      expect(declared?.excludeFromTriggers).toBe(true)
      const payload = buildStepChangedPayload(activeStep(), { previousStatus: null })
      expect([...(declared?.clientPayloadFields ?? [])].sort()).toEqual(Object.keys(payload).sort())
    })
  })
})
