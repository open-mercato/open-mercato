/** @jest-environment node */

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { metadata as availabilityCacheMetadata } from '../../subscribers/invalidate-availability-cache'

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

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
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
const LOT_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'

function lotSnapshot() {
  return {
    id: LOT_ID,
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: VARIANT_ID,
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

function buildCtx(record: Record<string, unknown> | null) {
  const flush = jest.fn(async () => undefined)
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') {
          return {
            fork: () => ({
              create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: LOT_ID, ...data })),
              persist: jest.fn(() => ({ flush })),
              findOne: jest.fn(async (_entity: unknown, filters: any) =>
                record && filters?.id === record.id ? record : null,
              ),
              flush,
              isInTransaction: () => false,
              begin: jest.fn(async () => undefined),
              commit: jest.fn(async () => undefined),
              rollback: jest.fn(async () => undefined),
            }),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as any
}

const expectedPayload = {
  id: LOT_ID,
  lotId: LOT_ID,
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

  it('emits wms.inventory_lot.created when a lot is created', async () => {
    const handler = commandRegistry.get('wms.lots.create')!

    const result = await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        catalogVariantId: VARIANT_ID,
        sku: 'SKU-1',
        lotNumber: 'LOT-1',
        status: 'available',
      },
      buildCtx(null),
    )

    expect(result).toEqual({ lotId: LOT_ID })
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.created', expectedPayload)
  })

  it('reports a rejected lot event without failing the committed update', async () => {
    const failure = new Error('[internal] emission failed')
    emitWmsEvent.mockRejectedValueOnce(failure)
    const record = { ...lotSnapshot(), deletedAt: null }
    const handler = commandRegistry.get('wms.lots.update')!
    await expect(handler.execute({ id: LOT_ID, status: 'hold' }, buildCtx(record))).resolves.toEqual({ lotId: LOT_ID })
    expect(record.status).toBe('hold')
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, { module: 'wms', code: 'wms.inventory_lot_event_failed' })
  })

  it('emits wms.inventory_lot.updated when a lot status changes', async () => {
    const record: Record<string, unknown> = { ...lotSnapshot(), deletedAt: null }
    const handler = commandRegistry.get('wms.lots.update')!

    const result = await handler.execute({ id: LOT_ID, status: 'hold' }, buildCtx(record))

    expect(result).toEqual({ lotId: LOT_ID })
    expect(record.status).toBe('hold')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.updated', expectedPayload)
  })

  it('emits wms.inventory_lot.deleted when a lot is deleted, so cached availability stops counting it', async () => {
    const record: Record<string, unknown> = { ...lotSnapshot(), deletedAt: null }
    const handler = commandRegistry.get('wms.lots.delete')!

    await handler.execute({ id: LOT_ID }, buildCtx(record))

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.deleted', expectedPayload)
  })

  it('routes every lot event to the availability cache invalidation subscriber', () => {
    for (const eventId of ['wms.inventory_lot.created', 'wms.inventory_lot.updated', 'wms.inventory_lot.deleted']) {
      expect(matchEventPattern(eventId, availabilityCacheMetadata.event)).toBe(true)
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
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.deleted', expectedPayload)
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
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.created', expectedPayload)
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
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory_lot.updated', expectedPayload)
  })
})
