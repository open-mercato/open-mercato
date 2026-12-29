/**
 * Task SLA scheduler (spec §6.1 §4).
 *
 * Covers the four properties the deadline machinery has to hold:
 *  - jobs are scheduled at task creation with the deadline ABSOLUTE on the
 *    payload, so a slow queue cannot extend it;
 *  - reminders fire at their offset before the deadline;
 *  - the breach fires exactly once, even under at-least-once delivery;
 *  - a completed/cancelled task, and a task with no deadline, cost nothing.
 */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'
import {
  computeTaskSlaSchedule,
  runTaskSlaJob,
  scheduleUserTaskSla,
} from '../task-sla'
import { enqueueTaskSlaJob } from '../activity-executor'
import { emitWorkflowsEvent } from '../../events'
import { findDefinitionForInstance } from '../find-definition'
import { StepInstance, UserTask, WorkflowInstance } from '../../data/entities'
import { SLA_BREACH_TRANSITION_KIND } from '../breach-routing'

jest.mock('../activity-executor', () => {
  const actual = jest.requireActual('../activity-executor') as Record<string, unknown>
  return { ...actual, enqueueTaskSlaJob: jest.fn() }
})

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events') as Record<string, unknown>
  return { ...actual, emitWorkflowsEvent: jest.fn() }
})

jest.mock('../find-definition', () => ({
  findDefinitionForInstance: jest.fn(),
}))

const mockEnqueue = enqueueTaskSlaJob as jest.MockedFunction<typeof enqueueTaskSlaJob>
const mockEmit = emitWorkflowsEvent as jest.MockedFunction<typeof emitWorkflowsEvent>

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const instanceId = '00000000-0000-4000-8000-000000000003'
const stepInstanceId = '00000000-0000-4000-8000-000000000004'
const taskId = '00000000-0000-4000-8000-000000000005'

describe('computeTaskSlaSchedule', () => {
  const now = new Date('2026-07-28T10:00:00.000Z')

  test('schedules nothing when the task has no deadline', () => {
    const schedule = computeTaskSlaSchedule({
      dueDate: null,
      reminders: [{ offset: 'PT1H' }],
      now,
    })

    expect(schedule.entries).toEqual([])
    expect(schedule.invalidOffsets).toEqual([])
  })

  test('schedules the breach at the deadline itself', () => {
    const dueDate = new Date('2026-07-28T14:00:00.000Z')
    const schedule = computeTaskSlaSchedule({ dueDate, now })

    expect(schedule.entries).toHaveLength(1)
    expect(schedule.entries[0]).toEqual({
      phase: 'breach',
      fireAt: dueDate.toISOString(),
      delayMs: 4 * 60 * 60 * 1000,
    })
  })

  test('schedules each reminder at its offset before the deadline', () => {
    const dueDate = new Date('2026-07-28T14:00:00.000Z')
    const schedule = computeTaskSlaSchedule({
      dueDate,
      reminders: [{ offset: 'PT1H' }, { offset: 'PT30M' }],
      now,
    })

    expect(schedule.entries.map((entry) => entry.phase)).toEqual([
      'reminder',
      'reminder',
      'breach',
    ])
    expect(schedule.entries[0].fireAt).toBe('2026-07-28T13:00:00.000Z')
    expect(schedule.entries[1].fireAt).toBe('2026-07-28T13:30:00.000Z')
    expect(schedule.entries[2].fireAt).toBe(dueDate.toISOString())
  })

  test('drops reminders whose moment already passed and offsets past the deadline', () => {
    const dueDate = new Date('2026-07-28T11:00:00.000Z')
    const schedule = computeTaskSlaSchedule({
      dueDate,
      // 3h before an 11:00 deadline is 08:00 — already past at 10:00.
      // 5h is longer than the whole window, so it is the breach's own moment.
      reminders: [{ offset: 'PT3H' }, { offset: 'PT5H' }, { offset: 'PT30M' }],
      now,
    })

    expect(schedule.entries.map((entry) => entry.phase)).toEqual(['reminder', 'breach'])
    expect(schedule.entries[0].fireAt).toBe('2026-07-28T10:30:00.000Z')
  })

  test('reports unparseable reminder offsets instead of throwing', () => {
    const schedule = computeTaskSlaSchedule({
      dueDate: new Date('2026-07-28T14:00:00.000Z'),
      reminders: [{ offset: 'not-a-duration' }, { offset: 'PT1H' }],
      now,
    })

    expect(schedule.invalidOffsets).toEqual(['not-a-duration'])
    expect(schedule.entries.map((entry) => entry.phase)).toEqual(['reminder', 'breach'])
  })

  test('a deadline already in the past breaches immediately, never negatively', () => {
    const schedule = computeTaskSlaSchedule({
      dueDate: new Date('2026-07-28T09:00:00.000Z'),
      now,
    })

    expect(schedule.entries).toHaveLength(1)
    expect(schedule.entries[0].delayMs).toBe(0)
  })
  test('deduplicates reminders that resolve to the same fireAt timestamp', () => {
    const now = new Date('2026-07-28T10:00:00.000Z')
    const dueDate = new Date('2026-07-28T14:00:00.000Z')
    const schedule = computeTaskSlaSchedule({
      dueDate,
      reminders: [{ offset: 'PT1H' }, { offset: 'PT60M' }, { offset: 'PT30M' }],
      now,
    })

    expect(schedule.entries.filter((entry) => entry.phase === 'reminder')).toEqual([
      { phase: 'reminder', fireAt: '2026-07-28T13:00:00.000Z', delayMs: 3 * 60 * 60 * 1000 },
      { phase: 'reminder', fireAt: '2026-07-28T13:30:00.000Z', delayMs: 3.5 * 60 * 60 * 1000 },
    ])
  })
})

describe('scheduleUserTaskSla', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEnqueue.mockResolvedValue('job-1')
  })

  const baseOptions = {
    workflowInstanceId: instanceId,
    stepInstanceId,
    userTaskId: taskId,
    tenantId,
    organizationId,
    now: new Date('2026-07-28T10:00:00.000Z'),
  }

  test('enqueues one job per reminder plus one for the deadline, all carrying the absolute deadline', async () => {
    const dueDate = new Date('2026-07-28T14:00:00.000Z')

    await scheduleUserTaskSla({
      ...baseOptions,
      dueDate,
      reminders: [{ offset: 'PT1H' }],
    })

    expect(mockEnqueue).toHaveBeenCalledTimes(2)
    const [reminderJob] = mockEnqueue.mock.calls[0]
    const [breachJob] = mockEnqueue.mock.calls[1]

    expect(reminderJob.phase).toBe('reminder')
    expect(reminderJob.deadlineAt).toBe(dueDate.toISOString())
    expect(reminderJob.fireAt).toBe('2026-07-28T13:00:00.000Z')
    expect(reminderJob.delayMs).toBe(3 * 60 * 60 * 1000)

    expect(breachJob.phase).toBe('breach')
    // The deadline is absolute on the payload — never a duration the worker
    // would re-anchor to whenever it happens to run.
    expect(breachJob.deadlineAt).toBe(dueDate.toISOString())
    expect(breachJob.delayMs).toBe(4 * 60 * 60 * 1000)
    expect(breachJob.userTaskId).toBe(taskId)
    expect(breachJob.tenantId).toBe(tenantId)
    expect(breachJob.organizationId).toBe(organizationId)
  })

  test('a task with no deadline schedules nothing', async () => {
    await scheduleUserTaskSla({ ...baseOptions, dueDate: null, reminders: [{ offset: 'PT1H' }] })

    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  test('a queue failure never propagates into the step that created the task', async () => {
    mockEnqueue.mockRejectedValueOnce(new Error('queue down'))

    await expect(
      scheduleUserTaskSla({ ...baseOptions, dueDate: new Date('2026-07-28T14:00:00.000Z') })
    ).resolves.toEqual([])
  })
})

describe('runTaskSlaJob', () => {
  let mockEm: jest.Mocked<EntityManager>
  let mockLogWorkflowEvent: jest.Mock
  let mockContainer: { resolve: (token: string) => unknown }

  const makeTask = (overrides: Record<string, unknown> = {}) => ({
    id: taskId,
    taskName: 'Approve the order',
    status: 'PENDING',
    assignedTo: 'user-1',
    assignedToRoles: null,
    claimedBy: null,
    escalatedAt: null,
    entityBindings: null,
    updatedAt: new Date(),
    ...overrides,
  })

  const jobOptions = {
    userTaskId: taskId,
    stepInstanceId,
    workflowInstanceId: instanceId,
    phase: 'breach' as const,
    deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    tenantId,
    organizationId,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockLogWorkflowEvent = jest.fn<() => Promise<unknown>>().mockResolvedValue({})
    mockContainer = {
      resolve: (token: string) => {
        if (token === 'eventLogger') return { logWorkflowEvent: mockLogWorkflowEvent }
        throw new Error(`Unexpected DI token in test: ${token}`)
      },
    }
    mockEm = {
      findOne: jest.fn(),
      transactional: jest.fn(async (callback: (em: EntityManager) => Promise<unknown>) => callback(mockEm)),
      nativeUpdate: jest.fn(),
      flush: jest.fn(),
    } as unknown as jest.Mocked<EntityManager>
    mockEmit.mockResolvedValue(undefined as never)
  })

  test('breach fires once: it claims the row and emits the declared event', async () => {
    const task = makeTask()
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(task as never)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(1 as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('breached')
    expect(task.escalatedAt).toBeInstanceOf(Date)
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'USER_TASK_DEADLINE_BREACHED' })
    )
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.deadline_breached',
      expect.objectContaining({ taskId, dueDate: jobOptions.deadlineAt }),
      { persistent: true, tenantId, organizationId }
    )
  })

  test('a redelivered breach job is a no-op when the current task is already breached', async () => {
    ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity) => entity === UserTask
      ? makeTask({ escalatedAt: new Date() })
      : null)
    ;(mockEm.findOne as jest.Mock).mockResolvedValueOnce(makeTask() as never)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(0 as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('noop')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('retries an open task after a competing assignment wins the breach claim', async () => {
    const initialTask = makeTask()
    const reassignedTask = makeTask({ assignedTo: 'user-2' })
    ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity) => entity === UserTask ? reassignedTask : null)
    ;(mockEm.findOne as jest.Mock).mockResolvedValueOnce(initialTask as never)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValueOnce(0 as never).mockResolvedValue(1 as never)

    await expect(runTaskSlaJob(mockEm, mockContainer as never, jobOptions))
      .rejects.toThrow('[internal] Task SLA breach claim changed; retry required')
    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    expect(mockEm.findOne).toHaveBeenCalledWith(
      UserTask,
      { id: taskId, tenantId, organizationId },
      { disableIdentityMap: true },
    )

    await expect(runTaskSlaJob(mockEm, mockContainer as never, jobOptions)).resolves.toBe('breached')
    expect(mockEm.nativeUpdate).toHaveBeenLastCalledWith(UserTask, expect.objectContaining({
      assignedTo: 'user-2',
      tenantId,
      organizationId,
    }), expect.any(Object))
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockLogWorkflowEvent).toHaveBeenCalledTimes(1)
    await expect(runTaskSlaJob(mockEm, mockContainer as never, jobOptions)).resolves.toBe('noop')
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  test('a completed task makes the job a no-op', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(makeTask({ status: 'COMPLETED' }) as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('noop')
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('a cancelled task makes the job a no-op', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(makeTask({ status: 'CANCELLED' }) as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('noop')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('a task from another tenant is never found, so nothing fires', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(null as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('noop')
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: taskId, tenantId, organizationId }),
      { disableIdentityMap: true },
    )
  })

  test('a reminder before the deadline atomically claims remindersSent without touching updatedAt and emits once', async () => {
    const task = makeTask()
    ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity) => entity === UserTask ? task : null)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(1 as never)
    const deadlineAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const fireAt = new Date(Date.now() - 1_000).toISOString()

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt,
    })

    expect(outcome).toBe('reminded')
    expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(1)
    const updatePayload = (mockEm.nativeUpdate as jest.Mock).mock.calls[0][2] as Record<string, unknown>
    expect(updatePayload).toEqual({ remindersSent: { [fireAt]: expect.any(String) } })
    expect(updatePayload).not.toHaveProperty('updatedAt')
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.reminder_due',
      expect.objectContaining({ taskId }),
      { persistent: true, tenantId, organizationId }
    )

    // Re-delivery of the same fireAt is a no-op.
    const secondOutcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt,
    })
    expect(secondOutcome).toBe('noop')
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  test('a second reminder with a distinct fireAt still fires while a duplicate fireAt is suppressed', async () => {
    const task = makeTask()
    ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity) => entity === UserTask ? task : null)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(1 as never)
    const deadlineAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const firstFireAt = new Date(Date.now() - 2_000).toISOString()
    const secondFireAt = new Date(Date.now() - 1_000).toISOString()

    expect(await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt: firstFireAt,
    })).toBe('reminded')
    expect(await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt: secondFireAt,
    })).toBe('reminded')
    expect(mockEmit).toHaveBeenCalledTimes(2)
  })

  test('a reminder that loses the atomic claim returns noop without logging or emitting', async () => {
    ;(mockEm.findOne as jest.Mock).mockImplementation(async (entity) => entity === UserTask ? makeTask() : null)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(0 as never)
    const deadlineAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const fireAt = new Date(Date.now() - 1_000).toISOString()

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt,
    })

    expect(outcome).toBe('noop')
    expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('a premature breach is rescheduled to the original deadline', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(makeTask() as never)
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(0 as never)
    const deadlineAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    await expect(runTaskSlaJob(mockEm, mockContainer as never, { ...jobOptions, deadlineAt })).resolves.toBe('noop')
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ deadlineAt, fireAt: deadlineAt, phase: 'breach' }))
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  test('a premature reminder is rescheduled to its fireAt timestamp without claiming', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(makeTask() as never)
    const deadlineAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const fireAt = new Date(Date.now() + 30 * 60 * 1000).toISOString()

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt,
      fireAt,
    })

    expect(outcome).toBe('noop')
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ deadlineAt, fireAt, phase: 'reminder' }))
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('a reminder that arrives after the deadline is a no-op', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(makeTask() as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt: new Date(Date.now() - 1000).toISOString(),
    })

    expect(outcome).toBe('noop')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  test('a reminder for an already-breached task is a no-op', async () => {
    ;(mockEm.findOne as jest.Mock).mockResolvedValue(
      makeTask({ escalatedAt: new Date() }) as never
    )

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    })

    expect(outcome).toBe('noop')
    expect(mockEmit).not.toHaveBeenCalled()
  })
})

describe('breach routing (spec §6.1 §4)', () => {
  const stepId = 'review'
  const mockFindDefinition = findDefinitionForInstance as jest.MockedFunction<
    typeof findDefinitionForInstance
  >

  const normalRoute = {
    transitionId: 't_approved',
    fromStepId: stepId,
    toStepId: 'fulfil',
    trigger: 'auto',
  }
  const breachRoute = {
    transitionId: 't_breach',
    fromStepId: stepId,
    toStepId: 'escalation',
    trigger: 'auto',
    kind: SLA_BREACH_TRANSITION_KIND,
  }

  let task: Record<string, unknown>
  let mockEm: jest.Mocked<EntityManager>
  let mockLogWorkflowEvent: jest.Mock
  let mockExitStep: jest.Mock
  let mockExecuteTransition: jest.Mock
  let mockExecuteWorkflow: jest.Mock
  let mockContainer: { resolve: (token: string) => unknown }

  const jobOptions = {
    userTaskId: taskId,
    stepInstanceId,
    workflowInstanceId: instanceId,
    phase: 'breach' as const,
    deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    tenantId,
    organizationId,
  }

  const setDefinition = (onBreach: unknown, transitions: unknown[]) => {
    mockFindDefinition.mockResolvedValue({
      definition: {
        steps: [{ stepId, stepType: 'USER_TASK', userTaskConfig: { onBreach } }],
        transitions,
      },
    } as never)
  }

  beforeEach(() => {
    jest.clearAllMocks()
    task = {
      id: taskId,
      taskName: 'Approve the order',
      status: 'PENDING',
      assignedTo: 'user-1',
      assignedToRoles: null,
      claimedBy: null,
      claimedAt: null,
      escalatedAt: null,
      escalatedTo: null,
      reassignedAt: null,
      reassignReason: null,
      entityBindings: null,
      updatedAt: new Date(),
    }

    mockLogWorkflowEvent = jest.fn<() => Promise<unknown>>().mockResolvedValue({})
    mockExitStep = jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined)
    mockExecuteTransition = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ success: true })
    mockExecuteWorkflow = jest.fn<() => Promise<unknown>>().mockResolvedValue({})

    mockContainer = {
      resolve: (token: string) => {
        switch (token) {
          case 'eventLogger':
            return { logWorkflowEvent: mockLogWorkflowEvent }
          case 'stepHandler':
            return { exitStep: mockExitStep }
          case 'transitionHandler':
            return { executeTransition: mockExecuteTransition }
          case 'workflowExecutor':
            return { executeWorkflow: mockExecuteWorkflow }
          default:
            throw new Error(`Unexpected DI token in test: ${token}`)
        }
      },
    }

    mockEm = {
      findOne: jest.fn((entity: unknown) => {
        if (entity === UserTask) return Promise.resolve(task)
        if (entity === StepInstance) {
          return Promise.resolve({ id: stepInstanceId, stepId, status: 'ACTIVE', stepType: 'USER_TASK' })
        }
        if (entity === WorkflowInstance) {
          return Promise.resolve({ id: instanceId, workflowId: 'order-approval', context: {}, status: 'PAUSED', currentStepId: stepId, tenantId, organizationId })
        }
        return Promise.resolve(null)
      }),
      nativeUpdate: jest.fn<() => Promise<number>>().mockResolvedValue(1),
      flush: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      transactional: jest.fn(async (callback: (em: EntityManager) => Promise<unknown>) => callback(mockEm)),
    } as unknown as jest.Mocked<EntityManager>

    mockEmit.mockResolvedValue(undefined as never)
  })

  test('a wired SLA-breach route is followed and the task is escalated', async () => {
    setDefinition(null, [normalRoute, breachRoute])

    let transactionActive = false
    const executionTransactionStates: boolean[] = []
    mockEm.transactional.mockImplementation(async (callback) => {
      transactionActive = true
      try {
        return await callback(mockEm)
      } finally {
        transactionActive = false
      }
    })
    mockExecuteWorkflow.mockImplementation(async () => {
      executionTransactionStates.push(transactionActive)
    })

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('breached')
    expect(task.status).toBe('ESCALATED')
    expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(mockEm.nativeUpdate).toHaveBeenCalledWith(WorkflowInstance, expect.objectContaining({
      id: instanceId, status: 'PAUSED', currentStepId: stepId, tenantId, organizationId,
    }), expect.objectContaining({ status: 'RUNNING' }))
    expect(mockEm.nativeUpdate).toHaveBeenCalledWith(UserTask, expect.objectContaining({
      id: taskId,
      tenantId,
      organizationId,
      status: 'PENDING',
      escalatedAt: null,
    }), expect.objectContaining({ status: 'ESCALATED', escalatedAt: expect.any(Date) }))
    expect(mockExitStep).toHaveBeenCalled()
    expect(mockExecuteTransition).toHaveBeenCalledWith(
      mockEm,
      mockContainer,
      expect.objectContaining({ id: instanceId }),
      stepId,
      'escalation',
      expect.objectContaining({ transitionId: 't_breach' }),
    )
    expect(mockExecuteWorkflow).toHaveBeenCalled()
    expect(executionTransactionStates).toEqual([false])
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventType: 'USER_TASK_DEADLINE_BREACHED',
        eventData: expect.objectContaining({ onBreach: 'routed', toStepId: 'escalation' }),
      })
    )
  })

  test('an unwired breach follows the onBreach route binding', async () => {
    setDefinition({ action: 'route', transitionId: 't_approved' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(mockExecuteTransition).toHaveBeenCalledWith(
      mockEm,
      mockContainer,
      expect.anything(),
      stepId,
      'fulfil',
      expect.objectContaining({ transitionId: 't_approved' }),
    )
  })

  test.each([
    { onBreach: null, transitions: [breachRoute], current: { status: 'COMPLETED', assignedTo: 'user-1' } },
    {
      onBreach: { action: 'reassign', reassignTo: 'supervisors' },
      transitions: [],
      current: { status: 'PENDING', assignedTo: 'current-owner' },
    },
  ])('does not apply stale breach handling or advance the run (%j)', async ({
    onBreach, transitions, current,
  }) => {
    setDefinition(onBreach, transitions)
    const stored = { ...task, ...current }
    mockEm.nativeUpdate.mockImplementation(async (_entity, where, changes) => {
      if (typeof where !== 'object' || !('status' in where) || !('assignedTo' in where)) return 0
      if (where.status !== stored.status || where.assignedTo !== stored.assignedTo) {
        mockEm.findOne.mockResolvedValueOnce(stored as never)
        return 0
      }
      Object.assign(stored, changes)
      return 1
    })

    const job = runTaskSlaJob(mockEm, mockContainer as never, jobOptions)
    if (current.status === 'PENDING') {
      await expect(job).rejects.toThrow('[internal] Task SLA breach claim changed; retry required')
    } else {
      await expect(job).resolves.toBe('noop')
    }

    expect(stored).toMatchObject({ ...current, escalatedAt: null })
    expect(task).toMatchObject({ status: 'PENDING', assignedTo: 'user-1', escalatedAt: null })
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockLogWorkflowEvent).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockExitStep).not.toHaveBeenCalled()
    expect(mockExecuteTransition).not.toHaveBeenCalled()
    expect(mockExecuteWorkflow).not.toHaveBeenCalled()
  })

  test('an unwired breach falls back to reassign', async () => {
    setDefinition({ action: 'reassign', reassignTo: 'supervisors' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(task.assignedTo).toBeNull()
    expect(task.assignedToRoles).toEqual(['supervisors'])
    expect(task.reassignReason).toBe('sla_breach')
    expect(mockExecuteTransition).not.toHaveBeenCalled()
    // The new owner has to hear about it, and the assignment event is the one
    // path that reaches both an individual and a role queue.
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.assigned',
      expect.objectContaining({ taskId }),
      { persistent: true, tenantId, organizationId }
    )
  })

  test('an unwired breach falls back to notify', async () => {
    setDefinition({ action: 'notify' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(mockExecuteTransition).not.toHaveBeenCalled()
    expect(task.status).toBe('PENDING')
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventData: expect.objectContaining({ onBreach: 'notified' }),
      })
    )
  })

  test('regression: a task with no onBreach only announces the breach', async () => {
    setDefinition(undefined, [normalRoute])

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('breached')
    expect(mockExitStep).not.toHaveBeenCalled()
    expect(mockExecuteTransition).not.toHaveBeenCalled()
    expect(mockExecuteWorkflow).not.toHaveBeenCalled()
    expect(task.status).toBe('PENDING')
    expect(task.assignedTo).toBe('user-1')
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventData: expect.objectContaining({ onBreach: 'none' }),
      })
    )
  })

  test('a branch-scoped task never follows its breach route', async () => {
    setDefinition(null, [normalRoute, breachRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      branchInstanceId: 'branch-1',
    })

    expect(mockExecuteTransition).not.toHaveBeenCalled()
    expect(task.status).toBe('PENDING')
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventData: expect.objectContaining({ onBreach: 'route_skipped_branch' }),
      })
    )
  })

  test('a definition the engine can no longer read still records the breach', async () => {
    mockFindDefinition.mockRejectedValue(new Error('definition gone') as never)

    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(outcome).toBe('breached')
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.deadline_breached',
      expect.objectContaining({ taskId }),
      { persistent: true, tenantId, organizationId }
    )
  })
})

/**
 * A task outlives its run, and its SLA jobs were scheduled once at creation.
 * On a closed run the breach is still a fact worth recording — a FAILED run can
 * be retried and its reminders, notify and reassign must not have been dropped
 * — but the two arms that write to or advance the INSTANCE are skipped.
 */
describe('breach handling on a closed run', () => {
  const stepId = 'review'
  const mockFindDefinition = findDefinitionForInstance as jest.MockedFunction<
    typeof findDefinitionForInstance
  >

  const normalRoute = {
    transitionId: 't_approved',
    fromStepId: stepId,
    toStepId: 'fulfil',
    trigger: 'auto',
  }
  const breachRoute = {
    transitionId: 't_breach',
    fromStepId: stepId,
    toStepId: 'escalation',
    trigger: 'auto',
    kind: SLA_BREACH_TRANSITION_KIND,
  }

  let task: Record<string, unknown>
  let instance: Record<string, unknown>
  let mockEm: jest.Mocked<EntityManager>
  let mockLogWorkflowEvent: jest.Mock
  let mockExitStep: jest.Mock
  let mockExecuteTransition: jest.Mock
  let mockExecuteWorkflow: jest.Mock
  let mockContainer: { resolve: (token: string) => unknown }

  const jobOptions = {
    userTaskId: taskId,
    stepInstanceId,
    workflowInstanceId: instanceId,
    phase: 'breach' as const,
    deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    tenantId,
    organizationId,
  }

  const setUserTaskDefinition = (onBreach: unknown, transitions: unknown[]) => {
    mockFindDefinition.mockResolvedValue({
      definition: {
        steps: [{ stepId, stepType: 'USER_TASK', userTaskConfig: { onBreach } }],
        transitions,
      },
    } as never)
  }

  const setAgentDefinition = (onBreach: unknown) => {
    mockFindDefinition.mockResolvedValue({
      definition: {
        steps: [
          {
            stepId,
            stepType: 'AUTOMATED',
            activities: [
              {
                activityType: 'INVOKE_AGENT',
                config: { agentId: 'deal_enricher', review: { onBreach } },
              },
            ],
          },
        ],
        transitions: [],
      },
    } as never)
  }

  const breachEventData = (): Record<string, unknown> => {
    const call = mockLogWorkflowEvent.mock.calls.find(
      (args) => (args[1] as { eventType?: string }).eventType === 'USER_TASK_DEADLINE_BREACHED'
    )
    return (call?.[1] as { eventData: Record<string, unknown> }).eventData
  }

  beforeEach(() => {
    jest.clearAllMocks()
    task = {
      id: taskId,
      taskName: 'Approve the order',
      status: 'PENDING',
      assignedTo: 'user-1',
      assignedToRoles: null,
      claimedBy: null,
      claimedAt: null,
      escalatedAt: null,
      escalatedTo: null,
      reassignedAt: null,
      reassignReason: null,
      entityBindings: null,
      updatedAt: new Date(),
    }
    instance = {
      id: instanceId,
      workflowId: 'order-approval',
      status: 'FAILED',
      currentStepId: stepId,
      context: { orderId: 'order-1' },
      metadata: { labels: { source: 'test' } },
    }

    mockLogWorkflowEvent = jest.fn<() => Promise<unknown>>().mockResolvedValue({})
    mockExitStep = jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined)
    mockExecuteTransition = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ success: true })
    mockExecuteWorkflow = jest.fn<() => Promise<unknown>>().mockResolvedValue({})

    mockContainer = {
      resolve: (token: string) => {
        switch (token) {
          case 'eventLogger':
            return { logWorkflowEvent: mockLogWorkflowEvent }
          case 'stepHandler':
            return { exitStep: mockExitStep }
          case 'transitionHandler':
            return { executeTransition: mockExecuteTransition }
          case 'workflowExecutor':
            return { executeWorkflow: mockExecuteWorkflow }
          default:
            throw new Error(`Unexpected DI token in test: ${token}`)
        }
      },
    }

    mockEm = {
      findOne: jest.fn((entity: unknown) => {
        if (entity === UserTask) return Promise.resolve(task)
        if (entity === StepInstance) {
          return Promise.resolve({ id: stepInstanceId, stepId, status: 'ACTIVE', stepType: 'USER_TASK' })
        }
        if (entity === WorkflowInstance) return Promise.resolve(instance)
        return Promise.resolve(null)
      }),
      nativeUpdate: jest.fn<() => Promise<number>>().mockResolvedValue(1),
      flush: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      transactional: jest.fn(async (callback: (em: EntityManager) => Promise<unknown>) => callback(mockEm)),
    } as unknown as jest.Mocked<EntityManager>

    mockEmit.mockResolvedValue(undefined as never)
  })

  test.each(['FAILED', 'CANCELLED', 'COMPLETED', 'COMPENSATING', 'COMPENSATED'])(
    'a wired breach route is not followed on a %s run, and the breach is still recorded',
    async (status) => {
      instance.status = status
      setUserTaskDefinition(null, [normalRoute, breachRoute])

      const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

      expect(outcome).toBe('breached')
      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(task.escalatedAt).toBeInstanceOf(Date)
      expect(task.status).toBe('PENDING')
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockExitStep).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(mockExecuteWorkflow).not.toHaveBeenCalled()
      expect(instance.status).toBe(status)
      expect(instance.currentStepId).toBe(stepId)
      expect(breachEventData()).toMatchObject({
        taskId,
        onBreach: 'route_skipped_closed_run',
        transitionId: 't_breach',
      })
      expect(breachEventData()).not.toHaveProperty('toStepId')
      expect(mockEmit).toHaveBeenCalledWith(
        'workflows.task.deadline_breached',
        expect.objectContaining({ taskId }),
        { persistent: true, tenantId, organizationId }
      )
    }
  )

  test('an onBreach route binding is not followed on a closed run either', async () => {
    instance.status = 'CANCELLED'
    setUserTaskDefinition({ action: 'route', transitionId: 't_approved' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(task.status).toBe('PENDING')
    expect(mockExecuteTransition).not.toHaveBeenCalled()
    expect(breachEventData()).toMatchObject({
      onBreach: 'route_skipped_closed_run',
      transitionId: 't_approved',
    })
  })

  test.each(['FAILED', 'CANCELLED'])(
    'attention does not mark a %s run, and the breach is still recorded',
    async (status) => {
      instance.status = status
      setAgentDefinition({ action: 'attention' })

      const outcome = await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

      expect(outcome).toBe('breached')
      expect(task.escalatedAt).toBeInstanceOf(Date)
      expect(task.status).toBe('PENDING')
      expect(instance.metadata).toEqual({ labels: { source: 'test' } })
      expect(instance.status).toBe(status)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockExecuteTransition).not.toHaveBeenCalled()
      expect(breachEventData()).toMatchObject({ onBreach: 'attention_skipped_closed_run', stepId })
    }
  )

  test('reassign still applies on a FAILED run, so a retry finds the new owner', async () => {
    setUserTaskDefinition({ action: 'reassign', reassignTo: 'supervisors' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(task.assignedTo).toBeNull()
    expect(task.assignedToRoles).toEqual(['supervisors'])
    expect(task.reassignReason).toBe('sla_breach')
    expect(breachEventData()).toMatchObject({ onBreach: 'reassigned' })
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.assigned',
      expect.objectContaining({ taskId }),
      { persistent: true, tenantId, organizationId }
    )
  })

  test('notify still applies on a FAILED run', async () => {
    setUserTaskDefinition({ action: 'notify' }, [normalRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(breachEventData()).toMatchObject({ onBreach: 'notified' })
    expect(mockExecuteTransition).not.toHaveBeenCalled()
  })

  test('a reminder still fires on a FAILED run', async () => {
    ;(mockEm.nativeUpdate as jest.Mock).mockResolvedValue(1 as never)
    const outcome = await runTaskSlaJob(mockEm, mockContainer as never, {
      ...jobOptions,
      phase: 'reminder',
      deadlineAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    })

    expect(outcome).toBe('reminded')
    expect(mockLogWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ eventType: 'USER_TASK_REMINDER_DUE' })
    )
    expect(mockEmit).toHaveBeenCalledWith(
      'workflows.task.reminder_due',
      expect.objectContaining({ taskId }),
      { persistent: true, tenantId, organizationId }
    )
  })

  test('control: a PAUSED run still follows its breach route', async () => {
    instance.status = 'PAUSED'
    setUserTaskDefinition(null, [normalRoute, breachRoute])

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(task.status).toBe('ESCALATED')
    expect(mockExitStep).toHaveBeenCalledTimes(1)
    expect(mockExecuteTransition).toHaveBeenCalledWith(
      mockEm,
      mockContainer,
      instance,
      stepId,
      'escalation',
      expect.objectContaining({ transitionId: 't_breach' }),
    )
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1)
    expect(breachEventData()).toMatchObject({ onBreach: 'routed', toStepId: 'escalation' })
  })

  test('control: a PAUSED run is still marked for attention', async () => {
    instance.status = 'PAUSED'
    setAgentDefinition({ action: 'attention' })

    await runTaskSlaJob(mockEm, mockContainer as never, jobOptions)

    expect(instance.metadata).toMatchObject({
      labels: { source: 'test' },
      attention: expect.objectContaining({ reason: 'DISPOSITION_SLA_BREACH', stepId }),
    })
    expect(instance.status).toBe('PAUSED')
    expect(breachEventData()).toMatchObject({ onBreach: 'attention' })
  })
})
