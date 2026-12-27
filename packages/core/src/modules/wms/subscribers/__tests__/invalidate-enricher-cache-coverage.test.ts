import fs from 'node:fs'
import path from 'node:path'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import eventsConfig from '../../events'

const WMS_SUBSCRIBERS = path.join(__dirname, '..')
const SALES_SUBSCRIBERS = path.join(__dirname, '../../../wms_sales/subscribers')

type SubscriberMetadata = { event: string; id: string }

function loadInvalidationPatterns(directory: string): SubscriberMetadata[] {
  return fs
    .readdirSync(directory)
    .filter((file) => file.startsWith('invalidate-enricher-cache-') && file.endsWith('.ts'))
    .map((file) => {
      const mod = require(path.join(directory, file)) as { metadata: SubscriberMetadata }
      return mod.metadata
    })
}

/**
 * Every WMS event that moves data the inventory enrichers read MUST be covered
 * by an invalidation subscriber. A write surface added without one is exactly
 * the failure this cache carries: stock that stays wrong until the TTL expires.
 * The events deliberately excluded below do not change any enriched field.
 */
const EVENTS_WITHOUT_ENRICHED_DATA = new Set([
  // Zones sit below a warehouse; no enriched field reads them. A new location
  // holds no stock yet.
  'wms.zone.created',
  'wms.zone.updated',
  'wms.location.created',
  // A location type change DOES move enriched quantity (the enrichers skip
  // staging and dock balances), but the location update command and its undo
  // drop the inventory tag themselves, post-commit — asserted end-to-end in
  // `commands/__tests__/configuration.locationEnricherCache.test.ts`.
  'wms.location.updated',
  // Putaway task status is not projected by the inventory enrichers. Quantity
  // moves on complete emit inventory_balance / inventory_movement events that
  // already invalidate via their own subscribers.
  'wms.putaway.created',
  'wms.putaway.assigned',
  'wms.putaway.started',
  'wms.putaway.completed',
  'wms.putaway.cancelled',
  // The balances/Stock-column enrichers aggregate InventoryBalance quantities
  // directly and do not join lot status or expiry (that join lives only in the
  // availability provider, see `invalidate-availability-cache.ts`). Making
  // the enrichers lot-aware is a separate follow-up (#10084).
  'wms.inventory_lot.created',
  'wms.inventory_lot.updated',
  'wms.inventory_lot.deleted',
])

describe('WMS inventory enricher cache invalidation coverage', () => {
  const patterns = loadInvalidationPatterns(WMS_SUBSCRIBERS)
  const salesPatterns = loadInvalidationPatterns(SALES_SUBSCRIBERS)

  it('registers a unique subscriber id per pattern', () => {
    const ids = [...patterns, ...salesPatterns].map((meta) => meta.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBeGreaterThan(0)
  })

  it('covers every WMS event that changes data the enrichers read', () => {
    const declared = eventsConfig.events.map((event) => event.id)
    const relevant = declared.filter((id) => !EVENTS_WITHOUT_ENRICHED_DATA.has(id))

    const uncovered = relevant.filter(
      (eventId) => !patterns.some((meta) => matchEventPattern(eventId, meta.event)),
    )

    expect(uncovered).toEqual([])
  })

  it('covers the catalog variant events the product enricher depends on', () => {
    for (const eventId of ['catalog.variant.created', 'catalog.variant.updated', 'catalog.variant.deleted']) {
      expect(patterns.some((meta) => matchEventPattern(eventId, meta.event))).toBe(true)
    }
  })

  /**
   * The sales-order enricher reads the order's lines, so a line edit changes
   * `reservationSummary.status` and `stockSummary` without emitting any WMS
   * event. The test above only enumerates `wms/events.ts`, so this cross-module
   * dependency needs its own assertion or it stays uncovered while the suite
   * still reads as proof of completeness.
   */
  it('covers the sales order and order line events the sales-order enricher depends on', () => {
    for (const eventId of [
      'sales.order.created',
      'sales.order.updated',
      'sales.order.deleted',
      'sales.line.created',
      'sales.line.updated',
      'sales.line.deleted',
    ]) {
      expect(salesPatterns.some((meta) => matchEventPattern(eventId, meta.event))).toBe(true)
    }
  })
})
