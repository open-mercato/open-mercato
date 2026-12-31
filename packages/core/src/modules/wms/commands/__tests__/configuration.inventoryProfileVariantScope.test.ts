/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    emInstance: { findOne: (entity: unknown, filters: unknown) => Promise<unknown> },
    entity: unknown,
    filters: unknown,
  ) => emInstance.findOne(entity, filters),
}))

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return {
    ...actual,
    emitWmsEvent: jest.fn().mockResolvedValue(undefined),
  }
})

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PRODUCT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PRODUCT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const VARIANT_OF_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const VARIANT_OF_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const PROFILE_ID = '77777777-7777-4777-8777-777777777777'

const variantProducts: Record<string, string> = {
  [VARIANT_OF_A]: PRODUCT_A,
  [VARIANT_OF_B]: PRODUCT_B,
}

type ProfileRecord = {
  id: string
  tenantId: string
  organizationId: string
  catalogProductId: string
  catalogVariantId: string | null
  defaultUom: string
  defaultStrategy: string
  reorderPoint: string
  safetyStock: string
  deletedAt: Date | null
}

function buildCtx(existing: ProfileRecord | null = null) {
  const execute = jest.fn(async (_sql: string, params: unknown[]) => {
    if (params[1] !== ORG || params[2] !== TENANT) return []
    const productId = variantProducts[String(params[0]).toLowerCase()]
    return productId ? [{ product_id: productId }] : []
  })
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: Record<string, unknown>) =>
      existing && filters.id === existing.id ? existing : null,
    ),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: PROFILE_ID, ...data })),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
    flush: jest.fn(async () => undefined),
    getConnection: () => ({ execute }),
  }
  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as unknown as CommandRuntimeContext
  return { ctx, em, execute }
}

function existingProfile(overrides: Partial<ProfileRecord> = {}): ProfileRecord {
  return {
    id: PROFILE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    catalogProductId: PRODUCT_A,
    catalogVariantId: VARIANT_OF_A,
    defaultUom: 'pcs',
    defaultStrategy: 'fifo',
    reorderPoint: '5',
    safetyStock: '2',
    deletedAt: null,
    ...overrides,
  }
}

async function expectVariantMismatch(promise: unknown) {
  const error = await Promise.resolve(promise).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(CrudHttpError)
  expect((error as CrudHttpError).status).toBe(422)
  expect((error as CrudHttpError).body).toMatchObject({
    fieldErrors: { catalogVariantId: expect.any(String) },
  })
}

describe('WMS inventory profile variant/product pairing', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  const baseInput = {
    tenantId: TENANT,
    organizationId: ORG,
    defaultUom: 'pcs',
    defaultStrategy: 'fifo',
  }

  it('rejects creating a profile whose variant belongs to a different product', async () => {
    const { ctx, em } = buildCtx()
    const handler = commandRegistry.get('wms.inventoryProfiles.create')!

    await expectVariantMismatch(
      handler.execute({ ...baseInput, catalogProductId: PRODUCT_A, catalogVariantId: VARIANT_OF_B }, ctx),
    )
    expect(em.create).not.toHaveBeenCalled()
  })

  it('rejects creating a profile for an unknown variant', async () => {
    const { ctx, em } = buildCtx()
    const handler = commandRegistry.get('wms.inventoryProfiles.create')!

    await expectVariantMismatch(
      handler.execute(
        { ...baseInput, catalogProductId: PRODUCT_A, catalogVariantId: '88888888-8888-4888-8888-888888888888' },
        ctx,
      ),
    )
    expect(em.create).not.toHaveBeenCalled()
  })

  it('creates a profile when the variant belongs to the product', async () => {
    const { ctx, em, execute } = buildCtx()
    const handler = commandRegistry.get('wms.inventoryProfiles.create')!

    const result = await handler.execute(
      { ...baseInput, catalogProductId: PRODUCT_A, catalogVariantId: VARIANT_OF_A },
      ctx,
    )

    expect(result).toEqual({ profileId: PROFILE_ID })
    expect(execute).toHaveBeenCalledWith(expect.any(String), [VARIANT_OF_A, ORG, TENANT])
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ catalogProductId: PRODUCT_A, catalogVariantId: VARIANT_OF_A }),
    )
  })

  it('accepts the pair when ids differ only in letter case', async () => {
    const { ctx, em } = buildCtx()
    const handler = commandRegistry.get('wms.inventoryProfiles.create')!

    const result = await handler.execute(
      { ...baseInput, catalogProductId: PRODUCT_A.toUpperCase(), catalogVariantId: VARIANT_OF_A.toUpperCase() },
      ctx,
    )

    expect(result).toEqual({ profileId: PROFILE_ID })
    expect(em.create).toHaveBeenCalled()
  })

  it('rejects updating a profile to a variant of a different product', async () => {
    const record = existingProfile()
    const { ctx, em } = buildCtx(record)
    const handler = commandRegistry.get('wms.inventoryProfiles.update')!

    await expectVariantMismatch(handler.execute({ id: PROFILE_ID, catalogVariantId: VARIANT_OF_B }, ctx))
    expect(record.catalogVariantId).toBe(VARIANT_OF_A)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects updating only the product when the stored variant belongs to the old product', async () => {
    const record = existingProfile()
    const { ctx, em } = buildCtx(record)
    const handler = commandRegistry.get('wms.inventoryProfiles.update')!

    await expectVariantMismatch(handler.execute({ id: PROFILE_ID, catalogProductId: PRODUCT_B }, ctx))
    expect(record.catalogProductId).toBe(PRODUCT_A)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('keeps an existing profile editable when its product and variant are re-sent unchanged', async () => {
    const record = existingProfile({ catalogVariantId: VARIANT_OF_B })
    const { ctx, execute } = buildCtx(record)
    const handler = commandRegistry.get('wms.inventoryProfiles.update')!

    await handler.execute(
      {
        id: PROFILE_ID,
        catalogProductId: PRODUCT_A.toUpperCase(),
        catalogVariantId: VARIANT_OF_B.toUpperCase(),
        reorderPoint: 9,
      },
      ctx,
    )

    expect(execute).not.toHaveBeenCalled()
    expect(record.reorderPoint).toBe('9')
  })
})
