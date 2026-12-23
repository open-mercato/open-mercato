import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CarrierShipment } from './entities'

const logger = createLogger('shipping_carriers').child({ component: 'sales-shipment-carrier-enricher' })
const CARRIER_SHIPMENT_EXISTENCE_CACHE_TTL_MS = 30_000

type SalesShipmentRecord = Record<string, unknown> & { id?: string; orderId?: unknown; order_id?: unknown }
type Scope = { organizationId: string; tenantId: string }
type CacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
}

function resolveCache(context: EnricherContext): CacheLike | null {
  const container = context.container as { resolve?: (name: string) => unknown } | undefined
  if (!container?.resolve) return null
  try {
    const candidate = container.resolve('cache') as CacheLike
    if (candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function') {
      return candidate
    }
  } catch {
    // Cache service is optional; fail open when unregistered.
    return null
  }
  return null
}

function parseExistsFlag(raw: boolean | string | number | null | undefined): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === 'f' || normalized === '0') return false
    if (normalized === 'true' || normalized === 't' || normalized === '1') return true
  }
  return true
}

async function hasAnyCarrierShipments(
  em: EntityManager,
  scope: Scope,
): Promise<boolean> {
  if (!scope.organizationId || !scope.tenantId) return true
  if (typeof em?.getConnection !== 'function') return true
  const rows = await em.getConnection().execute<
    Array<{ has_data: boolean | string | number | null }>
  >(
    `select exists (
       select 1 from carrier_shipments
       where organization_id = ? and tenant_id = ? and deleted_at is null
       limit 1
     ) as has_data`,
    [scope.organizationId, scope.tenantId],
  )
  return parseExistsFlag(rows[0]?.has_data)
}

function buildCarrierShipmentExistenceCacheKey(scope: Scope): string {
  return `shipping_carriers:carrier-shipments:has-data:${scope.tenantId}:${scope.organizationId}`
}

async function hasCachedCarrierShipments(
  context: EnricherContext,
  em: EntityManager,
  scope: Scope,
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId) return true
  const cache = resolveCache(context)
  if (!cache) return true

  const cacheKey = buildCarrierShipmentExistenceCacheKey(scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    try {
      const cached = await cache.get(cacheKey)
      if (typeof cached === 'boolean') return cached
    } catch (err) {
      logger.warn('Failed to read carrier shipment existence cache; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_cache_failed',
        attributes: { operation: 'get' },
      })
      return true
    }

    let hasData: boolean
    try {
      hasData = await hasAnyCarrierShipments(em, scope)
    } catch (err) {
      logger.warn('Failed to query carrier shipment existence; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_query_failed',
      })
      return true
    }

    try {
      await cache.set(cacheKey, hasData, {
        ttl: CARRIER_SHIPMENT_EXISTENCE_CACHE_TTL_MS,
        tags: [
          `tenant:${scope.tenantId}`,
          `organization:${scope.organizationId}`,
        ],
      })
    } catch (err) {
      logger.warn('Failed to write carrier shipment existence cache', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    }
    return hasData
  })
}

function readOrderId(record: SalesShipmentRecord): string | null {
  const orderId = record.orderId ?? record.order_id
  return typeof orderId === 'string' && orderId.length > 0 ? orderId : null
}

function toCarrierRef(shipment: CarrierShipment) {
  return {
    shipmentId: shipment.id,
    providerKey: shipment.providerKey,
    trackingNumber: shipment.trackingNumber,
    status: shipment.unifiedStatus,
  }
}

export const salesShipmentCarrierEnricher: ResponseEnricher<SalesShipmentRecord, Record<string, unknown>> = {
  id: 'shipping_carriers.sales-shipment-carrier',
  targetEntity: 'sales.shipment',
  priority: 40,
  timeout: 2000,
  async enrichOne(record, context) {
    const orderId = readOrderId(record)
    if (!orderId) return record
    const em = context.em as EntityManager
    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedCarrierShipments(context, em, scope))) return record
    const shipment = await findOneWithDecryption(
      em,
      CarrierShipment,
      {
        orderId,
        organizationId: context.organizationId,
        tenantId: context.tenantId,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'desc' } },
      scope,
    )
    if (!shipment) return record
    return { ...record, _carrier: toCarrierRef(shipment) }
  },
  async enrichMany(records, context) {
    const orderIds = Array.from(new Set(
      records
        .map(readOrderId)
        .filter((value): value is string => Boolean(value)),
    ))
    if (!orderIds.length) return records

    const em = context.em as EntityManager
    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedCarrierShipments(context, em, scope))) return records
    const shipments = await findWithDecryption(
      em,
      CarrierShipment,
      {
        orderId: { $in: orderIds },
        organizationId: context.organizationId,
        tenantId: context.tenantId,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'desc' } },
      scope,
    )

    const latestByOrderId = new Map<string, CarrierShipment>()
    for (const shipment of shipments) {
      if (!latestByOrderId.has(shipment.orderId)) {
        latestByOrderId.set(shipment.orderId, shipment)
      }
    }

    return records.map((record) => {
      const orderId = readOrderId(record)
      if (!orderId) return record
      const shipment = latestByOrderId.get(orderId)
      if (!shipment) return record
      return { ...record, _carrier: toCarrierRef(shipment) }
    })
  },
}

export const enrichers: ResponseEnricher[] = [salesShipmentCarrierEnricher]
