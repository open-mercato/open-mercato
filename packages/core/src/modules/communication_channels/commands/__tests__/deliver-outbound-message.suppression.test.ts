import { emitEventMock, MESSAGE_ID, ORG_ID, PERSON_ID, setupOutboundDelivery, TENANT_ID } from './outboundDeliveryFixture'
import { registerOutboundPolicy, unregisterOutboundPolicy } from '../../../messages/lib/outboundPolicy'
import deliverOutboundMessageCommand from '../deliver-outbound-message'

describe('deliver-outbound-message suppression enforcement', () => {
  const policyId = 'test.deliver_suppression'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    unregisterOutboundPolicy(policyId)
  })

  it('halts delivery permanently with zero adapter calls when outbound policy denies at send time', async () => {
    registerOutboundPolicy({
      id: policyId,
      evaluate: async () => ({
        allowed: false,
        reasonCode: 'SUPPRESSED_GLOBAL',
        evaluatedAt: new Date().toISOString(),
        decisionRefs: [
          { policyId, resourceKind: 'customers.person', resourceId: PERSON_ID, updatedAt: '2026-12-15T00:00:00.000Z' },
        ],
        errorMessage: 'Recipient is marked Do Not Contact; outbound outreach is suppressed.',
      }),
    })

    const { link, convertOutbound, sendMessage, container } = setupOutboundDelivery({
      to: ['suppressed@example.com'],
      crmPersonId: PERSON_ID,
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      { container } as never,
    )

    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'failed',
      messageId: MESSAGE_ID,
      transient: false,
      requiresReauth: false,
    })
    expect(link.deliveryStatus).toBe('failed')
    expect(link.channelMetadata).toMatchObject({
      transient: false,
      requiresReauth: false,
      policyDenied: true,
      policyReasonCode: 'SUPPRESSED_GLOBAL',
    })
    expect(emitEventMock).toHaveBeenCalledWith(
      'communication_channels.message.delivery_failed',
      expect.objectContaining({ messageId: MESSAGE_ID, transient: false, status: 409 }),
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('fails closed with zero adapter calls when a required policy is missing from registry', async () => {
    const { convertOutbound, sendMessage, container } = setupOutboundDelivery({
      to: ['person@example.com'],
      outboundRequiredPolicyIds: ['customers.missing_policy'],
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      { container } as never,
    )

    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'failed',
      transient: false,
      requiresReauth: false,
    })
  })
})
