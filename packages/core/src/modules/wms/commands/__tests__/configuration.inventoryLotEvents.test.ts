/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { metadata as availabilityCacheLotMetadata } from '../../subscribers/invalidate-availability-cache-lot'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: any, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
}))

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return {
    ...actual,
    emitWmsEvent: jest.fn().mockResolvedValue(undefined),
  }
})

const TENANT = 'tenant-1'
const ORG = 'org-1'

function lotSnapshot() {
  return {
    id: 'lot-1',
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: 'variant-1',
    sku: 'SKU-1',
    lotNumber: 'LOT-1',
    batchNumber: null,
    manufacturedAt: null,
    bestBeforeAt: null,
    expiresAt: null,
    status: 'available',
    metadata: null,
    createdAt: '2026-04-15T00:00:00.000Z',
    updatedAt: '2026-04-16T00:00:00.000Z',
  }
}

function buildCtx(record: Record<string, unknown>) {
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') {
          return {
            fork: () => ({
              findOne: jest.fn(async (_entity: unknown, filters: any) => (filters?.id === record.id ? record : null)),
              flush: jest.fn(async () => undefined),
              isInTransaction: () => false,
              begin: jest.fn(async () => undefined),
              commit: jest.fn(async () => undefined),
              rollback: jest.fn(async () => undefined),
            }),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as any
}

const expectedPayload = {
  id: 'lot-1',
  lotId: 'lot-1',
  tenantId: TENANT,
  organizationId: ORG,
}

const expectedScope = {
  tenantId: TENANT,
  organizationId: ORG,
}

describe('WMS inventory lot events', () => {
  let emitWmsEvent: jest.Mock

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
    emitWmsEvent = (jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }).emitWmsEvent
  })

  beforeEach(() => {
    emitWmsEvent.mockClear()
  })

  it('emits wms.inventory_lot.deleted when a lot is deleted, so cached availability stops counting it', async () => {
    const record: Record<string, unknown> = { ...lotSnapshot(), deletedAt: null }
    const handler = commandRegistry.get('wms.lots.delete')!

    await handler.execute({ id: 'lot-1' }, buildCtx(record))

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.deleted', expectedPayload, expectedScope)
  })

  it('routes every lot event to the availability cache invalidation subscriber', () => {
    for (const eventId of ['wms.inventory_lot.created', 'wms.inventory_lot.updated', 'wms.inventory_lot.deleted']) {
      expect(matchEventPattern(eventId, availabilityCacheLotMetadata.event)).toBe(true)
    }
  })

  it('emits wms.inventory_lot.deleted when a lot create is undone', async () => {
    const after = lotSnapshot()
    const record: Record<string, unknown> = { ...after, deletedAt: null }
    const handler = commandRegistry.get('wms.lots.create')!

    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after } } } as any,
      ctx: buildCtx(record),
      undoToken: 'token-1',
    } as any)

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.deleted', expectedPayload, expectedScope)
  })

  it('emits wms.inventory_lot.created when a lot delete is undone', async () => {
    const before = lotSnapshot()
    const record: Record<string, unknown> = { ...before, deletedAt: new Date() }
    const handler = commandRegistry.get('wms.lots.delete')!

    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before } } } as any,
      ctx: buildCtx(record),
      undoToken: 'token-1',
    } as any)

    expect(record.deletedAt).toBeNull()
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.created', expectedPayload, expectedScope)
  })

  it('emits wms.inventory_lot.updated when a lot update is undone, so a restored hold status is picked up', async () => {
    const before = lotSnapshot()
    const record: Record<string, unknown> = { ...before, status: 'hold', deletedAt: null }
    const handler = commandRegistry.get('wms.lots.update')!

    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before, after: { ...before, status: 'hold' } } } } as any,
      ctx: buildCtx(record),
      undoToken: 'token-1',
    } as any)

    expect(record.status).toBe('available')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.updated', expectedPayload, expectedScope)
  })
})
