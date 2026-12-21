import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PERF_PROFILES } from '../profile'
import { ensurePerfSetup } from '../setup'
import { TEST_SCOPE } from './fixtures'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('../../dictionaries', () => ({
  seedSalesDictionaries: jest.fn().mockResolvedValue(undefined),
  getSalesDictionaryDefinition: jest.fn((kind: string) => ({ key: `sales.${kind}` })),
}))

jest.mock('../../salesChannelsToggleSeed', () => ({
  seedSalesChannelsToggle: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../seeds', () => ({
  seedSalesTaxRates: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../../seed/examples-data', () => ({
  ensureExampleShippingMethods: jest.fn().mockResolvedValue(undefined),
  ensureExamplePaymentMethods: jest.fn().mockResolvedValue(undefined),
}))

describe('sales perfSeed setup', () => {
  it('reads database-generated UUIDs only after em.flush() across sequences, channels, methods, tax rates, and tags', async () => {
    const pending: Array<Record<string, unknown>> = []
    let counter = 0
    const nextUuid = () => {
      counter += 1
      return `10000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
    }

    const em = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      // Mirrors MikroORM defaultRaw: 'gen_random_uuid()' — id is undefined until flush()
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn((record: Record<string, unknown>) => {
        pending.push(record)
      }),
      flush: jest.fn(async () => {
        for (const record of pending) {
          if (!record.id) record.id = nextUuid()
        }
        pending.length = 0
      }),
    } as unknown as EntityManager

    ;(findWithDecryption as jest.MockedFunction<typeof findWithDecryption>).mockResolvedValue([])

    const result = await ensurePerfSetup(em, TEST_SCOPE, PERF_PROFILES['perf-v1'], [], new Date('2026-12-21T12:00:00Z'))

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
    expect(result.sequenceIdsToCreate).toHaveLength(5)
    for (const id of result.sequenceIdsToCreate) expect(id).toMatch(uuidPattern)
    expect(result.refs.channels).toHaveLength(PERF_PROFILES['perf-v1'].channels.length)
    for (const ref of result.refs.channels) expect(ref.id).toMatch(uuidPattern)
    expect(result.refs.shippingMethods).toHaveLength(PERF_PROFILES['perf-v1'].shippingMethods.length)
    for (const ref of result.refs.shippingMethods) expect(ref.id).toMatch(uuidPattern)
    expect(result.refs.deliveryWindows).toHaveLength(PERF_PROFILES['perf-v1'].deliveryWindows.length)
    for (const ref of result.refs.deliveryWindows) expect(ref.id).toMatch(uuidPattern)
    expect(result.refs.paymentMethods).toHaveLength(PERF_PROFILES['perf-v1'].paymentMethods.length)
    for (const ref of result.refs.paymentMethods) expect(ref.id).toMatch(uuidPattern)
    expect(result.refs.taxRates).toHaveLength(PERF_PROFILES['perf-v1'].taxRates.length)
    for (const ref of result.refs.taxRates) expect(ref.id).toMatch(uuidPattern)
    expect(result.refs.tags).toHaveLength(PERF_PROFILES['perf-v1'].tagCount)
    for (const ref of result.refs.tags) expect(ref.id).toMatch(uuidPattern)
  })
})
