jest.mock('../../lib/customer-price-lock', () => ({
  lockCatalogPriceCustomers: jest.fn().mockResolvedValue(undefined),
  lockCatalogPriceWrite: jest.fn().mockResolvedValue(undefined),
  writeCatalogPrices: async (_em: unknown, mutate: () => Promise<unknown>) => mutate(),
}))

export {}

import { CatalogOffer, CatalogOptionSchemaTemplate, CatalogProductCategoryAssignment } from '../../data/entities'

const registerCommand = jest.fn()
const findWithDecryption = jest.fn().mockImplementation(async (...args: unknown[]) => {
  const ctx = (findWithDecryption as unknown as Record<string, unknown>).__ctx as { events: string[] } | undefined
  ctx?.events.push('findWithDecryption')
  return []
})
const findOneWithDecryption = jest.fn().mockResolvedValue(null)

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('catalog.products.update', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('flushes product changes before syncing relations and writes custom fields before commit', async () => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const events: string[] = []
    ;(findWithDecryption as unknown as Record<string, unknown>).__ctx = { events }

    const record = {
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      title: 'Old title',
      subtitle: null,
      description: null,
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      weightValue: null,
      weightUnit: null,
      dimensions: null,
      metadata: null,
      customFieldsetCode: null,
      optionSchemaTemplate: null,
      isConfigurable: false,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const em = {
      findOne: jest.fn().mockImplementation(async () => {
        events.push('findOne')
        return record
      }),
      find: jest.fn().mockImplementation(async (entity: unknown) => {
        const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
        events.push(`find:${name}`)
        return []
      }),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      remove: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn().mockImplementation(async () => {
        events.push('flush')
      }),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockImplementation(async () => {
        events.push('commit')
      }),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
      setCustomFields: jest.fn().mockImplementation(async () => {
        events.push('setCustomFields')
      }),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    }

    const ctx = {
      container,
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    findOneWithDecryption.mockResolvedValue(record)

    await (updateCommand as { execute: (payload: Record<string, unknown>, ctx: unknown) => Promise<void> }).execute(
      {
        id: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        tenantId: '33333333-3333-4333-8333-333333333333',
        title: 'New title',
        offers: [],
        categoryIds: [],
        tags: [],
        cf_label: 'New label',
      },
      ctx
    )

    const firstFlush = events.indexOf('flush')
    const firstFind = events.findIndex((entry) => entry.startsWith('find:'))
    const firstFindWithDecryption = events.indexOf('findWithDecryption')

    expect(firstFlush).toBeGreaterThan(-1)
    expect(firstFind).toBeGreaterThan(-1)
    expect(firstFlush).toBeLessThan(firstFind)
    expect(firstFlush).toBeLessThan(firstFindWithDecryption)
    const offerLookup = findWithDecryption.mock.calls.find(([, entity]) => entity.name === CatalogOffer.name)
    expect(offerLookup).toEqual([
      em,
      expect.any(Function),
      { product: record.id, tenantId: record.tenantId, organizationId: record.organizationId },
      {},
      expect.objectContaining({ tenantId: record.tenantId, organizationId: record.organizationId }),
    ])
    expect(events).toContain(`find:${CatalogProductCategoryAssignment.name}`)
    expect(dataEngine.setCustomFields).toHaveBeenCalledWith({
      entityId: 'catalog:catalog_product',
      recordId: record.id,
      tenantId: record.tenantId,
      organizationId: record.organizationId,
      values: { label: 'New label' },
      transactionalEm: em,
      notify: false,
    })
    expect(events.indexOf('setCustomFields')).toBeLessThan(events.indexOf('commit'))
  })

  it('looks up an inline option schema template on the forked em, not the em with pending scalar changes', async () => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const record = {
      id: '11111111-1111-4111-8111-111111111113',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      title: 'Old title',
      subtitle: null,
      description: null,
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      weightValue: null,
      weightUnit: null,
      dimensions: null,
      metadata: null,
      customFieldsetCode: null,
      optionSchemaTemplate: null,
      isConfigurable: false,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const lookupEm = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      persist: jest.fn(),
    }

    const em = {
      findOne: jest.fn().mockResolvedValue(record),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      remove: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn().mockReturnValue(lookupEm),
    }

    const containerEm = {
      fork: jest.fn().mockReturnValue(em),
    }

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return containerEm
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    }

    const ctx = {
      container,
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    findOneWithDecryption.mockResolvedValue(record)

    await (updateCommand as { execute: (payload: Record<string, unknown>, ctx: unknown) => Promise<void> }).execute(
      {
        id: '11111111-1111-4111-8111-111111111113',
        organizationId: '22222222-2222-4222-8222-222222222222',
        tenantId: '33333333-3333-4333-8333-333333333333',
        title: 'New title',
        optionSchema: {
          options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [] }],
        },
        offers: [],
        categoryIds: [],
        tags: [],
      },
      ctx
    )

    expect(record.title).toBe('New title')
    const lookupCall = lookupEm.findOne.mock.calls.find(
      ([entity]) => (entity as { name?: string })?.name === CatalogOptionSchemaTemplate.name,
    )
    expect(lookupCall).toBeDefined()
    expect(lookupCall?.[1]).toEqual(
      expect.objectContaining({ organizationId: record.organizationId, tenantId: record.tenantId }),
    )
    const emLookupCall = em.findOne.mock.calls.find(
      ([entity]) => (entity as { name?: string })?.name === CatalogOptionSchemaTemplate.name,
    )
    expect(emLookupCall).toBeUndefined()
  })

  it.each([
    [{}, 'Existing description'],
    [{ description: null }, null],
    [{ description: '' }, ''],
    [{ description: '   ' }, ''],
    [{ description: '  New description  ' }, 'New description'],
  ])('applies description patch %j and returns the fresh updatedAt', async (patch, expectedDescription) => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const fixedUpdatedAt = new Date('2026-01-01T00:00:00.000Z')
    const record = {
      id: '11111111-1111-4111-8111-111111111113',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      title: 'Old title',
      subtitle: null,
      description: 'Existing description',
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      weightValue: null,
      weightUnit: null,
      dimensions: null,
      metadata: null,
      customFieldsetCode: null,
      optionSchemaTemplate: null,
      isConfigurable: false,
      isActive: true,
      createdAt: new Date(),
      updatedAt: fixedUpdatedAt,
    }

    const em = {
      findOne: jest.fn().mockResolvedValue(record),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      remove: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    }

    const ctx = {
      container,
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    findOneWithDecryption.mockResolvedValue(record)

    const result = await (
      updateCommand as {
        execute: (
          payload: Record<string, unknown>,
          ctx: unknown,
        ) => Promise<{ productId: string; updatedAt: string }>
      }
    ).execute(
      {
        id: '11111111-1111-4111-8111-111111111113',
        organizationId: '22222222-2222-4222-8222-222222222222',
        tenantId: '33333333-3333-4333-8333-333333333333',
        title: 'New title',
        ...patch,
        offers: [],
        categoryIds: [],
        tags: [],
      },
      ctx,
    )

    expect(record.title).toBe('New title')
    expect(record.description).toBe(expectedDescription)
    expect(em.flush).toHaveBeenCalled()
    expect(result).toEqual({
      productId: '11111111-1111-4111-8111-111111111113',
      updatedAt: fixedUpdatedAt.toISOString(),
    })
  })

  it('rejects clearing base unit when default sales unit is configured', async () => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const record = {
      id: '11111111-1111-4111-8111-111111111112',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      title: 'Old title',
      subtitle: null,
      description: null,
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: 'm2',
      defaultSalesUnit: 'pkg',
      defaultSalesUnitQuantity: '1',
      uomRoundingScale: 4,
      uomRoundingMode: 'half_up',
      unitPriceEnabled: false,
      unitPriceReferenceUnit: null,
      unitPriceBaseQuantity: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      weightValue: null,
      weightUnit: null,
      dimensions: null,
      metadata: null,
      customFieldsetCode: null,
      optionSchemaTemplate: null,
      isConfigurable: false,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const em = {
      findOne: jest.fn().mockResolvedValue(record),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      remove: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    }

    const ctx = {
      container,
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    findOneWithDecryption.mockResolvedValue(record)

    await expect(
      (updateCommand as { execute: (payload: Record<string, unknown>, ctx: unknown) => Promise<void> }).execute(
        {
          id: '11111111-1111-4111-8111-111111111112',
          organizationId: '22222222-2222-4222-8222-222222222222',
          tenantId: '33333333-3333-4333-8333-333333333333',
          defaultUnit: null,
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'uom.default_unit_missing' },
    })
  })

  it('preserves categories and tags when a partial update omits them', async () => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const categoryAssignment = {
      id: 'cat-assignment-1',
      category: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    }
    const tagAssignment = {
      id: 'tag-assignment-1',
      tag: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    }
    const record = {
      id: '11111111-1111-4111-8111-111111111113',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      title: 'Old title',
      subtitle: null,
      description: null,
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'simple',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: null,
      defaultSalesUnit: null,
      defaultSalesUnitQuantity: null,
      uomRoundingScale: null,
      uomRoundingMode: null,
      unitPriceEnabled: false,
      unitPriceReferenceUnit: null,
      unitPriceBaseQuantity: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      weightValue: null,
      weightUnit: null,
      dimensions: null,
      metadata: null,
      customFieldsetCode: null,
      optionSchemaTemplate: null,
      isConfigurable: false,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const em = {
      findOne: jest.fn().mockResolvedValue(record),
      find: jest.fn().mockImplementation(async (entity: unknown) => {
        const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
        if (name === CatalogProductCategoryAssignment.name) return [categoryAssignment]
        return []
      }),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((_entity: unknown, payload: unknown) => payload),
      remove: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    }

    const ctx = {
      container,
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    findOneWithDecryption.mockResolvedValue(record)
    findWithDecryption.mockResolvedValue([tagAssignment])

    await (updateCommand as { execute: (payload: Record<string, unknown>, ctx: unknown) => Promise<void> }).execute(
      {
        id: '11111111-1111-4111-8111-111111111113',
        organizationId: '22222222-2222-4222-8222-222222222222',
        tenantId: '33333333-3333-4333-8333-333333333333',
        title: 'New title',
        defaultMediaId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      },
      ctx,
    )

    expect(em.remove).not.toHaveBeenCalledWith(categoryAssignment)
    expect(em.remove).not.toHaveBeenCalledWith(tagAssignment)
  })

  it('invalidates the offers list cache alias on update so a stale offers list is not served after the write (#7721)', async () => {
    let updateCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const baseSnapshot = {
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      gtuCodes: [],
      offers: [],
      tags: [],
      categoryIds: [],
      custom: null,
    }

    const log = await (
      updateCommand as {
        buildLog: (args: {
          snapshots: { before?: unknown; after?: unknown }
        }) => Promise<{ context?: { cacheAliases?: string[] } } | null>
      }
    ).buildLog({
      snapshots: {
        before: baseSnapshot,
        after: {
          ...baseSnapshot,
          offers: [
            {
              id: 'offer-1',
              channelId: 'channel-1',
              title: 'New offer',
              isActive: true,
            },
          ],
        },
      },
    })

    expect(log?.context?.cacheAliases).toEqual(
      expect.arrayContaining(['catalog.offer']),
    )
  })

  it('rejects 32,000-dash legacy metadata option titles before acquiring the row lock (#13925)', async () => {
    let updateCommand: any
    jest.isolateModules(() => {
      require('../products')
      updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
    })
    expect(updateCommand).toBeDefined()

    const em = {
      findOne: jest.fn(),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const dataEngine = { markOrmEntityChange: jest.fn(), setCustomFields: jest.fn() }
    const ctx = {
      container: {
        resolve: jest.fn((token: string) => {
          if (token === 'em') return em
          if (token === 'dataEngine') return dataEngine
          return undefined
        }),
      },
      auth: {
        sub: 'user-1',
        tenantId: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
      },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const start = performance.now()
    await expect(
      updateCommand.execute(
        {
          id: '11111111-1111-4111-8111-111111111111',
          metadata: {
            option_schema: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
          },
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ['metadata', 'option_schema', 0, 'title'] }),
      ]),
    })
    expect(performance.now() - start).toBeLessThan(100)
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
