/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { WMS_INVENTORY_CACHE_TAG } from '../../lib/enricherCacheTags'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    emInstance: { findOne: (entity: unknown, filters: unknown) => Promise<unknown> },
    entity: unknown,
    filters: unknown,
  ) => emInstance.findOne(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const LOT_ID = '33333333-3333-4333-8333-333333333333'
const ACTOR_ID = '44444444-4444-4444-8444-444444444444'

function createContext() {
  const record = {
    id: LOT_ID,
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: '55555555-5555-4555-8555-555555555555',
    sku: 'SKU-1',
    lotNumber: 'LOT-1',
    batchNumber: null,
    manufacturedAt: null,
    bestBeforeAt: null,
    expiresAt: null,
    status: 'available',
    metadata: null,
    createdAt: new Date('2020-01-01T00:00:00.000Z'),
    updatedAt: new Date('2020-01-01T00:00:00.000Z'),
    deletedAt: null as Date | null,
  }
  const em = {
    findOne: jest.fn(async () => record),
    flush: jest.fn(async () => undefined),
  }
  const cache = { deleteByTags: jest.fn(async (tags: string[]) => tags.length) }
  const ctx = {
    auth: { sub: ACTOR_ID, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'cache') return cache
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    },
  } as unknown as CommandRuntimeContext
  const before = {
    ...record,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
  return { ctx, cache, before }
}

function lotCommand(id: string) {
  const handler = commandRegistry.get<Record<string, unknown>, { lotId: string }>(id)
  if (!handler) throw new Error(`[internal] ${id} is not registered`)
  return handler
}

describe('wms lot commands — inventory enricher cache invalidation', () => {
  beforeAll(async () => {
    await import('../configuration')
  })

  it.each([
    ['wms.lots.update', { id: LOT_ID, status: 'hold' }],
    ['wms.lots.update', { id: LOT_ID, expiresAt: '2020-02-01T00:00:00.000Z' }],
  ])('%s drops the inventory cache tag (%o)', async (commandId, input) => {
    const { ctx, cache } = createContext()

    await lotCommand(commandId).execute(input, ctx)

    expect(cache.deleteByTags).toHaveBeenCalledWith([WMS_INVENTORY_CACHE_TAG])
  })

  it('wms.lots.update undo drops the inventory cache tag', async () => {
    const { ctx, cache, before } = createContext()

    await lotCommand('wms.lots.update').undo!({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before } } },
    } as never)

    expect(cache.deleteByTags).toHaveBeenCalledWith([WMS_INVENTORY_CACHE_TAG])
  })
})
