jest.mock('../../lib/customer-price-lock', () => ({
  lockCatalogPriceCustomers: jest.fn().mockResolvedValue(undefined),
  lockCatalogPriceWrite: jest.fn().mockResolvedValue(undefined),
  writeCatalogPrices: async (_em: unknown, mutate: () => Promise<unknown>) => mutate(),
}))

export {}

import { CatalogOffer, CatalogProductVariant } from '../../data/entities'
import { E } from '#generated/entities.ids.generated'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { AwilixContainer } from 'awilix'
import { PRODUCT_DELETE_NOT_FOUND } from '../../lib/productDeleteNotFound'

const registerCommand = jest.fn()
const emitCatalogQueryIndexEvent = jest.fn().mockResolvedValue(undefined)
const setCustomFieldsIfAny = jest.fn().mockResolvedValue(undefined)
const loadCustomFieldSnapshot = jest.fn().mockResolvedValue({})

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    setCustomFieldsIfAny,
  }
})

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots')
  return {
    ...actual,
    loadCustomFieldSnapshot,
  }
})

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return {
    ...actual,
    emitCatalogQueryIndexEvent,
  }
})

describe('catalog.products.delete', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('identifies a missing product while preserving the HTTP 404 response', async () => {
    jest.isolateModules(() => {
      require('../products')
    })
    const deleteCommand = registerCommand.mock.calls.find(
      ([command]) => command.id === 'catalog.products.delete',
    )?.[0] as CommandHandler<{ id: string }>
    const em = { findOne: jest.fn().mockResolvedValue(null), fork: jest.fn() }
    em.fork.mockReturnValue(em)
    const container = { resolve: jest.fn().mockReturnValue(em) } as unknown as AwilixContainer

    await expect(deleteCommand.execute({ id: 'prod-1' }, { container, auth: null })).rejects.toMatchObject({
      status: 404,
      body: { error: 'Catalog product not found' },
      cause: PRODUCT_DELETE_NOT_FOUND,
    })
  })

  it('emits reindex events for variants when a product is deleted', async () => {
    let deleteCommand: any
    jest.isolateModules(() => {
      require('../products')
      deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.delete')?.[0]
    })
    expect(deleteCommand).toBeDefined()

    const variants = [
      { id: 'variant-1', organizationId: 'org-1', tenantId: 'tenant-1' },
      { id: 'variant-2', organizationId: 'org-1', tenantId: 'tenant-1' },
    ]
    const now = new Date()
    const em = {
      findOne: jest.fn().mockResolvedValue({
        id: 'prod-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        title: 'Test product',
        subtitle: null,
        description: null,
        sku: null,
        handle: null,
        taxRateId: null,
        taxRate: null,
        productType: 'standard',
        statusEntryId: null,
        primaryCurrencyCode: null,
        defaultUnit: null,
        defaultMediaId: null,
        defaultMediaUrl: null,
        weightValue: null,
        weightUnit: null,
        dimensions: null,
        metadata: null,
        isConfigurable: false,
        isActive: true,
        optionSchemaTemplate: null,
        customFieldsetCode: null,
        createdAt: now,
        updatedAt: now,
      }),
      find: jest.fn().mockImplementation((entity) => {
        const name = typeof entity === 'function' ? entity.name : ''
        if (name === CatalogProductVariant.name) return Promise.resolve(variants)
        if (name === CatalogOffer.name) return Promise.resolve([])
        return Promise.resolve([])
      }),
      nativeDelete: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      fork: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    }
    em.fork.mockReturnValue(em)

    const dataEngine = {
      markOrmEntityChange: jest.fn(),
    }
    const stockGuard = jest.fn().mockResolvedValue(undefined)
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        if (token === 'catalogDeleteStockGuard') return stockGuard
        return undefined
      }),
    }
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await deleteCommand.execute({ id: 'prod-1' }, ctx)
    expect(stockGuard).toHaveBeenCalledWith(
      em, 'product', { tenantId: 'tenant-1', organizationId: 'org-1' }, ['variant-1', 'variant-2'],
    )
    expect(stockGuard.mock.invocationCallOrder[0]).toBeGreaterThan(em.begin.mock.invocationCallOrder[0])
    expect(stockGuard.mock.invocationCallOrder[0]).toBeLessThan(em.remove.mock.invocationCallOrder[0])

    expect(emitCatalogQueryIndexEvent).toHaveBeenCalledTimes(variants.length)
    const payloads = emitCatalogQueryIndexEvent.mock.calls.map(([, payload]) => payload)
    expect(payloads).toEqual([
      expect.objectContaining({
        entityType: E.catalog.catalog_product_variant,
        recordId: 'variant-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        action: 'deleted',
      }),
      expect.objectContaining({
        entityType: E.catalog.catalog_product_variant,
        recordId: 'variant-2',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        action: 'deleted',
      }),
    ])
  })

  it('invalidates the offers list cache alias on delete so a stale offers list is not served after the write (#7721)', async () => {
    let deleteCommand: any
    jest.isolateModules(() => {
      require('../products')
      deleteCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.delete')?.[0]
    })
    expect(deleteCommand).toBeDefined()

    const beforeSnapshot = {
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      gtuCodes: [],
      offers: [
        {
          id: 'offer-1',
          channelId: 'channel-1',
          title: 'Existing offer',
          isActive: true,
        },
      ],
      tags: [],
      categoryIds: [],
      custom: null,
    }

    const log = await deleteCommand.buildLog({
      snapshots: { before: beforeSnapshot, children: null },
    })

    expect(log?.context?.cacheAliases).toEqual(
      expect.arrayContaining(['catalog.product', 'catalog.offer']),
    )
  })
})
