"use client"

import * as React from 'react'
import { MapPin, Truck } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import { AmountInput } from '@open-mercato/ui/primitives/amount-input'
import { resolveMoney, moneyInputSchema, fitsCurrencyPrecision, isNegativeMoney, serializeMoney, type Money } from '@open-mercato/shared/lib/money'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Label } from '@open-mercato/ui/primitives/label'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { CrudForm, type CrudCustomFieldRenderProps, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { salesDocumentMutationVersion } from './optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { cn } from '@open-mercato/shared/lib/utils'
import { E } from '#generated/entities.ids.generated'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatMoney, roundAutoFilledAmount, toExactAmount, type CurrencyPrecision } from './lineItemUtils'
import { loadCurrencyDecimalPlaces } from './currencyDecimalPlaces'
import {
  compareDecimals,
  decimalToString,
  divideDecimals,
  maxDecimal,
  minDecimal,
  multiplyDecimals,
  sumDecimals,
  DEFAULT_AMOUNT_DECIMAL_PLACES,
} from '@open-mercato/shared/lib/decimal'
import type { OrderLine, ShipmentRow } from './shipmentTypes'
import { formatAddressString, type AddressFormatStrategy, type AddressValue } from '@open-mercato/ui/backend/detail/addressFormat'
import { isActiveShipmentStatus } from '@open-mercato/core/modules/sales/lib/shipments/status'
import { normalizeCustomFieldSubmitValue, extractCustomFieldValues } from './customFieldHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

type ShippingMethodOption = {
  id: string
  name: string
  code: string
  currencyCode: string | null
  providerKey: string | null
  baseRateNet: string | null
  baseRateGross: string | null
  minPrice: string | null
  avgPrice: string | null
}

type ShipmentDialogProps = {
  open: boolean
  mode: 'create' | 'edit'
  shipment: ShipmentRow | null
  lines: OrderLine[]
  orderId: string
  currencyCode?: string | null
  organizationId: string | null
  tenantId: string | null
  documentUpdatedAt?: string | null
  computeAvailable: (lineId: string, excludeShipmentId?: string | null) => number
  shippingAddressSnapshot?: NormalizedAddressSnapshot | Record<string, unknown> | null
  onClose: () => void
  onSaved: () => Promise<void>
  onDocumentChanged?: () => Promise<void>
  onAddComment?: (body: string) => Promise<void>
}

type ShipmentAddressOption = {
  id: string
  label: string
  summary: string
  snapshot: NormalizedAddressSnapshot
}

type StatusOption = {
  id: string
  value: string
  label: string
  color: string | null
}

function mergeShippingMethodOptions(
  options: ShippingMethodOption[],
  selected: ShippingMethodOption | null,
): ShippingMethodOption[] {
  if (!selected) return options
  if (options.some((option) => option.id === selected.id)) return options
  return [selected, ...options]
}

function mergeStatusOptions(options: StatusOption[], selected: StatusOption | null): StatusOption[] {
  if (!selected) return options
  if (options.some((option) => option.id === selected.id)) return options
  return [selected, ...options]
}

function mapStatusOption(entry: Record<string, unknown>): StatusOption | null {
  const id = typeof entry.id === 'string' ? entry.id : null
  const value = typeof entry.value === 'string' ? entry.value : null
  if (!id || !value) return null
  const label =
    typeof entry.label === 'string' && entry.label.trim().length
      ? entry.label
      : value
  const color =
    typeof entry.color === 'string' && entry.color.trim().length ? entry.color : null
  return { id, value, label, color }
}

const ADDRESS_SNAPSHOT_KEY = 'shipmentAddressSnapshot'
const ADDRESS_FORMAT: AddressFormatStrategy = 'line_first'
const SHIPPING_ADJUSTMENT_TOGGLE_ID = 'shipment-add-shipping-adjustment'
const SHIPPING_ADJUSTMENT_LABEL_ID = 'shipment-add-shipping-adjustment-label'
const SHIPPING_ADJUSTMENT_HELP_ID = 'shipment-add-shipping-adjustment-help'

type NormalizedAddressSnapshot = {
  id?: string
  documentAddressId?: string
  name?: string
  purpose?: string
  companyName?: string
  addressLine1?: string
  addressLine2?: string
  buildingNumber?: string
  flatNumber?: string
  city?: string
  region?: string
  postalCode?: string
  country?: string
  latitude?: number
  longitude?: number
  isPrimary?: boolean
  [key: string]: string | number | boolean | null | undefined
}

const parseTrackingNumbers = (value: string | null | undefined): string[] =>
  (value ?? '')
    .split(/[\n,]/g)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

const normalizePrice = (value: unknown): string | null => {
  const parsed = toExactAmount(value)
  if (parsed === null) return null
  if (compareDecimals(parsed, 0) <= 0) return null
  return parsed
}

const resolveShippingAmount = (
  unitAmount: string | null,
  quantity: number,
  currency: CurrencyPrecision,
): string | null => {
  if (unitAmount === null || !(quantity > 0)) return null
  const amount = maxDecimal(multiplyDecimals(unitAmount, quantity), 0)
  return roundAutoFilledAmount(amount, currency, unitAmount)
}

const readStringField = (input: Record<string, unknown>, keys: string[]): string | null => {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length) return value.trim()
  }
  return null
}

const normalizeAddressSnapshot = (
  input?: Record<string, unknown> | null,
): NormalizedAddressSnapshot | null => {
  if (!input || typeof input !== 'object') return null
  const normalized: NormalizedAddressSnapshot = {}
  const assignString = (target: string, ...sourceKeys: string[]) => {
    const value = readStringField(input as Record<string, unknown>, sourceKeys)
    if (value) normalized[target] = value
  }
  const assignOther = (target: string, value: unknown) => {
    if (typeof value === 'boolean') {
      normalized[target] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      normalized[target] = value
    }
  }

  const id =
    readStringField(input as Record<string, unknown>, ['customerAddressId', 'customer_address_id']) ??
    readStringField(input as Record<string, unknown>, ['id'])
  if (id) normalized.id = id
  const documentAddressId = readStringField(input as Record<string, unknown>, ['documentAddressId', 'document_address_id'])
  if (documentAddressId && documentAddressId !== id) normalized.documentAddressId = documentAddressId

  assignString('name', 'name')
  assignString('purpose', 'purpose')
  assignString('companyName', 'companyName', 'company_name')
  assignString('addressLine1', 'addressLine1', 'address_line1')
  assignString('addressLine2', 'addressLine2', 'address_line2')
  assignString('buildingNumber', 'buildingNumber', 'building_number')
  assignString('flatNumber', 'flatNumber', 'flat_number')
  assignString('city', 'city')
  assignString('region', 'region')
  assignString('postalCode', 'postalCode', 'postal_code')
  assignString('country', 'country')
  assignOther('latitude', (input as any).latitude ?? null)
  assignOther('longitude', (input as any).longitude ?? null)
  assignOther('isPrimary', (input as any).isPrimary ?? (input as any).is_primary ?? false)

  return Object.keys(normalized).length ? normalized : null
}

const mapSnapshotToAddressValue = (snapshot: NormalizedAddressSnapshot): AddressValue => ({
  addressLine1: readStringField(snapshot, ['addressLine1']),
  addressLine2: readStringField(snapshot, ['addressLine2']),
  buildingNumber: readStringField(snapshot, ['buildingNumber']),
  flatNumber: readStringField(snapshot, ['flatNumber']),
  city: readStringField(snapshot, ['city']),
  region: readStringField(snapshot, ['region']),
  postalCode: readStringField(snapshot, ['postalCode']),
  country: readStringField(snapshot, ['country']),
  companyName: readStringField(snapshot, ['companyName']),
})

const snapshotKey = (snapshot?: NormalizedAddressSnapshot | null): string | null => {
  if (!snapshot || typeof snapshot !== 'object') return null
  const normalized: Record<string, unknown> = {}
  Object.keys(snapshot)
    .sort((a, b) => a.localeCompare(b))
    .forEach((key) => {
      normalized[key] = snapshot[key]
  })
  return JSON.stringify(normalized)
}

const fallbackAddressId = (id?: string): string => id ?? 'address'

const buildAddressOption = (
  snapshot?: NormalizedAddressSnapshot | Record<string, unknown> | null,
  opts?: { id?: string; label?: string },
): ShipmentAddressOption | null => {
  const normalized = normalizeAddressSnapshot(snapshot)
  if (!normalized) return null
  const value = mapSnapshotToAddressValue(normalized)
  const summary = formatAddressString(value, ADDRESS_FORMAT)
  const label: string =
    (opts?.label ?? normalized.name ?? normalized.purpose ?? summary ?? normalized.companyName) ??
    fallbackAddressId(opts?.id)
  const normalizedId =
    (typeof normalized.documentAddressId === 'string' && normalized.documentAddressId) ||
    (typeof normalized.id === 'string' && normalized.id) ||
    null
  const id = opts?.id ?? normalizedId ?? fallbackAddressId(opts?.id)
  return {
    id,
    label: label || id,
    summary: summary || label || id,
    snapshot: normalized,
  }
}

const dedupeAddressOptions = (options: ShipmentAddressOption[]): ShipmentAddressOption[] => {
  const seen = new Set<string>()
  return options.reduce<ShipmentAddressOption[]>((acc, option) => {
    const key = snapshotKey(option.snapshot) ?? option.id
    if (seen.has(key)) return acc
    seen.add(key)
    acc.push(option)
    return acc
  }, [])
}

const extractShipmentAddressSnapshot = (
  metadata?: Record<string, unknown> | null,
): NormalizedAddressSnapshot | null => {
  if (!metadata || typeof metadata !== 'object') return null
  const raw = (metadata as any)[ADDRESS_SNAPSHOT_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return normalizeAddressSnapshot(raw as Record<string, unknown>)
}

const addressOptionsSignature = (options: ShipmentAddressOption[]): string =>
  options.map((option) => `${snapshotKey(option.snapshot) ?? ''}::${option.id}`).join('||')

function useStableAddressOptions(options: ShipmentAddressOption[]): ShipmentAddressOption[] {
  const signature = addressOptionsSignature(options)
  const stableRef = React.useRef(options)
  const signatureRef = React.useRef(signature)
  if (signatureRef.current !== signature) {
    signatureRef.current = signature
    stableRef.current = options
  }
  return stableRef.current
}

export function ShipmentDialog({
  open,
  mode,
  shipment,
  lines,
  orderId,
  currencyCode,
  organizationId,
  tenantId,
  documentUpdatedAt,
  computeAvailable,
  shippingAddressSnapshot,
  onClose,
  onSaved,
  onDocumentChanged,
  onAddComment,
}: ShipmentDialogProps) {
  const t = useT()
  const locale = useLocale()
  const { state: chromePolicyState, features } = useBackendChromePolicy()
  const canManageOrders = chromePolicyState === 'ready' && hasFeature(features, 'sales.orders.manage')
  const canChangeOrderStatus = mode === 'create' && canManageOrders
  const [formResetKey, setFormResetKey] = React.useState(0)
  const [shippingMethods, setShippingMethods] = React.useState<ShippingMethodOption[]>([])
  const [shippingMethodLoading, setShippingMethodLoading] = React.useState(false)
  const [addressOptions, setAddressOptions] = React.useState<ShipmentAddressOption[]>([])
  const [addressLoading, setAddressLoading] = React.useState(false)
  const [addressError, setAddressError] = React.useState<string | null>(null)
  const addressLoadPromiseRef = React.useRef<{
    orderId: string
    promise: Promise<ShipmentAddressOption[]>
  } | null>(null)
  const currentAddressOrderIdRef = React.useRef(orderId)
  currentAddressOrderIdRef.current = orderId
  const initializedDialogKeyRef = React.useRef<string | null>(null)
  const [documentStatuses, setDocumentStatuses] = React.useState<StatusOption[]>([])
  const [lineStatuses, setLineStatuses] = React.useState<StatusOption[]>([])
  const [shipmentStatuses, setShipmentStatuses] = React.useState<StatusOption[]>([])
  const [documentStatusLoading, setDocumentStatusLoading] = React.useState(false)
  const [lineStatusLoading, setLineStatusLoading] = React.useState(false)
  const [shipmentStatusLoading, setShipmentStatusLoading] = React.useState(false)
  const dialogContentRef = React.useRef<HTMLDivElement | null>(null)
  const itemErrorSetterRef = React.useRef<((errors: Record<string, string | undefined>) => void) | null>(null)

  const baseItems = React.useMemo(
    () =>
      lines.reduce<Record<string, string>>((acc, line) => {
        acc[line.id] = ''
        return acc
      }, {}),
    [lines],
  )

  const shipmentAddressSnapshot = React.useMemo(
    () => extractShipmentAddressSnapshot(shipment?.metadata),
    [shipment?.metadata],
  )

  const normalizedShippingAddressSnapshot = React.useMemo(
    () => normalizeAddressSnapshot(shippingAddressSnapshot ?? null),
    [shippingAddressSnapshot],
  )

  const shippingAddressOption = React.useMemo(
    () =>
      buildAddressOption(normalizedShippingAddressSnapshot ?? null, {
        id: 'shipping-address',
        label: t('sales.documents.shipments.shippingAddressLabel', 'Shipping address'),
      }),
    [normalizedShippingAddressSnapshot, t],
  )

  const shipmentAddressOption = React.useMemo(
    () =>
      buildAddressOption(shipmentAddressSnapshot ?? null, {
        id: 'shipment-address',
        label: t('sales.documents.shipments.shipmentAddressLabel', 'Shipment address'),
      }),
    [shipmentAddressSnapshot, t],
  )

  const computedBaseAddressOptions = React.useMemo(
    () =>
      dedupeAddressOptions(
        [shippingAddressOption, shipmentAddressOption].filter(
          (entry): entry is ShipmentAddressOption => Boolean(entry),
        ),
      ),
    [shipmentAddressOption, shippingAddressOption],
  )
  const baseAddressOptions = useStableAddressOptions(computedBaseAddressOptions)

  const preferredAddressId = React.useMemo(() => {
    const shipmentKey = snapshotKey(shipmentAddressSnapshot)
    if (shipmentKey) {
      const match = baseAddressOptions.find(
        (option) => snapshotKey(option.snapshot) === shipmentKey
      )
      if (match) return match.id
    }
    if (normalizedShippingAddressSnapshot) {
      const shippingKey = snapshotKey(normalizedShippingAddressSnapshot)
      const match = baseAddressOptions.find(
        (option) => snapshotKey(option.snapshot) === shippingKey
      )
      if (match) return match.id
    }
    return baseAddressOptions[0]?.id ?? ''
  }, [baseAddressOptions, shipmentAddressSnapshot, normalizedShippingAddressSnapshot])

  const initialValues = React.useMemo(
    () => ({
      shipmentNumber: shipment?.shipmentNumber ?? '',
      carrierName: shipment?.carrierName ?? '',
      shippingMethodId: shipment?.shippingMethodId ?? '',
      shipmentAddressId: preferredAddressId,
      shippedAt: shipment?.shippedAt ? shipment.shippedAt.slice(0, 10) : '',
      deliveredAt: shipment?.deliveredAt ? shipment.deliveredAt.slice(0, 10) : '',
      trackingNumbers: shipment?.trackingNumbers?.join('\n') ?? '',
      notes: shipment?.notes ?? '',
      statusEntryId: shipment?.statusEntryId ?? '',
      documentStatusEntryId: '',
      lineStatusEntryId: '',
      postComment: true,
      addShippingAdjustment: !shipment,
      items: lines.reduce<Record<string, string>>((acc, line) => {
        const found = shipment?.items.find((item) => item.orderLineId === line.id)
        acc[line.id] = found ? String(found.quantity) : ''
        return acc
      }, baseItems),
      ...extractCustomFieldValues(shipment),
    }),
    [
      baseItems,
      lines,
      mode,
      preferredAddressId,
      shipment?.carrierName,
      shipment?.customValues,
      shipment?.deliveredAt,
      shipment?.items,
      shipment?.metadata,
      shipment?.notes,
      shipment?.shipmentNumber,
      shipment?.shippedAt,
      shipment?.shippingMethodId,
      shipment?.statusEntryId,
      shipment?.trackingNumbers,
      shippingAddressSnapshot,
      shipmentAddressSnapshot,
    ],
  )

  const addressOptionsMap = React.useMemo(() => {
    const map = new Map<string, ShipmentAddressOption>()
    addressOptions.forEach((option) => map.set(option.id, option))
    return map
  }, [addressOptions])

  const registerItemErrors = React.useCallback((updater: (errors: Record<string, string | undefined>) => void) => {
    itemErrorSetterRef.current = updater
  }, [])

  const clearItemErrors = React.useCallback(() => {
    itemErrorSetterRef.current?.({})
  }, [])

  const ensureShippingMethodOption = React.useCallback(
    (option: ShippingMethodOption | null) => {
      if (!option) return
      setShippingMethods((prev) => {
        if (prev.some((entry) => entry.id === option.id)) return prev
        return [...prev, option]
      })
    },
    [],
  )

  const mapDocumentAddressOption = React.useCallback(
    (item: Record<string, unknown>): ShipmentAddressOption | null => {
      const snapshot = normalizeAddressSnapshot({
        documentAddressId: readStringField(item, ['id']),
        customerAddressId: readStringField(item, ['customer_address_id', 'customerAddressId']),
        name: readStringField(item, ['name']),
        purpose: readStringField(item, ['purpose']),
        companyName: readStringField(item, ['company_name', 'companyName']),
        addressLine1: readStringField(item, ['address_line1', 'addressLine1']),
        addressLine2: readStringField(item, ['address_line2', 'addressLine2']),
        buildingNumber: readStringField(item, ['building_number', 'buildingNumber']),
        flatNumber: readStringField(item, ['flat_number', 'flatNumber']),
        city: readStringField(item, ['city']),
        region: readStringField(item, ['region']),
        postalCode: readStringField(item, ['postal_code', 'postalCode']),
        country: readStringField(item, ['country']),
      })
      if (!snapshot) return null
      const label =
        snapshot.name ??
        snapshot.purpose ??
        t('sales.documents.shipments.addressFallback', 'Document address')
      const id =
        readStringField(item, ['id']) ??
        readStringField(item, ['customer_address_id', 'customerAddressId']) ??
        undefined
      return buildAddressOption(snapshot, { id, label })
    },
    [t],
  )

  const mergeAddressOptions = React.useCallback(
    (options: ShipmentAddressOption[]) =>
      setAddressOptions((prev) => {
        const next = dedupeAddressOptions([...prev, ...options])
        return next.length === prev.length ? prev : next
      }),
    [],
  )

  const loadAddressOptions = React.useCallback((): Promise<ShipmentAddressOption[]> => {
    const activeRequest = addressLoadPromiseRef.current
    if (activeRequest?.orderId === orderId) return activeRequest.promise

    setAddressLoading(true)
    const request = (async () => {
      try {
        const params = new URLSearchParams({
          page: '1',
          pageSize: '100',
          documentId: orderId,
          documentKind: 'order',
        })
        const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
          `/api/sales/document-addresses?${params.toString()}`,
          undefined,
          { fallback: { items: [] } },
        )
        const items = Array.isArray(response.result?.items) ? response.result.items : []
        const mapped = items
          .map((item) => mapDocumentAddressOption(item))
          .filter((entry): entry is ShipmentAddressOption => Boolean(entry))
        const loadedOptions = dedupeAddressOptions([...baseAddressOptions, ...mapped])
        if (currentAddressOrderIdRef.current !== orderId) return baseAddressOptions
        mergeAddressOptions(loadedOptions)
        setAddressError(null)
        return loadedOptions
      } catch (err) {
        logger.error('sales.shipments.addresses.load', { err })
        if (currentAddressOrderIdRef.current === orderId) {
          setAddressError(
            t('sales.documents.shipments.addressLoadError', 'Failed to load addresses.'),
          )
        }
        return baseAddressOptions
      }
    })()
    addressLoadPromiseRef.current = { orderId, promise: request }
    void request.then(() => {
      if (addressLoadPromiseRef.current?.promise === request) {
        addressLoadPromiseRef.current = null
        setAddressLoading(false)
      }
    })
    return request
  }, [baseAddressOptions, mapDocumentAddressOption, mergeAddressOptions, orderId, t])

  const buildPriceSubtitle = React.useCallback(
    (option: ShippingMethodOption): string | undefined => {
      const currency = option.currencyCode ?? currencyCode ?? undefined
      const parts: string[] = []
      if (option.avgPrice !== null) {
        parts.push(
          t('sales.documents.shipments.shippingMethodAvg', 'Avg {{price}}', {
            price: formatMoney(option.avgPrice, currency ?? null, locale),
          }),
        )
      }
      if (option.minPrice !== null) {
        parts.push(
          t('sales.documents.shipments.shippingMethodMin', 'Min {{price}}', {
            price: formatMoney(option.minPrice, currency ?? null, locale),
          }),
        )
      }
      if (parts.length === 0) return undefined
      return parts.join(' · ')
    },
    [currencyCode, locale, t],
  )

  const mapShippingMethod = React.useCallback(
    (item: Record<string, unknown>): ShippingMethodOption | null => {
      const id = typeof item.id === 'string' ? item.id : null
      const name = typeof item.name === 'string' ? item.name : null
      const code = typeof (item as any).code === 'string' ? (item as any).code : null
      if (!id || !name) return null
      const baseRateNet = normalizePrice((item as any).baseRateNet ?? (item as any).base_rate_net)
      const baseRateGross = normalizePrice((item as any).baseRateGross ?? (item as any).base_rate_gross)
      const prices = [baseRateNet, baseRateGross].filter((value): value is string => value !== null)
      const minPrice = prices.length ? decimalToString(minDecimal(...prices)) : null
      const avgPrice = prices.length
        ? decimalToString(divideDecimals(sumDecimals(prices), prices.length, DEFAULT_AMOUNT_DECIMAL_PLACES))
        : null
      return {
        id,
        name,
        code: code ?? id,
        currencyCode: typeof (item as any).currencyCode === 'string' ? (item as any).currencyCode : null,
        providerKey: typeof item.providerKey === 'string' ? item.providerKey : null,
        baseRateNet,
        baseRateGross,
        minPrice,
        avgPrice,
      }
    },
    [],
  )

  const loadShippingMethods = React.useCallback(
    async (query?: string, opts?: { applyLoadingState?: boolean }): Promise<ShippingMethodOption[]> => {
      const applyLoadingState = opts?.applyLoadingState !== false
      if (applyLoadingState) setShippingMethodLoading(true)
      try {
        const params = new URLSearchParams({ page: '1', pageSize: '50' })
        if (query && query.trim().length) params.set('search', query.trim())
        const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
          `/api/sales/shipping-methods?${params.toString()}`,
          undefined,
          { fallback: { items: [] } },
        )
        const items = Array.isArray(response.result?.items) ? response.result.items : []
        const options = items
          .map((item) => mapShippingMethod(item))
          .filter((entry): entry is ShippingMethodOption => !!entry)
        if (!query) {
          setShippingMethods((current) =>
            current.reduce(
              (next, selected) => mergeShippingMethodOptions(next, selected),
              options,
            ),
          )
        }
        return options
      } catch (err) {
        logger.error('sales.shipments.shipping-methods.load', { err })
        return []
      } finally {
        if (applyLoadingState) setShippingMethodLoading(false)
      }
    },
    [mapShippingMethod],
  )

  const fetchShippingMethodItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      if (!query || !query.trim()) {
        const options =
          shippingMethods.length > 0
            ? shippingMethods
            : await loadShippingMethods(undefined, { applyLoadingState: true })
        return options.map((option) => ({
          id: option.id,
          title: option.name,
          subtitle: [option.code, buildPriceSubtitle(option)].filter(Boolean).join(' • ') || undefined,
          icon: (
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <Truck className="h-4 w-4" />
            </div>
          ),
        }))
      }

      const options = await loadShippingMethods(query, { applyLoadingState: false })
      const needle = query?.trim().toLowerCase() ?? ''
      const filtered = options.filter(
        (opt) =>
          !needle ||
          opt.name.toLowerCase().includes(needle) ||
          opt.code.toLowerCase().includes(needle),
      )
      return filtered.map((option) => ({
        id: option.id,
        title: option.name,
        subtitle: [option.code, buildPriceSubtitle(option)].filter(Boolean).join(' • ') || undefined,
        icon: (
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Truck className="h-4 w-4" />
          </div>
        ),
      }))
    },
    [buildPriceSubtitle, loadShippingMethods, shippingMethods],
  )

  const renderStatusIcon = React.useCallback(
    (color?: string | null) => (
      <span
        className="h-2.5 w-2.5 rounded-full border border-border/70"
        style={color ? { backgroundColor: color, borderColor: color } : undefined}
      />
    ),
    [],
  )

  const shippingMethodLookupOptions = React.useMemo<LookupSelectItem[]>(
    () =>
      shippingMethods.map((option) => ({
        id: option.id,
        title: option.name,
        subtitle: [option.code, buildPriceSubtitle(option)].filter(Boolean).join(' • ') || undefined,
        icon: (
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Truck className="h-4 w-4" />
          </div>
        ),
      })),
    [buildPriceSubtitle, shippingMethods],
  )

  const loadDocumentStatuses = React.useCallback(async (): Promise<StatusOption[]> => {
    setDocumentStatusLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/order-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      const items = Array.isArray(response.result?.items) ? response.result.items : []
      const mapped = items
        .map((entry) => {
          const id = typeof entry.id === 'string' ? entry.id : null
          const value = typeof entry.value === 'string' ? entry.value : null
          if (!id || !value) return null
          const label =
            typeof entry.label === 'string' && entry.label.trim().length
              ? entry.label
              : value
          const color =
            typeof entry.color === 'string' && entry.color.trim().length ? entry.color : null
          return { id, value, label, color }
        })
        .filter((entry): entry is StatusOption => Boolean(entry))
      setDocumentStatuses(mapped)
      return mapped
    } catch (err) {
      logger.error('sales.shipments.statuses.load', { err })
      setDocumentStatuses([])
      return []
    } finally {
      setDocumentStatusLoading(false)
    }
  }, [])

  const loadLineStatuses = React.useCallback(async (): Promise<StatusOption[]> => {
    setLineStatusLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/order-line-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      const items = Array.isArray(response.result?.items) ? response.result.items : []
      const mapped = items
        .map((entry) => {
          const id = typeof entry.id === 'string' ? entry.id : null
          const value = typeof entry.value === 'string' ? entry.value : null
          if (!id || !value) return null
          const label =
            typeof entry.label === 'string' && entry.label.trim().length
              ? entry.label
              : value
          const color =
            typeof entry.color === 'string' && entry.color.trim().length ? entry.color : null
          return { id, value, label, color }
        })
        .filter((entry): entry is StatusOption => Boolean(entry))
      setLineStatuses(mapped)
      return mapped
    } catch (err) {
      logger.error('sales.shipments.line-statuses.load', { err })
      setLineStatuses([])
      return []
    } finally {
      setLineStatusLoading(false)
    }
  }, [])

  const loadShipmentStatuses = React.useCallback(async (): Promise<StatusOption[]> => {
    setShipmentStatusLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/shipment-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      const items = Array.isArray(response.result?.items) ? response.result.items : []
      const mapped = items
        .map((entry) => mapStatusOption(entry))
        .filter((entry): entry is StatusOption => Boolean(entry))
      setShipmentStatuses((current) =>
        current.reduce(
          (next, selected) => mergeStatusOptions(next, selected),
          mapped,
        ),
      )
      return mapped
    } catch (err) {
      logger.error('sales.shipments.statuses.load', { err })
      setShipmentStatuses([])
      return []
    } finally {
      setShipmentStatusLoading(false)
    }
  }, [])

  const loadShipmentStatusById = React.useCallback(async (statusEntryId: string): Promise<StatusOption | null> => {
    const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
      `/api/sales/shipment-statuses?id=${encodeURIComponent(statusEntryId)}&pageSize=1`,
      undefined,
      { fallback: { items: [] } },
    )
    const items = Array.isArray(response.result?.items) ? response.result.items : []
    return (
      items
        .map((entry) => mapStatusOption(entry))
        .find((entry): entry is StatusOption => entry?.id === statusEntryId) ?? null
    )
  }, [])

  const fetchDocumentStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options =
        documentStatuses.length && !query ? documentStatuses : await loadDocumentStatuses()
      const term = query?.trim().toLowerCase() ?? ''
      return options
        .filter(
          (option) =>
            !term.length ||
            option.label.toLowerCase().includes(term) ||
            option.value.toLowerCase().includes(term),
        )
        .map<LookupSelectItem>((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.value,
          icon: renderStatusIcon(option.color),
        }))
    },
    [documentStatuses, loadDocumentStatuses, renderStatusIcon],
  )

  const fetchLineStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options = lineStatuses.length && !query ? lineStatuses : await loadLineStatuses()
      const term = query?.trim().toLowerCase() ?? ''
      return options
        .filter(
          (option) =>
            !term.length ||
            option.label.toLowerCase().includes(term) ||
            option.value.toLowerCase().includes(term),
        )
        .map<LookupSelectItem>((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.value,
          icon: renderStatusIcon(option.color),
        }))
    },
    [lineStatuses, loadLineStatuses, renderStatusIcon],
  )

  const fetchShipmentStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options =
        shipmentStatuses.length && !query ? shipmentStatuses : await loadShipmentStatuses()
      const term = query?.trim().toLowerCase() ?? ''
      return options
        .filter(
          (option) =>
            !term.length ||
            option.label.toLowerCase().includes(term) ||
            option.value.toLowerCase().includes(term),
        )
        .map<LookupSelectItem>((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.value,
          icon: renderStatusIcon(option.color),
        }))
    },
    [loadShipmentStatuses, renderStatusIcon, shipmentStatuses],
  )

  const shipmentStatusLookupOptions = React.useMemo<LookupSelectItem[]>(
    () =>
      shipmentStatuses.map((option) => ({
        id: option.id,
        title: option.label,
        subtitle: option.value,
        icon: renderStatusIcon(option.color),
      })),
    [renderStatusIcon, shipmentStatuses],
  )

  React.useEffect(() => {
    if (!open) {
      initializedDialogKeyRef.current = null
      return
    }
    const dialogKey = `${orderId}:${mode}:${shipment?.id ?? 'new'}`
    if (initializedDialogKeyRef.current === dialogKey) return
    initializedDialogKeyRef.current = dialogKey
    setFormResetKey((prev) => prev + 1)
    if (!shippingMethods.length) {
      void loadShippingMethods()
    }
    setAddressOptions(baseAddressOptions)
    setAddressError(null)
    void loadAddressOptions()
    if (!shipmentStatuses.length) {
      void loadShipmentStatuses()
    }
  }, [
    baseAddressOptions,
    loadAddressOptions,
    loadShipmentStatuses,
    loadShippingMethods,
    mode,
    open,
    orderId,
    shipment?.id,
    shipmentStatuses.length,
    shippingMethods.length,
  ])

  React.useEffect(() => {
    if (!open || !canChangeOrderStatus) return
    if (!documentStatuses.length) {
      void loadDocumentStatuses()
    }
  }, [canChangeOrderStatus, documentStatuses.length, loadDocumentStatuses, open])

  React.useEffect(() => {
    if (!open || !canChangeOrderStatus) return
    if (!lineStatuses.length) {
      void loadLineStatuses()
    }
  }, [canChangeOrderStatus, lineStatuses.length, loadLineStatuses, open])

  React.useEffect(() => {
    if (shipment?.shippingMethodId) {
      ensureShippingMethodOption(
        mapShippingMethod({
          id: shipment.shippingMethodId,
          name: shipment.shippingMethodName ?? shipment.shippingMethodCode ?? shipment.shippingMethodId,
          code: shipment.shippingMethodCode ?? shipment.shippingMethodId,
          currencyCode: currencyCode ?? null,
        }),
      )
    }
  }, [
    currencyCode,
    ensureShippingMethodOption,
    mapShippingMethod,
    shipment?.shippingMethodCode,
    shipment?.shippingMethodId,
    shipment?.shippingMethodName,
  ])

  React.useEffect(() => {
    const statusEntryId = shipment?.statusEntryId
    if (!statusEntryId || shipmentStatuses.some((status) => status.id === statusEntryId)) return
    const fallback =
      shipment.status || shipment.statusLabel
        ? {
            id: statusEntryId,
            value: shipment.status ?? statusEntryId,
            label: shipment.statusLabel ?? shipment.status ?? statusEntryId,
            color: null,
          }
        : null
    setShipmentStatuses((current) => mergeStatusOptions(current, fallback))
    loadShipmentStatusById(statusEntryId)
      .then((selected) => {
        setShipmentStatuses((current) => mergeStatusOptions(current, selected))
      })
      .catch(() => {})
  }, [
    loadShipmentStatusById,
    shipment?.status,
    shipment?.statusEntryId,
    shipment?.statusLabel,
    shipmentStatuses,
  ])

  React.useEffect(() => {
    if (!open) return
    mergeAddressOptions(baseAddressOptions)
  }, [baseAddressOptions, mergeAddressOptions, open])

  const fetchAddressItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options = addressOptions.length ? addressOptions : await loadAddressOptions()
      const needle = query?.trim().toLowerCase() ?? ''
      return options
        .filter((option) => {
          if (!needle) return true
          return (
            option.label.toLowerCase().includes(needle) ||
            option.summary.toLowerCase().includes(needle)
          )
        })
        .map((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.summary,
          icon: (
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <MapPin className="h-4 w-4" />
            </div>
          ),
        }))
    },
    [addressOptions, loadAddressOptions],
  )

  const isTargetShipmentActive = React.useCallback(
    (statusEntryId: unknown) => {
      const selectedId = typeof statusEntryId === 'string' ? statusEntryId.trim() : ''
      if (!selectedId) return isActiveShipmentStatus(shipment?.status)
      const matched = shipmentStatuses.find((option) => option.id === selectedId)
      if (matched) return isActiveShipmentStatus(matched.value)
      if (shipment?.statusEntryId && selectedId === shipment.statusEntryId) {
        return isActiveShipmentStatus(shipment.status)
      }
      return true
    },
    [shipment?.status, shipment?.statusEntryId, shipmentStatuses],
  )

  const validateItems = React.useCallback(
    (itemsValue: unknown, statusEntryId: unknown) => {
      const entries = Object.entries((itemsValue ?? {}) as Record<string, unknown>)
        .map(([lineId, value]) => ({ lineId, quantity: Number(value) }))
        .filter((entry) => Number.isFinite(entry.quantity) && entry.quantity > 0)
      if (!entries.length) {
        clearItemErrors()
        throw createCrudFormError(
          t('sales.documents.shipments.errorItems', 'Ship at least one line item.'),
          { items: t('sales.documents.shipments.errorItems', 'Ship at least one line item.') },
        )
      }
      if (isTargetShipmentActive(statusEntryId)) {
        const errors: Record<string, string> = {}
        entries.forEach((entry) => {
          const available = computeAvailable(entry.lineId, shipment?.id ?? null)
          if (entry.quantity > available + 1e-6) {
            errors[entry.lineId] = t('sales.documents.shipments.errorQuantity', 'Quantity exceeds remaining available.')
          }
        })
        if (Object.keys(errors).length) {
          itemErrorSetterRef.current?.(errors)
          throw createCrudFormError(
            t('sales.documents.shipments.errorQuantity', 'Quantity exceeds remaining available.'),
            { items: t('sales.documents.shipments.errorQuantity', 'Quantity exceeds remaining available.') },
          )
        }
      }
      clearItemErrors()
      return entries
    },
    [clearItemErrors, computeAvailable, isTargetShipmentActive, shipment?.id, t],
  )

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      const shipmentNumber =
        typeof values.shipmentNumber === 'string' ? values.shipmentNumber.trim() : ''
      if (!shipmentNumber.length) {
        throw createCrudFormError(
          t('sales.documents.shipments.errorNumber', 'Shipment number is required.'),
          { shipmentNumber: t('sales.documents.shipments.errorNumber', 'Shipment number is required.') },
        )
      }
      const shippingMethodId =
        typeof values.shippingMethodId === 'string' && values.shippingMethodId.trim().length
          ? values.shippingMethodId
          : ''
      if (!shippingMethodId) {
        throw createCrudFormError(
          t('sales.documents.shipments.errorShippingMethod', 'Select a shipping method.'),
          { shippingMethodId: t('sales.documents.shipments.errorShippingMethod', 'Select a shipping method.') },
        )
      }
      const selectedMethod = shippingMethods.find((entry) => entry.id === shippingMethodId)
      let manualCharge: { net: Money; gross: Money; taxMetadata: Record<string, unknown> } | null = null
      if (mode === 'create' && values.addShippingAdjustment && selectedMethod?.currencyCode &&
        selectedMethod.currencyCode.trim().toUpperCase() !== currencyCode?.trim().toUpperCase()) {
        const manualChargeRequiredMessage = t(
          'sales.documents.shipments.manualChargeRequired',
          'Enter net and gross shipping charges in the document currency. The carrier quote is not converted automatically.',
        )
        const code = currencyCode?.trim().toUpperCase()
        if (!code) {
          throw createCrudFormError(manualChargeRequiredMessage)
        }
        if (!tenantId || !organizationId) {
          throw createCrudFormError(
            t(
              'sales.documents.shipments.shippingAdjustmentScope',
              'Organization and tenant are required to add a shipping adjustment.',
            ),
          )
        }

        const extractRawAmount = (value: unknown): string | null => {
          if (typeof value !== 'object' || value === null || !('amount' in value) || typeof value.amount !== 'string') {
            return null
          }
          return value.amount.trim()
        }
        const normalizeCharge = (value: unknown) => {
          const rawAmount = extractRawAmount(value)
          if (rawAmount === null) return value
          return { ...(value as Record<string, unknown>), amount: parseLocaleDecimal(rawAmount, locale) ?? '' }
        }
        const parseChargeField = (
          fieldId: 'shippingChargeNet' | 'shippingChargeGross',
          rawValue: unknown,
        ) => {
          const rawAmount = extractRawAmount(rawValue)
          if (!rawAmount) {
            const error = fieldId === 'shippingChargeNet'
              ? t(
                  'sales.documents.shipments.manualChargeNetRequired',
                  'Enter the net shipping charge in {{currency}}.',
                  { currency: code },
                )
              : t(
                  'sales.documents.shipments.manualChargeGrossRequired',
                  'Enter the gross shipping charge in {{currency}}.',
                  { currency: code },
                )
            return { ok: false as const, missing: true, error }
          }
          const parsed = moneyInputSchema.safeParse(normalizeCharge(rawValue))
          if (!parsed.success) {
            return {
              ok: false as const,
              missing: false,
              error: t(
                'sales.documents.shipments.manualChargeInvalid',
                'Enter a valid shipping charge in {{currency}}.',
                { currency: code },
              ),
            }
          }
          if (parsed.data.currencyCode !== code) {
            return {
              ok: false as const,
              missing: false,
              error: t(
                'sales.documents.shipments.manualChargeCurrencyMismatch',
                'Enter the shipping charge in {{currency}}.',
                { currency: code },
              ),
            }
          }
          return { ok: true as const, data: parsed.data }
        }

        const netParsed = parseChargeField('shippingChargeNet', values.shippingChargeNet)
        const grossParsed = parseChargeField('shippingChargeGross', values.shippingChargeGross)
        if (!netParsed.ok || !grossParsed.ok) {
          const fieldErrors: Record<string, string> = {}
          if (!netParsed.ok) fieldErrors.shippingChargeNet = netParsed.error
          if (!grossParsed.ok) fieldErrors.shippingChargeGross = grossParsed.error
          const bothMissing = !netParsed.ok && netParsed.missing && !grossParsed.ok && grossParsed.missing
          const summary = bothMissing ? manualChargeRequiredMessage : Object.values(fieldErrors)[0]
          throw createCrudFormError(summary, fieldErrors)
        }

        const scope = { tenantId, organizationId }
        let net: Money
        let gross: Money
        try {
          const decimalPlaces = await loadCurrencyDecimalPlaces(code, scope)
          const precisionService = {
            getDecimalPlaces: async (lookup: { code: string; tenantId: string; organizationId?: string | null }) =>
              lookup.code === code && lookup.tenantId === tenantId && lookup.organizationId === organizationId ? decimalPlaces : null,
          }
          const container = { resolve: <T,>() => precisionService as T }
          net = await resolveMoney(container, scope, netParsed.data)
          gross = await resolveMoney(container, scope, grossParsed.data)
        } catch (err) {
          reportTelemetryError(err, { module: 'sales', code: 'sales.shipment_currency_precision_failed' })
          const unavailableMessage = t(
            'sales.documents.shipments.manualChargePrecisionUnavailable',
            'Could not verify currency precision for {{currency}}. Try again or contact an administrator.',
            { currency: code },
          )
          throw createCrudFormError(unavailableMessage, {
            shippingChargeNet: unavailableMessage,
            shippingChargeGross: unavailableMessage,
          })
        }

        const amountErrors: Record<string, string> = {}
        const negativeMessage = t(
          'sales.documents.shipments.manualChargeNegative',
          'Shipping charge cannot be negative.',
        )
        const precisionMessage = t(
          'sales.documents.shipments.manualChargePrecision',
          'Too many decimal places for {{currency}} (max {{decimalPlaces}}).',
          { decimalPlaces: net.currency.decimalPlaces, currency: code },
        )
        if (isNegativeMoney(net)) {
          amountErrors.shippingChargeNet = negativeMessage
        } else if (!fitsCurrencyPrecision(net)) {
          amountErrors.shippingChargeNet = precisionMessage
        }
        if (isNegativeMoney(gross)) {
          amountErrors.shippingChargeGross = negativeMessage
        } else if (!fitsCurrencyPrecision(gross)) {
          amountErrors.shippingChargeGross = precisionMessage
        }
        if (Object.keys(amountErrors).length > 0) {
          throw createCrudFormError(Object.values(amountErrors)[0], amountErrors)
        }

        const taxMetadata: Record<string, unknown> = {}
        const taxRateId = typeof values.shippingChargeTaxRateId === 'string'
          ? values.shippingChargeTaxRateId.trim()
          : ''
        if (taxRateId) {
          let selectedTax: Record<string, unknown> | null = null
          let taxLookupFailed = false
          try {
            const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
              `/api/sales/tax-rates?id=${encodeURIComponent(taxRateId)}&pageSize=1`,
            )
            if (!response.ok) {
              taxLookupFailed = true
            } else {
              selectedTax = response.result?.items?.find((item) => item.id === taxRateId) ?? null
            }
          } catch (err) {
            reportTelemetryError(err, { module: 'sales', code: 'sales.shipment_tax_rate_lookup_failed' })
            taxLookupFailed = true
          }
          if (taxLookupFailed) {
            const taxUnavailableMessage = t(
              'sales.documents.shipments.manualChargeTaxClassUnavailable',
              'Could not verify the selected tax class. Try again or contact an administrator.',
            )
            throw createCrudFormError(taxUnavailableMessage, { shippingChargeTaxRateId: taxUnavailableMessage })
          }
          const rawRate = selectedTax?.rate
          const rate =
            typeof rawRate === 'number'
              ? rawRate
              : typeof rawRate === 'string' && rawRate.trim().length > 0
                ? Number(rawRate)
                : NaN
          if (!selectedTax || selectedTax.organizationId !== organizationId || selectedTax.tenantId !== tenantId || !Number.isFinite(rate)) {
            const taxInvalidMessage = t(
              'sales.documents.shipments.manualChargeTaxClassInvalid',
              'Select a valid tax class for this organization.',
            )
            throw createCrudFormError(taxInvalidMessage, { shippingChargeTaxRateId: taxInvalidMessage })
          }
          taxMetadata.taxRateId = taxRateId
          taxMetadata.taxRate = rate
        } else if (compareDecimals(net.amount, gross.amount) !== 0) {
          const taxRequiredMessage = t(
            'sales.documents.shipments.manualChargeTaxClassRequired',
            'Select a tax class when net and gross shipping charges differ.',
          )
          throw createCrudFormError(taxRequiredMessage, { shippingChargeTaxRateId: taxRequiredMessage })
        }

        manualCharge = { net, gross, taxMetadata }
      }
      if (mode === 'create' && values.addShippingAdjustment) {
        const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
          `/api/sales/orders?id=${encodeURIComponent(orderId)}&pageSize=1`,
        )
        const order = response.ok ? response.result?.items?.find((entry) => entry.id === orderId) : null
        if (!order || order.tenantId !== tenantId || order.organizationId !== organizationId ||
          typeof order.currencyCode !== 'string' || order.currencyCode.trim().toUpperCase() !== currencyCode?.trim().toUpperCase()) {
          throw createCrudFormError(t('sales.documents.shipments.errorSave', 'Failed to save shipment.'))
        }
        const snapshot = order.shippingMethodSnapshot
        const activeProvider = typeof snapshot === 'object' && snapshot !== null && 'providerKey' in snapshot &&
          typeof snapshot.providerKey === 'string' ? snapshot.providerKey.trim() : ''
        const nativeCurrency = typeof snapshot === 'object' && snapshot !== null && 'currencyCode' in snapshot &&
          typeof snapshot.currencyCode === 'string' ? snapshot.currencyCode.trim().toUpperCase() : ''
        const foreignNativeQuote = Boolean(nativeCurrency && nativeCurrency !== currencyCode?.trim().toUpperCase())
        if (activeProvider && (manualCharge
          ? activeProvider !== selectedMethod?.providerKey?.trim()
          : foreignNativeQuote)) {
          const message = t('sales.documents.shipments.providerMismatch', "Select a shipping method from the order's active provider, or turn off the shipping charge.")
          throw createCrudFormError(message, { shippingMethodId: message })
        }
      }
      const items = validateItems(values.items, values.statusEntryId)
      const shipmentAddressId =
        typeof values.shipmentAddressId === 'string' ? values.shipmentAddressId : ''
      const addressOption = shipmentAddressId
        ? addressOptionsMap.get(shipmentAddressId) ?? null
        : null
      const fallbackAddress = addressOptions.length === 1 ? addressOptions[0] : null
      const addressSnapshot = addressOption?.snapshot ?? fallbackAddress?.snapshot ?? null
      if (!addressSnapshot) {
        const message = addressOptions.length
          ? t('sales.documents.shipments.errorAddress', 'Select an address to ship to.')
          : t(
              'sales.documents.shipments.addressMissing',
              'Add an address to this document before creating a shipment.',
            )
        throw createCrudFormError(message, { shipmentAddressId: message })
      }
      const payload: Record<string, unknown> = {
        orderId,
        organizationId: organizationId ?? undefined,
        tenantId: tenantId ?? undefined,
        shipmentNumber,
        shippingMethodId,
        statusEntryId:
          typeof values.statusEntryId === 'string' && values.statusEntryId.trim().length
            ? values.statusEntryId
            : undefined,
        carrierName:
          typeof values.carrierName === 'string' && values.carrierName.trim().length
            ? values.carrierName.trim()
            : undefined,
        trackingNumbers: parseTrackingNumbers(
          typeof values.trackingNumbers === 'string' ? values.trackingNumbers : '',
        ),
        shippedAt:
          typeof values.shippedAt === 'string' && values.shippedAt.trim().length
            ? new Date(values.shippedAt)
            : undefined,
        deliveredAt:
          typeof values.deliveredAt === 'string' && values.deliveredAt.trim().length
            ? new Date(values.deliveredAt)
            : undefined,
        notes:
          typeof values.notes === 'string' && values.notes.trim().length
            ? values.notes.trim()
            : undefined,
        items: items.map((item) => ({
          orderLineId: item.lineId,
          quantity: item.quantity,
        })),
      }
      payload.shipmentAddressSnapshot = addressSnapshot
      const customFields = collectCustomFieldValues(values, { transform: normalizeCustomFieldSubmitValue })
      if (Object.keys(customFields).length) {
        payload.customFields = customFields
      }
      if (canChangeOrderStatus) {
        const documentStatusEntryId =
          typeof values.documentStatusEntryId === 'string' && values.documentStatusEntryId.trim().length
            ? values.documentStatusEntryId
            : null
        const lineStatusEntryId =
          typeof values.lineStatusEntryId === 'string' && values.lineStatusEntryId.trim().length
            ? values.lineStatusEntryId
            : null
        if (documentStatusEntryId) {
          payload.documentStatusEntryId = documentStatusEntryId
        }
        if (lineStatusEntryId) {
          payload.lineStatusEntryId = lineStatusEntryId
        }
      }

      const action = shipment?.id ? updateCrud : createCrud
      const result = await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(salesDocumentMutationVersion({ kind: 'order', id: orderId, updatedAt: documentUpdatedAt }, t)),
        () => action(
          'sales/shipments',
          shipment?.id ? { id: shipment.id, ...payload } : payload,
          { errorMessage: t('sales.documents.shipments.errorSave', 'Failed to save shipment.') },
        ),
      )
      if (result.ok) {
        const shipmentId = ((result.result as any)?.id as string | undefined) ?? shipment?.id ?? null
        const shouldAddShippingAdjustment =
          mode === 'create' &&
          Boolean(values.addShippingAdjustment) &&
          shipmentId
        if (shouldAddShippingAdjustment) {
          const method = shippingMethods.find((entry) => entry.id === shippingMethodId) ?? null
          const totalQuantity = items.reduce((acc, item) => acc + item.quantity, 0)
          const unitGross =
            method?.baseRateGross ??
            method?.avgPrice ??
            method?.minPrice ??
            (method?.baseRateNet ?? null)
          const unitNet = method?.baseRateNet ?? null
          const currency = manualCharge?.net.currency.code ?? (
            typeof method?.currencyCode === 'string' && method.currencyCode.trim().length
              ? method.currencyCode.trim().toUpperCase()
            : typeof currencyCode === 'string' && currencyCode.trim().length
                ? currencyCode.trim().toUpperCase()
                : null)
          const currencyPrecision: CurrencyPrecision = {
            code: currency,
            decimalPlaces: manualCharge?.net.currency.decimalPlaces ?? await loadCurrencyDecimalPlaces(currency),
          }
          const amountGross = manualCharge ? serializeMoney(manualCharge.gross).amount : resolveShippingAmount(unitGross, totalQuantity, currencyPrecision)
          const amountNet = manualCharge ? serializeMoney(manualCharge.net).amount : resolveShippingAmount(unitNet, totalQuantity, currencyPrecision)

          if (amountGross !== null || amountNet !== null) {
            try {
              // The shipment save above may have advanced `order.updated_at` (e.g. when
              // changing order status), so fetch the post-shipment version instead of
              // letting CrudForm's outer scoped headers resend a now-stale `reviewedUpdatedAt`.
              let postShipmentUpdatedAt: string | null | undefined = salesDocumentMutationVersion(
                { kind: 'order', id: orderId, updatedAt: documentUpdatedAt },
                t,
              )
              try {
                const orderRes = await apiCall<{ items?: Array<Record<string, unknown>> }>(
                  `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`,
                  undefined,
                  { fallback: { items: [] } },
                )
                const latestOrder = orderRes.result?.items?.find((entry) => entry?.id === orderId) ?? orderRes.result?.items?.[0]
                const rawUpdatedAt = latestOrder?.updated_at ?? latestOrder?.updatedAt
                if (typeof rawUpdatedAt === 'string' && rawUpdatedAt.length > 0) {
                  postShipmentUpdatedAt = rawUpdatedAt
                }
              } catch {
                // Keep fallback version when lookup fails; adjustment creation still runs.
              }
              await withScopedApiRequestHeaders(
                buildOptimisticLockHeader(postShipmentUpdatedAt),
                () => createCrud(
                  'sales/order-adjustments',
                  {
                    orderId,
                    organizationId: organizationId ?? undefined,
                    tenantId: tenantId ?? undefined,
                    scope: 'order',
                    kind: 'shipping',
                    calculatorKey: manualCharge && method?.providerKey ? `shipping-provider:${method.providerKey}` : undefined,
                    label:
                      method?.name ??
                      t('sales.documents.shipments.shippingAdjustmentLabel', 'Shipping cost'),
                    code: shipmentNumber ? `ship-${shipmentNumber}` : undefined,
                    amountGross: amountGross ?? undefined,
                    amountNet: amountNet ?? undefined,
                    currencyCode: currency ?? undefined,
                    metadata: {
                      ...manualCharge?.taxMetadata,
                      shipmentId,
                      shippingMethodId,
                      ...(manualCharge && method?.providerKey ? { manualOverride: true } : {}),
                      calculation: manualCharge ? 'manual_document_currency' : 'per_item_base_rate',
                      quantity: totalQuantity,
                    },
                  },
                  {
                    errorMessage: t(
                      'sales.documents.shipments.shippingAdjustmentError',
                      'Failed to add shipping cost adjustment.',
                    ),
                  },
                ),
              )
            } catch (err) {
              logger.warn('sales.shipments.adjustment.create', { err })
              flash(
                t(
                  'sales.documents.shipments.shippingAdjustmentError',
                  'Failed to add shipping cost adjustment.',
                ),
                'warning',
              )
            }
          }
        }
        if (values.postComment && onAddComment) {
          const lineTitles = items
            .map((item) => {
              const line = lines.find((entry) => entry.id === item.lineId)
              return `${item.quantity}× ${line?.title ?? item.lineId}`
            })
            .join(', ')
          const commentNotes =
            typeof values.notes === 'string' && values.notes.trim().length
              ? values.notes.trim()
              : ''
          const label =
            shipmentNumber.length > 0
              ? `#${shipmentNumber}`
              : shipment?.id
                ? `#${shipment.id.slice(0, 6)}`
                : ''
          const noteParts = [
            t('sales.documents.shipments.comment', 'Shipment {{number}} updated: {{summary}}', {
              number: label || String((result.result as any)?.id ?? ''),
              summary: lineTitles,
            }),
          ]
          if (commentNotes) {
            noteParts.push(
              t('sales.documents.shipments.commentNotes', 'Notes: {{notes}}', { notes: commentNotes }),
            )
          }
          const note = noteParts.join('\n\n')
          try {
            await onAddComment(note)
          } catch (err) {
            logger.warn('sales.shipments.comment', { err })
          }
        }
      }
    },
    [
      canChangeOrderStatus,
      currencyCode,
      documentUpdatedAt,
      lines,
      mode,
      onAddComment,
      orderId,
      organizationId,
      shipment?.id,
      addressOptions,
      addressOptionsMap,
      shippingMethods,
      t,
      tenantId,
      validateItems,
      locale,
    ],
  )

  const handleSubmitForm = React.useCallback(
    () => dialogContentRef.current?.querySelector('form')?.requestSubmit(),
    [],
  )
  const handleKeyDown = useDialogKeyHandler({
    onConfirm: handleSubmitForm,
    onCancel: onClose,
  })

  const fields = React.useMemo<CrudField[]>(() => {
    const shippingAdjustmentLabel = t(
      'sales.documents.shipments.addShippingAdjustment',
      'Add shipping cost adjustment for this shipment',
    )
    const shippingAdjustmentHelp = t(
      'sales.documents.shipments.addShippingAdjustmentHelp',
      'Create a shipping adjustment using this carrier’s calculated cost.',
    )
    function ShipmentItemsField({ value, setValue }: CrudCustomFieldRenderProps) {
      const quantities = (value as Record<string, string | number> | null) ?? {}
      const [lineErrors, setLineErrors] = React.useState<Record<string, string | undefined>>({})

      React.useEffect(() => {
        registerItemErrors(setLineErrors)
        return () => {
          if (itemErrorSetterRef.current === setLineErrors) {
            itemErrorSetterRef.current = null
          }
        }
      }, [])

      if (lines.length === 0) {
        return (
          <p className="text-sm text-muted-foreground">
            {t('sales.documents.shipments.noLines', 'No order lines available.')}
          </p>
        )
      }

      return (
        <div className="space-y-2 rounded-lg border p-3">
          {lines.map((line) => {
            const available = computeAvailable(line.id, shipment?.id ?? null)
            const rawValue = quantities[line.id]
            const valueString =
              typeof rawValue === 'number'
                ? rawValue.toString()
                : typeof rawValue === 'string'
                  ? rawValue
                  : ''
            const disabled = available <= 0 && !valueString
            const lineError = lineErrors[line.id]
            return (
              <div
                key={line.id}
                className={cn(
                  'grid gap-3 md:grid-cols-[1fr,140px]',
                  disabled ? 'opacity-60' : null,
                )}
              >
                <div className="flex items-start gap-3">
                  {line.thumbnail ? (
                    <img
                      src={line.thumbnail}
                      alt={line.title}
                      className="h-12 w-12 rounded-md border object-cover"
                    />
                  ) : (
                    <div className="flex h-12 w-12 items-center justify-center rounded-md border bg-muted text-xs text-muted-foreground">
                      N/A
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {line.lineNumber ? `#${line.lineNumber} · ` : null}
                      {line.title}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('sales.documents.shipments.available', '{{count}} available', {
                        count: available,
                      })}
                    </p>
                  </div>
                </div>
                <div className="space-y-1">
                  <Input
                    type="number"
                    step="1"
                    min="0"
                    value={valueString}
                    disabled={disabled}
                    onChange={(event) => {
                      const next = event.target.value
                      setValue({ ...(quantities ?? {}), [line.id]: next })
                      setLineErrors((prev) => ({ ...prev, [line.id]: undefined }))
                    }}
                  />
                  {lineError ? <p className="text-xs text-destructive">{lineError}</p> : null}
                </div>
              </div>
            )
          })}
        </div>
      )
    }

    function ShipmentAddressField({ value, setValue }: CrudCustomFieldRenderProps) {
      const currentValue = typeof value === 'string' ? value : ''
      React.useEffect(() => {
        if (!currentValue && addressOptions.length) {
          setValue(addressOptions[0].id)
        }
      }, [addressOptions, currentValue, setValue])
      const disabled = addressLoading || !addressOptions.length
      return (
        <div className="space-y-2">
          <LookupSelect
            value={currentValue || null}
            onChange={(next) => setValue(next ?? '')}
            fetchItems={fetchAddressItems}
            placeholder={t('sales.documents.shipments.addressPlaceholder', 'Select address')}
            searchPlaceholder={t('sales.documents.shipments.addressSearch', 'Search address')}
            minQuery={0}
            disabled={disabled}
            loading={addressLoading}
            defaultOpen
          />
          {!addressLoading && !addressOptions.length ? (
            <p className="text-xs text-destructive">
              {t(
                'sales.documents.shipments.addressMissing',
                'Add an address to this document before creating a shipment.',
              )}
            </p>
          ) : null}
          {addressError ? <p className="text-xs text-destructive">{addressError}</p> : null}
        </div>
      )
    }

    const itemsField: CrudField = {
      id: 'items',
      label: t('sales.documents.shipments.items', 'Items to ship'),
      type: 'custom',
      component: ShipmentItemsField,
    }

    return [
      {
        id: 'shipmentNumber',
        label: t('sales.documents.shipments.number', 'Shipment number'),
        type: 'custom',
        required: true,
        component: ({ value, setValue }) => (
          <Input
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        ),
      },
      {
        id: 'carrierName',
        label: t('sales.documents.shipments.carrier', 'Carrier'),
        type: 'custom',
        component: ({ value, setValue }) => (
          <Input
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        ),
      },
      {
        id: 'shippingMethodId',
        label: t('sales.documents.shipments.shippingMethod', 'Shipping method'),
        type: 'custom',
        required: true,
        component: ({ value, setValue }) => {
          const currentValue = typeof value === 'string' && value.length ? value : null
          return (
            <LookupSelect
              value={currentValue}
              onChange={(next) => setValue(next ?? '')}
              fetchItems={fetchShippingMethodItems}
              options={shippingMethodLookupOptions}
              placeholder={t('sales.documents.shipments.shippingMethodPlaceholder', 'Select method')}
              loading={shippingMethodLoading}
              minQuery={0}
            />
          )
        },
      },
      {
        id: 'statusEntryId',
        label: t('sales.documents.shipments.status', 'Shipment status'),
        type: 'custom',
        component: ({ value, setValue }) => {
          const currentValue = typeof value === 'string' && value.length ? value : null
          return (
            <LookupSelect
              value={currentValue}
              onChange={(next) => setValue(next ?? '')}
              fetchItems={fetchShipmentStatusItems}
              options={shipmentStatusLookupOptions}
              placeholder={t('sales.documents.shipments.statusPlaceholder', 'Select shipment status')}
              loading={shipmentStatusLoading}
              minQuery={0}
            />
          )
        },
      },
      ...(canChangeOrderStatus
        ? ([
            {
              id: 'documentStatusEntryId',
              label: t('sales.documents.status.changeDocument', 'Change order/quote status'),
              type: 'custom',
              component: ({ value, setValue }) => {
                const currentValue = typeof value === 'string' && value.length ? value : null
                return (
                  <LookupSelect
                    value={currentValue}
                    onChange={(next) => setValue(next ?? '')}
                    fetchItems={fetchDocumentStatusItems}
                    placeholder={t(
                      'sales.documents.status.documentPlaceholder',
                      'Select new order/quote status',
                    )}
                    loading={documentStatusLoading}
                    minQuery={0}
                  />
                )
              },
            },
            {
              id: 'lineStatusEntryId',
              label: t('sales.documents.status.changeLine', 'Change order/quote item status'),
              type: 'custom',
              component: ({ value, setValue }) => {
                const currentValue = typeof value === 'string' && value.length ? value : null
                return (
                  <LookupSelect
                    value={currentValue}
                    onChange={(next) => setValue(next ?? '')}
                    fetchItems={fetchLineStatusItems}
                    placeholder={t(
                      'sales.documents.status.linePlaceholder',
                      'Select item status',
                    )}
                    loading={lineStatusLoading}
                    minQuery={0}
                  />
                )
              },
            },
          ] as CrudField[])
        : []),
      {
        id: 'shipmentAddressId',
        label: t('sales.documents.shipments.address', 'Ship to'),
        type: 'custom',
        required: true,
        component: ShipmentAddressField,
      },
      {
        id: 'shippedAt',
        label: t('sales.documents.shipments.shippedAt', 'Shipped date'),
        type: 'date',
      },
      {
        id: 'deliveredAt',
        label: t('sales.documents.shipments.deliveredAt', 'Delivered date'),
        type: 'date',
      },
      {
        id: 'trackingNumbers',
        label: t('sales.documents.shipments.trackingNumbers', 'Tracking numbers'),
        type: 'custom',
        component: ({ value, setValue }) => (
          <Textarea
            rows={2}
            placeholder={t(
              'sales.documents.shipments.trackingPlaceholder',
              'One per line or comma separated',
            )}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        ),
      },
      {
        id: 'notes',
        label: t('sales.documents.shipments.notes', 'Notes'),
        type: 'custom',
        component: ({ value, setValue }) => (
          <Textarea
            rows={3}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        ),
      },
      {
        id: 'addShippingAdjustment',
        label: shippingAdjustmentLabel,
        type: 'custom',
        component: ({ value, setValue }) => (
          <div className="flex items-start gap-2">
            <Switch
              id={SHIPPING_ADJUSTMENT_TOGGLE_ID}
              checked={Boolean(value)}
              onCheckedChange={(checked) => setValue(Boolean(checked))}
              aria-labelledby={SHIPPING_ADJUSTMENT_LABEL_ID}
              aria-describedby={SHIPPING_ADJUSTMENT_HELP_ID}
            />
            <div className="space-y-1">
              <Label
                htmlFor={SHIPPING_ADJUSTMENT_TOGGLE_ID}
                id={SHIPPING_ADJUSTMENT_LABEL_ID}
                className="sr-only"
              >
                {shippingAdjustmentLabel}
              </Label>
              <p id={SHIPPING_ADJUSTMENT_HELP_ID} className="text-xs text-muted-foreground">
                {shippingAdjustmentHelp}
              </p>
            </div>
          </div>
        ),
      },
      ...(['shippingChargeNet', 'shippingChargeGross'] as const).map((id): CrudField => ({
        id,
        label: '',
        type: 'custom',
        component: ({ value, setValue, values, error }) => {
          const method = shippingMethods.find((entry) => entry.id === values?.shippingMethodId)
          const code = currencyCode?.trim().toUpperCase()
          if (mode !== 'create' || !values?.addShippingAdjustment || !code || !method?.currencyCode || method.currencyCode.trim().toUpperCase() === code) return null
          return <div className="space-y-2">
            <p className="text-xs text-muted-foreground">{t('sales.documents.shipments.manualChargeRequired', 'Enter net and gross shipping charges in the document currency. The carrier quote is not converted automatically.')}</p>
            <Label htmlFor={id}>{t(id === 'shippingChargeNet' ? 'sales.documents.shipments.manualChargeNet' : 'sales.documents.shipments.manualChargeGross', id === 'shippingChargeNet' ? 'Shipping charge (net, document currency)' : 'Shipping charge (gross, document currency)')}</Label>
            <AmountInput
              id={id}
              aria-invalid={error ? true : undefined}
              value={{ amount: typeof value === 'object' && value !== null && 'amount' in value && typeof value.amount === 'string' ? value.amount : '', currency: code }}
              currencies={[{ code, symbol: code, label: code }]}
              showCurrency={false}
              onChange={(next) => setValue({ amount: next.amount, currencyCode: code })}
            />
          </div>
        },
      })),
      {
        id: 'shippingChargeTaxRateId',
        label: t('sales.documents.adjustments.taxRate', 'Tax class'),
        type: 'custom',
        component: ({ value, setValue, values }) => {
          const method = shippingMethods.find((entry) => entry.id === values?.shippingMethodId)
          const code = currencyCode?.trim().toUpperCase()
          if (mode !== 'create' || !values?.addShippingAdjustment || !code || !method?.currencyCode || method.currencyCode.trim().toUpperCase() === code) return null
          return <LookupSelect
            value={typeof value === 'string' ? value : null}
            onChange={(next) => setValue(next ?? '')}
            placeholder={t('sales.documents.adjustments.taxRate.placeholder', 'No tax class selected')}
            minQuery={0}
            fetchItems={async (query) => {
              const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(`/api/sales/tax-rates?pageSize=100&search=${encodeURIComponent(query ?? '')}`)
              return (response.ok ? response.result?.items ?? [] : [])
                .filter((item) => typeof item.id === 'string' && typeof item.name === 'string' && item.tenantId === tenantId && item.organizationId === organizationId)
                .map((item) => ({ id: String(item.id), title: String(item.name) }))
            }}
          />
        },
      },
      itemsField,
      {
        id: 'postComment',
        label: t('sales.documents.shipments.addComment', 'Add note to comments'),
        type: 'custom',
        component: ({ value, setValue }) => (
          <div className="flex items-center gap-2">
            <Switch
              id="shipment-comment"
              checked={Boolean(value)}
              onCheckedChange={(checked) => setValue(Boolean(checked))}
            />
            <Label htmlFor="shipment-comment" className="cursor-pointer">
              {t('sales.documents.shipments.addComment', 'Add note to comments')}
            </Label>
          </div>
        ),
      },
    ]
  }, [
    addressError,
    addressLoading,
    addressOptions,
    canChangeOrderStatus,
    computeAvailable,
    documentStatusLoading,
    fetchAddressItems,
    fetchDocumentStatusItems,
    fetchLineStatusItems,
    fetchShipmentStatusItems,
    fetchShippingMethodItems,
    lineStatusLoading,
    lines,
    mode,
    organizationId,
    registerItemErrors,
    shipment?.id,
    shipmentStatusLoading,
    shippingMethods,
    currencyCode,
    t,
    tenantId,
  ])

  const groups = React.useMemo<CrudFormGroup[]>(
    () => {
      const base: CrudFormGroup[] = [
        {
          id: 'shipmentDetails',
          title: mode === 'edit'
            ? t('sales.documents.shipments.editTitle', 'Edit shipment')
            : t('sales.documents.shipments.addTitle', 'Add shipment'),
          column: 1,
          fields: ['shipmentNumber', 'carrierName', 'shippingMethodId', 'statusEntryId', 'shipmentAddressId'],
        },
      ]
      if (canChangeOrderStatus) {
        base.push({
          id: 'statusChanges',
          title: t('sales.documents.status.sectionTitle', 'Status changes'),
          column: 2,
          fields: ['documentStatusEntryId', 'lineStatusEntryId'],
        })
      }
      base.push(
        {
          id: 'tracking',
          title: t('sales.documents.shipments.trackingGroup', 'Tracking information'),
          column: 2,
          fields: ['shippedAt', 'deliveredAt', 'trackingNumbers', 'notes'],
        },
        {
          id: 'items',
          column: 1,
          fields: ['items', 'addShippingAdjustment', 'shippingChargeNet', 'shippingChargeGross', 'shippingChargeTaxRateId', 'postComment'],
        },
        {
          id: 'shipmentCustomFields',
          title: t('entities.customFields.title', 'Custom fields'),
          column: 2,
          kind: 'customFields',
        },
      )
      return base
    },
    [canChangeOrderStatus, mode, t],
  )

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent
        ref={dialogContentRef}
        className="sm:max-w-5xl"
        onKeyDown={handleKeyDown}
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'edit'
              ? t('sales.documents.shipments.editTitle', 'Edit shipment')
              : t('sales.documents.shipments.addTitle', 'Add shipment')}
          </DialogTitle>
        </DialogHeader>
        <CrudForm
          key={formResetKey}
          formId={`record-lock:sales.order:${orderId}`}
          resourceKind="sales.order"
          resourceId={orderId}
          embedded
          entityId={E.sales.sales_shipment}
          fields={fields}
          groups={groups}
          initialValues={initialValues}
          submitLabel={t('sales.documents.shipments.saveShortcut', 'Save (⌘/Ctrl+Enter)')}
          onSubmit={handleSubmit}
          onSubmitSuccess={async () => {
            if (onDocumentChanged) await onDocumentChanged()
            await onSaved()
          }}
          loadingMessage={t('sales.documents.shipments.loading', 'Loading shipments…')}
          customFieldsLoadingMessage={t('ui.forms.loading', 'Loading data...')}
          isLoading={shippingMethodLoading || addressLoading}
        />
      </DialogContent>
    </Dialog>
  )
}
