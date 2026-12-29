"use client"

import * as React from 'react'
import { z } from 'zod'
import { useQueryClient } from '@tanstack/react-query'
import { ShieldCheck } from 'lucide-react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { flashMutationError } from '../../lib/flashMutationError'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError, readJsonSafe } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useInventoryMutationReference } from './useInventoryMutationReference'
import {
  loadCatalogVariantOptions,
  loadInventoryProfileForVariant,
  loadLotOptions,
  loadWarehouseOptions,
  lookupLotIdByNumber,
  type LotNumberLookupResult,
  resolveCatalogVariantLabel,
  resolveLotNumberFromId,
  resolveWarehouseLabel,
} from './inventoryMutationLoaders'
import type { WmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

const RESERVE_SOURCE_TYPES = ['manual', 'order', 'transfer'] as const
type ReserveSourceType = (typeof RESERVE_SOURCE_TYPES)[number]

const lotIdSchema = z.string().uuid()

type ReserveInventoryDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  access: WmsInventoryMutationAccess
  initialWarehouseId?: string
  initialCatalogVariantId?: string
}

const reserveSuccessSchema = z.object({
  ok: z.literal(true),
  reservationId: z.string().uuid(),
  allocatedBuckets: z.array(
    z.object({
      locationId: z.string().uuid(),
      lotId: z.string().uuid().nullable(),
      quantity: z.string(),
    }),
  ),
})

export function ReserveInventoryDialog({
  open,
  onOpenChange,
  access,
  initialWarehouseId = '',
  initialCatalogVariantId = '',
}: ReserveInventoryDialogProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const { referenceFor, clearRejected } = useInventoryMutationReference(open)
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'wms-inventory-reserve',
  })
  const mutationContext = React.useMemo(() => ({ retryLastMutation }), [retryLastMutation])

  const [warehouseId, setWarehouseId] = React.useState(initialWarehouseId)
  const [catalogVariantId, setCatalogVariantId] = React.useState(initialCatalogVariantId)
  const [lotId, setLotId] = React.useState('')
  const committedLotIdRef = React.useRef('')
  const lotDraftRef = React.useRef<string | null>(null)
  const rejectedLotInputRef = React.useRef<string | null>(null)
  const commitLotId = React.useCallback((next: string) => {
    committedLotIdRef.current = next
    lotDraftRef.current = null
    setLotId(next)
  }, [])
  const trackLotDraft = React.useCallback((event: React.FormEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement) {
      lotDraftRef.current = event.target.value
      if (rejectedLotInputRef.current !== null && event.target.value.trim() !== rejectedLotInputRef.current) {
        rejectedLotInputRef.current = null
        setFieldErrors((e) => (e.lotId ? { ...e, lotId: '' } : e))
      }
    }
  }, [])
  // Plain refs (not state): these caches only memoize already-resolved labels
  // for the async `resolveLabel`/`loadSuggestions` callbacks below. Mutating
  // them in place — instead of `setState` with a freshly spread object every
  // fetch — keeps those callbacks referentially stable across renders, which
  // in turn keeps ComboboxInput's internal suggestion-fetch effect from
  // retriggering itself forever (a new object identity on every keystroke's
  // suggestion fetch previously caused an infinite refetch loop).
  const warehouseLabelCacheRef = React.useRef<Record<string, string>>({})
  const variantLabelCacheRef = React.useRef<Record<string, string>>({})
  const lotLabelCacheRef = React.useRef<Record<string, string>>({})
  const [serialNumber, setSerialNumber] = React.useState('')
  const [quantity, setQuantity] = React.useState<string>('1')
  const [sourceType, setSourceType] = React.useState<ReserveSourceType>('manual')
  const [submitting, setSubmitting] = React.useState(false)
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [trackingProfile, setTrackingProfile] = React.useState<{
    trackSerial: boolean
  } | null>(null)

  const resetDialog = React.useCallback(() => {
    setWarehouseId(initialWarehouseId)
    setCatalogVariantId(initialCatalogVariantId)
    lotLabelCacheRef.current = {}
    rejectedLotInputRef.current = null
    commitLotId('')
    setSerialNumber('')
    setQuantity('1')
    setSourceType('manual')
    setSubmitting(false)
    setFieldErrors({})
    setTrackingProfile(null)
  }, [commitLotId, initialWarehouseId, initialCatalogVariantId])

  const closeDialog = React.useCallback(() => {
    onOpenChange(false)
    resetDialog()
  }, [onOpenChange, resetDialog])

  React.useEffect(() => {
    if (open) resetDialog()
  }, [open, resetDialog])

  React.useEffect(() => {
    if (!open || !catalogVariantId.trim()) {
      setTrackingProfile(null)
      return
    }
    let cancelled = false
    void loadInventoryProfileForVariant(catalogVariantId.trim()).then((profile) => {
      if (cancelled) return
      if (!profile) {
        setTrackingProfile(null)
        return
      }
      setTrackingProfile({
        trackSerial: profile.track_serial === true,
      })
    })
    return () => {
      cancelled = true
    }
  }, [catalogVariantId, open])

  const loadWarehouseSuggestions = React.useCallback(async (query?: string) => {
    const options = await loadWarehouseOptions(query)
    for (const option of options) warehouseLabelCacheRef.current[option.value] = option.label
    return options
  }, [])

  const resolveWarehouseComboboxLabel = React.useCallback(async (value: string) => {
    const cached = warehouseLabelCacheRef.current[value]
    if (cached) return cached
    const label = await resolveWarehouseLabel(value)
    if (label) warehouseLabelCacheRef.current[value] = label
    return label ?? value
  }, [])

  const loadVariantSuggestions = React.useCallback(async (query?: string) => {
    const options = await loadCatalogVariantOptions(query)
    for (const option of options) variantLabelCacheRef.current[option.value] = option.label
    return options
  }, [])

  const resolveVariantComboboxLabel = React.useCallback(async (value: string) => {
    const cached = variantLabelCacheRef.current[value]
    if (cached) return cached
    const label = await resolveCatalogVariantLabel(value)
    if (label) variantLabelCacheRef.current[value] = label
    return label ?? value
  }, [])

  const loadLotSuggestions = React.useCallback(
    async (query?: string) => {
      const options = await loadLotOptions(catalogVariantId.trim(), query)
      for (const option of options) lotLabelCacheRef.current[option.value] = option.label
      return options
    },
    [catalogVariantId],
  )

  const resolveLotComboboxLabel = React.useCallback(async (value: string) => {
    const cached = lotLabelCacheRef.current[value]
    if (cached) return cached
    if (!lotIdSchema.safeParse(value).success) return value
    const label = await resolveLotNumberFromId(value)
    if (label) lotLabelCacheRef.current[value] = label
    return label ?? value
  }, [])

  const resolveLotInput = React.useCallback(
    async (lotInput: string): Promise<LotNumberLookupResult> => {
      if (lotIdSchema.safeParse(lotInput).success) return { status: 'found', lotId: lotInput }
      const normalizedInput = lotInput.toLowerCase()
      const labelMatch = Object.entries(lotLabelCacheRef.current).find(
        ([, label]) => label.toLowerCase() === normalizedInput,
      )
      if (labelMatch) return { status: 'found', lotId: labelMatch[0] }
      return lookupLotIdByNumber(catalogVariantId.trim(), lotInput)
    },
    [catalogVariantId],
  )

  const handleSubmit = React.useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault()
      setFieldErrors({})

      const nextErrors: Record<string, string> = {}
      if (!warehouseId.trim()) {
        nextErrors.warehouseId = t(
          'wms.backend.inventory.reserve.errors.warehouseRequired',
          'Select a warehouse.',
        )
      }
      if (!catalogVariantId.trim()) {
        nextErrors.catalogVariantId = t(
          'wms.backend.inventory.reserve.errors.variantRequired',
          'Select a variant.',
        )
      }
      const qty = Number(quantity)
      if (!Number.isFinite(qty) || qty <= 0) {
        nextErrors.quantity = t(
          'wms.backend.inventory.reserve.errors.quantityInvalid',
          'Enter a positive quantity.',
        )
      }
      if (trackingProfile?.trackSerial && !serialNumber.trim()) {
        nextErrors.serialNumber = t(
          'wms.backend.inventory.reserve.errors.serialRequired',
          'Enter a serial number for this variant.',
        )
      }
      if (Object.keys(nextErrors).length > 0) {
        setFieldErrors(nextErrors)
        return
      }

      setSubmitting(true)
      try {
        const lotInput = (lotDraftRef.current ?? committedLotIdRef.current).trim()
        let resolvedLotId: string | null = null
        if (lotInput) {
          const lotLookup = await resolveLotInput(lotInput)
          if (lotLookup.status === 'failed') {
            await raiseCrudError(
              lotLookup.response,
              t('wms.backend.inventory.reserve.errors.failed', 'Failed to reserve inventory.'),
            )
          }
          if (lotLookup.status === 'inconclusive') {
            throw new Error(
              t('wms.backend.inventory.reserve.errors.failed', 'Failed to reserve inventory.'),
            )
          }
          if (lotLookup.status === 'found') resolvedLotId = lotLookup.lotId
          if (!resolvedLotId) {
            rejectedLotInputRef.current = lotInput
            setFieldErrors({
              lotId: t(
                'wms.backend.inventory.reserve.errors.lotNotFound',
                'No lot with this number exists for the selected variant.',
              ),
            })
            return
          }
        }
        const body: Record<string, unknown> = {
          organizationId: access.organizationId,
          tenantId: access.tenantId,
          warehouseId: warehouseId.trim(),
          catalogVariantId: catalogVariantId.trim(),
          quantity: qty,
          sourceType,
        }
        if (resolvedLotId) body.lotId = resolvedLotId
        const serial = serialNumber.trim()
        if (serial) body.serialNumber = serial

        const sourceId = referenceFor(body)
        body.sourceId = sourceId
        await runMutation({
          operation: async () => {
            const call = await apiCall<z.infer<typeof reserveSuccessSchema>>(
              '/api/wms/inventory/reserve',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              },
            )
            if (!call.ok) {
              clearRejected(sourceId, call.status)
              const errorBody = await readJsonSafe<{ error?: string }>(call.response.clone(), null)
              if (errorBody?.error === 'insufficient_stock') {
                throw new Error(
                  t(
                    'wms.backend.inventory.reserve.errors.insufficientStock',
                    'Not enough available stock to fulfil this reservation.',
                  ),
                )
              }
              await raiseCrudError(
                call.response,
                t('wms.backend.inventory.reserve.errors.failed', 'Failed to reserve inventory.'),
              )
            }
            return call.result ?? {}
          },
          context: mutationContext,
          mutationPayload: body,
        })

        flash(
          t('wms.backend.inventory.reserve.success', 'Reservation created successfully.'),
          'success',
        )
        await queryClient.invalidateQueries({ queryKey: ['wms-inventory-console'] })
        closeDialog()
      } catch (error) {
        flashMutationError(error, t('wms.backend.inventory.reserve.errors.failed', 'Failed to reserve inventory.'), t)
      } finally {
        setSubmitting(false)
      }
    },
    [
      access.organizationId,
      access.tenantId,
      catalogVariantId,
      closeDialog,
      mutationContext,
      quantity,
      queryClient,
      resolveLotInput,
      referenceFor,
      clearRejected,
      runMutation,
      serialNumber,
      sourceType,
      t,
      trackingProfile,
      warehouseId,
    ],
  )

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  const isMutating = submitting

  return (
    <Dialog open={open} onOpenChange={closeDialog}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>
            {t('wms.backend.inventory.reserve.title', 'Reserve inventory')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'wms.backend.inventory.reserve.description',
              'Commit stock from available inventory. The system allocates using the configured rotation strategy.',
            )}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit}>
          <div className="grid gap-4 py-2">
            <FormField
              label={t('wms.backend.inventory.reserve.fields.warehouse', 'Warehouse')}
              required
              error={fieldErrors.warehouseId}
            >
              <ComboboxInput
                value={warehouseId}
                onChange={(next) => {
                  setWarehouseId(next.trim())
                  setFieldErrors((e) => ({ ...e, warehouseId: '' }))
                }}
                loadSuggestions={loadWarehouseSuggestions}
                resolveLabel={resolveWarehouseComboboxLabel}
                placeholder={t(
                  'wms.backend.inventory.reserve.fields.warehousePlaceholder',
                  'Select warehouse…',
                )}
                allowCustomValues={false}
                disabled={isMutating}
              />
            </FormField>

            <FormField
              label={t('wms.backend.inventory.reserve.fields.variant', 'Variant / SKU')}
              required
              error={fieldErrors.catalogVariantId}
            >
              <ComboboxInput
                value={catalogVariantId}
                onChange={(next) => {
                  setCatalogVariantId(next.trim())
                  lotLabelCacheRef.current = {}
                  rejectedLotInputRef.current = null
                  commitLotId('')
                  setSerialNumber('')
                  setFieldErrors((e) => ({ ...e, catalogVariantId: '', lotId: '' }))
                }}
                loadSuggestions={loadVariantSuggestions}
                resolveLabel={resolveVariantComboboxLabel}
                placeholder={t(
                  'wms.backend.inventory.reserve.fields.variantPlaceholder',
                  'Search SKU or name…',
                )}
                allowCustomValues={false}
                disabled={isMutating}
              />
            </FormField>

            <FormField
              label={t('wms.backend.inventory.reserve.fields.quantity', 'Quantity')}
              required
              error={fieldErrors.quantity}
            >
              <Input
                type="number"
                min="0.001"
                step="any"
                value={quantity}
                onChange={(e) => {
                  setQuantity(e.target.value)
                  setFieldErrors((err) => ({ ...err, quantity: '' }))
                }}
                placeholder="1"
                disabled={isMutating}
              />
            </FormField>

            <FormField
              label={t('wms.backend.inventory.reserve.fields.sourceType', 'Reservation type')}
            >
              <Select
                value={sourceType}
                onValueChange={(v) => setSourceType(v as ReserveSourceType)}
                disabled={isMutating}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="manual">
                    {t('wms.backend.inventory.reserve.sourceType.manual', 'Manual hold')}
                  </SelectItem>
                  <SelectItem value="order">
                    {t('wms.backend.inventory.reserve.sourceType.order', 'Order')}
                  </SelectItem>
                  <SelectItem value="transfer">
                    {t('wms.backend.inventory.reserve.sourceType.transfer', 'Transfer')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </FormField>

            {catalogVariantId.trim() ? (
              <div onInput={trackLotDraft}>
                <FormField
                  label={t('wms.backend.inventory.reserve.fields.lot', 'Lot (optional)')}
                  error={fieldErrors.lotId}
                >
                  <ComboboxInput
                    value={lotId}
                    onChange={(next) => {
                      const trimmed = next.trim()
                      commitLotId(trimmed)
                      if (trimmed !== rejectedLotInputRef.current) {
                        rejectedLotInputRef.current = null
                        setFieldErrors((e) => (e.lotId ? { ...e, lotId: '' } : e))
                      }
                    }}
                    loadSuggestions={loadLotSuggestions}
                    resolveLabel={resolveLotComboboxLabel}
                    placeholder={t(
                      'wms.backend.inventory.reserve.fields.lotPlaceholder',
                      'Any lot (system selects)…',
                    )}
                    allowCustomValues
                    clearable
                    disabled={isMutating}
                  />
                </FormField>
              </div>
            ) : null}

            {catalogVariantId.trim() && trackingProfile?.trackSerial ? (
              <FormField
                label={t('wms.backend.inventory.reserve.fields.serial', 'Serial number')}
                required
                error={fieldErrors.serialNumber}
              >
                <Input
                  value={serialNumber}
                  onChange={(e) => {
                    setSerialNumber(e.target.value)
                    setFieldErrors((err) => ({ ...err, serialNumber: '' }))
                  }}
                  placeholder={t(
                    'wms.backend.inventory.reserve.fields.serialPlaceholder',
                    'Enter serial number…',
                  )}
                  disabled={isMutating}
                />
              </FormField>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={closeDialog}
              disabled={isMutating}
            >
              {t('wms.backend.inventory.reserve.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={isMutating}
            >
              <ShieldCheck className="size-4" />
              {isMutating
                ? t('wms.backend.inventory.reserve.submitting', 'Reserving…')
                : t('wms.backend.inventory.reserve.submit', 'Reserve')}
              {!isMutating && <KbdShortcut keys={['⌘', '↵']} />}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
