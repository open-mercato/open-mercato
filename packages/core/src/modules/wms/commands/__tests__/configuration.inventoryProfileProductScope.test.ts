/** @jest-environment node */

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, filters: unknown) => Promise<unknown> },
    entity: unknown,
    filters: unknown,
  ) => em.findOne(entity, filters),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const profileId = '33333333-3333-4333-8333-333333333333'
const existingProductId = '44444444-4444-4444-8444-444444444444'
const productId = '55555555-5555-4555-8555-555555555555'
const variantId = '66666666-6666-4666-8666-666666666666'
const userId = '77777777-7777-4777-8777-777777777777'

function buildContext({
  products = [],
  storedVariantId = null,
}: {
  products?: Array<{ id: string }>
  storedVariantId?: string | null
} = {}) {
  const record = {
    id: profileId,
    organizationId,
    tenantId,
    catalogProductId: existingProductId,
    catalogVariantId: storedVariantId,
    defaultUom: 'pc',
  }
  const execute = jest.fn().mockResolvedValue(products)
  const flush = jest.fn().mockResolvedValue(undefined)
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: { id?: string }) => filters.id === profileId ? record : null),
    getConnection: () => ({ execute }),
    create: jest.fn((_entity: unknown, fields: Record<string, unknown>) => ({ id: profileId, ...fields })),
    persist: jest.fn(() => ({ flush })),
    flush,
  }
  const ctx = {
    auth: { sub: userId, tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId,
    container: {
      resolve(name: string) {
        if (name === 'em') return { fork: () => em }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        throw new Error(`[internal] Unexpected resolution of ${name}`)
      },
    },
  } as unknown as CommandRuntimeContext
  return { ctx, em, record, execute }
}

function getHandler(operation: 'create' | 'update' | 'delete') {
  const handler = commandRegistry.get(`wms.inventoryProfiles.${operation}`)
  if (!handler) throw new Error(`[internal] Inventory profile ${operation} is not registered`)
  return handler
}

const createInput = { organizationId, tenantId, catalogProductId: productId, defaultUom: 'pc', defaultStrategy: 'fifo' }
const productRefusal = {
  status: 422,
  body: { fieldErrors: { catalogProductId: 'wms.validation.inventoryProfile.productNotFound' } },
}

describe('product-level WMS inventory profiles', () => {
  beforeAll(async () => {
    await import('../configuration')
  })

  it('checks product existence within the profile scope before creating a profile', async () => {
    const { ctx, em, execute } = buildContext({ products: [{ id: productId }] })

    await expect(getHandler('create').execute(createInput, ctx)).resolves.toEqual({ profileId })
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null'),
      [productId, organizationId, tenantId],
    )
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ catalogProductId: productId, catalogVariantId: null }))
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses a product missing from the scope without persisting the profile', async () => {
    const { ctx, em } = buildContext()

    await expect(getHandler('create').execute(createInput, ctx)).rejects.toMatchObject(productRefusal)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    { patch: { catalogProductId: productId }, storedVariantId: null, targetId: productId },
    { patch: { catalogVariantId: null }, storedVariantId: variantId, targetId: existingProductId },
  ])('refuses a new product-level reference missing from the scope', async ({ patch, storedVariantId, targetId }) => {
    const { ctx, em, record, execute } = buildContext({ storedVariantId })
    const original = { ...record }

    await expect(getHandler('update').execute({ id: profileId, ...patch, defaultUom: 'box' }, ctx)).rejects.toMatchObject(productRefusal)
    expect(execute).toHaveBeenCalledWith(expect.any(String), [targetId, organizationId, tenantId])
    expect(record).toEqual(original)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each(['update', 'delete'] as const)('rejects undo of %s when it would restore a missing product', async (operation) => {
    const { ctx, em, record, execute } = buildContext()
    const before = { ...record, catalogProductId: productId }
    const original = { ...record }

    await expect(getHandler(operation).undo?.({
      ctx,
      input: { id: profileId },
      logEntry: { commandPayload: { undo: { before } } },
      undoToken: 'profile-undo',
    })).rejects.toMatchObject(productRefusal)

    expect(execute).toHaveBeenCalledWith(expect.any(String), [productId, organizationId, tenantId])
    expect(record).toEqual(original)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('preserves ordinary edits to a profile whose product reference has not changed', async () => {
    const { ctx, em, record, execute } = buildContext()

    await expect(getHandler('update').execute({ id: profileId, catalogProductId: existingProductId, defaultUom: 'box' }, ctx)).resolves.toEqual({ profileId })
    expect(execute).not.toHaveBeenCalled()
    expect(record.defaultUom).toBe('box')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
