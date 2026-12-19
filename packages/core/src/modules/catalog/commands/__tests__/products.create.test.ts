import { LockMode } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { AwilixContainer } from 'awilix'
import { productCreateSchema, productUpdateSchema } from '../../data/validators'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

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
})
