import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CarrierLabelPurchaseAttempt } from '../data/entities'
import { isShipmentIdempotencyConflictError } from './shipment-idempotency'
import { listShippingAdapters } from './adapter-registry'

const logger = createLogger('shipping_carriers')

const uuid = z.string().uuid()

const labelRequestedEventSchema = z.object({
  packingTaskId: uuid,
  labelRequestId: uuid,
  salesOrderId: uuid,
  salesShipmentId: uuid,
  warehouseId: uuid,
  tenantId: uuid,
  organizationId: uuid,
})

export type LabelRequestedEvent = z.infer<typeof labelRequestedEventSchema>

export type LabelAddress = {
  countryCode: string
  postalCode: string
  city: string
  line1: string
  line2?: string
}

export type LabelPackage = {
  weightKg: number
  lengthCm: number
  widthCm: number
  heightCm: number
}

export type LabelPurchaseRequest = {
  providerKey: string
  orderId: string
  origin: LabelAddress
  destination: LabelAddress
  packages: LabelPackage[]
  serviceCode: string
  labelFormat?: 'pdf' | 'zpl' | 'png'
}

export type LabelPurchaseSelection =
  | { kind: 'ready'; input: LabelPurchaseRequest }
  | { kind: 'declined' }
  | { kind: 'unavailable' }

export type LabelPurchaseSelector = (event: LabelRequestedEvent) => Promise<LabelPurchaseSelection>

export type LabelPurchaseDeps = {
  em: EntityManager
  selectInput: LabelPurchaseSelector
  createShipment: (
    input: LabelPurchaseRequest & { idempotencyKey: string; organizationId: string; tenantId: string },
  ) => Promise<{ id: string }>
  markPrinted: (event: LabelRequestedEvent) => Promise<void>
  markFailed: (event: LabelRequestedEvent) => Promise<void>
}

export class LabelPurchaseDeclinedError extends Error {
  readonly purchaseConfirmed = false

  constructor() {
    super('[internal] Carrier confirmed no label purchase')
    this.name = 'LabelPurchaseDeclinedError'
  }
}

export function readLabelRequestedEvent(payload: unknown): LabelRequestedEvent | null {
  const parsed = labelRequestedEventSchema.safeParse(payload)
  return parsed.success ? parsed.data : null
}

export function labelPurchaseInputFromSnapshots(input: {
  salesOrderId: string
  shippingAddress: Record<string, unknown> | null
  shippingMethod: Record<string, unknown> | null
  warehouseAddress: Record<string, unknown> | null
  adapterKeys: string[]
}): LabelPurchaseSelection {
  const origin = toAddress(input.warehouseAddress)
  const destination = toAddress(input.shippingAddress)
  const packages = readPackages(input.shippingMethod)
  const serviceCode =
    textField(input.shippingMethod, 'serviceLevel') ??
    textField(input.shippingMethod, 'serviceCode') ??
    textField(input.shippingMethod, 'code')
  const providerKey = selectProvider(input.shippingMethod, input.adapterKeys)
  if (!origin || !destination || !packages || !serviceCode) return { kind: 'unavailable' }
  if (!providerKey) return input.adapterKeys.length === 0 ? { kind: 'declined' } : { kind: 'unavailable' }
  const labelFormat = readLabelFormat(input.shippingMethod)
  return {
    kind: 'ready',
    input: {
      providerKey,
      orderId: input.salesOrderId,
      origin,
      destination,
      packages,
      serviceCode,
      ...(labelFormat ? { labelFormat } : {}),
    },
  }
}

export async function selectLabelPurchaseFromRecords(
  em: EntityManager,
  event: LabelRequestedEvent,
): Promise<LabelPurchaseSelection> {
  try {
    const sales = await import('@open-mercato/core/modules/sales/data/entities')
    const wms = await import('@open-mercato/core/modules/wms/data/entities')
    const scope = { tenantId: event.tenantId, organizationId: event.organizationId }
    const order = await findOneWithDecryption(
      em,
      sales.SalesOrder,
      { id: event.salesOrderId, deletedAt: null },
      undefined,
      scope,
    )
    const warehouse = await findOneWithDecryption(
      em,
      wms.Warehouse,
      { id: event.warehouseId, deletedAt: null },
      undefined,
      scope,
    )
    if (!order || !warehouse) return { kind: 'unavailable' }
    return labelPurchaseInputFromSnapshots({
      salesOrderId: event.salesOrderId,
      shippingAddress: recordOrNull(order.shippingAddressSnapshot),
      shippingMethod: recordOrNull(order.shippingMethodSnapshot),
      warehouseAddress: {
        addressLine1: warehouse.addressLine1 ?? null,
        city: warehouse.city ?? null,
        postalCode: warehouse.postalCode ?? null,
        country: warehouse.country ?? null,
      },
      adapterKeys: listShippingAdapters().map((adapter) => adapter.providerKey),
    })
  } catch (error) {
    if (!isMissingModule(error)) reportPurchaseProblem(error, event, 'lookup_failed')
    return { kind: 'unavailable' }
  }
}

export async function purchaseLabelForPackingEvent(
  event: LabelRequestedEvent,
  deps: LabelPurchaseDeps,
): Promise<'purchased' | 'declined' | 'pending'> {
  const scope = { tenantId: event.tenantId, organizationId: event.organizationId }
  const existing = await findOneWithDecryption(
    deps.em,
    CarrierLabelPurchaseAttempt,
    {
      packingTaskId: event.packingTaskId,
      labelRequestId: event.labelRequestId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    },
    undefined,
    scope,
  )
  if (existing) return settleExisting(existing, event, deps)

  const claim = deps.em.create(CarrierLabelPurchaseAttempt, {
    packingTaskId: event.packingTaskId,
    labelRequestId: event.labelRequestId,
    providerKey: null,
    requestInput: null,
    shipmentId: null,
    outcome: 'claimed',
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  try {
    await deps.em.persist(claim).flush()
  } catch (error) {
    if (error instanceof UniqueConstraintViolationException) return 'pending'
    throw error
  }
  return runOwnedClaim(claim, event, deps)
}

async function settleExisting(
  claim: CarrierLabelPurchaseAttempt,
  event: LabelRequestedEvent,
  deps: LabelPurchaseDeps,
): Promise<'purchased' | 'declined' | 'pending'> {
  if (claim.outcome === 'completed' && claim.shipmentId) {
    await deps.markPrinted(event)
    return 'purchased'
  }
  if (claim.outcome === 'declined') {
    await deps.markFailed(event)
    return 'declined'
  }
  return 'pending'
}

async function runOwnedClaim(
  claim: CarrierLabelPurchaseAttempt,
  event: LabelRequestedEvent,
  deps: LabelPurchaseDeps,
): Promise<'purchased' | 'declined' | 'pending'> {
  const selection = await deps.selectInput(event)
  if (selection.kind === 'unavailable') {
    claim.outcome = 'ambiguous'
    await deps.em.flush()
    reportPurchaseProblem(new Error('[internal] Label purchase input is incomplete'), event, 'unavailable')
    return 'pending'
  }
  if (selection.kind === 'declined') {
    claim.outcome = 'declined'
    await deps.em.flush()
    await deps.markFailed(event)
    return 'declined'
  }
  const input: LabelPurchaseRequest = { ...selection.input, orderId: event.salesOrderId }
  claim.providerKey = input.providerKey
  claim.requestInput = input
  await deps.em.flush()
  try {
    const shipment = await deps.createShipment({
      ...input,
      idempotencyKey: `label:${event.packingTaskId}:${event.labelRequestId}`,
      organizationId: event.organizationId,
      tenantId: event.tenantId,
    })
    claim.outcome = 'completed'
    claim.shipmentId = shipment.id
    await deps.em.flush()
    await deps.markPrinted(event)
    return 'purchased'
  } catch (error) {
    if (isShipmentIdempotencyConflictError(error)) return 'pending'
    if (isConfirmedNoPurchase(error)) {
      claim.outcome = 'declined'
      await deps.em.flush()
      await deps.markFailed(event)
      return 'declined'
    }
    claim.outcome = 'ambiguous'
    await deps.em.flush()
    reportPurchaseProblem(error, event, 'ambiguous')
    return 'pending'
  }
}

function isConfirmedNoPurchase(error: unknown): boolean {
  if (isShipmentIdempotencyConflictError(error)) return false
  if (error instanceof LabelPurchaseDeclinedError) return true
  if (error instanceof Error && error.message.includes('No shipping adapter registered')) return true
  return !!error && typeof error === 'object' && (error as { purchaseConfirmed?: boolean }).purchaseConfirmed === false
}

function reportPurchaseProblem(error: unknown, event: LabelRequestedEvent, reason: string): void {
  logger.error('Label purchase did not finish', {
    err: error,
    packingTaskId: event.packingTaskId,
    labelRequestId: event.labelRequestId,
    reason,
  })
  reportTelemetryError(error instanceof Error ? error : new Error('[internal] label purchase did not finish'), {
    module: 'shipping_carriers',
    code: 'shipping_carriers.label_unresolved',
    attributes: { reason },
  })
}

function isMissingModule(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND'
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function textField(source: Record<string, unknown> | null, key: string): string | null {
  if (!source) return null
  const value = source[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toAddress(source: Record<string, unknown> | null): LabelAddress | null {
  const countryCode = textField(source, 'countryCode') ?? textField(source, 'country')
  const postalCode = textField(source, 'postalCode')
  const city = textField(source, 'city')
  const line1 = textField(source, 'line1') ?? textField(source, 'addressLine1')
  const line2 = textField(source, 'line2') ?? textField(source, 'addressLine2')
  if (!countryCode || countryCode.length < 2 || countryCode.length > 3 || !postalCode || !city || !line1) return null
  return { countryCode, postalCode, city, line1, ...(line2 ? { line2 } : {}) }
}

function readPackages(method: Record<string, unknown> | null): LabelPackage[] | null {
  const raw = method?.packages
  if (!Array.isArray(raw) || raw.length === 0) return null
  const packages: LabelPackage[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const record = entry as Record<string, unknown>
    const weightKg = readPositive(record.weightKg)
    const lengthCm = readPositive(record.lengthCm)
    const widthCm = readPositive(record.widthCm)
    const heightCm = readPositive(record.heightCm)
    if (weightKg == null || lengthCm == null || widthCm == null || heightCm == null) return null
    packages.push({ weightKg, lengthCm, widthCm, heightCm })
  }
  return packages
}

function readPositive(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return value
}

function selectProvider(method: Record<string, unknown> | null, adapterKeys: string[]): string | null {
  const named = textField(method, 'providerKey')
  if (named && adapterKeys.includes(named)) return named
  if (adapterKeys.length === 1) return adapterKeys[0]
  return null
}

function readLabelFormat(method: Record<string, unknown> | null): LabelPurchaseRequest['labelFormat'] | null {
  const value = textField(method, 'labelFormat')
  if (value === 'pdf' || value === 'zpl' || value === 'png') return value
  return null
}
