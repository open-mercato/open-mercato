import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { CatalogPriceKind, CatalogProductPrice } from '../../data/entities'
import { buildCustomerPriceChoices, customerPriceConflictKey, mergeCustomerPrices, preflightCustomerPrices, validateCustomerPriceChoices } from '../customer-merge-participant'

const mockFind = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: (...args: unknown[]) => mockFind(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

function price(id: string, customerId: string, fields: Partial<CatalogProductPrice> = {}): CatalogProductPrice {
  return Object.assign(new CatalogProductPrice(), { id, customerId, tenantId: 'tenant', organizationId: 'org', currencyCode: 'PLN', priceKind: Object.assign(new CatalogPriceKind(), { id: 'kind', title: 'Regular' }), updatedAt: new Date('2026-01-01'), ...fields })
}
const rows = () => [price('l1', 'left', { unitPriceNet: '10', maxQuantity: 5 }), price('l2', 'left', { unitPriceNet: '9', startsAt: new Date('2027-01-01') }), price('r1', 'right', { unitPriceNet: '12' })]
function input(prices = rows()): EntityMergeParticipantInput {
  mockFind.mockResolvedValue(prices)
  const choices = buildCustomerPriceChoices(prices, 'left', 'right')
  return { em: { isInTransaction: () => true, execute: jest.fn().mockResolvedValue([]), nativeDelete: jest.fn().mockResolvedValue(1), nativeUpdate: jest.fn().mockResolvedValue(2) } as unknown as EntityManager, entityId: 'customers:customer_entity', tenantId: 'tenant', organizationId: 'org', survivorId: 'right', sourceId: 'left', callerHasFeatures: async () => true, decisionContext: { leftId: 'left', rightId: 'right', confirmations: [], choices: Object.fromEntries(choices.map((choice) => [choice.key, { side: 'left', left: choice.left, right: choice.right }])) } }
}

beforeEach(() => jest.clearAllMocks())
test('groups all rows using exactly the accepted nullable identity', () => {
  const prices = rows()
  const [choice] = buildCustomerPriceChoices(prices, 'left', 'right')
  expect(choice.left.map((row) => row.id)).toEqual(['l1', 'l2'])
  expect(choice.left[1].values.startsAt).toBe('2027-01-01T00:00:00.000Z')
  expect(customerPriceConflictKey(prices[0])).toBe(customerPriceConflictKey(prices[1]))
  expect(customerPriceConflictKey(price('x', 'right', { channelId: 'channel' }))).not.toBe(choice.key)
})
test.each(['addition', 'removal', 'version'] as const)('rejects group membership or version change: %s', (change) => {
  const prices = rows()
  const context = input(prices)
  if (change === 'addition') prices.push(price('l3', 'left'))
  if (change === 'removal') prices.pop()
  if (change === 'version') prices[0].updatedAt = new Date('2026-02-01')
  expect(validateCustomerPriceChoices(buildCustomerPriceChoices(prices, 'left', 'right'), context.decisionContext!.choices)).toBe('changed')
})
test('keeps complete chosen left group even when right is survivor', async () => {
  const context = input()
  await expect(mergeCustomerPrices(context)).resolves.toMatchObject({ moved: 2, deduplicated: 1 })
  expect(context.em.nativeDelete).toHaveBeenCalledWith(CatalogProductPrice, { tenantId: 'tenant', organizationId: 'org', customerId: { $in: ['left', 'right'] }, id: { $in: ['r1'] } })
  expect(context.em.nativeUpdate).toHaveBeenCalledWith(CatalogProductPrice, { tenantId: 'tenant', organizationId: 'org', customerId: 'left' }, expect.objectContaining({ customerId: 'right' }))
})
test('unauthorized conflict returns only generic blocker and never writes', async () => {
  const context = input()
  context.callerHasFeatures = async () => false
  const preview = await preflightCustomerPrices(context)
  expect(preview.choices).toEqual([])
  expect(JSON.stringify(preview)).not.toContain('l1')
  expect(preview.blockers).toHaveLength(1)
  await expect(mergeCustomerPrices(context)).rejects.toMatchObject({ status: 409 })
  expect(context.em.nativeDelete).not.toHaveBeenCalled()
})
test('missing acceptance and stale prices fail before any deletion', async () => {
  const context = input()
  context.decisionContext!.choices = {}
  await expect(mergeCustomerPrices(context)).rejects.toMatchObject({ status: 422 })
  expect(context.em.nativeDelete).not.toHaveBeenCalled()
})
