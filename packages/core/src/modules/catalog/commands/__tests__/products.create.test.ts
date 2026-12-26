jest.mock('../../lib/customer-price-lock', () => ({
  lockCatalogPriceCustomers: jest.fn().mockResolvedValue(undefined),
  lockCatalogPriceWrite: jest.fn().mockResolvedValue(undefined),
  writeCatalogPrices: async (_em: unknown, mutate: () => Promise<unknown>) => mutate(),
}))

import { LockMode } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { AwilixContainer } from 'awilix'
import { CatalogProductPrice, CatalogProductVariant } from '../../data/entities'
import { productCreateSchema, productUpdateSchema } from '../../data/validators'

const registerCommand = jest.fn()
const loadCustomFieldSnapshot = jest.fn().mockResolvedValue({})
const invalidateCrudCache = jest.fn().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCache(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots')
  return {
    ...actual,
    loadCustomFieldSnapshot,
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('catalog.products.create', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('refuses undo before removing a product whose variants still have stock', async () => {
    jest.isolateModules(() => { require('../products') })
    const command = registerCommand.mock.calls.find(([handler]) => handler.id === 'catalog.products.create')?.[0] as CommandHandler
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const product = { id: 'product-1', ...scope }
    const variant = { id: 'variant-1', ...scope }
    const em = {
      findOne: jest.fn().mockResolvedValue(product),
      find: jest.fn().mockResolvedValue([variant]),
      begin: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      flush: jest.fn(),
      remove: jest.fn(),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const refusal = new CrudHttpError(409, { error: 'Product still has stock', code: 'product_has_stock' })
    const guard = jest.fn().mockRejectedValue(refusal)
    const container = {
      resolve: (name: string) => name === 'catalogDeleteStockGuard' ? guard : em,
    } as unknown as AwilixContainer

    await expect(command.undo!({
      input: undefined,
      logEntry: { commandPayload: { undo: { after: product } } },
      ctx: { container, auth: { sub: 'user-1', tenantId: scope.tenantId, orgId: scope.organizationId } },
    })).rejects.toBe(refusal)

    expect(em.findOne).toHaveBeenLastCalledWith(expect.anything(), { id: product.id, ...scope }, expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }))
    expect(em.find).toHaveBeenCalledWith(expect.anything(), { product, ...scope }, expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }))
    expect(guard).toHaveBeenCalledWith(em, 'product', scope, [variant.id])
    expect(guard.mock.invocationCallOrder[0]).toBeGreaterThan(em.find.mock.invocationCallOrder[0])
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('removes child variants and prices before deleting the product when undo succeeds after stock is cleared', async () => {
    jest.isolateModules(() => { require('../products') })
    const command = registerCommand.mock.calls.find(([handler]) => handler.id === 'catalog.products.create')?.[0] as CommandHandler
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const product = { id: 'product-1', ...scope, optionSchemaTemplate: null }
    const variant = { id: 'variant-1', ...scope }
    const price = {
      id: 'price-1',
      ...scope,
      product: { id: product.id },
      variant: { id: variant.id },
      offer: null,
      priceKind: { id: 'pk-1', code: 'regular' },
      currencyCode: 'EUR',
      kind: 'regular',
      minQuantity: 1,
      maxQuantity: null,
      unitPriceNet: '10.0000',
      unitPriceGross: '12.3000',
      taxRate: null,
      taxAmount: null,
      channelId: null,
      userId: null,
      userGroupId: null,
      customerId: null,
      customerGroupId: null,
      metadata: null,
      startsAt: null,
      endsAt: null,
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    }
    const removedInOrder: unknown[] = []
    const em = {
      findOne: jest.fn().mockResolvedValue(product),
      find: jest.fn().mockImplementation((entity: unknown) => {
        const name = typeof entity === 'function' ? entity.name : ''
        if (name === CatalogProductVariant.name) return Promise.resolve([variant])
        if (name === CatalogProductPrice.name) return Promise.resolve([price])
        return Promise.resolve([])
      }),
      nativeDelete: jest.fn().mockResolvedValue(1),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      flush: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn((entity: unknown) => { removedInOrder.push(entity) }),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const dataEngine = { markOrmEntityChange: jest.fn(), emitOrmEntityEvent: jest.fn() }
    const guard = jest.fn().mockResolvedValue(undefined)
    const container = {
      resolve: (name: string) => {
        if (name === 'catalogDeleteStockGuard') return guard
        if (name === 'em') return em
        if (name === 'dataEngine') return dataEngine
        return undefined
      },
    } as unknown as AwilixContainer

    await command.undo!({
      input: undefined,
      logEntry: { commandPayload: { undo: { after: product } } },
      ctx: { container, auth: { sub: 'user-1', tenantId: scope.tenantId, orgId: scope.organizationId } },
    })

    expect(guard).toHaveBeenCalledWith(em, 'product', scope, [variant.id])
    expect(em.nativeDelete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ...scope, id: { $in: [price.id] } }),
    )
    expect((em.nativeDelete.mock.calls[0]?.[0] as { name?: string } | undefined)?.name).toBe(CatalogProductPrice.name)
    expect(removedInOrder).toEqual([variant, product])
    expect(em.nativeDelete.mock.invocationCallOrder[0]).toBeLessThan(em.remove.mock.invocationCallOrder[0])
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.price',
      { id: price.id, organizationId: scope.organizationId, tenantId: scope.tenantId },
      scope.tenantId,
      'command:catalog.products.create:undo',
    )
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.variant',
      { id: variant.id, organizationId: scope.organizationId, tenantId: scope.tenantId },
      scope.tenantId,
      'command:catalog.products.create:undo',
    )
  })

  it('accepts listing dates and instants and rejects values that JavaScript would coerce into dates', () => {
    const product = {
      id: '11111111-1111-4111-8111-111111111111', title: 'Product',
      organizationId: '22222222-2222-4222-8222-222222222222', tenantId: '33333333-3333-4333-8333-333333333333',
    }
    for (const schema of [productCreateSchema, productUpdateSchema]) {
      for (const valid of ['2026-10-15', '2026-10-15T12:15:00+02:00', new Date('2026-10-15')]) {
        expect(schema.parse({ ...product, firstListedAt: valid }).firstListedAt).toEqual(new Date(valid))
      }
      for (const invalid of [true, false, 1, ['2026-10-15'], '2026-02-31']) {
        expect(schema.safeParse({ ...product, firstListedAt: invalid }).success).toBe(false)
      }
    }
  })

  it.each([null, undefined])('preserves firstListedAt %s during creation', async (firstListedAt) => {
    let createCommand: unknown
    jest.isolateModules(() => {
      require('../products')
      createCommand = registerCommand.mock.calls.find(([command]) => command.id === 'catalog.products.create')?.[0]
    })
    const stopAfterCreate = new Error('stop after create')
    const create = jest.fn((_entity: unknown, _payload: Record<string, unknown>) => {
      throw stopAfterCreate
    })
    const em = { create, fork: jest.fn() }
    em.fork.mockReturnValue(em)
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const tenantId = '33333333-3333-4333-8333-333333333333'
    const context = {
      container: { resolve: jest.fn(() => em) },
      auth: { tenantId, orgId: organizationId },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    const command = createCommand as { execute: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown> }

    await expect(command.execute({ title: 'Product', organizationId, tenantId, firstListedAt }, context)).rejects.toBe(stopAfterCreate)
    const payload = create.mock.calls[0][1]
    expect(payload.firstListedAt).toEqual(firstListedAt === undefined ? payload.createdAt : null)
  })

  it('invalidates the offers list cache alias on create so a stale offers list is not served after the write (#7721)', async () => {
    let createCommand: any
    jest.isolateModules(() => {
      require('../products')
      createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.create')?.[0]
    })
    expect(createCommand).toBeDefined()

    const afterSnapshot = {
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      gtuCodes: [],
      offers: [
        {
          id: 'offer-1',
          channelId: 'channel-1',
          title: 'New offer',
          isActive: true,
        },
      ],
      tags: [],
      categoryIds: [],
      custom: null,
    }

    const log = await createCommand.buildLog({
      result: { productId: afterSnapshot.id },
      snapshots: { after: afterSnapshot },
    })

    expect(log?.context?.cacheAliases).toEqual(
      expect.arrayContaining(['catalog.product', 'catalog.offer']),
    )
  })

  it('preserves existing option codes and rejects 32,000-dash legacy metadata option titles quickly (#13925)', async () => {
    let createCommand: any
    jest.isolateModules(() => {
      require('../products')
      createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.create')?.[0]
    })
    expect(createCommand).toBeDefined()

    const organizationId = '22222222-2222-4222-8222-222222222222'
    const tenantId = '33333333-3333-4333-8333-333333333333'
    const stopAfterTemplate = new Error('stop after template')
    let capturedSchema: any = null
    const em = {
      create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => {
        if (payload.schema) {
          capturedSchema = payload.schema
          throw stopAfterTemplate
        }
        return payload
      }),
      findOne: jest.fn().mockResolvedValue(null),
      persist: jest.fn(),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const context = {
      container: { resolve: jest.fn(() => em) },
      auth: { tenantId, orgId: organizationId },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const start = performance.now()
    await expect(
      createCommand.execute(
        {
          title: 'Product',
          organizationId,
          tenantId,
          metadata: {
            optionSchema: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
          },
        },
        context,
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ['metadata', 'optionSchema', 0, 'title'] }),
      ]),
    })
    expect(performance.now() - start).toBeLessThan(100)
    expect(em.create).not.toHaveBeenCalled()

    await expect(
      createCommand.execute(
        {
          title: 'Product',
          organizationId,
          tenantId,
          metadata: {
            optionSchema: [
              {
                title: '  --Shirt Color--  ',
                values: [{ label: 'Dark Blue' }, { label: 'a---b' }, { label: 'Foo_Bar' }],
              },
            ],
          },
        },
        context,
      ),
    ).rejects.toBe(stopAfterTemplate)

    expect(capturedSchema).toEqual({
      version: 1,
      options: [
        {
          code: 'shirt-color',
          label: '--Shirt Color--',
          description: null,
          inputType: 'select',
          isRequired: false,
          isMultiple: false,
          choices: [
            { code: 'dark-blue', label: 'Dark Blue' },
            { code: 'a---b', label: 'a---b' },
            { code: 'foo-bar', label: 'Foo_Bar' },
          ],
        },
      ],
    })
  })
})
