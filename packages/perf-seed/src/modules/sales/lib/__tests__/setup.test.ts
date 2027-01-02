import type { EntityManager } from '@mikro-orm/postgresql'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PERF_PROFILES } from '../profile'
import { buildPlaceholderRefs, ensurePerfSetup, ensurePerfUnits, PERF_UNITS } from '../setup'
import { TEST_SCOPE } from './fixtures'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/core/modules/sales/lib/dictionaries', () => ({
  seedSalesDictionaries: jest.fn().mockResolvedValue(undefined),
  getSalesDictionaryDefinition: jest.fn((kind: string) => ({ key: `sales.${kind}` })),
}))

jest.mock('@open-mercato/core/modules/sales/lib/salesChannelsToggleSeed', () => ({
  seedSalesChannelsToggle: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/sales/lib/seeds', () => ({
  seedSalesTaxRates: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/sales/seed/examples-data', () => ({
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

    const createCalls = (em.create as jest.Mock).mock.calls
    const unitDictionaryCalls = createCalls.filter(([entity, data]) => entity === Dictionary && data.key === 'unit')
    const unitEntryCalls = createCalls.filter(([entity]) => entity === DictionaryEntry)
    expect(unitDictionaryCalls).toHaveLength(1)
    expect(unitEntryCalls.map(([, data]) => data.value)).toEqual(PERF_UNITS.map((unit) => unit.value))
  })

  it('reuses an existing active UoM dictionary, skips present units, and is idempotent on resume', async () => {
    const existingDict = {
      id: 'dict-uom-1',
      key: 'measurement_units',
      tenantId: TEST_SCOPE.tenantId,
      organizationId: TEST_SCOPE.organizationId,
      isActive: true,
      deletedAt: null,
    }
    const existingEntries: Array<Record<string, unknown>> = [
      { id: 'entry-box', dictionary: existingDict, value: 'box', normalizedValue: 'box', label: 'Box (piece)' },
    ]
    const created: Array<{ entity: unknown; data: Record<string, unknown> }> = []
    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === Dictionary ? existingDict : null)),
      find: jest.fn(async (entity: unknown) => (entity === DictionaryEntry ? [...existingEntries] : [])),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const record = { ...data }
        created.push({ entity, data: record })
        return record
      }),
      persist: jest.fn((record: Record<string, unknown>) => {
        if ('normalizedValue' in record) existingEntries.push(record)
      }),
      flush: jest.fn(async () => {}),
    } as unknown as EntityManager

    const now = new Date('2026-12-21T12:00:00Z')
    await ensurePerfUnits(em, TEST_SCOPE, now)

    expect(created.filter((entry) => entry.entity === Dictionary)).toHaveLength(0)
    expect(created.filter((entry) => entry.entity === DictionaryEntry).map((entry) => entry.data.value)).toEqual(['pcs'])
    expect(em.flush).toHaveBeenCalledTimes(1)

    // Second run (--resume) must not create duplicate entries or flush unnecessarily
    created.length = 0
    await ensurePerfUnits(em, TEST_SCOPE, now)
    expect(created).toHaveLength(0)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('reactivates a soft-deleted unit dictionary instead of creating a duplicate key', async () => {
    const softDeletedDict = {
      id: 'dict-unit-deleted',
      key: 'unit',
      tenantId: TEST_SCOPE.tenantId,
      organizationId: TEST_SCOPE.organizationId,
      isActive: false,
      deletedAt: new Date('2026-01-01T00:00:00Z') as Date | null,
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
    const created: Array<{ entity: unknown; data: Record<string, unknown> }> = []
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Dictionary && where.key === 'unit') return softDeletedDict
        return null
      }),
      find: jest.fn(async () => []),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const record = { ...data }
        created.push({ entity, data: record })
        return record
      }),
      persist: jest.fn(),
      flush: jest.fn(async () => {}),
    } as unknown as EntityManager

    const now = new Date('2026-12-21T12:00:00Z')
    await ensurePerfUnits(em, TEST_SCOPE, now)

    expect(softDeletedDict.deletedAt).toBeNull()
    expect(softDeletedDict.isActive).toBe(true)
    expect(created.filter((entry) => entry.entity === Dictionary)).toHaveLength(0)
    expect(created.filter((entry) => entry.entity === DictionaryEntry).map((entry) => entry.data.value)).toEqual(['pcs', 'box'])
  })

  it('keeps placeholder owners aligned with explicit input so dry-run matches live setup', () => {
    const refsWithoutOwners = buildPlaceholderRefs('ns', PERF_PROFILES['perf-v1'], [])
    expect(refsWithoutOwners.owners).toEqual([])

    const explicitOwners = ['10000000-0000-4000-8000-000000000001']
    const refsWithOwners = buildPlaceholderRefs('ns', PERF_PROFILES['perf-v1'], explicitOwners)
    expect(refsWithOwners.owners).toEqual(explicitOwners)
  })
})
