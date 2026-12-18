jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback: string) => `${key}|${fallback}` }),
}))

const reserveAvailability = jest.fn()
const releaseAvailability = jest.fn()
jest.mock('../../lib/reservationCommands', () => ({
  reserveAvailability: (...args: unknown[]) => reserveAvailability(...args),
  releaseAvailability: (...args: unknown[]) => releaseAvailability(...args),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { releaseAvailabilityCommand, reserveAvailabilityCommand } from '../reservations'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ctx = { container: { resolve: jest.fn() } } as unknown as CommandRuntimeContext

describe('availability reservation commands', () => {
  it('are not undoable and pass the container, input and caller context to the lib', async () => {
    expect(reserveAvailabilityCommand.isUndoable).toBe(false)
    expect(releaseAvailabilityCommand.isUndoable).toBe(false)
    reserveAvailability.mockResolvedValueOnce({ reserved: true, reservationId: 'hold-1' })
    releaseAvailability.mockResolvedValueOnce({ reservationId: 'hold-1', status: 'released', released: true })

    await reserveAvailabilityCommand.execute({ tenantId: TENANT }, ctx)
    await releaseAvailabilityCommand.execute({ tenantId: TENANT }, ctx)

    expect(reserveAvailability).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT }, ctx)
    expect(releaseAvailability).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT }, ctx)
  })

  it('translates the audit labels and keeps the release reason in the log context', async () => {
    const reserveLog = await reserveAvailabilityCommand.buildLog!({
      input: { tenantId: TENANT, organizationId: ORG, sourceId: 'session-1' },
      result: { reserved: true, reservationId: 'hold-1', status: 'active', expiresAt: null, lines: [], shortfall: [] },
      ctx,
    } as never)
    expect(reserveLog).toMatchObject({
      actionLabel: 'availability.audit.reservations.reserve|Reserve checkout stock',
      resourceKind: 'availability.reservation',
      resourceId: 'hold-1',
      parentResourceId: 'session-1',
      tenantId: TENANT,
      organizationId: ORG,
    })

    const releaseLog = await releaseAvailabilityCommand.buildLog!({
      input: { tenantId: TENANT, organizationId: ORG, reason: 'quote' },
      result: { reservationId: 'hold-1', status: 'released', released: true },
      ctx,
    } as never)
    expect(releaseLog).toMatchObject({
      actionLabel: 'availability.audit.reservations.release|Release checkout stock hold',
      resourceId: 'hold-1',
      context: { reason: 'quote', status: 'released', released: true },
    })
  })
})
