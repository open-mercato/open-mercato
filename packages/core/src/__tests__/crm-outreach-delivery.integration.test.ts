import {
  findOneWithDecryptionMock, MESSAGE_ID, ORG_ID, PERSON_ID, setupOutboundDelivery, TENANT_ID,
} from '../modules/communication_channels/commands/__tests__/outboundDeliveryFixture'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CHANNEL_EMAIL_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import { CustomerDealPersonLink, CustomerInteraction } from '@open-mercato/core/modules/customers/data/entities'
import { crmOutreachOutboundPolicy } from '@open-mercato/core/modules/customers/lib/outreachSuppression'
import { registerOutboundPolicy, unregisterOutboundPolicy } from '../modules/messages/lib/outboundPolicy'
import { MessageChannelLink } from '../modules/communication_channels/data/entities'
import deliverOutboundMessageCommand from '../modules/communication_channels/commands/deliver-outbound-message'

describe('CRM outreach policy at dispatch', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findWithDecryption).mockResolvedValue([])
    registerOutboundPolicy(crmOutreachOutboundPolicy)
  })

  afterEach(() => {
    unregisterOutboundPolicy(crmOutreachOutboundPolicy.id)
  })

  it('stops queued deal outreach when the original person no longer participates in an open deal', async () => {
    const dealId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const otherContactId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const { link, convertOutbound, sendMessage, container, em } = setupOutboundDelivery({
      to: ['reviewed@example.test'],
      crmPersonId: PERSON_ID,
      outboundRequiredPolicyIds: [crmOutreachOutboundPolicy.id],
      outboundPolicyContext: {
        version: 1, channel: 'email', personId: PERSON_ID,
        objects: [{ entityModule: 'customers', entityType: 'deal', entityId: dealId }],
      },
    }, otherContactId)

    const result = await deliverOutboundMessageCommand.execute({ messageId: MESSAGE_ID, scope }, { container } as never)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em, CustomerDealPersonLink, {
        deal: { ...scope, id: dealId, deletedAt: null, status: { $in: ['open', 'in_progress'] }, closedAt: null, closureOutcome: null },
        person: { ...scope, id: PERSON_ID, kind: 'person', deletedAt: null },
      },
      { fields: ['id'], disableIdentityMap: true }, scope,
    )
    expect(result).toMatchObject({ status: 'failed', transient: false })
    expect(link.channelMetadata).toMatchObject({ policyDenied: true, policyReasonCode: 'RECIPIENT_UNRESOLVED' })
    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('halts queued outreach before the provider when the channel reader is unavailable', async () => {
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const { link, convertOutbound, sendMessage, container } = setupOutboundDelivery({
      to: ['reviewed@example.test'], crmPersonId: PERSON_ID,
      outboundRequiredPolicyIds: [crmOutreachOutboundPolicy.id],
      outboundPolicyContext: { version: 1, channel: 'email', personId: PERSON_ID, stopOnReplySince: '2026-01-01T10:00:00.000Z' },
    })
    const withoutReader = {
      resolve: (name: string) => name === CHANNEL_EMAIL_READER ? undefined : container.resolve(name),
    }
    await expect(deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope }, { container: withoutReader } as never,
    )).resolves.toMatchObject({ status: 'failed', transient: false })
    expect(link.channelMetadata).toMatchObject({ policyDenied: true, policyReasonCode: 'POLICY_UNAVAILABLE' })
    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each([false, true])('stops approved outreach after an inbound reply, including a transient retry (%s)', async (retry) => {
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const stopOnReplySince = '2026-01-01T10:00:00.000Z'
    const { link, convertOutbound, sendMessage, container, inboundLinks, em } = setupOutboundDelivery({
      to: ['reviewed@example.test'], crmPersonId: PERSON_ID,
      outboundRequiredPolicyIds: [crmOutreachOutboundPolicy.id],
      outboundPolicyContext: { version: 1, channel: 'email', personId: PERSON_ID, stopOnReplySince },
    })
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) =>
      entity === CustomerInteraction ? inboundLinks.map(({ id }) => ({ id: 'late-reply', externalMessageId: id })) : [],
    )
    const attempt = () => deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope, transientRetryDelayMs: 1000 }, { container } as never,
    )
    if (retry) {
      sendMessage.mockRejectedValueOnce(Object.assign(new Error('Temporary failure'), { transient: true }))
      await expect(attempt()).resolves.toMatchObject({ status: 'failed', transient: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(link.channelMetadata).toMatchObject({ outboundPolicyContext: { stopOnReplySince } })
      sendMessage.mockClear()
      convertOutbound.mockClear()
    }

    inboundLinks.push({ id: 'inbound-link' })
    await expect(attempt()).resolves.toMatchObject({ status: 'failed', transient: false })
    expect(findWithDecryption).toHaveBeenCalledWith(
      em, CustomerInteraction, expect.objectContaining({
        ...scope, interactionType: 'email', entity: PERSON_ID, deletedAt: null, createdAt: { $gte: new Date(stopOnReplySince) },
        $or: expect.arrayContaining([{ authorUserId: '99999999-9999-4999-8999-999999999999' }]),
      }), expect.objectContaining({ fields: ['id', 'externalMessageId'], disableIdentityMap: true }), scope,
    )
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em, MessageChannelLink, { ...scope, id: { $in: ['inbound-link'] }, direction: 'inbound', channelType: 'email' },
      { fields: ['id'], disableIdentityMap: true }, scope,
    )
    expect(link.channelMetadata).toMatchObject({ policyDenied: true, transient: false })
    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })
})
