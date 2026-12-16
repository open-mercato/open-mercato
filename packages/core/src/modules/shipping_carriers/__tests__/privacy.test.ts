import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { CarrierShipment } from '../data/entities'
import { createShippingCarrierService } from '../lib/shipping-service'
import { createShippingCarriersPrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.findOne(entity, where, opts),
  ),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'

describe('shipping_carriers privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('shipping_carriers', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('shippingCarrierService.clearForOrders', () => {
  it('clears labelData, labelUrl, and tracking event locations while keeping status and occurredAt', async () => {
    const shipment = {
      id: 'cs-1',
      orderId: ORDER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      labelData: 'base64-pdf-label',
      labelUrl: 'https://carrier.example/labels/1.pdf',
      trackingEvents: [
        { status: 'picked_up', occurredAt: '2026-01-01T10:00:00Z', location: 'Warsaw, ul. Prosta 1' },
        { status: 'delivered', occurredAt: '2026-01-02T14:00:00Z', location: 'Home porch' },
      ],
    }

    const flush = jest.fn(async () => {})
    const find = jest.fn(async (entity: unknown) => (entity === CarrierShipment ? [shipment] : []))
    const service = createShippingCarrierService({
      em: { find, flush } as never,
      integrationCredentialsService: { resolve: jest.fn() } as never,
    })

    const dryRunRefs = await service.clearForOrders(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [ORDER_ID],
      { dryRun: true },
    )
    expect(dryRunRefs).toEqual([
      { entityType: 'shipping_carriers:carrier_shipment', recordId: 'cs-1', organizationId: ORG_ID },
    ])
    expect(flush).not.toHaveBeenCalled()
    expect(shipment.labelData).toBe('base64-pdf-label')

    const touched = await service.clearForOrders(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [ORDER_ID],
      { dryRun: false },
    )

    expect(touched).toEqual([
      { entityType: 'shipping_carriers:carrier_shipment', recordId: 'cs-1', organizationId: ORG_ID },
    ])
    expect(flush).toHaveBeenCalledTimes(1)
    expect(shipment.labelData).toBeNull()
    expect(shipment.labelUrl).toBeNull()
    expect(shipment.trackingEvents).toEqual([
      { status: 'picked_up', occurredAt: '2026-01-01T10:00:00Z' },
      { status: 'delivered', occurredAt: '2026-01-02T14:00:00Z' },
    ])
  })

  it('returns empty array for empty orderIds', async () => {
    const find = jest.fn()
    const service = createShippingCarrierService({
      em: { find, flush: jest.fn() } as never,
      integrationCredentialsService: { resolve: jest.fn() } as never,
    })

    expect(await service.clearForOrders({ tenantId: TENANT_ID }, [])).toEqual([])
    expect(find).not.toHaveBeenCalled()
  })
})

describe('createShippingCarriersPrivacyHandler', () => {
  it('returns empty results for direct calls (driven via sales)', async () => {
    const handler = createShippingCarriersPrivacyHandler()
    const req = { scope: { tenantId: TENANT_ID }, lookup: {} }
    expect(await handler.countSubject!(req)).toEqual({ sections: [], files: 0 })
    expect(await handler.exportSubject(req)).toEqual({ sections: [] })
    expect(await handler.eraseSubject!(req, { dryRun: true })).toMatchObject({ deleted: 0, anonymized: 0 })
  })
})
