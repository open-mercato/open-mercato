import { emitEudrLifecycleEvent } from '../lifecycle-events'

it('emits with null routing scope when a three-argument caller supplies tenant and organization in the payload', async () => {
  const emitEvent = jest.fn()
  const container = { resolve: () => ({ emitEvent }) }
  const eventId = 'eudr.mitigation_action.completed'
  const payload = { tenantId: 'payload-tenant', organizationId: 'payload-organization' }

  await emitEudrLifecycleEvent(container, eventId, payload)

  expect(emitEvent).toHaveBeenCalledWith(
    eventId,
    expect.objectContaining(payload),
    { persistent: true, tenantId: null, organizationId: null },
  )
})
