"use client"

import * as React from 'react'
import { z } from 'zod'
import { useQueryClient } from '@tanstack/react-query'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import {
  flashMutationError,
  readWmsErrorCode,
  resolveWmsErrorCodeMessage,
} from '../../lib/flashMutationError'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  buildOptimisticLockHeader,
  extractOptimisticLockConflict,
} from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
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
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  loadPutawayTargetLocationOptions,
  resolveLocationLabel,
} from './inventoryMutationLoaders'
import type { WmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

const logger = createLogger('wms.putaway')

export type PutawayTaskTarget = {
  id: string
  warehouseId: string
  quantity: number
  targetLocationId?: string | null
  catalogVariantId?: string | null
  sourceLocationId?: string | null
  serialNumber?: string | null
  updatedAt?: string | null
}

type CompletePutawayTaskDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  access: WmsInventoryMutationAccess
  task: PutawayTaskTarget | null
  onSuccess?: () => void
}

const formSchema = z.object({
  confirmedQuantity: z.number().positive('wms.backend.putaway.complete.errors.quantityPositive'),
  targetLocationId: z.string().uuid('wms.backend.putaway.complete.errors.targetRequired'),
})

const COMPLETE_ERROR_CODE_FIELDS: Record<string, 'confirmedQuantity' | 'targetLocationId'> = {
  invalid_putaway_quantity: 'confirmedQuantity',
  putaway_quantity_exceeds_task: 'confirmedQuantity',
  putaway_complete_quantity_conflict: 'confirmedQuantity',
  invalid_putaway_target_location: 'targetLocationId',
}

export function CompletePutawayTaskDialog({
  open,
  onOpenChange,
  access,
  task,
  onSuccess,
}: CompletePutawayTaskDialogProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'wms-putaway-complete',
  })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )

  const [confirmedQuantity, setConfirmedQuantity] = React.useState(1)
  const [targetLocationId, setTargetLocationId] = React.useState('')
  const [serialConfirmation, setSerialConfirmation] = React.useState('')
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [submitting, setSubmitting] = React.useState(false)
  const [lockUpdatedAt, setLockUpdatedAt] = React.useState<string | null>(null)
  const [locationErrorScope, setLocationErrorScope] = React.useState<string | null>(null)
  const [locationRetryVersion, setLocationRetryVersion] = React.useState(0)
  const locationRequestId = React.useRef(0)
  /** Fresh If-Match after 409; ref so guarded retry reads latest without re-seed. */
  const lockUpdatedAtRef = React.useRef<string | null>(null)

  const closeDialog = React.useCallback(() => {
    if (submitting) return
    onOpenChange(false)
  }, [onOpenChange, submitting])

  const warehouseId = task?.warehouseId?.trim() || ''
  const expectedSerial = task?.serialNumber?.trim() ?? ''
  // Ignore the initial null -> concrete scope hydration from OrganizationSwitcher
  // so opening the dialog right after navigation does not remount the combobox
  // (dropping focus, typed text, and in-flight suggestions). Only real scope
  // switches after hydration increment the generation and reset the combobox.
  const normalizedTenantId = access.tenantId ?? null
  const normalizedOrganizationId = access.organizationId ?? null
  const [scopeState, setScopeState] = React.useState(() => ({
    hydrated: Boolean(normalizedTenantId || normalizedOrganizationId),
    tenantId: normalizedTenantId,
    organizationId: normalizedOrganizationId,
    generation: 0,
  }))
  if (
    scopeState.tenantId !== normalizedTenantId
    || scopeState.organizationId !== normalizedOrganizationId
  ) {
    const isInitialHydration = !scopeState.hydrated && Boolean(normalizedTenantId || normalizedOrganizationId)
    setScopeState({
      hydrated: scopeState.hydrated || Boolean(normalizedTenantId || normalizedOrganizationId),
      tenantId: normalizedTenantId,
      organizationId: normalizedOrganizationId,
      generation: isInitialHydration ? scopeState.generation : scopeState.generation + 1,
    })
  }

  const locationScope = `${open}:${scopeState.generation}:${warehouseId}:${locationRetryVersion}`
  const locationScopeRef = React.useRef(locationScope)
  locationScopeRef.current = locationScope

  React.useEffect(() => () => {
    locationRequestId.current += 1
  }, [locationScope])

  // Stable identity so ComboboxInput's debounced suggestion effect is not torn
  // down on every parent re-render (queue refetch / access churn) — an inline
  // arrow would recreate each render and can starve the fetch, leaving the
  // portaled list stuck on "Loading suggestions…" with no selectable options.
  const loadTargetLocationSuggestions = React.useCallback(
    async (query?: string) => {
      if (!warehouseId || !open) return []
      const requestId = ++locationRequestId.current
      try {
        const options = await loadPutawayTargetLocationOptions(warehouseId, query)
        if (locationScopeRef.current !== locationScope || requestId !== locationRequestId.current) return []
        setLocationErrorScope(null)
        return options
      } catch {
        if (locationScopeRef.current !== locationScope || requestId !== locationRequestId.current) return []
        setLocationErrorScope(locationScope)
        try {
          reportTelemetryError(new Error('[internal] Putaway location lookup failed'), {
            module: 'wms',
            code: 'wms.putaway_location_lookup_failed',
          })
        } catch {
          logger.warn('[internal] Putaway location lookup reporting failed')
        }
        return []
      }
    },
    [locationScope, open, warehouseId],
  )

  const resolveTargetLocationLabel = React.useCallback(
    async (value: string) => (await resolveLocationLabel(value)) ?? value,
    [],
  )

  React.useEffect(() => {
    if (!open || !task) return
    setConfirmedQuantity(task.quantity > 0 ? task.quantity : 1)
    setTargetLocationId(task.targetLocationId?.trim() || '')
    setSerialConfirmation('')
    setFieldErrors({})
    setSubmitting(false)
    const seed = task.updatedAt ?? null
    lockUpdatedAtRef.current = seed
    setLockUpdatedAt(seed)
  }, [open, task])

  const handleSubmit = React.useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault()
      if (!task) return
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

      const parsed = formSchema.safeParse({
        confirmedQuantity,
        targetLocationId: targetLocationId.trim(),
      })
      const nextErrors: Record<string, string> = {}
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? 'form')
          if (!nextErrors[key]) nextErrors[key] = t(issue.message, issue.message)
        }
      }
      if (confirmedQuantity > task.quantity + 0.000001) {
        nextErrors.confirmedQuantity = t(
          'wms.backend.putaway.complete.errors.quantityExceedsTask',
          'Confirmed quantity cannot exceed the task quantity.',
        )
      }
      if (expectedSerial && serialConfirmation.trim() !== expectedSerial) {
        nextErrors.serialConfirmation = t(
          'wms.backend.putaway.complete.errors.serialMismatch',
          'The scanned serial does not match this task.',
        )
      }
      if (!parsed.success || Object.keys(nextErrors).length > 0) {
        setFieldErrors(nextErrors)
        return
      }

      setSubmitting(true)
      setFieldErrors({})
      const payload = {
        organizationId: access.organizationId,
        tenantId: access.tenantId,
        confirmedQuantity: parsed.data.confirmedQuantity,
        targetLocationId: parsed.data.targetLocationId,
        performedBy: access.userId,
      }

      try {
        let conflictHandled = false
        await runMutation({
          operation: async () => {
            const call = await apiCall<{ ok?: boolean }>(
              `/api/wms/putaway-tasks/${encodeURIComponent(task.id)}/complete`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...buildOptimisticLockHeader(lockUpdatedAtRef.current ?? undefined),
                },
                body: JSON.stringify(payload),
              },
            )
            if (!call.ok) {
              const refreshLockFromConflict = () => {
                const conflict = extractOptimisticLockConflict({
                  status: call.status,
                  body: call.result,
                })
                if (conflict?.currentUpdatedAt) {
                  lockUpdatedAtRef.current = conflict.currentUpdatedAt
                  setLockUpdatedAt(conflict.currentUpdatedAt)
                }
                void queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] })
              }
              if (
                surfaceRecordConflict({ status: call.status, body: call.result }, t, {
                  onRefresh: refreshLockFromConflict,
                })
              ) {
                refreshLockFromConflict()
                conflictHandled = true
                return {}
              }
              await raiseCrudError(
                call.response,
                t('wms.backend.putaway.complete.errors.submit', 'Failed to complete putaway task.'),
              )
            }
            return call.result ?? {}
          },
          context: mutationContext,
          mutationPayload: payload,
        })

        if (conflictHandled) return

        flash(t('wms.backend.putaway.complete.flash.success', 'Putaway completed'), 'success')
        await queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] })
        closeDialog()
        onSuccess?.()
      } catch (error) {
        const errorCode = readWmsErrorCode(error)
        const fieldKey = errorCode ? COMPLETE_ERROR_CODE_FIELDS[errorCode] : undefined
        const fieldMessage = fieldKey ? resolveWmsErrorCodeMessage(error, t) : null
        if (fieldKey && fieldMessage) setFieldErrors({ [fieldKey]: fieldMessage })
        flashMutationError(
          error,
          t('wms.backend.putaway.complete.errors.submit', 'Failed to complete putaway task.'),
          t,
        )
      } finally {
        setSubmitting(false)
      }
    },
    [
      access,
      closeDialog,
      confirmedQuantity,
      expectedSerial,
      lockUpdatedAt,
      serialConfirmation,
      mutationContext,
      onSuccess,
      queryClient,
      runMutation,
      t,
      targetLocationId,
      task,
    ],
  )

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeDialog()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        if (!submitting) void handleSubmit()
      }
    },
    [closeDialog, handleSubmit, submitting],
  )

  if (!task) return null

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}>
      <DialogContent className="max-w-lg gap-0 overflow-hidden p-0" onKeyDown={handleKeyDown}>
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>
              {t('wms.backend.putaway.complete.dialog.title', 'Complete putaway')}
            </DialogTitle>
            <DialogDescription>
              {t(
                'wms.backend.putaway.complete.dialog.description',
                'Confirm quantity and destination location to move stock from staging.',
              )}
            </DialogDescription>
          </DialogHeader>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-col gap-5 overflow-y-auto px-6 py-6">
            {expectedSerial ? (
              <>
                <p className="text-sm text-muted-foreground" data-testid="complete-putaway-expected-serial">
                  {t('wms.backend.putaway.complete.form.serial', 'Serial')}: {expectedSerial}
                </p>
                <FormField
                  label={t('wms.backend.putaway.complete.form.serialConfirm', 'Confirm serial')}
                  required
                  disabled={submitting}
                  error={fieldErrors.serialConfirmation}
                  description={t(
                    'wms.backend.putaway.complete.form.serialConfirmHint',
                    'Scan or type the serial on the unit. It must match this task.',
                  )}
                >
                  <Input
                    value={serialConfirmation}
                    onChange={(event) => setSerialConfirmation(event.target.value)}
                    data-testid="complete-putaway-serial"
                  />
                </FormField>
              </>
            ) : null}
            <FormField
              label={t('wms.backend.putaway.complete.form.quantity', 'Confirmed quantity')}
              required
              error={fieldErrors.confirmedQuantity}
            >
              <Input
                type="number"
                min={0.0001}
                step="any"
                readOnly={Boolean(expectedSerial) && task?.quantity === 1}
                value={confirmedQuantity}
                onChange={(event) => setConfirmedQuantity(Number(event.target.value))}
                disabled={submitting}
                data-testid="complete-putaway-qty"
              />
            </FormField>

            <FormField
              label={t('wms.backend.putaway.complete.form.target', 'Target location')}
              required
              error={fieldErrors.targetLocationId}
            >
              <ComboboxInput
                key={`${scopeState.generation}:${warehouseId}`}
                value={targetLocationId}
                onChange={setTargetLocationId}
                loadSuggestions={loadTargetLocationSuggestions}
                resolveLabel={resolveTargetLocationLabel}
                placeholder={t(
                  'wms.backend.putaway.complete.form.targetPlaceholder',
                  'Select destination location',
                )}
                allowCustomValues={false}
                disabled={submitting || locationErrorScope === locationScope}
              />
            </FormField>
            {locationErrorScope === locationScope ? (
              <ErrorMessage
                label={t('wms.backend.putaway.complete.errors.locationsLoad')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={submitting}
                    onClick={() => setLocationRetryVersion((version) => version + 1)}
                  >
                    {t('wms.backend.putaway.complete.retryLocations')}
                  </Button>
                }
              />
            ) : null}
          </div>

          <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
            <span className="hidden text-xs text-muted-foreground sm:inline">
              <KbdShortcut keys={['Ctrl/⌘', 'Enter']} />{' '}
              {t('wms.backend.putaway.complete.dialog.shortcutHint', 'to complete')}
            </span>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={closeDialog} disabled={submitting}>
                {t('wms.backend.putaway.complete.dialog.cancel', 'Cancel')}
              </Button>
              <Button
                type="submit"
                disabled={submitting || access.loading || !access.scopeReady}
                data-testid="complete-putaway-submit"
              >
                {t('wms.backend.putaway.complete.dialog.submit', 'Complete putaway')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
