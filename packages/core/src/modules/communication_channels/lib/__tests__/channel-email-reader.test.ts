import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MessageChannelLink } from '../../data/entities'
import { createChannelEmailReader } from '../channel-email-reader'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const reader = createChannelEmailReader(em)

beforeEach(() => jest.clearAllMocks())

it('reads only a joint outbound email link within the requested tenant and organization', async () => {
  const evidence = {
    deliveryStatus: 'failed', createdAt: new Date(), channelMetadata: { subject: 'Demo' }, channelPayload: { text: 'Hello' },
  }
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ ...evidence, providerKey: 'internal' })
  await expect(reader.readOutboundEmail(scope, 'message')).resolves.toEqual(evidence)
  expect(findOneWithDecryption).toHaveBeenCalledWith(em, MessageChannelLink, {
    ...scope, messageId: 'message', direction: 'outbound', channelType: 'email', externalParticipantId: null,
  }, { fields: ['deliveryStatus', 'createdAt', 'channelMetadata', 'channelPayload'], disableIdentityMap: true }, scope)
})

it('checks inbound email in one scoped query per nonempty batch and refuses an incomplete scope', async () => {
  const incomplete = { ...scope, organizationId: '' }
  await expect(reader.readOutboundEmail(incomplete, 'message')).resolves.toBeNull()
  await expect(reader.hasInboundEmail(incomplete, ['link'])).rejects.toThrow('scope')
  await expect(reader.hasInboundEmail(scope, [])).resolves.toBe(false)
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: 'b' })
  await expect(reader.hasInboundEmail(scope, ['a', 'b'])).resolves.toBe(true)
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(findOneWithDecryption).toHaveBeenCalledWith(em, MessageChannelLink, {
    ...scope, id: { $in: ['a', 'b'] }, direction: 'inbound', channelType: 'email',
  }, { fields: ['id'], disableIdentityMap: true }, scope)
})
