import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WebhookIngestionEntity } from '../../data/entities'
import { resolveInboundEventPayload } from '../inbound-event-payload'
import { eventsConfig } from '../../events'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const find = jest.mocked(findOneWithDecryption)
const scope = { tenantId: 't1', organizationId: 'o1' }
const reference = Object.freeze({
  ...scope, sourceKey: 'fixture', ingestionId: 'ingestion', messageId: 'message', eventType: 'created',
})
const em = {} as EntityManager
const getEm = jest.fn(() => em)

beforeEach(() => {
  jest.clearAllMocks()
})

test('loads only the scoped source payload into a fresh subscriber envelope', async () => {
  expect(eventsConfig.events).toContainEqual(expect.objectContaining({
    id: 'webhooks.inbound.received', subscriberPayloadService: 'webhooksInboundEventPayload',
  }))
  const payload = { customer: { name: 'Test' } }
  find.mockResolvedValueOnce({ payload, headers: { internal: 'omitted' } })
  await expect(resolveInboundEventPayload(getEm, reference, scope)).resolves.toStrictEqual({ ...reference, payload })
  expect(find).toHaveBeenCalledWith(em, WebhookIngestionEntity, {
    ...scope, id: 'ingestion', sourceKey: 'fixture', eventType: 'created', externalMessageId: 'message',
  }, { fields: ['id', 'tenantId', 'organizationId', 'payload'], disableIdentityMap: true }, scope)
  expect(reference).not.toHaveProperty('payload')
})

test.each([{}, { ...scope, tenantId: 't2' }, { ...scope, organizationId: 'o2' }])(
  'rejects absent or mismatched trusted scope before a lookup (%j)', async (context) => {
    await expect(resolveInboundEventPayload(getEm, reference, context)).rejects.toThrow('scoped ingestion reference')
    expect(getEm).not.toHaveBeenCalled()
  },
)

test('a missing ingestion reports a delivery failure, with no fallback to embedded data', async () => {
  find.mockResolvedValueOnce(null)
  await expect(resolveInboundEventPayload(getEm, { ...reference, payload: {} }, scope)).rejects.toThrow('unavailable')
})

test('preserves previously queued and adapter events without an ingestion lookup', async () => {
  const legacy = { ...scope, providerKey: 'legacy', payload: { ok: true } }
  await expect(resolveInboundEventPayload(getEm, legacy, {})).resolves.toBe(legacy)
  expect(getEm).not.toHaveBeenCalled()
})
