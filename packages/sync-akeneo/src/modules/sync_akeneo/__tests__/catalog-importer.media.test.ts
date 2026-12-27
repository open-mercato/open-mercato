import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CatalogProduct, CatalogProductVariant } from '@open-mercato/core/modules/catalog/data/entities'
import { createAkeneoImporter } from '../lib/catalog-importer'
import { buildDefaultAkeneoMapping, type AkeneoDataMapping, type AkeneoProduct } from '../lib/shared'

const mockContainerResolve = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockReleaseScoped = jest.fn()
const mockDeletePartitionFile = jest.fn()
const mockEmitCrudSideEffects = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: mockContainerResolve,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/storage', () => ({
  deletePartitionFile: (...args: unknown[]) => mockDeletePartitionFile(...args),
  storePartitionFile: jest.fn(async () => {
    throw new Error('[internal] no upload expected in test')
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: (...args: unknown[]) => mockEmitCrudSideEffects(...args),
}))

const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }
const PRODUCT_ID = 'product-1'
const KEPT_EXTERNAL_ID = 'product:image:main_image:kept.png:0'

const SHARED_STORAGE_PATH = 'org-1/tenant-1/shared.png'

function storedAttachment(id: string, externalId: string): Attachment {
  return {
    id,
    entityId: 'catalog:catalog_product',
    recordId: PRODUCT_ID,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    partitionCode: 'productsMedia',
    storageDriver: 'local',
    storagePath: SHARED_STORAGE_PATH,
    storageMetadata: { source: 'akeneo', externalId, kind: 'image' },
  } as unknown as Attachment
}

function createMediaWorld(attachments: Attachment[], defaultMediaId = 'attachment-kept') {
  const commandBus = {
    execute: jest.fn(async (commandId: string, { input }: { input: Record<string, unknown> }) => {
      switch (commandId) {
        case 'catalog.products.create':
          return { result: { productId: PRODUCT_ID } }
        case 'catalog.products.update':
          return { result: { productId: input.id } }
        case 'catalog.variants.create':
          return { result: { variantId: 'variant-1' } }
        case 'catalog.variants.update':
          return { result: { variantId: input.id } }
        default:
          throw new Error(`[internal] unexpected command: ${commandId}`)
      }
    }),
  }
  const externalIdMappingService = {
    lookupLocalId: jest.fn(async (_integrationId: string, entityType: string, externalId: string) => (
      entityType === 'attachment' && externalId === KEPT_EXTERNAL_ID ? 'attachment-kept' : null
    )),
    lookupExternalId: jest.fn(async () => null),
    storeExternalIdMapping: jest.fn(async () => undefined),
    deleteExternalIdMapping: jest.fn(async () => true),
  }
  const dataEngine = { flushOrmEntityChanges: jest.fn(async () => undefined) }
  const upload = jest.fn(async () => {
    const restored = storedAttachment('attachment-restored', KEPT_EXTERNAL_ID)
    restored.fileName = 'kept.png'
    attachments.push(restored)
    return restored
  })

  mockContainerResolve.mockImplementation((key: string) => {
    if (key === 'em') return { getMetadata: () => ({ has: () => true }), flush: async () => undefined }
    if (key === 'attachmentScopedUploadService') return { upload }
    if (key === 'attachmentService') return { releaseScoped: mockReleaseScoped }
    if (key === 'commandBus') return commandBus
    if (key === 'dataEngine') return dataEngine
    if (key === 'externalIdMappingService') return externalIdMappingService
    if (key === 'cache') throw new Error('[internal] no cache in test')
    throw new Error(`[internal] unexpected dependency: ${key}`)
  })
  mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === CatalogProduct && where.id === PRODUCT_ID) {
      const filter = where.defaultMediaId as { $in: string[] } | undefined
      return filter && !filter.$in.includes(defaultMediaId) ? null : { id: PRODUCT_ID, deletedAt: null, defaultMediaId }
    }
    if (entity === CatalogProductVariant && where.product === PRODUCT_ID) return { id: 'variant-1', product: PRODUCT_ID }
    return null
  })
  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === Attachment) return attachments.filter((attachment) => attachment.recordId === where.recordId)
    return []
  })

  const client = {
    getFamily: jest.fn(async () => null),
    getFamilyVariant: jest.fn(async () => null),
    getAttribute: jest.fn(async (code: string) => (
      code === 'main_image'
        ? { code, type: 'pim_catalog_image', localizable: false, scopable: false, labels: {} }
        : null
    )),
    getProductModel: jest.fn(async () => null),
    downloadMediaFile: jest.fn(async () => ({
      fileName: 'kept.png', contentType: 'image/png', buffer: Buffer.from('synthetic'),
    })),
  }
  return { client, commandBus, externalIdMappingService, upload }
}

function buildMediaMapping(): AkeneoDataMapping {
  const base = buildDefaultAkeneoMapping('products')
  const products = base.settings?.products
  if (!products) throw new Error('[internal] default Akeneo product mapping is missing')
  return {
    ...base,
    settings: {
      ...base.settings,
      products: {
        ...products,
        priceMappings: [],
        mediaMappings: [{ attributeCode: 'main_image', target: 'product', kind: 'image' }],
        customFieldMappings: [],
        syncAssociations: false,
        createMissingChannels: false,
        reconciliation: { ...products.reconciliation, deleteMissingMedia: true },
      },
    },
  }
}

const product: AkeneoProduct = {
  uuid: 'uuid-mug',
  identifier: 'MUG',
  parent: null,
  enabled: true,
  values: {
    sku: [{ locale: null, scope: null, data: 'MUG' }],
    main_image: [{ locale: null, scope: null, data: 'kept.png' }],
  },
}

describe('akeneo catalog importer media reconciliation', () => {
  beforeEach(() => {
    mockContainerResolve.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    mockReleaseScoped.mockReset()
    mockDeletePartitionFile.mockReset()
    mockEmitCrudSideEffects.mockReset()
  })

  it('releases a stale media row through the attachment service and leaves the stored file to it', async () => {
    const stale = storedAttachment('attachment-stale', 'product:image:main_image:old.png:0')
    const world = createMediaWorld([storedAttachment('attachment-kept', KEPT_EXTERNAL_ID), stale])
    mockReleaseScoped.mockResolvedValue(undefined)
    const importer = await createAkeneoImporter(world.client as never, scope)

    await importer.upsertProduct(product, buildMediaMapping())

    expect(mockReleaseScoped).toHaveBeenCalledTimes(1)
    expect(mockReleaseScoped).toHaveBeenCalledWith({
      attachmentId: 'attachment-stale',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      expectedOwner: { entityId: 'catalog:catalog_product', recordId: PRODUCT_ID },
      expectedAssignment: { type: 'catalog:catalog_product', id: PRODUCT_ID },
      expectedPartitionCode: 'productsMedia',
    })
    expect(mockDeletePartitionFile).not.toHaveBeenCalled()
    expect(mockEmitCrudSideEffects).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted', entity: stale }))
  })

  it.each([null, '', []])('releases the last cleared image and clears its default for %j', async (data) => {
    const stale = storedAttachment('attachment-kept', KEPT_EXTERNAL_ID)
    const local = storedAttachment('local', 'product:image:main_image:local.png:0')
    local.storageMetadata = { ...local.storageMetadata, source: 'manual' }
    const otherField = storedAttachment('other', 'product:image:gallery:other.png:0')
    const world = createMediaWorld([stale, local, otherField])
    const importer = await createAkeneoImporter(world.client as never, scope)

    await importer.upsertProduct({ ...product, values: { main_image: [{ data }] } }, buildMediaMapping())

    expect(mockReleaseScoped).toHaveBeenCalledTimes(1)
    expect(mockReleaseScoped).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: stale.id }))
    expect(world.commandBus.execute).toHaveBeenCalledWith('catalog.products.update', expect.objectContaining({
      input: { id: PRODUCT_ID, defaultMediaId: null, defaultMediaUrl: null },
    }))
  })

  it('restores a cleared image even when a stale mapping still points to the released ID', async () => {
    const attachments = [storedAttachment('attachment-kept', KEPT_EXTERNAL_ID)]
    const world = createMediaWorld(attachments)
    mockReleaseScoped.mockImplementation(async () => { attachments.length = 0 })
    const importer = await createAkeneoImporter(world.client as never, scope)

    await importer.upsertProduct({ ...product, values: { main_image: [] } }, buildMediaMapping())
    expect(world.externalIdMappingService.deleteExternalIdMapping).toHaveBeenCalledWith(
      'sync_akeneo', 'attachment', 'attachment-kept', scope,
    )
    await importer.upsertProduct(product, buildMediaMapping())
    await importer.upsertProduct(product, buildMediaMapping())

    expect(world.upload).toHaveBeenCalledTimes(1)
    expect(world.externalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
      'sync_akeneo', 'attachment', 'attachment-restored', KEPT_EXTERNAL_ID, scope,
    )
    expect(world.commandBus.execute).toHaveBeenCalledWith('catalog.products.update', expect.objectContaining({
      input: expect.objectContaining({ defaultMediaId: 'attachment-restored' }),
    }))
  })

  it('leaves the attachment available for retry until clearing its default succeeds', async () => {
    const attachments = [storedAttachment('attachment-kept', KEPT_EXTERNAL_ID)]
    const world = createMediaWorld(attachments)
    const execute = world.commandBus.execute.getMockImplementation()!
    const clear = jest.fn().mockRejectedValueOnce(new Error('interrupted default update')).mockResolvedValue(undefined)
    world.commandBus.execute.mockImplementation(async (command, payload) => {
      if (command === 'catalog.products.update' && payload.input.defaultMediaId === null) await clear()
      return execute(command, payload)
    })
    mockReleaseScoped.mockImplementation(async () => { attachments.length = 0 })
    const importer = await createAkeneoImporter(world.client as never, scope)
    const cleared = { ...product, values: { main_image: [] } }

    await expect(importer.upsertProduct(cleared, buildMediaMapping())).rejects.toThrow('interrupted default update')
    expect(mockReleaseScoped).not.toHaveBeenCalled()
    await importer.upsertProduct(cleared, buildMediaMapping())

    expect(clear).toHaveBeenCalledTimes(2)
    expect(mockReleaseScoped).toHaveBeenCalledTimes(1)
    expect(attachments).toEqual([])
  })

  it('does not clear a local default when releasing the final imported image', async () => {
    const world = createMediaWorld([storedAttachment('attachment-kept', KEPT_EXTERNAL_ID)], 'manual')
    const importer = await createAkeneoImporter(world.client as never, scope)
    await importer.upsertProduct({ ...product, values: { main_image: [] } }, buildMediaMapping())
    expect(mockReleaseScoped).toHaveBeenCalledTimes(1)
    expect(world.commandBus.execute).not.toHaveBeenCalledWith('catalog.products.update', expect.objectContaining({
      input: expect.objectContaining({ defaultMediaId: null }),
    }))
  })

  it.each([{}, { main_image: [{ locale: 'de_DE', data: null }] }, { main_image: [{}] }])(
    'does not treat unavailable media as cleared for %j', async (values) => {
      const world = createMediaWorld([storedAttachment('attachment-kept', KEPT_EXTERNAL_ID)])
      const importer = await createAkeneoImporter(world.client as never, scope)
      await importer.upsertProduct({ ...product, values }, buildMediaMapping())
      expect(mockReleaseScoped).not.toHaveBeenCalled()
    },
  )

  it('skips the deleted event without failing the product when a concurrent delete already removed the row', async () => {
    const stale = storedAttachment('attachment-stale', 'product:image:main_image:old.png:0')
    const world = createMediaWorld([storedAttachment('attachment-kept', KEPT_EXTERNAL_ID), stale])
    mockReleaseScoped.mockRejectedValue(new CrudHttpError(404, { error: 'Attachment not found' }))
    const importer = await createAkeneoImporter(world.client as never, scope)

    await expect(importer.upsertProduct(product, buildMediaMapping())).resolves.toBeDefined()

    expect(mockReleaseScoped).toHaveBeenCalledTimes(1)
    expect(mockDeletePartitionFile).not.toHaveBeenCalled()
    expect(mockEmitCrudSideEffects).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
  })
})
