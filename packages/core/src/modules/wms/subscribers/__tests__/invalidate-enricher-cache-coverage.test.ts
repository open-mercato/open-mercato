import fs from 'node:fs'
import path from 'node:path'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import eventsConfig from '../../events'

const SUBSCRIBER_DIR = path.join(__dirname, '..')

type SubscriberMetadata = { event: string; id: string }

function loadInvalidationPatterns(): SubscriberMetadata[] {
  return fs
    .readdirSync(SUBSCRIBER_DIR)
    .filter((file) => file.startsWith('invalidate-enricher-cache-') && file.endsWith('.ts'))
    .map((file) => {
      const mod = require(path.join(SUBSCRIBER_DIR, file)) as { metadata: SubscriberMetadata }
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
  // Zones and locations sit below a warehouse; no enriched field reads them.
  'wms.zone.created',
  'wms.zone.updated',
  'wms.location.created',
  'wms.location.updated',
  // Putaway task status is not projected by the inventory enrichers. Quantity
  // moves on complete emit inventory_balance / inventory_movement events that
  // already invalidate via their own subscribers.
  'wms.putaway.created',
  'wms.putaway.assigned',
  'wms.putaway.started',
  'wms.putaway.completed',
  'wms.putaway.cancelled',
  // Pick and wave status is not an enriched inventory field. Quantity moves
  // emit inventory_balance, inventory_reservation, and inventory_movement.
  'wms.pick_wave.released',
  'wms.pick_wave.cancelled',
  'wms.pick_wave.completed',
  'wms.pick_task.created',
  'wms.pick_task.started',
  'wms.pick_task.completed',
  'wms.pick_task.shorted',
  'wms.pick_task.cancelled',
  'wms.packing.created',
  // Complete sets packed quantity and emits lines. It does not move stock.
  // Ship moves stock through inventory_balance, inventory_reservation, and
  // inventory_movement events, which already invalidate the enrichers.
  'wms.packing.completed',
  'wms.packing.shipped',
  // Label status is not an enriched inventory field.
  'wms.packing.label_requested',
])

describe('WMS inventory enricher cache invalidation coverage', () => {
  const patterns = loadInvalidationPatterns()

  it('registers a unique subscriber id per pattern', () => {
    const ids = patterns.map((meta) => meta.id)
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
      expect(patterns.some((meta) => matchEventPattern(eventId, meta.event))).toBe(true)
    }
  })
})
