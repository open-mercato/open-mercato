export {}

import {
  CatalogOptionSchemaTemplate,
  CatalogProduct,
} from '../../data/entities'

const registerCommand = jest.fn()
const findWithDecryption = jest.fn().mockResolvedValue([])
const findOneWithDecryption = jest.fn().mockResolvedValue(null)
const invalidateCrudCache = jest.fn().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCache(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

type AnyCommand = {
  id: string
  execute: (payload: Record<string, unknown>, ctx: unknown, redoLogEntry?: unknown) => Promise<Record<string, unknown>>
  undo?: (args: { logEntry: unknown; ctx: unknown }) => Promise<void>
  redo?: (args: { input: Record<string, unknown>; ctx: unknown; logEntry: unknown }) => Promise<Record<string, unknown>>
}

function loadCommands(): {
  createCommand: AnyCommand
  updateCommand: AnyCommand
} {
  let createCommand: AnyCommand | undefined
  let updateCommand: AnyCommand | undefined
  jest.isolateModules(() => {
    require('../products')
    createCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.create')?.[0]
    updateCommand = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
  })
  if (!createCommand || !updateCommand) {
    throw new Error('Failed to load catalog product commands')
  }
  return { createCommand, updateCommand }
}

const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111'
const SHARED_TEMPLATE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OWNED_TEMPLATE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function makeProductRecord(optionSchemaTemplate: Record<string, unknown> | null) {
  return {
    id: PRODUCT_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    title: 'Original Product',
    subtitle: null,
    description: null,
    sku: null,
    handle: null,
    taxRateId: null,
    taxRate: null,
    productType: 'configurable',
    statusEntryId: null,
    primaryCurrencyCode: null,
    defaultUnit: null,
    defaultSalesUnit: null,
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
    optionSchemaTemplate,
    isConfigurable: true,
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function makeHarness(options: {
  record?: Record<string, unknown>
  existingTemplates?: Array<Record<string, unknown>>
  otherProductUsageCount?: number
  onPopulate?: (target: Record<string, unknown>, fields: string[]) => void
}) {
  const existingTemplates = [...(options.existingTemplates ?? [])]
  const createdTemplates: Array<Record<string, unknown>> = []
  const persistedEntities: Array<Record<string, unknown>> = []
  const populateCalls: Array<{ fields: string[]; titleAtCall: unknown }> = []

  const lookupEm = {
    findOne: jest.fn().mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      if (name === CatalogOptionSchemaTemplate.name) {
        return (
          existingTemplates.find((tpl) => {
            if (where.code && tpl.code !== where.code) return false
            if (where.id && typeof where.id === 'string' && tpl.id !== where.id) return false
            if (
              where.id &&
              typeof where.id === 'object' &&
              '$ne' in where.id &&
              tpl.id === (where.id as { $ne: string }).$ne
            ) {
              return false
            }
            if (where.organizationId && tpl.organizationId !== where.organizationId) return false
            if (where.tenantId && tpl.tenantId !== where.tenantId) return false
            return true
          }) ?? null
        )
      }
      return null
    }),
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockImplementation(async (entity: unknown) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      if (name === CatalogProduct.name) {
        return options.otherProductUsageCount ?? 0
      }
      return 0
    }),
  }

  const em = {
    findOne: jest.fn().mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      if (name === CatalogOptionSchemaTemplate.name) {
        return lookupEm.findOne(entity, where)
      }
      return options.record ?? null
    }),
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockImplementation(async (entity: unknown, where: Record<string, unknown>) =>
      lookupEm.count(entity, where),
    ),
    populate: jest.fn().mockImplementation(async (target: Record<string, unknown>, fields: string[]) => {
      populateCalls.push({ fields, titleAtCall: target.title })
      options.onPopulate?.(target, fields)
      return target
    }),
    getReference: jest.fn().mockImplementation((_entity: unknown, id: string) => ({ id })),
    create: jest.fn().mockImplementation((entity: unknown, payload: Record<string, unknown>) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      const instance = { ...payload }
      if (name === CatalogOptionSchemaTemplate.name) {
        createdTemplates.push(instance)
        existingTemplates.push(instance)
      }
      return instance
    }),
    remove: jest.fn(),
    persist: jest.fn().mockImplementation((entity: Record<string, unknown>) => {
      persistedEntities.push(entity)
    }),
    flush: jest.fn().mockResolvedValue(undefined),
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
    setCustomFields: jest.fn(),
  }

  const eventBus = {
    emitEvent: jest.fn().mockResolvedValue(undefined),
  }

  const ctx = {
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return containerEm
        if (token === 'dataEngine') return dataEngine
        if (token === 'eventBus') return eventBus
        return undefined
      }),
    },
    auth: {
      sub: 'employee-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  }

  return {
    em,
    lookupEm,
    ctx,
    existingTemplates,
    createdTemplates,
    persistedEntities,
    populateCalls,
    eventBus,
  }
}

describe('catalog.products optionSchema template ownership isolation (#13983)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
    findWithDecryption.mockResolvedValue([])
    findOneWithDecryption.mockResolvedValue(null)
  })

  it('forks a product-owned copy and leaves a shared (admin) template untouched on update', async () => {
    const { updateCommand } = loadCommands()
    const sharedTemplate = {
      id: SHARED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Shared Apparel Sizes',
      code: 'shared-apparel-sizes',
      description: 'Shared admin template',
      schema: {
        version: 1,
        name: 'Shared Apparel Sizes',
        options: [
          {
            code: 'size',
            label: 'Size',
            inputType: 'select',
            choices: [
              { code: 's', label: 'S' },
              { code: 'm', label: 'M' },
            ],
          },
        ],
      },
      metadata: null,
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(sharedTemplate)
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [sharedTemplate],
      otherProductUsageCount: 0,
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        optionSchema: {
          name: 'Changed',
          options: [
            {
              code: 'x',
              label: 'X',
              inputType: 'select',
              choices: [{ code: 'v1', label: 'V1' }],
            },
          ],
        },
      },
      ctx,
    )

    // Shared template must remain untouched
    expect(sharedTemplate.name).toBe('Shared Apparel Sizes')
    expect(sharedTemplate.code).toBe('shared-apparel-sizes')
    expect(sharedTemplate.description).toBe('Shared admin template')
    expect(sharedTemplate.schema.options).toHaveLength(1)
    expect(sharedTemplate.schema.options[0].code).toBe('size')

    // Product must now point to a newly created product-owned copy
    expect(createdTemplates).toHaveLength(1)
    const copy = createdTemplates[0]
    expect(copy.id).toEqual(expect.any(String))
    expect(copy.id).not.toBe(SHARED_TEMPLATE_ID)
    expect(copy.metadata).toEqual({ source: 'product' })
    expect(copy.name).toBe('Changed')
    expect(record.optionSchemaTemplate).toBe(copy)
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      ctx.container,
      'catalog.optionschema',
      expect.objectContaining({ id: copy.id, organizationId: ORG_ID, tenantId: TENANT_ID }),
      TENANT_ID,
      'command:catalog.products.update',
    )
  })

  it('forks a product-owned copy when a product-owned template is also referenced by another non-deleted product', async () => {
    const { updateCommand } = loadCommands()
    const sharedOwnedTemplate = {
      id: OWNED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Product Template Used By Two',
      code: 'product-template-used-by-two',
      description: null,
      schema: {
        version: 1,
        options: [{ code: 'color', label: 'Color', inputType: 'select', choices: [] }],
      },
      metadata: { source: 'product' },
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(sharedOwnedTemplate)
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, lookupEm, ctx } = makeHarness({
      record,
      existingTemplates: [sharedOwnedTemplate],
      otherProductUsageCount: 1,
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        optionSchema: {
          name: 'Forked Copy',
          options: [{ code: 'material', label: 'Material', inputType: 'select', choices: [] }],
        },
      },
      ctx,
    )

    const productCountCall = lookupEm.count.mock.calls.find(
      ([entity]) => (entity as { name?: string })?.name === CatalogProduct.name,
    )
    expect(productCountCall?.[1]).toEqual({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      optionSchemaTemplate: OWNED_TEMPLATE_ID,
      id: { $ne: PRODUCT_ID },
      deletedAt: null,
    })
    expect(sharedOwnedTemplate.name).toBe('Product Template Used By Two')
    expect(sharedOwnedTemplate.schema.options[0].code).toBe('color')
    expect(createdTemplates).toHaveLength(1)
    expect(createdTemplates[0].id).not.toBe(OWNED_TEMPLATE_ID)
    expect(createdTemplates[0].metadata).toEqual({ source: 'product' })
    expect(record.optionSchemaTemplate).toBe(createdTemplates[0])
  })

  it('edits an exclusively product-owned template in place after populating it before scalar mutations', async () => {
    const { updateCommand } = loadCommands()
    const exclusiveOwnedTemplate = {
      id: OWNED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Exclusive Schema',
      code: 'exclusive-schema-11111111',
      description: 'Original desc',
      schema: {
        version: 1,
        options: [{ code: 'color', label: 'Color', inputType: 'select', choices: [] }],
      },
      metadata: { source: 'product' },
      isActive: true,
      deletedAt: null,
    }
    // Simulate uninitialized MikroORM reference proxy initially holding only id
    const record = makeProductRecord({ id: OWNED_TEMPLATE_ID })
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, populateCalls, ctx } = makeHarness({
      record,
      existingTemplates: [exclusiveOwnedTemplate],
      otherProductUsageCount: 0,
      onPopulate: (target) => {
        target.optionSchemaTemplate = exclusiveOwnedTemplate
      },
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        title: 'Renamed Product',
        optionSchema: {
          name: 'Exclusive Schema Updated',
          options: [
            {
              code: 'color',
              label: 'Color',
              inputType: 'select',
              choices: [{ code: 'red', label: 'Red' }],
            },
          ],
        },
      },
      ctx,
    )

    // Populated BEFORE scalar title mutation on em
    expect(populateCalls).toEqual([
      { fields: ['optionSchemaTemplate'], titleAtCall: 'Original Product' },
    ])
    // Edited in place — no copy created
    expect(createdTemplates).toHaveLength(0)
    expect(record.optionSchemaTemplate).toBe(exclusiveOwnedTemplate)
    expect(exclusiveOwnedTemplate.id).toBe(OWNED_TEMPLATE_ID)
    expect(exclusiveOwnedTemplate.name).toBe('Exclusive Schema Updated')
    expect((exclusiveOwnedTemplate.schema.options[0] as { choices: unknown[] }).choices).toEqual([
      { code: 'red', label: 'Red' },
    ])
  })

  it('does not overwrite an existing template on code collision during create or fork', async () => {
    const { createCommand, updateCommand } = loadCommands()
    const collidingSharedTemplate = {
      id: SHARED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Colliding Admin Template',
      code: `changed-${PRODUCT_ID.slice(0, 8)}`,
      description: 'Must not be overwritten',
      schema: {
        version: 1,
        options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [] }],
      },
      metadata: null,
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(collidingSharedTemplate)
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [collidingSharedTemplate],
      otherProductUsageCount: 0,
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        optionSchema: {
          name: 'Changed',
          options: [{ code: 'x', label: 'X', inputType: 'select', choices: [] }],
        },
      },
      ctx,
    )

    expect(collidingSharedTemplate.name).toBe('Colliding Admin Template')
    expect(createdTemplates).toHaveLength(1)
    expect(createdTemplates[0].code).not.toBe(collidingSharedTemplate.code)
    expect(createdTemplates[0].metadata).toEqual({ source: 'product' })

    // Also verify createCommand does not overwrite when no template is attached
    const createHarness = makeHarness({
      existingTemplates: [collidingSharedTemplate],
    })
    await createCommand.execute(
      {
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        title: 'Brand New',
        optionSchema: {
          name: 'Changed',
          options: [{ code: 'y', label: 'Y', inputType: 'select', choices: [] }],
        },
      },
      createHarness.ctx,
    )
    expect(collidingSharedTemplate.name).toBe('Colliding Admin Template')
    expect(createHarness.createdTemplates).toHaveLength(1)
    expect(createHarness.createdTemplates[0].metadata).toEqual({ source: 'product' })
  })

  it('never mutates a different template when both optionSchemaId and optionSchema are sent in one update', async () => {
    const { updateCommand } = loadCommands()
    const foreignOwnedTemplate = {
      id: OWNED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Foreign Product Owned',
      code: 'foreign-product-owned',
      description: null,
      schema: {
        version: 1,
        options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [] }],
      },
      metadata: { source: 'product' },
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(null)
    findOneWithDecryption
      .mockResolvedValueOnce(record) // locked product
      .mockResolvedValueOnce(foreignOwnedTemplate) // requireOptionSchemaTemplate
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [foreignOwnedTemplate],
      otherProductUsageCount: 0,
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        optionSchemaId: OWNED_TEMPLATE_ID,
        optionSchema: {
          name: 'Attempted Overwrite',
          options: [{ code: 'hijack', label: 'Hijack', inputType: 'select', choices: [] }],
        },
      },
      ctx,
    )

    expect(foreignOwnedTemplate.name).toBe('Foreign Product Owned')
    expect(foreignOwnedTemplate.schema.options[0].code).toBe('size')
    expect(createdTemplates).toHaveLength(1)
    expect(createdTemplates[0].id).not.toBe(OWNED_TEMPLATE_ID)
    expect(record.optionSchemaTemplate).toBe(createdTemplates[0])
  })

  it('keeps shared templates intact across update -> undo -> redo without code collisions', async () => {
    const { updateCommand } = loadCommands()
    const sharedTemplate = {
      id: SHARED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Shared Template',
      code: 'shared-template',
      description: 'Keep intact',
      schema: {
        version: 1,
        options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [{ code: 's', label: 'S' }] }],
      },
      metadata: null,
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(sharedTemplate)
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [sharedTemplate],
      otherProductUsageCount: 0,
      onPopulate: (target) => {
        const currentId = (target.optionSchemaTemplate as { id?: string } | null)?.id
        if (currentId === SHARED_TEMPLATE_ID) {
          target.optionSchemaTemplate = sharedTemplate
        }
      },
    })

    const updateInput = {
      id: PRODUCT_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      optionSchema: {
        name: 'Forked On Update',
        options: [{ code: 'color', label: 'Color', inputType: 'select', choices: [{ code: 'red', label: 'Red' }] }],
      },
    }

    // 1. Update forks product-owned copy P1
    findOneWithDecryption.mockResolvedValue(record)
    await updateCommand.execute(updateInput, ctx)
    expect(createdTemplates).toHaveLength(1)
    const firstCopy = createdTemplates[0]
    expect(record.optionSchemaTemplate).toBe(firstCopy)
    expect(sharedTemplate.name).toBe('Shared Template')

    const baseSnapshot = {
      id: PRODUCT_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      title: 'Original Product',
      subtitle: null,
      description: null,
      sku: null,
      handle: null,
      taxRateId: null,
      taxRate: null,
      productType: 'configurable',
      statusEntryId: null,
      primaryCurrencyCode: null,
      defaultUnit: null,
      defaultSalesUnit: null,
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
      countryOfOriginCode: null,
      pkwiuCode: null,
      cnCode: null,
      hsCode: null,
      taxClassificationCode: null,
      gtuCodes: null,
      ageMin: null,
      isExciseGood: false,
      exciseCategory: null,
      requiresPrescription: false,
      hazmatClass: null,
      unNumber: null,
      hazmatPackingGroup: null,
      containsLithiumBattery: false,
      launchAt: null,
      endOfLifeAt: null,
      availableFrom: null,
      availableUntil: null,
      minOrderQty: null,
      maxOrderQty: null,
      orderQtyIncrement: null,
      requiresShipping: true,
      isQuoteOnly: false,
      omnibusExempt: false,
      firstListedAt: null,
      seoTitle: null,
      seoDescription: null,
      canonicalUrl: null,
      customFieldsetCode: null,
      metadata: null,
      isConfigurable: true,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      offers: [],
      tags: [],
      categoryIds: [],
      custom: null,
    }
    const logEntry = {
      commandPayload: {
        undo: {
          before: { ...baseSnapshot, optionSchemaId: SHARED_TEMPLATE_ID },
          after: { ...baseSnapshot, optionSchemaId: firstCopy.id },
        },
      },
      snapshotBefore: { ...baseSnapshot, optionSchemaId: SHARED_TEMPLATE_ID },
      snapshotAfter: { ...baseSnapshot, optionSchemaId: firstCopy.id },
    }

    // 2. Undo restores link back to sharedTemplate without mutating sharedTemplate
    findOneWithDecryption.mockResolvedValue(record)
    await updateCommand.undo!({ logEntry, ctx })
    expect((record.optionSchemaTemplate as { id?: string } | null)?.id).toBe(SHARED_TEMPLATE_ID)
    expect(sharedTemplate.name).toBe('Shared Template')
    expect(sharedTemplate.schema.options[0].code).toBe('size')

    // 3. Redo forks cleanly without colliding with firstCopy.code and without mutating sharedTemplate
    findOneWithDecryption.mockResolvedValue(record)
    await updateCommand.redo!({ input: updateInput, ctx, logEntry })
    expect(sharedTemplate.name).toBe('Shared Template')
    expect(sharedTemplate.code).toBe('shared-template')
    expect(sharedTemplate.schema.options[0].code).toBe('size')
    expect(createdTemplates).toHaveLength(2)
    const secondCopy = createdTemplates[1]
    expect(secondCopy.id).not.toBe(SHARED_TEMPLATE_ID)
    expect(secondCopy.code).not.toBe(firstCopy.code)
    expect(secondCopy.metadata).toEqual({ source: 'product' })
    expect(record.optionSchemaTemplate).toBe(secondCopy)
  })

  it('forks a product-owned copy instead of mutating a shared template when legacy metadata.optionSchema is sent', async () => {
    const { updateCommand } = loadCommands()
    const sharedTemplate = {
      id: SHARED_TEMPLATE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      name: 'Shared Legacy Guard Template',
      code: 'shared-legacy-guard',
      description: 'Admin shared',
      schema: {
        version: 1,
        options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [{ code: 's', label: 'S' }] }],
      },
      metadata: null,
      isActive: true,
      deletedAt: null,
    }
    const record = makeProductRecord(sharedTemplate)
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [sharedTemplate],
      otherProductUsageCount: 0,
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        metadata: {
          option_schema: [{ title: 'Legacy Option', values: [{ label: 'Opt A' }] }],
        },
      },
      ctx,
    )

    expect(sharedTemplate.name).toBe('Shared Legacy Guard Template')
    expect(sharedTemplate.schema.options[0].code).toBe('size')
    expect(createdTemplates).toHaveLength(1)
    expect(createdTemplates[0].id).not.toBe(SHARED_TEMPLATE_ID)
    expect(createdTemplates[0].metadata).toEqual({ source: 'product' })
    expect(record.optionSchemaTemplate).toBe(createdTemplates[0])
  })

  it('preserves the product id suffix within 150 characters for very long schema names', async () => {
    const { updateCommand } = loadCommands()
    const record = makeProductRecord(null)
    findOneWithDecryption.mockResolvedValue(record)
    const { createdTemplates, ctx } = makeHarness({
      record,
      existingTemplates: [],
    })

    await updateCommand.execute(
      {
        id: PRODUCT_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        optionSchema: {
          name: 'a'.repeat(180),
          options: [{ code: 'size', label: 'Size', inputType: 'select', choices: [] }],
        },
      },
      ctx,
    )

    expect(createdTemplates).toHaveLength(1)
    const code = createdTemplates[0].code as string
    expect(code.length).toBeLessThanOrEqual(150)
    expect(code.endsWith(`-${PRODUCT_ID.slice(0, 8)}`)).toBe(true)
  })
})
