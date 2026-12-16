import { z } from 'zod'
import {
  RECURRING_INVOICING_SCHEDULE_ID,
  registerRecurringInvoicingSchedule,
  registerRecurringInvoicingScheduleSafely,
  resolveRecurringSchedulerStatus,
} from '../recurringSchedule'
import { RECURRING_INVOICING_QUEUE } from '../recurringInvoicing'
import { databaseDeclarations } from '../../database'

function containerWith(scheduler?: Record<string, jest.Mock>) {
  return {
    hasRegistration: (name: string) => name === 'schedulerService' && Boolean(scheduler),
    resolve: <T,>(name: string) => (name === 'schedulerService' && scheduler ? (scheduler as T) : undefined),
  }
}

describe('recurring invoicing schedule', () => {
  it('uses a deterministic id the scheduler validator accepts', () => {
    expect(z.string().uuid().safeParse(RECURRING_INVOICING_SCHEDULE_ID).success).toBe(true)
    expect(RECURRING_INVOICING_SCHEDULE_ID[14]).toBe('5')
  })

  it('registers one hourly system schedule targeting the sales worker queue', async () => {
    const register = jest.fn().mockResolvedValue(undefined)
    await expect(registerRecurringInvoicingSchedule(containerWith({ register }))).resolves.toBe(true)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      id: RECURRING_INVOICING_SCHEDULE_ID,
      scopeType: 'system',
      scheduleType: 'interval',
      scheduleValue: '3600s',
      targetType: 'queue',
      targetQueue: RECURRING_INVOICING_QUEUE,
      sourceModule: 'sales',
    }))
  })

  it('does nothing without the scheduler module', async () => {
    await expect(registerRecurringInvoicingSchedule(containerWith())).resolves.toBe(false)
  })

  it('never throws from the safe registration', async () => {
    const register = jest.fn().mockRejectedValue(new Error('down'))
    await expect(registerRecurringInvoicingScheduleSafely(containerWith({ register }))).resolves.toBeUndefined()
  })

  it('reports whether invoices are issued automatically', async () => {
    await expect(resolveRecurringSchedulerStatus(containerWith())).resolves.toEqual({ schedulerAvailable: false, scheduleActive: false })
    const isActive = jest.fn().mockResolvedValue(false)
    await expect(resolveRecurringSchedulerStatus(containerWith({ register: jest.fn(), isActive }))).resolves.toEqual({
      schedulerAvailable: true,
      scheduleActive: false,
    })
    expect(isActive).toHaveBeenCalledWith(RECURRING_INVOICING_SCHEDULE_ID)
  })
})

describe('sales database declarations', () => {
  const provider = databaseDeclarations.jobProviders?.[0]

  it('runs the recurring invoicing worker in the maintenance context', async () => {
    expect(provider?.matches({ queue: RECURRING_INVOICING_QUEUE, workerIds: ['sales:recurring-invoicing'] } as never)).toBe(true)
    await expect(provider?.resolve({ queue: RECURRING_INVOICING_QUEUE, workerIds: ['sales:recurring-invoicing'] } as never)).resolves.toMatchObject({
      kind: 'maintenance',
      tenantId: null,
    })
  })

  it('does not claim other queues or workers', () => {
    expect(provider?.matches({ queue: 'other', workerIds: ['sales:recurring-invoicing'] } as never)).toBe(false)
    expect(provider?.matches({ queue: RECURRING_INVOICING_QUEUE, workerIds: ['x:y'] } as never)).toBe(false)
  })
})
