const mockEmit = jest.fn(async () => undefined)

jest.mock('../../events', () => ({
  emitCustomersEvent: (...args: unknown[]) => mockEmit(...(args as [])),
}))

import handler, { metadata } from '../calendar-changed-broadcast'
import { eventsConfig } from '../../events'

describe('customers calendar-changed broadcast subscriber', () => {
  beforeEach(() => mockEmit.mockClear())

  it('listens to every interaction event inline', () => {
    expect(metadata).toEqual({ event: 'customers.interaction.*', persistent: false, id: 'customers:calendar-changed-broadcast' })
  })

  it('emits a scope-only signal', async () => {
    await handler({ tenantId: 'tenant-1', organizationId: 'org-1', interactionType: 'meeting' })
    expect(mockEmit).toHaveBeenCalledWith('customers.calendar.changed', { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('skips email rows and payloads without a tenant', async () => {
    await handler({ tenantId: 'tenant-1', organizationId: 'org-1', interactionType: 'email' })
    await handler({ organizationId: 'org-1', interactionType: 'meeting' })
    expect(mockEmit).not.toHaveBeenCalled()
  })
})

describe('customers.calendar.changed declaration', () => {
  it('is a coalesced browser broadcast excluded from workflow triggers', () => {
    jest.isolateModules(() => {
      const actual = jest.requireActual('../../events') as { eventsConfig: typeof eventsConfig }
      const event = actual.eventsConfig.events.find((entry) => entry.id === 'customers.calendar.changed')
      expect(event).toMatchObject({ clientBroadcast: true, broadcastCoalescing: true, excludeFromTriggers: true })
    })
  })
})
