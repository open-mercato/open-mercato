"use client"

import * as React from 'react'
import { z } from 'zod'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Minus, PackageSearch, Plus, Warehouse } from 'lucide-react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { flashMutationError } from '../../lib/flashMutationError'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { DateTimePicker } from '@open-mercato/ui/backend/inputs/DateTimePicker'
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
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { addDecimals, decimalStringSchema, decimalToNumber, subtractDecimals } from '@open-mercato/shared/lib/decimal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  buildInventoryMutationReferenceId,
  formatSignedQuantity,
  parseInventoryQuantity,
} from '../../lib/inventoryMutationUi'
import { inventoryQuantitySchema } from '../../data/validators'
import {
  BalanceLookupError,
  ScopeEstimateError,
  ScopeQueueError,
  buildCycleCountScopeQueue,
  fetchCycleCountOnHand,
  fetchCycleCountScopeEstimate,
  formatCycleCountZoneLabel,
  loadAssigneeOptions,
  loadBinLocationOptions,
  loadCatalogVariantOptions,
  loadInventoryProfileForVariant,
  loadLocationOptions,
  loadLotOptionsByIds,
  loadLotOptionsForBalanceLocation,
  loadWarehouseOptions,
  loadZoneOptions,
  mapLocationOptions,
  resolveAssigneeLabel,
  resolveCatalogVariantLabel,
  resolveLocationLabel,
  resolveLotLabel,
  resolveWarehouseLabel,
  resolveZoneLabel,
} from './inventoryMutationLoaders'
import type { ScopeQueueItem } from './inventoryMutationLoaders'
import type { useWmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

const logger = createLogger('wms')

type CycleCountWizardDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  access: ReturnType<typeof useWmsInventoryMutationAccess>
  initialCatalogVariantId?: string
  initialWarehouseId?: string
  initialLocationId?: string
  initialLotId?: string
}

type WizardStep = 1 | 2 | 3

type CycleCountFormState = {
  zoneId: string
  warehouseId: string
  fromLocationId: string
  toLocationId: string
  scheduledAt: string
  assigneeId: string
  expectedSkus: number
  locationId: string
  catalogVariantId: string
  lotId: string
  serialNumber: string
  countedQuantity: string
  setupNotes: string
  countNotes: string
  reason: string
}

const EMPTY_FORM: CycleCountFormState = {
  zoneId: '',
  warehouseId: '',
  fromLocationId: '',
  toLocationId: '',
  scheduledAt: '',
  assigneeId: '',
  expectedSkus: 0,
  locationId: '',
  catalogVariantId: '',
  lotId: '',
  serialNumber: '',
  countedQuantity: '',
  setupNotes: '',
  countNotes: '',
  reason: '',
}

const DEFAULT_CYCLE_COUNT_REASON_CODE = 'cycle_count'

function countBucketKey(
  warehouseId: string,
  item: Pick<ScopeQueueItem, 'locationId' | 'catalogVariantId' | 'lotId' | 'serialNumber'>,
) {
  return JSON.stringify([warehouseId, item.locationId, item.catalogVariantId, item.lotId?.trim() || null, item.serialNumber?.trim() || null])
}

function CycleCountStepIndicator({ step }: { step: WizardStep }) {
  const steps = [1, 2, 3] as const

  return (
    <div
      className="flex items-center gap-1.5 pt-1"
      aria-label={`Step ${step} of 3`}
    >
      {steps.map((stepNumber, index) => {
        const completed = stepNumber < step
        const current = stepNumber === step

        return (
          <React.Fragment key={stepNumber}>
            {index > 0 ? (
              <div
                className={cn(
                  'h-0.5 w-4 shrink-0',
                  stepNumber <= step ? 'bg-foreground' : 'bg-border',
                )}
                aria-hidden="true"
              />
            ) : null}
            <div
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                completed || current
                  ? 'bg-foreground text-primary-foreground'
                  : 'bg-muted text-muted-foreground',
              )}
              aria-current={current ? 'step' : undefined}
            >
              {completed ? <Check className="size-3" aria-hidden="true" /> : stepNumber}
            </div>
          </React.Fragment>
        )
      })}
    </div>
  )
}

function SummaryPanel({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-lg border bg-muted/40 px-4 py-3.5">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </p>
      {children}
    </div>
  )
}

export function CycleCountWizardDialog({
  open,
  onOpenChange,
  access,
  initialCatalogVariantId,
  initialWarehouseId,
  initialLocationId,
  initialLotId,
}: CycleCountWizardDialogProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const formRef = React.useRef<HTMLFormElement>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'wms-inventory-cycle-count',
  })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )

  const [step, setStep] = React.useState<WizardStep>(1)
  const [form, setForm] = React.useState<CycleCountFormState>(EMPTY_FORM)
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [systemOnHand, setSystemOnHand] = React.useState('0')
  const [loadingBalance, setLoadingBalance] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [linesPosted, setLinesPosted] = React.useState(0)
  const [autoAdjust, setAutoAdjust] = React.useState(true)
  const [referenceId, setReferenceId] = React.useState(() => buildInventoryMutationReferenceId())
  const buildBalanceScopeKey = React.useCallback(
    (input: {
      warehouseId: string
      locationId: string
      catalogVariantId: string
      lotId?: string | null
      serialNumber?: string | null
    }) =>
      JSON.stringify([
        referenceId,
        access.tenantId,
        access.organizationId,
        input.warehouseId.trim(),
        input.locationId.trim(),
        input.catalogVariantId.trim(),
        (input.lotId ?? '').trim(),
        (input.serialNumber ?? '').trim(),
      ]),
    [access.organizationId, access.tenantId, referenceId],
  )
  const reportedBalanceRef = React.useRef<{ scopeKey: string; quantity: string } | null>(null)
  const loadReviewedOnHand = React.useCallback(
    async (input: Parameters<typeof fetchCycleCountOnHand>[0]) => {
      const scopeKey = buildBalanceScopeKey(input)
      const reported = reportedBalanceRef.current
      if (reported?.scopeKey === scopeKey) return reported.quantity
      reportedBalanceRef.current = null
      return fetchCycleCountOnHand(input)
    },
    [buildBalanceScopeKey],
  )
  const [optionLabelByValue, setOptionLabelByValue] = React.useState<Record<string, string>>({})
  const [loadingScopeEstimate, setLoadingScopeEstimate] = React.useState(false)
  const [scopeStats, setScopeStats] = React.useState<{ expectedSkus: number; binCount: number } | null>(
    null,
  )
  const [expectedSkusTouched, setExpectedSkusTouched] = React.useState(false)
  const [zoneSuggestions, setZoneSuggestions] = React.useState<Array<{ value: string; label: string }>>([])
  const [lotSuggestions, setLotSuggestions] = React.useState<Array<{ value: string; label: string }>>([])
  const [trackSerial, setTrackSerial] = React.useState(false)
  const [loadedProfileVariantId, setLoadedProfileVariantId] = React.useState<string | null>(null)
  const [lookupSerialNumber, setLookupSerialNumber] = React.useState('')
  const [settledBalanceKey, setSettledBalanceKey] = React.useState<string | null>(null)
  const [assigneeCanListUsers, setAssigneeCanListUsers] = React.useState(true)
  const [scopeEstimateError, setScopeEstimateError] = React.useState<string | null>(null)
  const [balanceError, setBalanceError] = React.useState<string | null>(null)

  const [scopeQueue, setScopeQueue] = React.useState<ScopeQueueItem[]>([])
  const [countedBuckets, setCountedBuckets] = React.useState<Set<string>>(() => new Set())
  const [scopeLocations, setScopeLocations] = React.useState<Array<{ value: string; label: string }>>([])
  const [scopeQueueLoading, setScopeQueueLoading] = React.useState(false)
  const [scopeQueueReady, setScopeQueueReady] = React.useState(false)
  const [scopeQueueError, setScopeQueueError] = React.useState<string | null>(null)
  const [finishConfirmPending, setFinishConfirmPending] = React.useState(false)

  const scopeRequest = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => scopeRequest.current?.abort(), [open])

  const registerOptionLabels = React.useCallback(
    (options: Array<{ value: string; label: string }>) => {
      setOptionLabelByValue((current) => {
        let changed = false
        const next = { ...current }
        for (const option of options) {
          const value = option.value.trim()
          const label = option.label.trim()
          if (!value || !label || next[value] === label) continue
          next[value] = label
          changed = true
        }
        return changed ? next : current
      })
    },
    [],
  )

  // When a location holds multiple lots, the balance lookup already knows the
  // candidate lot IDs. Seed them as static Combobox suggestions so the Lot
  // field shows options immediately — without waiting on the debounced
  // loadSuggestions path that has historically raced into a stuck
  // "Loading suggestions…" state under balance-lookup disable churn.
  const seedLotSuggestionsFromCandidates = React.useCallback(
    async (candidateLotIds: string[]) => {
      if (candidateLotIds.length === 0) {
        setLotSuggestions([])
        return
      }
      const options = await loadLotOptionsByIds(candidateLotIds)
      registerOptionLabels(options)
      setLotSuggestions(options.map((option) => ({ value: option.value, label: option.label })))
    },
    [registerOptionLabels],
  )

  const resolveOptionLabel = React.useCallback(
    (value: string) => optionLabelByValue[value] ?? value,
    [optionLabelByValue],
  )
  const optionLabelByValueRef = React.useRef(optionLabelByValue)
  optionLabelByValueRef.current = optionLabelByValue
  const zoneWarehouseByZoneIdRef = React.useRef<Record<string, string>>({})

  const rememberZoneWarehouseOptions = React.useCallback(
    (options: Array<{ value: string; warehouseId?: string }>) => {
      for (const option of options) {
        const zoneId = option.value.trim()
        const warehouseId = option.warehouseId?.trim()
        if (!zoneId || !warehouseId) continue
        zoneWarehouseByZoneIdRef.current[zoneId] = warehouseId
      }
    },
    [],
  )

  const countedQuantity = React.useMemo(() => {
    const parsed = inventoryQuantitySchema.safeParse(form.countedQuantity)
    return parsed.success ? parsed.data : null
  }, [form.countedQuantity])
  const variance = countedQuantity === null ? 0 : decimalToNumber(subtractDecimals(countedQuantity, systemOnHand))

  const setupSchema = React.useMemo(
    () =>
      z.object({
        warehouseId: z.string().uuid(),
        zoneId: z.string().uuid(),
        fromLocationId: z.string().uuid().optional().or(z.literal('')),
        toLocationId: z.string().uuid().optional().or(z.literal('')),
        assigneeId: z.string().uuid(),
        expectedSkus: z.coerce.number().int().min(1),
        setupNotes: z.string().trim().max(500).optional(),
      }),
    [],
  )

  const countSchema = React.useMemo(
    () =>
      z.object({
        warehouseId: z.string().uuid(),
        locationId: z.string().uuid(),
        catalogVariantId: z.string().uuid(),
        lotId: z.string().uuid().optional().or(z.literal('')),
        serialNumber: z.string().trim().max(120).optional(),
        countNotes: z.string().trim().max(500).optional(),
      }),
    [],
  )

  const commitSchema = React.useMemo(
    () =>
      z.object({
        reason: z.string().trim().max(500),
      }),
    [],
  )

  const resetWizard = React.useCallback(() => {
    setStep(1)
    setForm(EMPTY_FORM)
    setFieldErrors({})
    setSystemOnHand('0')
    setReferenceId(buildInventoryMutationReferenceId())
    setLoadingBalance(false)
    setSubmitting(false)
    setAutoAdjust(true)
    setOptionLabelByValue({})
    zoneWarehouseByZoneIdRef.current = {}
    setLoadingScopeEstimate(false)
    setScopeStats(null)
    setExpectedSkusTouched(false)
    setZoneSuggestions([])
    setLotSuggestions([])
    setTrackSerial(false)
    setLoadedProfileVariantId(null)
    setLookupSerialNumber('')
    setSettledBalanceKey(null)
    reportedBalanceRef.current = null
    setAssigneeCanListUsers(true)
    setScopeEstimateError(null)
    setBalanceError(null)
    setLinesPosted(0)
    setScopeQueue([])
    scopeRequest.current?.abort()
    setScopeLocations([])
    setCountedBuckets(new Set())
    setScopeQueueLoading(false)
    setScopeQueueReady(false)
    setScopeQueueError(null)
    setFinishConfirmPending(false)
  }, [])

  const resetToStep2 = React.useCallback(() => {
    const completed = new Set(countedBuckets).add(countBucketKey(form.warehouseId, form))
    setCountedBuckets(completed)
    const nextItem = scopeQueue.find((item) => !completed.has(countBucketKey(form.warehouseId, item)))

    setStep(2)
    setFieldErrors({})
    setSystemOnHand('0')
    setReferenceId(buildInventoryMutationReferenceId())
    setLoadingBalance(false)
    setBalanceError(null)
    setAutoAdjust(true)
    setFinishConfirmPending(false)
    setSettledBalanceKey(null)
    reportedBalanceRef.current = null
    setLookupSerialNumber(nextItem?.serialNumber ?? '')

    setForm((current) => ({
      ...current,
      locationId: nextItem?.locationId ?? '',
      catalogVariantId: nextItem?.catalogVariantId ?? '',
      lotId: nextItem?.lotId ?? '',
      serialNumber: nextItem?.serialNumber ?? '',
      countedQuantity: '',
      countNotes: '',
      reason: '',
    }))
  }, [countedBuckets, form, scopeQueue])

  const closeDialog = React.useCallback(() => {
    onOpenChange(false)
    resetWizard()
  }, [onOpenChange, resetWizard])

  const patchForm = React.useCallback((patch: Partial<CycleCountFormState>) => {
    setForm((current) => ({ ...current, ...patch }))
    setFieldErrors({})
  }, [])

  React.useEffect(() => {
    if (!open) return
    const catalogVariantId = initialCatalogVariantId?.trim()
    const warehouseId = initialWarehouseId?.trim()
    const locationId = initialLocationId?.trim()
    const lotId = initialLotId?.trim()
    setForm((current) => ({
      ...current,
      scheduledAt: current.scheduledAt.trim() || new Date().toISOString(),
      assigneeId: current.assigneeId.trim() || access.userId?.trim() || '',
      ...(catalogVariantId ? { catalogVariantId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
      ...(lotId ? { lotId } : {}),
      ...(locationId
        ? {
            locationId,
            fromLocationId: locationId,
            toLocationId: locationId,
          }
        : {}),
    }))
  }, [access.userId, initialCatalogVariantId, initialLocationId, initialLotId, initialWarehouseId, open])

  const assigneeFallback = React.useMemo(() => {
    const userId = access.userId?.trim()
    if (!userId) return null
    const label = resolveOptionLabel(userId)
    return { userId, label: label === userId ? userId : label }
  }, [access.userId, resolveOptionLabel])

  React.useEffect(() => {
    if (!open || !assigneeFallback) return
    let cancelled = false
    void loadAssigneeOptions(undefined, assigneeFallback).then((result) => {
      if (cancelled) return
      setAssigneeCanListUsers(result.canListUsers)
      registerOptionLabels(result.options)
    })
    return () => {
      cancelled = true
    }
  }, [assigneeFallback, open, registerOptionLabels])

  React.useEffect(() => {
    if (!open) return
    const warehouseId = form.warehouseId.trim()
    if (!warehouseId) {
      setZoneSuggestions([])
      return
    }

    let cancelled = false
    void loadZoneOptions(warehouseId)
      .then((options) => {
        if (cancelled) return
        rememberZoneWarehouseOptions(options)
        registerOptionLabels(options)
        setZoneSuggestions(
          options.map((option) => ({
            value: option.value,
            label: option.label,
          })),
        )
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setZoneSuggestions([])
        logger.error('loadZoneOptions failed', { component: 'CycleCountWizardDialog', err: error })
      })

    return () => {
      cancelled = true
    }
  }, [form.warehouseId, open, registerOptionLabels, rememberZoneWarehouseOptions])

  const loadZoneSuggestions = React.useCallback(
    async (query?: string) => {
      const warehouseId = form.warehouseId.trim()
      if (!warehouseId) return []
      const options = await loadZoneOptions(warehouseId, query)
      rememberZoneWarehouseOptions(options)
      registerOptionLabels(options)
      if (!query?.trim()) {
        setZoneSuggestions(
          options.map((option) => ({
            value: option.value,
            label: option.label,
          })),
        )
      }
      return options.map((option) => ({
        value: option.value,
        label: option.label,
      }))
    },
    [form.warehouseId, registerOptionLabels, rememberZoneWarehouseOptions],
  )

  const scheduledAtValue = React.useMemo(() => {
    const raw = form.scheduledAt.trim()
    if (!raw) return new Date()
    const parsed = new Date(raw)
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed
  }, [form.scheduledAt])

  const scheduleImmediate = React.useMemo(() => {
    const deltaMs = Math.abs(scheduledAtValue.getTime() - Date.now())
    return deltaMs <= 5 * 60 * 1000
  }, [scheduledAtValue])

  React.useEffect(() => {
    if (!open) return
    let cancelled = false

    const ensureLabel = async (value: string, resolve: (id: string) => Promise<string | null>) => {
      const id = value.trim()
      if (!id || optionLabelByValueRef.current[id]) return
      const label = await resolve(id)
      if (cancelled || !label) return
      registerOptionLabels([{ value: id, label }])
    }

    void Promise.all([
      ensureLabel(form.catalogVariantId, resolveCatalogVariantLabel),
      ensureLabel(form.zoneId, resolveZoneLabel),
      ensureLabel(form.warehouseId, resolveWarehouseLabel),
      ensureLabel(form.fromLocationId, resolveLocationLabel),
      ensureLabel(form.toLocationId, resolveLocationLabel),
      ensureLabel(form.locationId, resolveLocationLabel),
      ensureLabel(form.lotId, resolveLotLabel),
      ensureLabel(form.assigneeId, resolveAssigneeLabel),
    ])

    return () => {
      cancelled = true
    }
  }, [
    form.assigneeId,
    form.catalogVariantId,
    form.fromLocationId,
    form.locationId,
    form.lotId,
    form.toLocationId,
    form.warehouseId,
    form.zoneId,
    open,
    registerOptionLabels,
  ])

  React.useEffect(() => {
    if (!open || step !== 1) return
    const warehouseId = form.warehouseId.trim()
    if (!warehouseId) {
      setScopeStats(null)
      setScopeEstimateError(null)
      if (!expectedSkusTouched) patchForm({ expectedSkus: 0 })
      return
    }

    const controller = new AbortController()
    setLoadingScopeEstimate(true)
    setScopeEstimateError(null)
    void fetchCycleCountScopeEstimate({
      warehouseId,
      signal: controller.signal,
      fromLocationId: form.fromLocationId.trim() || null,
      toLocationId: form.toLocationId.trim() || null,
    })
      .then((estimate) => {
        if (controller.signal.aborted) return
        setScopeStats(estimate)
        setScopeEstimateError(null)
        if (!expectedSkusTouched) {
          patchForm({ expectedSkus: Math.max(1, estimate.expectedSkus) })
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setScopeStats(null)
        if (error instanceof ScopeEstimateError) {
          setScopeEstimateError(
            t(
              'wms.backend.inventory.cycleCount.errors.scopeEstimate',
              'Failed to estimate count scope.',
            ),
          )
          return
        }
        logger.error('fetchCycleCountScopeEstimate failed', { component: 'CycleCountWizardDialog', err: error })
        setScopeEstimateError(
          t(
            'wms.backend.inventory.cycleCount.errors.scopeEstimate',
            'Failed to estimate count scope.',
          ),
        )
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingScopeEstimate(false)
      })

    return () => {
      controller.abort()
    }
  }, [
    expectedSkusTouched,
    form.fromLocationId,
    form.toLocationId,
    form.warehouseId,
    open,
    patchForm,
    step,
    t,
  ])

  React.useEffect(() => {
    if (!open || !form.zoneId.trim() || !scopeStats) return
    const baseLabel = optionLabelByValueRef.current[form.zoneId.trim()]
    if (!baseLabel || baseLabel.includes('SKUs')) return
    registerOptionLabels([
      {
        value: form.zoneId.trim(),
        label: formatCycleCountZoneLabel(baseLabel, scopeStats),
      },
    ])
  }, [form.zoneId, open, registerOptionLabels, scopeStats])

  const trimmedCatalogVariantId = form.catalogVariantId.trim()
  const profilePending =
    open && Boolean(trimmedCatalogVariantId) && loadedProfileVariantId !== trimmedCatalogVariantId
  const balanceLookupKey = buildBalanceScopeKey({
    warehouseId: form.warehouseId,
    locationId: form.locationId,
    catalogVariantId: trimmedCatalogVariantId,
    lotId: form.lotId,
    serialNumber: lookupSerialNumber,
  })
  const needsBalanceLookup =
    open &&
    step === 2 &&
    Boolean(form.warehouseId.trim() && form.locationId.trim() && trimmedCatalogVariantId) &&
    !profilePending &&
    !(trackSerial && !lookupSerialNumber)

  React.useEffect(() => {
    if (!open || step !== 2) return
    const warehouseId = form.warehouseId.trim()
    const locationId = form.locationId.trim()
    const catalogVariantId = trimmedCatalogVariantId
    if (!warehouseId || !locationId || !catalogVariantId) {
      setSystemOnHand('0')
      setBalanceError(null)
      return
    }
    if (profilePending) return
    if (trackSerial && !lookupSerialNumber) {
      setSystemOnHand('0')
      setBalanceError(null)
      setLoadingBalance(false)
      return
    }

    let cancelled = false
    setLoadingBalance(true)
    setBalanceError(null)
    void loadReviewedOnHand({
      warehouseId,
      locationId,
      catalogVariantId,
      lotId: form.lotId.trim() || null,
      serialNumber: lookupSerialNumber || null,
    })
      .then((value) => {
        if (!cancelled) {
          setSystemOnHand(value)
          setBalanceError(null)
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setSystemOnHand('0')
        if (error instanceof BalanceLookupError && error.code === 'LOT_REQUIRED') {
          setBalanceError(
            t(
              'wms.backend.inventory.cycleCount.errors.ambiguousLot',
              'Select the lot to count at this location.',
            ),
          )
          void seedLotSuggestionsFromCandidates(error.candidateLotIds)
          return
        }
        logger.error('fetchCycleCountOnHand failed', { component: 'CycleCountWizardDialog', err: error })
        reportTelemetryError(error, { module: 'wms', code: 'wms.cycle_count_balance_load_failed' })
        setBalanceError(
          t('wms.backend.inventory.cycleCount.errors.balance', 'Failed to load system on-hand.'),
        )
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingBalance(false)
          setSettledBalanceKey(balanceLookupKey)
        }
      })

    return () => {
      cancelled = true
    }
  }, [
    balanceLookupKey,
    form.locationId,
    form.lotId,
    form.warehouseId,
    loadReviewedOnHand,
    lookupSerialNumber,
    open,
    profilePending,
    seedLotSuggestionsFromCandidates,
    step,
    t,
    trackSerial,
    trimmedCatalogVariantId,
  ])

  React.useEffect(() => {
    const timer = setTimeout(() => setLookupSerialNumber(form.serialNumber.trim()), 300)
    return () => clearTimeout(timer)
  }, [form.serialNumber])

  React.useEffect(() => {
    const catalogVariantId = trimmedCatalogVariantId
    setTrackSerial(false)
    if (!open || !catalogVariantId) {
      setLoadedProfileVariantId(null)
      return
    }
    let cancelled = false
    void loadInventoryProfileForVariant(catalogVariantId)
      .then((profile) => {
        if (!cancelled) {
          setTrackSerial(profile?.track_serial === true)
          setLoadedProfileVariantId(catalogVariantId)
        }
      })
      .catch((error: unknown) => {
        reportTelemetryError(error, { module: 'wms', code: 'wms.cycle_count_profile_load_failed' })
        if (!cancelled) setLoadedProfileVariantId(catalogVariantId)
      })
    return () => {
      cancelled = true
    }
  }, [open, trimmedCatalogVariantId])

  const applyValidationErrors = React.useCallback((issues: z.ZodIssue[]) => {
    const fieldMessages: Record<string, string> = {
      warehouseId: t('wms.backend.inventory.cycleCount.errors.warehouse', 'Select a warehouse first.'),
      zoneId: t('wms.backend.inventory.cycleCount.form.zonePlaceholder', 'Select zone'),
      fromLocationId: t('wms.backend.inventory.cycleCount.form.locationPlaceholder', 'Select location'),
      toLocationId: t('wms.backend.inventory.cycleCount.form.locationPlaceholder', 'Select location'),
      assigneeId: t('wms.backend.inventory.cycleCount.form.assigneePlaceholder', 'Select assignee'),
      expectedSkus: t('wms.backend.inventory.cycleCount.errors.expectedSkus', 'Enter a whole number of at least one.'),
      locationId: t('wms.backend.inventory.cycleCount.form.locationPlaceholder', 'Select location'),
      catalogVariantId: t('wms.backend.inventory.cycleCount.form.variantPlaceholder', 'Search variant or SKU'),
      lotId: t('wms.backend.inventory.cycleCount.form.lotPlaceholder', 'Select lot (optional)'),
    }
    const nextErrors: Record<string, string> = {}
    for (const issue of issues) {
      const key = String(issue.path[0] ?? 'form')
      if (!nextErrors[key]) {
        nextErrors[key] = issue.code === 'too_big'
          ? t('wms.backend.inventory.cycleCount.errors.notesLength', 'Use 500 characters or fewer.')
          : fieldMessages[key] ?? t('wms.errors.validationFailed', 'Validation failed')
      }
    }
    setFieldErrors(nextErrors)
  }, [t])

  const handleSetupContinue = React.useCallback(() => {
    const parsed = setupSchema.safeParse({
      warehouseId: form.warehouseId,
      zoneId: form.zoneId,
      fromLocationId: form.fromLocationId.trim() || undefined,
      toLocationId: form.toLocationId.trim() || undefined,
      assigneeId: form.assigneeId,
      expectedSkus: form.expectedSkus,
      setupNotes: form.setupNotes.trim() || undefined,
    })
    if (!parsed.success) {
      applyValidationErrors(parsed.error.issues)
      return
    }
    const zoneWarehouseId = zoneWarehouseByZoneIdRef.current[parsed.data.zoneId.trim()]
    if (zoneWarehouseId && zoneWarehouseId !== parsed.data.warehouseId) {
      setFieldErrors({
        zoneId: t(
          'wms.backend.inventory.cycleCount.errors.zoneWarehouse',
          'Selected zone does not belong to this warehouse.',
        ),
      })
      return
    }

    const fromLocId = form.fromLocationId.trim() || null
    const toLocId = form.toLocationId.trim() || null
    const hasRange = !!(fromLocId || toLocId)

    scopeRequest.current?.abort()
    setStep(2)
    setScopeQueue([])
    setScopeLocations([])
    setScopeQueueError(null)
    setFinishConfirmPending(false)
    setScopeQueueLoading(hasRange)
    setScopeQueueReady(!hasRange)
    if (!hasRange) return

    const controller = new AbortController()
    scopeRequest.current = controller
    void buildCycleCountScopeQueue({
      warehouseId: form.warehouseId,
      fromLocationId: fromLocId,
      toLocationId: toLocId,
      signal: controller.signal,
    }, (bins) => {
      if (controller.signal.aborted) return
      const options = mapLocationOptions(bins, { inactiveLabel: t('wms.common.inactive', 'Inactive') })
      setScopeLocations(options.map(({ value, label }) => ({ value, label })))
      registerOptionLabels(options)
      if (!options.some((option) => option.value === form.locationId)) patchForm({ locationId: '' })
    })
      .then((queue) => {
        if (controller.signal.aborted) return
        setScopeQueue(queue)
        setScopeQueueReady(true)
        const first = queue.find((item) => !countedBuckets.has(countBucketKey(form.warehouseId, item)))
        if (first) {
          setLookupSerialNumber(first.serialNumber ?? '')
          patchForm({
            locationId: first.locationId,
            catalogVariantId: first.catalogVariantId,
            lotId: first.lotId ?? '',
            serialNumber: first.serialNumber ?? '',
          })
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (!(error instanceof ScopeQueueError)) {
          reportTelemetryError(error, { module: 'wms', code: 'wms.cycle_count_scope_load_failed' })
        }
        setScopeQueueError(t(
          'wms.backend.inventory.cycleCount.steps.counting.scopeIncomplete',
          'Could not load the complete range. Go back and check the selected bins.',
        ))
      })
      .finally(() => {
        if (!controller.signal.aborted) setScopeQueueLoading(false)
      })
  }, [
    countedBuckets,
    applyValidationErrors,
    form.assigneeId,
    form.expectedSkus,
    form.fromLocationId,
    form.locationId,
    form.setupNotes,
    form.toLocationId,
    form.warehouseId,
    form.zoneId,
    patchForm,
    registerOptionLabels,
    setupSchema,
    t,
  ])

  const handleCountContinue = React.useCallback(async () => {
    if (profilePending) return
    const parsed = countSchema.safeParse({
      ...form,
      lotId: form.lotId.trim() || undefined,
      serialNumber: form.serialNumber.trim() || undefined,
      countNotes: form.countNotes.trim() || undefined,
    })
    if (!parsed.success) {
      applyValidationErrors(parsed.error.issues)
      return
    }

    if (trackSerial && !parsed.data.serialNumber) {
      setFieldErrors({
        serialNumber: t(
          'wms.backend.inventory.cycleCount.errors.serialRequired',
          'Serial number is required for this variant.',
        ),
      })
      return
    }

    setLoadingBalance(true)
    try {
      const onHand = await loadReviewedOnHand({
        warehouseId: parsed.data.warehouseId,
        locationId: parsed.data.locationId,
        catalogVariantId: parsed.data.catalogVariantId,
        lotId: parsed.data.lotId ?? null,
        serialNumber: parsed.data.serialNumber || null,
      })
      setSystemOnHand(onHand)
      setStep(3)
    } catch (error) {
      if (error instanceof BalanceLookupError && error.code === 'LOT_REQUIRED') {
        const message = t(
          'wms.backend.inventory.cycleCount.errors.ambiguousLot',
          'Select the lot to count at this location.',
        )
        setFieldErrors({ lotId: message })
        flash(message, 'error')
        void seedLotSuggestionsFromCandidates(error.candidateLotIds)
        return
      }
      logger.error('fetchCycleCountOnHand failed', { component: 'CycleCountWizardDialog', err: error })
      reportTelemetryError(error, { module: 'wms', code: 'wms.cycle_count_balance_load_failed' })
      flash(
        t('wms.backend.inventory.cycleCount.errors.balance', 'Failed to load system on-hand.'),
        'error',
      )
    } finally {
      setLoadingBalance(false)
    }
  }, [applyValidationErrors, countSchema, form, loadReviewedOnHand, profilePending, seedLotSuggestionsFromCandidates, t, trackSerial])

  const handlePost = React.useCallback(async () => {
    if (countedQuantity === null) return
    const parsed = commitSchema.safeParse({ reason: form.reason })
    if (!parsed.success) {
      applyValidationErrors(parsed.error.issues)
      return
    }

    if (!form.warehouseId || !form.locationId || !form.catalogVariantId) {
      flash(
        t('wms.backend.inventory.cycleCount.errors.scope', 'Complete setup and select a count location.'),
        'error',
      )
      return
    }

    if (trackSerial && !form.serialNumber.trim()) {
      flash(
        t(
          'wms.backend.inventory.cycleCount.errors.serialRequired',
          'Serial number is required for this variant.',
        ),
        'error',
      )
      return
    }

    if (!access.scopeReady || !access.organizationId || !access.tenantId || !access.userId) {
      flash(
        t(
          'wms.backend.inventory.mutations.errors.scope',
          'Select an organization and sign in before posting inventory changes.',
        ),
        'error',
      )
      return
    }

    if (!autoAdjust && variance !== 0) {
      flash(
        t(
          'wms.backend.inventory.cycleCount.errors.autoAdjustRequired',
          'Enable auto-adjust to commit a variance.',
        ),
        'error',
      )
      return
    }

    setSubmitting(true)
    let balanceIsCurrent = true
    try {
      const notes = [form.setupNotes.trim(), form.countNotes.trim()].filter(Boolean).join(' · ')
      const setupMetadata = {
        zoneId: form.zoneId.trim() || null,
        fromLocationId: form.fromLocationId.trim() || null,
        toLocationId: form.toLocationId.trim() || null,
        scheduledAt: form.scheduledAt.trim() || null,
        assigneeId: form.assigneeId.trim() || null,
        expectedSkus: form.expectedSkus,
      }
      const payload: Record<string, unknown> = {
        organizationId: access.organizationId,
        tenantId: access.tenantId,
        warehouseId: form.warehouseId,
        locationId: form.locationId,
        catalogVariantId: form.catalogVariantId,
        countedQuantity,
        expectedOnHand: systemOnHand,
        autoAdjust,
        reason: parsed.data.reason || DEFAULT_CYCLE_COUNT_REASON_CODE,
        referenceId,
        performedBy: access.userId,
      }
      if (form.lotId.trim()) payload.lotId = form.lotId.trim()
      if (form.serialNumber.trim()) payload.serialNumber = form.serialNumber.trim()
      if (notes || Object.values(setupMetadata).some((value) => value !== null && value !== 0)) {
        payload.metadata = { notes: notes || undefined, setup: setupMetadata }
      }

      const postResult = await runMutation<{
        ok?: boolean
        adjustmentDelta?: string
        movementId?: string | null
      }>({
        operation: async () => {
          const call = await apiCall<{
            ok?: boolean
            adjustmentDelta?: string
            movementId?: string | null
          }>('/api/wms/inventory/cycle-count', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!call.ok) {
            const errorBody = await readJsonSafe<{ error?: string; committedQuantity?: string; currentOnHand?: string }>(
              call.response.clone(),
              null,
            )
            if (call.response.status === 409 && errorBody?.error === 'stale_balance') {
              balanceIsCurrent = false
              const currentOnHand = decimalStringSchema.safeParse(errorBody.currentOnHand)
              const postedScopeKey = buildBalanceScopeKey({
                warehouseId: form.warehouseId,
                locationId: form.locationId,
                catalogVariantId: form.catalogVariantId,
                lotId: form.lotId,
                serialNumber: form.serialNumber,
              })
              reportedBalanceRef.current = currentOnHand.success
                ? { scopeKey: postedScopeKey, quantity: currentOnHand.data }
                : null
            }
            if (errorBody?.error === 'insufficient_stock') {
              throw new Error(
                t(
                  'wms.backend.inventory.cycleCount.errors.belowCommitted',
                  'Counted quantity is below the {committed} units reserved or allocated here. Release the affected reservations before posting this count.',
                  { committed: errorBody.committedQuantity ?? '' },
                ),
              )
            }
            if (errorBody?.error === 'lot_required') {
              throw new Error(
                t('wms.backend.inventory.receive.errors.lotRequired', 'Lot number is required for this variant.'),
              )
            }
            if (errorBody?.error === 'serial_required') {
              throw new Error(
                t('wms.backend.inventory.receive.errors.serialRequired', 'Serial number is required for this variant.'),
              )
            }
            await raiseCrudError(
              call.response,
              t('wms.backend.inventory.cycleCount.errors.submit', 'Failed to post cycle count.'),
            )
          }
          return call.result ?? {}
        },
        context: mutationContext,
        mutationPayload: payload,
        isCurrent: () => balanceIsCurrent,
      })
      setReferenceId(buildInventoryMutationReferenceId())

      const recordedDelta =
        typeof postResult.adjustmentDelta === 'string' && postResult.adjustmentDelta.trim()
          ? Number(postResult.adjustmentDelta)
          : Number.NaN
      const deltaLabel = formatSignedQuantity(Number.isFinite(recordedDelta) ? recordedDelta : variance)
      flash(
        t('wms.backend.inventory.cycleCount.flash.success', 'Cycle count posted ({delta})', {
          delta: deltaLabel,
        }),
        'success',
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['wms-inventory-console'] }),
        queryClient.invalidateQueries({ queryKey: ['wms-sku-detail'] }),
        queryClient.invalidateQueries({ queryKey: ['wms-location-detail'] }),
        queryClient.invalidateQueries({ queryKey: ['wms-lot-detail'] }),
      ])
      setLinesPosted((n) => n + 1)
      resetToStep2()
    } catch (error) {
      if (!balanceIsCurrent) {
        setStep(2)
        flash(
          t('wms.backend.inventory.cycleCount.errors.staleBalance', 'Stock changed after review. Review the updated variance before posting.'),
          'error',
        )
        return
      }
      flashMutationError(error, t('wms.backend.inventory.cycleCount.errors.submit', 'Failed to post cycle count.'), t)
    } finally {
      setSubmitting(false)
    }
  }, [
    access,
    applyValidationErrors,
    autoAdjust,
    buildBalanceScopeKey,
    commitSchema,
    countedQuantity,
    form,
    mutationContext,
    queryClient,
    referenceId,
    resetToStep2,
    runMutation,
    systemOnHand,
    t,
    trackSerial,
    variance,
  ])

  const isQueueActive = scopeQueueReady && scopeQueue.length > 0
  const queueTotal = scopeQueue.length
  const queueRemaining = React.useMemo(
    () => scopeQueue.filter((item) => !countedBuckets.has(countBucketKey(form.warehouseId, item))).length,
    [countedBuckets, form.warehouseId, scopeQueue],
  )
  const isQueueComplete = isQueueActive && queueRemaining === 0
  const queueCurrent = queueTotal - queueRemaining + 1
  const remaining = isQueueActive ? queueRemaining : Math.max(0, form.expectedSkus - linesPosted)

  const primaryDisabled =
    submitting ||
    (step === 2 &&
      (countedQuantity === null ||
        loadingBalance ||
        profilePending ||
        (needsBalanceLookup && settledBalanceKey !== balanceLookupKey) ||
        scopeQueueLoading ||
        Boolean(scopeQueueError) ||
        isQueueComplete))

  const handlePrimaryAction = React.useCallback(() => {
    if (primaryDisabled) return
    if (step === 1) {
      handleSetupContinue()
      return
    }
    if (step === 2) {
      void handleCountContinue()
      return
    }
    void handlePost()
  }, [handleCountContinue, handlePost, handleSetupContinue, primaryDisabled, step])

  const handleDialogKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeDialog()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        if (primaryDisabled) return
        handlePrimaryAction()
      }
    },
    [closeDialog, handlePrimaryAction, primaryDisabled],
  )

  const adjustCounted = React.useCallback((delta: -1 | 1) => {
    const next = decimalToNumber(addDecimals(countedQuantity ?? 0, delta))
    patchForm({ countedQuantity: String(Math.max(0, next)) })
  }, [countedQuantity, patchForm])

  const adjustExpectedSkus = React.useCallback((delta: -1 | 1) => {
    setExpectedSkusTouched(true)
    setForm((current) => ({
      ...current,
      expectedSkus: Math.max(1, current.expectedSkus + delta),
    }))
    setFieldErrors({})
  }, [])

  const stepSubtitle = React.useMemo(() => {
    if (step === 1) {
      return t(
        'wms.backend.inventory.cycleCount.steps.setup.subtitle',
        'Step 1 of 3 · Set scope and expectations',
      )
    }
    if (step === 2) {
      if (linesPosted > 0) {
        return t(
          'wms.backend.inventory.cycleCount.steps.counting.subtitleWithPosted',
          'Step 2 of 3 · {count} line(s) posted — count next SKU',
          { count: linesPosted },
        )
      }
      return t(
        'wms.backend.inventory.cycleCount.steps.counting.subtitle',
        'Step 2 of 3 · Scan and tally items',
      )
    }
    return t(
      'wms.backend.inventory.cycleCount.steps.review.subtitle',
      'Step 3 of 3 · Review variances and commit',
    )
  }, [linesPosted, step, t])

  const shortcutHint = React.useMemo(() => {
    if (step === 1) {
      return t('wms.backend.inventory.cycleCount.steps.setup.shortcut', 'to start')
    }
    if (step === 2) {
      return t('wms.backend.inventory.cycleCount.steps.counting.shortcut', 'to continue')
    }
    return t('wms.backend.inventory.cycleCount.steps.review.shortcut', 'to commit')
  }, [step, t])

  const variantScanLabel = form.catalogVariantId
    ? resolveOptionLabel(form.catalogVariantId)
    : t(
        'wms.backend.inventory.cycleCount.form.variantScanPlaceholder',
        'Select a variant to begin scanning',
      )

  const locationLabel = form.locationId ? resolveOptionLabel(form.locationId) : '—'
  const variantLabel = form.catalogVariantId ? resolveOptionLabel(form.catalogVariantId) : '—'
  const lotLabel = form.lotId ? resolveOptionLabel(form.lotId) : '—'

  const loadRangeFilteredLocationOptions = React.useCallback(
    async (query?: string) => {
      const warehouseId = form.warehouseId.trim()
      if (!warehouseId) return []
      const inactiveLabel = t('wms.common.inactive', 'Inactive')

      const fromLocId = form.fromLocationId.trim()
      const toLocId = form.toLocationId.trim()
      if (!fromLocId && !toLocId) {
        const options = await loadLocationOptions(warehouseId, query, { inactiveLabel })
        registerOptionLabels(options)
        return options.map((option) => ({ value: option.value, label: option.label }))
      }

      const search = query?.trim().toLowerCase()
      return search ? scopeLocations.filter((option) => option.label.toLowerCase().includes(search)) : scopeLocations
    },
    [
      scopeLocations,
      form.fromLocationId,
      form.toLocationId,
      form.warehouseId,
      registerOptionLabels,
      t,
    ],
  )

  // Memoized so ComboboxInput's async-suggestion effect (keyed on this
  // callback's identity) doesn't get torn down and rescheduled by every
  // unrelated re-render of the wizard (balance lookups, label resolution,
  // etc.) — an inline arrow here would recreate on every render and could
  // starve the debounced fetch of a chance to ever resolve, leaving the
  // "Loading suggestions…" state stuck indefinitely.
  const loadLotSuggestionsForBalanceLocation = React.useCallback(
    async (query?: string) => {
      const options = await loadLotOptionsForBalanceLocation({
        warehouseId: form.warehouseId,
        locationId: form.locationId,
        catalogVariantId: form.catalogVariantId,
        query,
      })
      registerOptionLabels(options)
      return options.map((option) => ({ value: option.value, label: option.label }))
    },
    [form.catalogVariantId, form.locationId, form.warehouseId, registerOptionLabels],
  )

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}>
      <DialogContent
        className="max-w-lg gap-0 overflow-hidden p-0"
        onKeyDown={handleDialogKeyDown}
      >
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>
              {t('wms.backend.inventory.cycleCount.dialog.title', 'Cycle count')}
            </DialogTitle>
            <DialogDescription>{stepSubtitle}</DialogDescription>
            <CycleCountStepIndicator step={step} />
          </DialogHeader>
        </div>

        <form
          ref={formRef}
          onSubmit={(event) => {
            event.preventDefault()
            handlePrimaryAction()
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex max-h-[min(70vh,640px)] flex-col gap-5 overflow-y-auto px-6 py-6">
            {step === 1 ? (
              <>
                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.warehouse', 'Warehouse')}
                  required
                  error={fieldErrors.warehouseId}
                >
                  <ComboboxInput
                    value={form.warehouseId}
                    onChange={(next) => {
                      patchForm({
                        warehouseId: next.trim(),
                        zoneId: '',
                        fromLocationId: '',
                        toLocationId: '',
                        locationId: '',
                      })
                      setExpectedSkusTouched(false)
                      setScopeStats(null)
                      setZoneSuggestions([])
                    }}
                    loadSuggestions={async (query) => {
                      const options = await loadWarehouseOptions(query)
                      registerOptionLabels(options)
                      return options.map((option) => ({
                        value: option.value,
                        label: option.label,
                      }))
                    }}
                    resolveLabel={resolveOptionLabel}
                    placeholder={t(
                      'wms.backend.inventory.cycleCount.form.warehousePlaceholder',
                      'Select warehouse',
                    )}
                    allowCustomValues={false}
                    disabled={loadingBalance || submitting}
                  />
                </FormField>

                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.zone', 'Zone')}
                  required
                  error={fieldErrors.zoneId}
                >
                  <div className="relative [&_input]:pl-9">
                    <Warehouse
                      className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <ComboboxInput
                      key={form.warehouseId || 'cycle-count-zone'}
                      value={form.zoneId}
                      onChange={(next) => {
                        const zoneId = next.trim()
                        patchForm({
                          zoneId,
                          fromLocationId: '',
                          toLocationId: '',
                          locationId: '',
                        })
                        setExpectedSkusTouched(false)
                        setScopeStats(null)
                      }}
                      suggestions={zoneSuggestions}
                      loadSuggestions={loadZoneSuggestions}
                      resolveLabel={(value) => {
                        const label = resolveOptionLabel(value)
                        if (value === form.zoneId.trim() && scopeStats) {
                          const base = label.includes(' · ') ? label.split(' · ')[0] ?? label : label
                          return formatCycleCountZoneLabel(base, scopeStats)
                        }
                        return label
                      }}
                      placeholder={
                        form.warehouseId.trim()
                          ? t(
                              'wms.backend.inventory.cycleCount.form.zonePlaceholder',
                              'Select zone',
                            )
                          : t(
                              'wms.backend.inventory.cycleCount.form.zonePlaceholderDisabled',
                              'Select warehouse first',
                            )
                      }
                      allowCustomValues={false}
                      disabled={loadingBalance || submitting || !form.warehouseId.trim()}
                    />
                  </div>
                  {form.warehouseId.trim() ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {form.zoneId.trim() && scopeStats
                        ? t(
                            'wms.backend.inventory.cycleCount.form.zoneScopeHint',
                            '{warehouse} · {expectedSkus} SKUs · {binCount} bins in scope',
                            {
                              warehouse: resolveOptionLabel(form.warehouseId),
                              expectedSkus: scopeStats.expectedSkus,
                              binCount: scopeStats.binCount,
                            },
                          )
                        : t(
                            'wms.backend.inventory.cycleCount.form.zoneWarehouseHint',
                            'Functional zone within {warehouse}',
                            { warehouse: resolveOptionLabel(form.warehouseId) },
                          )}
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(
                        'wms.backend.inventory.cycleCount.form.zoneSelectWarehouse',
                        'Select a warehouse to choose a zone.',
                      )}
                    </p>
                  )}
                </FormField>

                <div className="grid gap-5 sm:grid-cols-2">
                  <FormField
                    label={t('wms.backend.inventory.cycleCount.form.fromBin', 'From bin')}
                    error={fieldErrors.fromLocationId}
                  >
                    <ComboboxInput
                      value={form.fromLocationId}
                      onChange={(next) => {
                        patchForm({ fromLocationId: next.trim() })
                        setExpectedSkusTouched(false)
                      }}
                      loadSuggestions={async (query) => {
                        const options = await loadBinLocationOptions(form.warehouseId, query)
                        registerOptionLabels(options)
                        return options.map((option) => ({
                          value: option.value,
                          label: option.label,
                        }))
                      }}
                      resolveLabel={resolveOptionLabel}
                      placeholder={t(
                        'wms.backend.inventory.cycleCount.form.fromBinPlaceholder',
                        'Start bin',
                      )}
                      allowCustomValues={false}
                      disabled={loadingBalance || submitting || !form.warehouseId.trim()}
                    />
                  </FormField>

                  <FormField
                    label={t('wms.backend.inventory.cycleCount.form.toBin', 'To bin')}
                    error={fieldErrors.toLocationId}
                  >
                    <ComboboxInput
                      value={form.toLocationId}
                      onChange={(next) => {
                        patchForm({ toLocationId: next.trim() })
                        setExpectedSkusTouched(false)
                      }}
                      loadSuggestions={async (query) => {
                        const options = await loadBinLocationOptions(form.warehouseId, query)
                        registerOptionLabels(options)
                        return options.map((option) => ({
                          value: option.value,
                          label: option.label,
                        }))
                      }}
                      resolveLabel={resolveOptionLabel}
                      placeholder={t(
                        'wms.backend.inventory.cycleCount.form.toBinPlaceholder',
                        'End bin',
                      )}
                      allowCustomValues={false}
                      disabled={loadingBalance || submitting || !form.warehouseId.trim()}
                    />
                  </FormField>
                </div>

                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.schedule', 'Schedule')}
                  error={fieldErrors.scheduledAt}
                >
                  <DateTimePicker
                    value={scheduledAtValue}
                    onChange={(next) => {
                      patchForm({ scheduledAt: next ? next.toISOString() : '' })
                    }}
                    placeholder={t(
                      'wms.backend.inventory.cycleCount.form.schedulePlaceholder',
                      'Pick date and time',
                    )}
                    disabled={loadingBalance || submitting}
                  />
                  {scheduleImmediate ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(
                        'wms.backend.inventory.cycleCount.form.scheduleImmediate',
                        'Immediate start',
                      )}
                    </p>
                  ) : null}
                </FormField>

                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.expectedSkus', 'Expected SKUs')}
                  required
                  error={fieldErrors.expectedSkus}
                >
                  <div className="flex w-32 items-center gap-2 rounded-md border bg-background p-2 shadow-xs">
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t(
                        'wms.backend.inventory.cycleCount.form.decreaseExpectedSkus',
                        'Decrease expected SKUs',
                      )}
                      onClick={() => adjustExpectedSkus(-1)}
                      disabled={loadingBalance || submitting || loadingScopeEstimate}
                    >
                      <Minus className="size-4" />
                    </IconButton>
                    <Input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={String(form.expectedSkus)}
                      onChange={(event) => {
                        const parsed = Number(event.target.value)
                        if (!Number.isFinite(parsed) || parsed < 1) return
                        setExpectedSkusTouched(true)
                        patchForm({ expectedSkus: Math.floor(parsed) })
                      }}
                      className="h-8 w-auto min-w-0 flex-1 border-0 bg-transparent p-0 shadow-none"
                      inputClassName="text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                      disabled={loadingBalance || submitting || loadingScopeEstimate}
                    />
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t(
                        'wms.backend.inventory.cycleCount.form.increaseExpectedSkus',
                        'Increase expected SKUs',
                      )}
                      onClick={() => adjustExpectedSkus(1)}
                      disabled={loadingBalance || submitting || loadingScopeEstimate}
                    >
                      <Plus className="size-4" />
                    </IconButton>
                  </div>
                  {loadingScopeEstimate ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(
                        'wms.backend.inventory.cycleCount.form.expectedSkusLoading',
                        'Estimating scope…',
                      )}
                    </p>
                  ) : null}
                  {scopeEstimateError ? (
                    <p className="mt-1 text-xs text-status-warning-text">{scopeEstimateError}</p>
                  ) : null}
                </FormField>

                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.assignee', 'Assignee')}
                  required
                  error={fieldErrors.assigneeId}
                >
                  {assigneeCanListUsers ? (
                    <ComboboxInput
                      value={form.assigneeId}
                      onChange={(next) => patchForm({ assigneeId: next.trim() })}
                      loadSuggestions={async (query) => {
                        const result = await loadAssigneeOptions(query, assigneeFallback ?? undefined)
                        setAssigneeCanListUsers(result.canListUsers)
                        registerOptionLabels(result.options)
                        return result.options.map((option) => ({
                          value: option.value,
                          label: option.label,
                        }))
                      }}
                      resolveLabel={resolveOptionLabel}
                      placeholder={t(
                        'wms.backend.inventory.cycleCount.form.assigneePlaceholder',
                        'Select assignee',
                      )}
                      allowCustomValues={false}
                      disabled={loadingBalance || submitting}
                    />
                  ) : (
                    <div className="rounded-md border bg-muted/40 px-3 py-2.5 text-sm text-foreground">
                      {resolveOptionLabel(form.assigneeId) || form.assigneeId}
                    </div>
                  )}
                  {!assigneeCanListUsers ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(
                        'wms.backend.inventory.cycleCount.form.assigneeLocked',
                        'Only the current user can be assigned without user-directory access.',
                      )}
                    </p>
                  ) : null}
                </FormField>

                <FormField label={t('wms.backend.inventory.cycleCount.form.setupNotes', 'Notes')}>
                  <Textarea
                    value={form.setupNotes}
                    onChange={(event) => patchForm({ setupNotes: event.target.value })}
                    placeholder={t(
                      'wms.backend.inventory.cycleCount.form.setupNotesPlaceholder',
                      'Optional — pre-count instructions',
                    )}
                    rows={3}
                    disabled={loadingBalance || submitting}
                  />
                </FormField>
              </>
            ) : null}

            {step === 2 ? (
              <>
                {scopeQueueLoading ? (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      'wms.backend.inventory.cycleCount.steps.counting.queueLoading',
                      'Loading count scope…',
                    )}
                  </p>
                ) : null}

                {!scopeQueueLoading && scopeQueueError ? (
                  <p className="text-xs text-status-warning-text">{scopeQueueError}</p>
                ) : null}

                {!scopeQueueLoading && scopeQueueReady && isQueueActive && !isQueueComplete ? (
                  <div className="rounded-lg border bg-muted/40 px-4 py-3">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold text-foreground">
                        {t(
                          'wms.backend.inventory.cycleCount.steps.counting.queueItem',
                          'Item {current} of {total}',
                          { current: queueCurrent, total: queueTotal },
                        )}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {resolveOptionLabel(form.locationId || '')}
                      </p>
                    </div>
                  </div>
                ) : null}

                {scopeQueueReady && !isQueueActive && (form.fromLocationId || form.toLocationId) ? (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      'wms.backend.inventory.cycleCount.steps.counting.queueEmpty',
                      'No items found in range — enter location manually.',
                    )}
                  </p>
                ) : null}

                {isQueueComplete ? (
                  <div className="rounded-lg border border-status-success-border bg-status-success-bg px-4 py-3">
                    <p className="text-sm font-semibold text-status-success-text">
                      {t(
                        'wms.backend.inventory.cycleCount.steps.counting.queueComplete',
                        'All {total} items counted — session complete',
                        { total: queueTotal },
                      )}
                    </p>
                  </div>
                ) : null}

                {!isQueueComplete && !scopeQueueError && !scopeQueueLoading ? (
                  <>
                    {!isQueueActive && form.expectedSkus > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {t(
                          'wms.backend.inventory.cycleCount.steps.counting.progressSkus',
                          '{posted} / {expected} SKUs counted',
                          { posted: linesPosted, expected: form.expectedSkus },
                        )}
                      </p>
                    ) : null}

                    <FormField
                      label={t(
                        'wms.backend.inventory.cycleCount.form.currentlyScanning',
                        'Currently scanning',
                      )}
                    >
                      <div className="relative rounded-md bg-muted/50 px-3 py-2.5 pl-9 text-sm text-muted-foreground">
                        <PackageSearch
                          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                          aria-hidden="true"
                        />
                        {variantScanLabel}
                      </div>
                    </FormField>

                    <FormField
                      label={t('wms.backend.inventory.cycleCount.form.variant', 'Variant / SKU')}
                      required
                      error={fieldErrors.catalogVariantId}
                    >
                      <ComboboxInput
                        value={form.catalogVariantId}
                        onChange={(next) => {
                          patchForm({
                            catalogVariantId: next.trim(),
                            lotId: '',
                            serialNumber: '',
                          })
                          setLookupSerialNumber('')
                          setLotSuggestions([])
                        }}
                        loadSuggestions={async (query) => {
                          const options = await loadCatalogVariantOptions(query)
                          registerOptionLabels(options)
                          return options.map((option) => ({
                            value: option.value,
                            label: option.label,
                            description: option.description,
                          }))
                        }}
                        resolveLabel={resolveOptionLabel}
                        placeholder={t(
                          'wms.backend.inventory.cycleCount.form.variantPlaceholder',
                          'Search variant or SKU',
                        )}
                        allowCustomValues={false}
                        disabled={loadingBalance || submitting || scopeQueueLoading}
                      />
                    </FormField>

                    <div className="grid gap-5 sm:grid-cols-2">
                      <FormField
                        label={t('wms.backend.inventory.cycleCount.form.location', 'Location')}
                        required
                        error={fieldErrors.locationId}
                      >
                        <ComboboxInput
                          value={form.locationId}
                          onChange={(next) => {
                            patchForm({ locationId: next.trim(), lotId: '', serialNumber: '' })
                            setLookupSerialNumber('')
                            setLotSuggestions([])
                          }}
                          loadSuggestions={loadRangeFilteredLocationOptions}
                          resolveLabel={resolveOptionLabel}
                          placeholder={t(
                            'wms.backend.inventory.cycleCount.form.locationPlaceholder',
                            'Select location',
                          )}
                          allowCustomValues={false}
                          disabled={loadingBalance || submitting || !form.warehouseId || scopeQueueLoading}
                        />
                      </FormField>

                      <FormField
                        label={t('wms.backend.inventory.cycleCount.form.lot', 'Lot')}
                        error={fieldErrors.lotId}
                      >
                        <ComboboxInput
                          value={form.lotId}
                          onChange={(next) => patchForm({ lotId: next.trim() })}
                          suggestions={lotSuggestions}
                          loadSuggestions={loadLotSuggestionsForBalanceLocation}
                          resolveLabel={resolveOptionLabel}
                          placeholder={t(
                            'wms.backend.inventory.cycleCount.form.lotPlaceholder',
                            'Select lot (optional)',
                          )}
                          allowCustomValues={false}
                          disabled={
                            loadingBalance
                            || submitting
                            || !form.catalogVariantId
                            || !form.locationId
                          }
                        />
                      </FormField>
                    </div>

                    {trackSerial || form.serialNumber ? (
                      <FormField
                        label={t('wms.backend.inventory.cycleCount.form.serial', 'Serial number')}
                        required={trackSerial}
                        error={fieldErrors.serialNumber}
                      >
                        <Input
                          value={form.serialNumber}
                          onChange={(event) => patchForm({ serialNumber: event.target.value })}
                          placeholder={t(
                            trackSerial
                              ? 'wms.backend.inventory.cycleCount.form.serialRequiredPlaceholder'
                              : 'wms.backend.inventory.cycleCount.form.serialPlaceholder',
                            trackSerial ? 'Enter serial number' : 'Optional — for serial-tracked variants',
                          )}
                          maxLength={120}
                          disabled={submitting || !form.catalogVariantId || !form.locationId}
                        />
                      </FormField>
                    ) : null}

                    <FormField
                      label={t('wms.backend.inventory.cycleCount.form.counted', 'Counted')}
                      required
                      error={form.countedQuantity && countedQuantity === null
                        ? t('wms.backend.inventory.cycleCount.errors.quantityInvalid', 'Enter zero or a positive quantity with up to four decimal places.')
                        : undefined}
                    >
                      <div className="flex w-32 items-center gap-2 rounded-md border bg-background p-2 shadow-xs">
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t(
                            'wms.backend.inventory.cycleCount.form.decrease',
                            'Decrease quantity',
                          )}
                          onClick={() => adjustCounted(-1)}
                          disabled={loadingBalance || submitting || countedQuantity === null || countedQuantity === 0}
                        >
                          <Minus className="size-4" />
                        </IconButton>
                        <Input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          step="0.0001"
                          required
                          value={form.countedQuantity}
                          onChange={(event) => patchForm({ countedQuantity: event.target.value })}
                          className="h-8 w-auto min-w-0 flex-1 border-0 bg-transparent p-0 shadow-none"
                          inputClassName="text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                          disabled={loadingBalance || submitting}
                        />
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t(
                            'wms.backend.inventory.cycleCount.form.increase',
                            'Increase quantity',
                          )}
                          onClick={() => adjustCounted(1)}
                          disabled={loadingBalance || submitting || (Boolean(form.countedQuantity) && countedQuantity === null)}
                        >
                          <Plus className="size-4" />
                        </IconButton>
                      </div>
                    </FormField>

                    <FormField label={t('wms.backend.inventory.cycleCount.form.countNotes', 'Notes')}>
                      <Textarea
                        value={form.countNotes}
                        onChange={(event) => patchForm({ countNotes: event.target.value })}
                        placeholder={t(
                          'wms.backend.inventory.cycleCount.form.countNotesPlaceholder',
                          'Optional — defects, packaging notes',
                        )}
                        rows={3}
                        disabled={loadingBalance || submitting}
                      />
                    </FormField>

                    {form.catalogVariantId && form.locationId ? (
                      <SummaryPanel
                        title={t('wms.backend.inventory.cycleCount.review.progress.title', 'Progress')}
                      >
                        <div className="mt-2 flex items-center justify-between gap-3">
                          <p className="text-sm font-semibold tabular-nums text-foreground">
                            {t(
                              'wms.backend.inventory.cycleCount.review.progress.summary',
                              'System {system} · Counted {counted}',
                              {
                                system: systemOnHand,
                                counted: countedQuantity ?? '—',
                              },
                            )}
                          </p>
                          {countedQuantity === null ? null : variance === 0 ? (
                            <StatusBadge variant="success">
                              {t('wms.backend.inventory.cycleCount.review.progress.match', 'Match')}
                            </StatusBadge>
                          ) : (
                            <StatusBadge variant="info">
                              {formatSignedQuantity(variance)}
                            </StatusBadge>
                          )}
                        </div>
                        {loadingBalance ? (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {t(
                              'wms.backend.inventory.cycleCount.review.progress.loading',
                              'Refreshing balance…',
                            )}
                          </p>
                        ) : null}
                        {balanceError ? (
                          <p className="mt-1 text-xs text-status-warning-text">{balanceError}</p>
                        ) : null}
                      </SummaryPanel>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}

            {step === 3 ? (
              <>
                <FormField
                  label={t(
                    'wms.backend.inventory.cycleCount.review.totalCounted',
                    'Total counted',
                  )}
                >
                  <div className="rounded-md bg-muted/50 px-3 py-2.5 text-sm text-muted-foreground">
                    {t(
                      'wms.backend.inventory.cycleCount.review.totalCountedSummary',
                      '{counted} units · {location} · {variant}',
                      {
                        counted: form.countedQuantity,
                        location: locationLabel,
                        variant: variantLabel,
                      },
                    )}
                  </div>
                </FormField>

                <div className="grid gap-5 sm:grid-cols-2">
                  <FormField
                    label={t('wms.backend.inventory.cycleCount.review.matches', 'Matches')}
                  >
                    <div className="rounded-md border bg-background px-3 py-2.5 text-sm text-foreground">
                      {variance === 0
                        ? t(
                            'wms.backend.inventory.cycleCount.review.matchesWithinTolerance',
                            'Within tolerance',
                          )
                        : t('wms.backend.inventory.cycleCount.review.matchesNone', 'No match')}
                    </div>
                  </FormField>

                  <FormField
                    label={t('wms.backend.inventory.cycleCount.review.variances', 'Variances')}
                  >
                    <div className="rounded-md border bg-background px-3 py-2.5 text-sm text-foreground">
                      {variance === 0
                        ? t('wms.backend.inventory.cycleCount.review.variancesNone', 'None')
                        : formatSignedQuantity(variance)}
                    </div>
                  </FormField>
                </div>

                {variance !== 0 ? (
                  <FormField
                    label={t('wms.backend.inventory.cycleCount.review.varianceDetail', 'Variance')}
                  >
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">
                        {locationLabel} · {variantLabel}
                        {form.lotId ? ` · ${lotLabel}` : ''}
                        {form.serialNumber.trim() ? ` · ${form.serialNumber.trim()}` : ''}
                      </p>
                      <div className="rounded-md border bg-background px-3 py-2.5 text-sm text-foreground">
                        {t(
                          'wms.backend.inventory.cycleCount.review.varianceLine',
                          'Counted {counted} vs expected {expected} · {delta}',
                          {
                            counted: form.countedQuantity,
                            expected: systemOnHand,
                            delta: formatSignedQuantity(variance),
                          },
                        )}
                      </div>
                    </div>
                  </FormField>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t(
                      'wms.backend.inventory.cycleCount.review.noVariance',
                      'Counts match the ledger. Posting will not create a movement.',
                    )}
                  </p>
                )}

                <FormField
                  label={t(
                    'wms.backend.inventory.cycleCount.form.autoAdjust',
                    'Auto-adjust on commit',
                  )}
                  required={variance !== 0}
                >
                  <div className="flex items-center gap-3">
                    <Switch
                      checked={autoAdjust}
                      onCheckedChange={setAutoAdjust}
                      disabled={submitting || variance === 0}
                    />
                    <p className="text-sm font-medium text-foreground">
                      {variance === 0
                        ? t(
                            'wms.backend.inventory.cycleCount.form.autoAdjustNoVariance',
                            'No ledger write required — counts match.',
                          )
                        : autoAdjust
                          ? t(
                              'wms.backend.inventory.cycleCount.form.autoAdjustHint',
                              'Yes — writes a cycle-count movement on commit',
                            )
                          : t(
                              'wms.backend.inventory.cycleCount.form.autoAdjustHintOff',
                              'No — ledger unchanged on commit',
                            )}
                    </p>
                  </div>
                </FormField>

                <FormField
                  label={t('wms.backend.inventory.cycleCount.form.reason', 'Reason')}
                  error={fieldErrors.reason}
                >
                  <Textarea
                    value={form.reason}
                    onChange={(event) => patchForm({ reason: event.target.value })}
                    placeholder={t(
                      'wms.backend.inventory.cycleCount.form.reasonPlaceholder',
                      'Optional — leave empty to record “Cycle count”',
                    )}
                    rows={3}
                    disabled={submitting}
                  />
                </FormField>

                <SummaryPanel
                  title={t(
                    'wms.backend.inventory.cycleCount.review.commitSummary.title',
                    'Commit summary',
                  )}
                >
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {variance === 0 || !autoAdjust
                        ? t(
                            'wms.backend.inventory.cycleCount.review.commitSummary.noMovement',
                            'No movement · ledger unchanged',
                          )
                        : t(
                            'wms.backend.inventory.cycleCount.review.commitSummary.movement',
                            '{delta} net · 1 ledger write',
                            { delta: formatSignedQuantity(variance) },
                          )}
                    </p>
                    <StatusBadge variant="success">
                      {t('wms.backend.inventory.cycleCount.review.commitSummary.ready', 'Ready')}
                    </StatusBadge>
                  </div>
                </SummaryPanel>
              </>
            ) : null}
          </div>

          <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
            <p className="hidden text-xs text-muted-foreground md:inline-flex md:items-center md:gap-1.5">
              <KbdShortcut keys={['⌘', 'Enter']} />
              <span>/</span>
              <KbdShortcut keys={['Ctrl', 'Enter']} />
              <span>{shortcutHint}</span>
            </p>
            <div className="flex w-full flex-col-reverse gap-2 md:w-auto md:flex-row md:flex-wrap md:justify-end">
              {step === 1 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={closeDialog}
                  disabled={loadingBalance || submitting}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    scopeRequest.current?.abort()
                    setFinishConfirmPending(false)
                    setStep((current) => (current === 3 ? 2 : 1))
                  }}
                  disabled={loadingBalance || submitting}
                >
                  {t('wms.backend.inventory.cycleCount.steps.back', 'Back')}
                </Button>
              )}
              {step === 2 && scopeQueueReady && (linesPosted > 0 || isQueueComplete) ? (
                <Button
                  type="button"
                  variant={finishConfirmPending ? 'destructive' : 'outline'}
                  onClick={() => {
                    if (!finishConfirmPending && remaining > 0 && !isQueueComplete) {
                      setFinishConfirmPending(true)
                      return
                    }
                    closeDialog()
                  }}
                  disabled={loadingBalance || submitting}
                  title={
                    isQueueComplete
                      ? undefined
                      : t(
                          'wms.backend.inventory.cycleCount.steps.counting.finishTooltip',
                          '{count} line(s) already committed — click to close without losing them',
                          { count: linesPosted },
                        )
                  }
                >
                  {finishConfirmPending
                    ? t(
                        'wms.backend.inventory.cycleCount.steps.counting.finishConfirm',
                        'Confirm finish',
                      )
                    : isQueueComplete
                      ? t(
                          'wms.backend.inventory.cycleCount.steps.counting.finishComplete',
                          'Close session',
                        )
                      : t(
                          'wms.backend.inventory.cycleCount.steps.counting.finish',
                          'Finish session ({count})',
                          { count: linesPosted },
                        )}
                </Button>
              ) : null}
              {finishConfirmPending ? (
                <p className="order-first text-xs text-status-warning-text sm:order-none sm:self-center">
                  {t(
                    'wms.backend.inventory.cycleCount.steps.counting.finishWarning',
                    '{remaining} item(s) still in scope — confirm to finish early.',
                    { remaining },
                  )}
                </p>
              ) : null}
              {step !== 2 || (!isQueueComplete && !scopeQueueError) ? (
                <Button type="submit" disabled={primaryDisabled}>
                  {step === 1
                    ? t(
                        'wms.backend.inventory.cycleCount.steps.setup.submit',
                        'Start counting',
                      )
                    : step === 2
                      ? t(
                          'wms.backend.inventory.cycleCount.steps.counting.submit',
                          'Review variances',
                        )
                      : t(
                          'wms.backend.inventory.cycleCount.steps.review.submit',
                          'Commit & count next',
                        )}
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
