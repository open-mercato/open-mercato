import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AdvisoryLockUnavailableError, withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { PrivacyRecordRef, PrivacyScope } from '@open-mercato/shared/modules/privacy'
import type { CredentialsService } from '../../integrations/lib/credentials-service'
import { CarrierShipment, type CarrierShipmentIdempotencyKey } from '../data/entities'
import { emitShippingEvent } from '../events'
import { getShippingAdapter } from './adapter-registry'
import type { UnifiedShipmentStatus } from './adapter'
import {
  claimShipmentIdempotency,
  computeShipmentRequestHash,
  findShipmentIdempotencyClaim,
  isShipmentIdempotencyConflictError,
  releaseShipmentIdempotency,
  resolveShipmentIdempotency,
  ShipmentIdempotencyConflictError,
} from './shipment-idempotency'
import {
  getTerminalShippingEvent,
  isValidShippingTransition,
  ShipmentCancelNotAllowedError,
  syncShipmentStatus,
  TERMINAL_SHIPPING_STATUSES,
} from './status-sync'

const CARRIER_SHIPMENT_NOT_FOUND_MARKER = Symbol.for('@open-mercato/shipping_carriers/CarrierShipmentNotFoundError')
const SHIPMENT_CANCEL_IN_PROGRESS_MARKER = Symbol.for('@open-mercato/shipping_carriers/ShipmentCancelInProgressError')
const SHIPPING_PROVIDER_NOT_REGISTERED_MARKER = Symbol.for('@open-mercato/shipping_carriers/ShippingProviderNotRegisteredError')
const CANCEL_LOCK_WAIT_DEADLINE_MS = 15_000
const CANCEL_LOCK_MAX_CONCURRENT_HOLDERS = 4

export class CarrierShipmentNotFoundError extends Error {
  readonly [CARRIER_SHIPMENT_NOT_FOUND_MARKER] = true

  constructor() {
    super('Shipment not found')
    this.name = 'CarrierShipmentNotFoundError'
  }
}

/**
 * Type-safe check that works across module/bundle boundaries. Prefer this over
 * `instanceof CarrierShipmentNotFoundError` in route handlers, where the thrown
 * error may originate from a different bundle than the one performing the check.
 */
export function isCarrierShipmentNotFoundError(error: unknown): error is CarrierShipmentNotFoundError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[CARRIER_SHIPMENT_NOT_FOUND_MARKER] === true
}

export class ShipmentCancelInProgressError extends Error {
  readonly [SHIPMENT_CANCEL_IN_PROGRESS_MARKER] = true
  readonly shipmentId: string

  constructor(shipmentId: string) {
    super(`Shipment cancellation is already in progress: ${shipmentId}`)
    this.name = 'ShipmentCancelInProgressError'
    this.shipmentId = shipmentId
  }
}

/**
 * Type-safe check that works across module/bundle boundaries. Prefer this over
 * `instanceof ShipmentCancelInProgressError` in route handlers, where the thrown
 * error may originate from a different bundle than the one performing the check.
 */
export function isShipmentCancelInProgressError(error: unknown): error is ShipmentCancelInProgressError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[SHIPMENT_CANCEL_IN_PROGRESS_MARKER] === true
}

export class ShippingProviderNotRegisteredError extends Error {
  readonly [SHIPPING_PROVIDER_NOT_REGISTERED_MARKER] = true
  readonly providerKey: string

  constructor(providerKey: string) {
    super(`No shipping adapter registered for provider: ${providerKey}`)
    this.name = 'ShippingProviderNotRegisteredError'
    this.providerKey = providerKey
  }
}

/**
 * Type-safe check that works across module/bundle boundaries. Prefer this over
 * `instanceof ShippingProviderNotRegisteredError` in route handlers, where the thrown
 * error may originate from a different bundle than the one performing the check.
 */
export function isShippingProviderNotRegisteredError(error: unknown): error is ShippingProviderNotRegisteredError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[SHIPPING_PROVIDER_NOT_REGISTERED_MARKER] === true
}

export function createShippingCarrierService(deps: {
  em: EntityManager
  integrationCredentialsService: CredentialsService
}) {
  const { em, integrationCredentialsService } = deps

  async function findShipmentOrThrow(
    shipmentId: string,
    scope: { organizationId: string; tenantId: string },
  ): Promise<CarrierShipment> {
    const shipment = await findOneWithDecryption(
      em,
      CarrierShipment,
      {
        id: shipmentId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!shipment) {
      throw new CarrierShipmentNotFoundError()
    }
    return shipment
  }

  async function findShipmentByTrackingNumberOrThrow(
    providerKey: string,
    trackingNumber: string,
    scope: { organizationId: string; tenantId: string },
  ): Promise<CarrierShipment> {
    const shipment = await findOneWithDecryption(
      em,
      CarrierShipment,
      {
        providerKey,
        trackingNumber,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!shipment) {
      throw new CarrierShipmentNotFoundError()
    }
    return shipment
  }

  async function resolveAdapter(providerKey: string, scope: { organizationId: string; tenantId: string }) {
    const adapter = getShippingAdapter(providerKey)
    if (!adapter) throw new ShippingProviderNotRegisteredError(providerKey)
    const credentials = await integrationCredentialsService.resolve(`carrier_${providerKey}`, scope) ?? {}
    return { adapter, credentials }
  }

  return {
    async calculateRates(input: {
      providerKey: string
      origin: { countryCode: string; postalCode: string; city: string; line1: string; line2?: string }
      destination: { countryCode: string; postalCode: string; city: string; line1: string; line2?: string }
      packages: Array<{ weightKg: number; lengthCm: number; widthCm: number; heightCm: number }>
      receiverPhone?: string
      receiverEmail?: string
      organizationId: string
      tenantId: string
    }) {
      const { adapter, credentials } = await resolveAdapter(input.providerKey, {
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      })
      const mergedCredentials = {
        ...credentials,
        ...(input.receiverPhone !== undefined ? { receiverPhone: input.receiverPhone } : {}),
        ...(input.receiverEmail !== undefined ? { receiverEmail: input.receiverEmail } : {}),
      }
      return adapter.calculateRates({
        origin: input.origin,
        destination: input.destination,
        packages: input.packages,
        credentials: mergedCredentials,
      })
    },

    async createShipment(input: {
      providerKey: string
      orderId: string
      origin: { countryCode: string; postalCode: string; city: string; line1: string; line2?: string }
      destination: { countryCode: string; postalCode: string; city: string; line1: string; line2?: string }
      packages: Array<{ weightKg: number; lengthCm: number; widthCm: number; heightCm: number }>
      serviceCode: string
      labelFormat?: 'pdf' | 'zpl' | 'png'
      senderPhone?: string
      senderEmail?: string
      receiverPhone?: string
      receiverEmail?: string
      targetPoint?: string
      c2cSendingMethod?: string
      idempotencyKey?: string
      organizationId: string
      tenantId: string
    }) {
      const scope = { organizationId: input.organizationId, tenantId: input.tenantId }
      let claim: CarrierShipmentIdempotencyKey | null = null
      if (input.idempotencyKey) {
        const { idempotencyKey: _idempotencyKey, ...fingerprint } = input
        const requestHash = computeShipmentRequestHash(fingerprint)
        const existing = await findShipmentIdempotencyClaim(em, input.idempotencyKey, input.providerKey, scope)
        if (existing) {
          if (existing.requestHash !== requestHash) {
            throw new ShipmentIdempotencyConflictError(input.idempotencyKey)
          }
          if (existing.shipmentId) {
            return findShipmentOrThrow(existing.shipmentId, scope)
          }
          // Claim exists but the original request has not resolved yet (concurrent in-flight).
          throw new ShipmentIdempotencyConflictError(input.idempotencyKey)
        }
        claim = await claimShipmentIdempotency(em, input.idempotencyKey, input.providerKey, requestHash, scope)
        if (!claim) {
          // Lost the claim race with a concurrent request creating the same shipment.
          throw new ShipmentIdempotencyConflictError(input.idempotencyKey)
        }
      }
      let carrierShipmentCreated = false
      try {
        const { adapter, credentials } = await resolveAdapter(input.providerKey, scope)
        const mergedCredentials = {
          ...credentials,
          ...(input.senderPhone !== undefined ? { senderPhone: input.senderPhone } : {}),
          ...(input.senderEmail !== undefined ? { senderEmail: input.senderEmail } : {}),
          ...(input.receiverPhone !== undefined ? { receiverPhone: input.receiverPhone } : {}),
          ...(input.receiverEmail !== undefined ? { receiverEmail: input.receiverEmail } : {}),
          ...(input.targetPoint !== undefined ? { targetPoint: input.targetPoint } : {}),
          ...(input.c2cSendingMethod !== undefined ? { c2cSendingMethod: input.c2cSendingMethod } : {}),
        }
        const created = await adapter.createShipment({
          orderId: input.orderId,
          origin: input.origin,
          destination: input.destination,
          packages: input.packages,
          serviceCode: input.serviceCode,
          credentials: mergedCredentials,
          labelFormat: input.labelFormat,
        })
        carrierShipmentCreated = true
        const shipment = em.create(CarrierShipment, {
          orderId: input.orderId,
          providerKey: input.providerKey,
          carrierShipmentId: created.shipmentId,
          trackingNumber: created.trackingNumber,
          unifiedStatus: 'label_created',
          labelUrl: created.labelUrl ?? null,
          labelData: created.labelData ?? null,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
        })
        await em.persist(shipment).flush()
        if (claim) {
          await resolveShipmentIdempotency(em, claim, shipment.id)
        }
        await emitShippingEvent('shipping_carriers.shipment.created', {
          shipmentId: shipment.id,
          orderId: input.orderId,
          providerKey: input.providerKey,
          trackingNumber: created.trackingNumber,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
        }, { tenantId: input.tenantId, organizationId: input.organizationId })
        return shipment
      } catch (error: unknown) {
        // Release the claim only when the carrier was NOT successfully called, so a retry can
        // proceed. If the carrier already created the shipment, keep the claim so a retry does
        // not produce a duplicate upstream shipment.
        if (claim && !carrierShipmentCreated && input.idempotencyKey && !isShipmentIdempotencyConflictError(error)) {
          await releaseShipmentIdempotency(em, input.idempotencyKey, input.providerKey, scope).catch(() => {})
        }
        throw error
      }
    },

    async getTracking(input: {
      providerKey: string
      shipmentId?: string
      trackingNumber?: string
      organizationId: string
      tenantId: string
    }) {
      const scope = {
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      }
      const { adapter, credentials } = await resolveAdapter(input.providerKey, scope)
      let shipment: CarrierShipment
      if (input.shipmentId) {
        shipment = await findShipmentOrThrow(input.shipmentId, scope)
      } else {
        const trackingNumber = input.trackingNumber
        if (!trackingNumber) {
          throw new CarrierShipmentNotFoundError()
        }
        shipment = await findShipmentByTrackingNumberOrThrow(input.providerKey, trackingNumber, scope)
      }
      return adapter.getTracking({
        shipmentId: shipment.carrierShipmentId,
        trackingNumber: shipment.trackingNumber,
        credentials,
      })
    },

    async refreshTracking(input: {
      providerKey: string
      shipmentId: string
      organizationId: string
      tenantId: string
    }) {
      const scope = { organizationId: input.organizationId, tenantId: input.tenantId }
      const shipment = await findShipmentOrThrow(input.shipmentId, scope)
      const { adapter, credentials } = await resolveAdapter(input.providerKey, scope)
      const tracking = await adapter.getTracking({
        shipmentId: shipment.carrierShipmentId,
        trackingNumber: shipment.trackingNumber,
        credentials,
      })
      const outcome = await em.transactional(async (tx) => {
        const locked = await findOneWithDecryption(
          tx,
          CarrierShipment,
          {
            id: shipment.id,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            deletedAt: null,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
          scope,
        )
        if (!locked) return null
        const previousStatus = locked.unifiedStatus
        locked.trackingEvents = tracking.events
        locked.lastPolledAt = new Date()
        const applied = syncShipmentStatus(locked, tracking.status)
        await tx.flush()
        return { applied, previousStatus }
      }, { clear: true })
      if (outcome?.applied) {
        const eventPayload = {
          shipmentId: shipment.id,
          providerKey: input.providerKey,
          previousStatus: outcome.previousStatus,
          newStatus: tracking.status,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
        }
        const eventScope = { tenantId: input.tenantId, organizationId: input.organizationId }
        await emitShippingEvent('shipping_carriers.shipment.status_changed', eventPayload, eventScope)
        if (TERMINAL_SHIPPING_STATUSES.has(tracking.status)) {
          const terminalEvent = getTerminalShippingEvent(tracking.status)
          if (terminalEvent) await emitShippingEvent(terminalEvent, eventPayload, eventScope)
        }
      }
      return tracking
    },

    async cancelShipment(input: {
      providerKey: string
      shipmentId: string
      reason?: string
      organizationId: string
      tenantId: string
    }) {
      const scope = { organizationId: input.organizationId, tenantId: input.tenantId }
      // Fast pre-check and credential lookup run strictly OUTSIDE withAdvisoryXactLock:
      // integrationCredentialsService.resolve() queries the outer EntityManager, so calling
      // it inside the lock transaction would violate the advisory-lock contract and risk
      // pool-starvation deadlocks under concurrent cancellations.
      const precheckShipment = await findShipmentOrThrow(input.shipmentId, scope)
      if (!isValidShippingTransition(precheckShipment.unifiedStatus as UnifiedShipmentStatus, 'cancelled')) {
        throw new ShipmentCancelNotAllowedError(precheckShipment.unifiedStatus)
      }
      const { adapter, credentials } = await resolveAdapter(input.providerKey, scope)
      // Serialize concurrent cancellations for the same shipment with a per-shipment
      // transaction-scoped advisory lock (non-blocking pg_try_advisory_xact_lock with
      // backoff). Unlike holding a PESSIMISTIC_WRITE row lock across the carrier HTTP
      // call, the advisory lock leaves carrier_shipments unlocked so delivery webhooks
      // and tracking refreshes can commit immediately; the row lock is taken only after
      // the carrier responds to recheck and persist the final status atomically.
      // Per-process holders are capped so bursts across distinct shipments cannot exhaust
      // the DB pool or starve webhooks.
      const lockKey = `shipping_carriers:cancel:${scope.tenantId}:${scope.organizationId}:${input.shipmentId}`
      let result: { status: UnifiedShipmentStatus }
      let shipmentId: string
      try {
        const outcome = await withAdvisoryXactLock(em, lockKey, async (tx) => {
          const shipment = await findOneWithDecryption(
            tx,
            CarrierShipment,
            {
              id: input.shipmentId,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              deletedAt: null,
            },
            undefined,
            scope,
          )
          if (!shipment) {
            throw new CarrierShipmentNotFoundError()
          }
          if (!isValidShippingTransition(shipment.unifiedStatus as UnifiedShipmentStatus, 'cancelled')) {
            throw new ShipmentCancelNotAllowedError(shipment.unifiedStatus)
          }
          const cancelResult = await adapter.cancelShipment({
            shipmentId: shipment.carrierShipmentId,
            reason: input.reason,
            credentials,
          })
          const locked = await findOneWithDecryption(
            tx,
            CarrierShipment,
            {
              id: shipment.id,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              deletedAt: null,
            },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (!locked) throw new CarrierShipmentNotFoundError()
          if (!isValidShippingTransition(locked.unifiedStatus as UnifiedShipmentStatus, 'cancelled')) {
            throw new ShipmentCancelNotAllowedError(locked.unifiedStatus)
          }
          locked.unifiedStatus = cancelResult.status
          await tx.flush()
          return { result: cancelResult, shipmentId: locked.id }
        }, {
          waitDeadlineMs: CANCEL_LOCK_WAIT_DEADLINE_MS,
          maxConcurrentHolders: CANCEL_LOCK_MAX_CONCURRENT_HOLDERS,
        })
        result = outcome.result
        shipmentId = outcome.shipmentId
      } catch (error: unknown) {
        if (error instanceof AdvisoryLockUnavailableError && error.reason === 'deadline') {
          throw new ShipmentCancelInProgressError(input.shipmentId)
        }
        throw error
      }
      await emitShippingEvent('shipping_carriers.shipment.cancelled', {
        shipmentId,
        providerKey: input.providerKey,
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      }, { tenantId: input.tenantId, organizationId: input.organizationId })
      return result
    },

    async findShipmentByCarrierId(
      providerKey: string,
      carrierShipmentId: string,
      scope: { organizationId: string; tenantId: string },
    ) {
      return findOneWithDecryption(
        em,
        CarrierShipment,
        {
          providerKey,
          carrierShipmentId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
    },

    async searchDropOffPoints(input: {
      providerKey: string
      query?: string
      type?: string
      postCode?: string
      organizationId: string
      tenantId: string
    }) {
      const { adapter, credentials } = await resolveAdapter(input.providerKey, {
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      })
      if (!adapter.searchDropOffPoints) {
        throw new Error(`Provider ${input.providerKey} does not support drop-off point search`)
      }
      return adapter.searchDropOffPoints({
        query: input.query,
        type: input.type,
        postCode: input.postCode,
        credentials,
      })
    },

    async clearForOrders(
      scope: PrivacyScope,
      orderIds: readonly string[],
      options?: { dryRun?: boolean; em?: EntityManager },
    ): Promise<PrivacyRecordRef[]> {
      if (!scope.tenantId || orderIds.length === 0) return []
      const normalizedIds = Array.from(new Set(orderIds.filter((id) => typeof id === 'string' && id.trim().length > 0)))
      if (normalizedIds.length === 0) return []

      const targetEm = options?.em ?? em
      const where: Record<string, unknown> = {
        tenantId: scope.tenantId,
        orderId: { $in: normalizedIds },
      }
      if (scope.organizationId) {
        where.organizationId = scope.organizationId
      }

      const shipments = await findWithDecryption(
        targetEm,
        CarrierShipment,
        where,
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (shipments.length === 0) return []

      const touched: PrivacyRecordRef[] = shipments.map((shipment) => ({
        entityType: 'shipping_carriers:carrier_shipment',
        recordId: shipment.id,
        organizationId: shipment.organizationId ?? null,
      }))

      if (!options?.dryRun) {
        for (const shipment of shipments) {
          shipment.labelData = null
          shipment.labelUrl = null
          if (Array.isArray(shipment.trackingEvents)) {
            shipment.trackingEvents = shipment.trackingEvents.map((event) => ({
              status: event.status,
              occurredAt: event.occurredAt,
            }))
          }
        }
        await targetEm.flush()
      }

      return touched
    },
  }
}

export type ShippingCarrierService = ReturnType<typeof createShippingCarrierService>
