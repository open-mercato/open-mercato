"use client"

import * as React from 'react'
import { z } from 'zod'
import { useQueryClient } from '@tanstack/react-query'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { flashMutationError } from '../../lib/flashMutationError'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  loadStagingLocationOptions,
  resolveLocationLabel,
} from './inventoryMutationLoaders'
import type { WmsInventoryMutationAccess } from './useWmsInventoryMutationAccess'

export type ReceiveAsnLineTarget = {
  lineId: string
  catalogVariantId: string
  expectedQty: number
  receivedQty: number
  lotNumber?: string | null
  serialNumbers?: string[] | null
  targetStagingLocationId?: string | null
  variantLabel?: string | null
  updatedAt?: string | null
  asnUpdatedAt?: string | null
  qcStatus?: 'pending' | 'passed' | 'failed' | null
  rejectionReason?: string | null
}

export function initialReceiveQcDecision(
  current: string | null | undefined,
): 'passed' | 'failed' {
  return current === 'failed' ? 'failed' : 'passed'
}

export function allowedReceiveQcDecisions(
  current: string | null | undefined,
): Array<'passed' | 'failed'> {
  if (current === 'failed') return ['failed']
  if (current === 'passed') return ['passed']
  return ['passed', 'failed']
}

export function parseReceiveSerialNumbers(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

type OpenReceiptAttempt = {
  signature: string
  idempotencyKey: string
  targetReceivedQty: number
}

function receiptAttemptSignature(input: {
  receivedQty: number
  qcStatus: 'passed' | 'failed'
  targetStagingLocationId?: string
  lotNumber?: string
  rejectionReason?: string
  serialNumbers: string[]
}): string {
  return JSON.stringify(input)
}

function createReceiptAttemptId(): string {
  return globalThis.crypto.randomUUID()
}

async function reloadReceivingLineQty(lineId: string): Promise<number | null> {
  const call = await apiCall<{
    items?: Array<{ received_qty?: string | number | null }>
  }>(`/api/wms/receiving-lines?ids=${encodeURIComponent(lineId)}&page=1&pageSize=1`)
  if (!call.ok) return null
  const raw = call.result?.items?.[0]?.received_qty
  if (raw == null || raw === '') return null
  const parsed = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

type QcOutcomeSelectProps = {
  id?: string
  disabled?: boolean
  'aria-describedby'?: string
  'aria-invalid'?: boolean
  'aria-required'?: boolean
  value: 'passed' | 'failed'
  onValueChange: (value: 'passed' | 'failed') => void
  options: Array<{ value: 'passed' | 'failed'; label: string }>
}

const QcOutcomeSelect = React.forwardRef<HTMLButtonElement, QcOutcomeSelectProps>(
  function QcOutcomeSelect(
    {
      id,
      disabled,
      value,
      onValueChange,
      options,
      'aria-describedby': ariaDescribedBy,
      'aria-invalid': ariaInvalid,
      'aria-required': ariaRequired,
    },
    ref,
  ) {
    return (
      <Select
        value={value}
        onValueChange={(next) => onValueChange(next as 'passed' | 'failed')}
        disabled={disabled}
      >
        <SelectTrigger
          ref={ref}
          id={id}
          disabled={disabled}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          aria-required={ariaRequired}
          data-testid="receive-asn-qc"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  },
)

type ReceiveAsnLineDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  access: WmsInventoryMutationAccess
  asnId: string
  warehouseId: string
  line: ReceiveAsnLineTarget | null
  onSuccess?: (result?: { receivedQty: number; asnUpdatedAt?: string | null }) => void
}

const formSchema = z
  .object({
    receivedQty: z.number().positive('wms.backend.asns.receive.errors.quantityPositive'),
    qcStatus: z.enum(['passed', 'failed']),
    targetStagingLocationId: z.string().uuid().optional(),
    lotNumber: z.string().trim().max(120).optional(),
    rejectionReason: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.qcStatus === 'passed' && !value.targetStagingLocationId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetStagingLocationId'],
        message: 'wms.backend.asns.receive.errors.stagingRequired',
      })
    }
    if (value.qcStatus === 'failed' && !value.rejectionReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rejectionReason'],
        message: 'wms.backend.asns.receive.errors.rejectionRequired',
      })
    }
  })

export function ReceiveAsnLineDialog({
  open,
  onOpenChange,
  access,
  asnId,
  warehouseId,
  line,
  onSuccess,
}: ReceiveAsnLineDialogProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'wms-asn-receive-line',
  })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )

  const remaining = Math.max(0, (line?.expectedQty ?? 0) - (line?.receivedQty ?? 0))
  const [baselineReceivedQty, setBaselineReceivedQty] = React.useState(line?.receivedQty ?? 0)
  const [receivedQty, setReceivedQty] = React.useState(1)
  const [qcStatus, setQcStatus] = React.useState<'passed' | 'failed'>('passed')
  const [targetStagingLocationId, setTargetStagingLocationId] = React.useState('')
  const [lotNumber, setLotNumber] = React.useState('')
  const [serialNumbersText, setSerialNumbersText] = React.useState('')
  const [rejectionReason, setRejectionReason] = React.useState('')
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [submitting, setSubmitting] = React.useState(false)
  const [lockUpdatedAt, setLockUpdatedAt] = React.useState<string | null>(null)
  /** Fresh If-Match after 409; ref so guarded retry reads latest without re-seed. */
  const lockUpdatedAtRef = React.useRef<string | null>(null)
  /** Server received qty. A 409 reload writes this before a retry rebuilds the absolute target. */
  const baselineReceivedQtyRef = React.useRef(line?.receivedQty ?? 0)
  const intendedDeltaRef = React.useRef(0)
  /** Set when a 409 could not reload the line, so a later no-op must not look like a new receipt. */
  const receiptNeedsReconcileRef = React.useRef(false)
  /** Frozen across transport failures and 409 recovery. A new form signature starts a new batch. */
  const receiptAttemptRef = React.useRef<OpenReceiptAttempt | null>(null)

  const closeDialog = React.useCallback(() => {
    if (submitting) return
    onOpenChange(false)
  }, [onOpenChange, submitting])

  React.useEffect(() => {
    if (!open || !line) return
    baselineReceivedQtyRef.current = line.receivedQty
    receiptNeedsReconcileRef.current = false
    receiptAttemptRef.current = null
    setBaselineReceivedQty(line.receivedQty)
    setReceivedQty(remaining > 0 ? remaining : 1)
    const nextQcStatus = initialReceiveQcDecision(line.qcStatus)
    setQcStatus(nextQcStatus)
    setTargetStagingLocationId(line.targetStagingLocationId?.trim() || '')
    setLotNumber(line.lotNumber?.trim() || '')
    const storedSerials = (line.serialNumbers ?? []).map((value) => value.trim()).filter(Boolean)
    // After a partial receipt the field is this batch only. Planned serials still
    // prefill the first receipt, when nothing has been received yet.
    setSerialNumbersText(line.receivedQty > 0 ? '' : storedSerials.join('\n'))
    setRejectionReason(nextQcStatus === 'failed' ? line.rejectionReason?.trim() || '' : '')
    setFieldErrors({})
    setSubmitting(false)
    const seed = line.asnUpdatedAt ?? line.updatedAt ?? null
    lockUpdatedAtRef.current = seed
    setLockUpdatedAt(seed)
  }, [line, open, remaining])

  const handleSubmit = React.useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault()
      if (!line) return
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
        receivedQty,
        qcStatus,
        targetStagingLocationId: targetStagingLocationId.trim() || undefined,
        lotNumber: lotNumber.trim() || undefined,
        rejectionReason: rejectionReason.trim() || undefined,
      })
      const serialNumbers = parseReceiveSerialNumbers(serialNumbersText)
      const alreadyReceivedSerials =
        line.receivedQty > 0
          ? (line.serialNumbers ?? []).map((value) => value.trim()).filter(Boolean)
          : []
      const nextErrors: Record<string, string> = {}
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? 'form')
          if (!nextErrors[key]) {
            nextErrors[key] = t(issue.message, issue.message)
          }
        }
      }
      if (serialNumbers.length > 0) {
        const uniqueSerials = new Set(serialNumbers)
        const knownSerials = new Set(alreadyReceivedSerials)
        if (uniqueSerials.size !== serialNumbers.length || serialNumbers.some((value) => knownSerials.has(value))) {
          nextErrors.serialNumbers = t(
            'wms.backend.asns.receive.errors.duplicateSerial',
            'Duplicate serial numbers are not allowed.',
          )
        } else if (parsed.success && serialNumbers.length !== parsed.data.receivedQty) {
          nextErrors.serialNumbers = t(
            'wms.backend.asns.receive.errors.serialCount',
            'Serial count must match the received quantity.',
          )
        }
      }
      if (!parsed.success || nextErrors.serialNumbers) {
        setFieldErrors(nextErrors)
        return
      }

      setSubmitting(true)
      setFieldErrors({})
      intendedDeltaRef.current = parsed.data.receivedQty
      const attemptSignature = receiptAttemptSignature({
        receivedQty: parsed.data.receivedQty,
        qcStatus: parsed.data.qcStatus,
        targetStagingLocationId: parsed.data.targetStagingLocationId,
        lotNumber: parsed.data.lotNumber,
        rejectionReason: parsed.data.rejectionReason,
        serialNumbers,
      })
      const openAttempt = receiptAttemptRef.current
      if (!openAttempt || openAttempt.signature !== attemptSignature) {
        receiptAttemptRef.current = {
          signature: attemptSignature,
          idempotencyKey: createReceiptAttemptId(),
          targetReceivedQty: baselineReceivedQtyRef.current + parsed.data.receivedQty,
        }
      }
      const attemptFields = {
        qcStatus: parsed.data.qcStatus,
        targetStagingLocationId: parsed.data.targetStagingLocationId,
        lotNumber: parsed.data.lotNumber,
        rejectionReason: parsed.data.rejectionReason,
        serialNumbers,
      }

      try {
        let conflictHandled = false
        let deltaApplied = false
        let mutationResult: {
          ok?: boolean
          receivedQty?: number
          appliedQty?: number
          asnUpdatedAt?: string
          movementIds?: string[]
        } = {}
        await runMutation({
          operation: async () => {
            const attempt = receiptAttemptRef.current
            if (!attempt) return {}
            const delta = intendedDeltaRef.current
            const targetReceivedQty = attempt.targetReceivedQty
            const payload: Record<string, unknown> = {
              organizationId: access.organizationId,
              tenantId: access.tenantId,
              lineId: line.lineId,
              receivedQty: delta,
              targetReceivedQty,
              idempotencyKey: attempt.idempotencyKey,
              qcStatus: attemptFields.qcStatus,
              performedBy: access.userId,
            }
            if (attemptFields.targetStagingLocationId) {
              payload.targetStagingLocationId = attemptFields.targetStagingLocationId
            }
            if (attemptFields.lotNumber) payload.lotNumber = attemptFields.lotNumber
            if (attemptFields.serialNumbers.length > 0) {
              payload.serialNumbers = attemptFields.serialNumbers
            }
            if (attemptFields.rejectionReason) payload.rejectionReason = attemptFields.rejectionReason

            const call = await apiCall<{
              ok?: boolean
              receivedQty?: number
              appliedQty?: number
              asnUpdatedAt?: string
              movementIds?: string[]
            }>(
              `/api/wms/asns/${encodeURIComponent(asnId)}/receive`,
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
                void queryClient.invalidateQueries({ queryKey: ['wms-asn-detail'] })
                void queryClient.invalidateQueries({ queryKey: ['wms-asns-list'] })
              }
              if (
                surfaceRecordConflict({ status: call.status, body: call.result }, t, {
                  onRefresh: refreshLockFromConflict,
                })
              ) {
                refreshLockFromConflict()
                const reconciled = await reloadReceivingLineQty(line.lineId)
                if (reconciled == null) {
                  receiptNeedsReconcileRef.current = true
                } else {
                  receiptNeedsReconcileRef.current = false
                  baselineReceivedQtyRef.current = reconciled
                  setBaselineReceivedQty(reconciled)
                }
                conflictHandled = true
                return {}
              }
              await raiseCrudError(
                call.response,
                t('wms.backend.asns.receive.errors.submit', 'Failed to receive ASN line.'),
              )
            }
            mutationResult = call.result ?? {}
            const serverQty =
              typeof mutationResult.receivedQty === 'number'
                ? mutationResult.receivedQty
                : targetReceivedQty
            const movementIds = mutationResult.movementIds
            const wroteThisAttempt =
              typeof mutationResult.appliedQty === 'number'
                ? mutationResult.appliedQty > 0.000001
                : Array.isArray(movementIds) && movementIds.length > 0
            const reachedTarget = serverQty + 0.000001 >= targetReceivedQty
            // A lost response replays the same absolute target and still reaches it.
            // After a failed reload, an attempt that wrote nothing is a stale no-op.
            // QC-fail receipts write no movements, so appliedQty is the write evidence.
            const staleNoOp =
              receiptNeedsReconcileRef.current &&
              !wroteThisAttempt &&
              Math.abs(serverQty - targetReceivedQty) <= 0.000001
            deltaApplied = reachedTarget && !staleNoOp
            if (deltaApplied) {
              receiptNeedsReconcileRef.current = false
            } else {
              baselineReceivedQtyRef.current = serverQty
              setBaselineReceivedQty(serverQty)
            }
            return mutationResult
          },
          context: mutationContext,
          mutationPayload: {
            lineId: line.lineId,
            receivedQty: parsed.data.receivedQty,
            qcStatus: parsed.data.qcStatus,
          },
        })

        if (conflictHandled) return
        receiptAttemptRef.current = null
        if (!deltaApplied) {
          flash(
            t(
              'wms.backend.asns.receive.flash.reconciled',
              'The received quantity changed in the meantime. Nothing new was recorded — review the line and submit again.',
            ),
            'warning',
          )
          return
        }

        const nextReceivedQty =
          typeof mutationResult.receivedQty === 'number'
            ? mutationResult.receivedQty
            : baselineReceivedQtyRef.current + intendedDeltaRef.current
        baselineReceivedQtyRef.current = nextReceivedQty
        setBaselineReceivedQty(nextReceivedQty)
        if (mutationResult.asnUpdatedAt) {
          setLockUpdatedAt(mutationResult.asnUpdatedAt)
        }

        flash(
          parsed.data.qcStatus === 'failed'
            ? t('wms.backend.asns.receive.flash.qcFailed', 'ASN line recorded with QC fail')
            : t('wms.backend.asns.receive.flash.success', 'ASN line received'),
          'success',
        )
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['wms-asn-detail'] }),
          queryClient.invalidateQueries({ queryKey: ['wms-asns-list'] }),
          queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] }),
        ])
        closeDialog()
        onSuccess?.({
          receivedQty: nextReceivedQty,
          asnUpdatedAt: mutationResult.asnUpdatedAt ?? lockUpdatedAt,
        })
      } catch (error) {
        flashMutationError(
          error,
          t('wms.backend.asns.receive.errors.submit', 'Failed to receive ASN line.'),
          t,
        )
      } finally {
        setSubmitting(false)
      }
    },
    [
      access,
      asnId,
      closeDialog,
      line,
      lockUpdatedAt,
      lotNumber,
      mutationContext,
      onSuccess,
      qcStatus,
      queryClient,
      receivedQty,
      rejectionReason,
      runMutation,
      serialNumbersText,
      t,
      targetStagingLocationId,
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

  if (!line) return null

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}>
      <DialogContent className="max-w-lg gap-0 overflow-hidden p-0" onKeyDown={handleKeyDown}>
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>{t('wms.backend.asns.receive.dialog.title', 'Receive ASN line')}</DialogTitle>
            <DialogDescription>
              {t(
                'wms.backend.asns.receive.dialog.description',
                'Record accepted or rejected quantity against the expected ASN line.',
              )}
            </DialogDescription>
          </DialogHeader>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-col gap-5 overflow-y-auto px-6 py-6">
            <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <div className="font-medium">
                {line.variantLabel?.trim() || line.catalogVariantId}
              </div>
              <div className="text-muted-foreground">
                {t('wms.backend.asns.receive.summary.expected', 'Expected')}: {line.expectedQty}
                {' · '}
                {t('wms.backend.asns.receive.summary.received', 'Received')}: {baselineReceivedQty}
              </div>
              {baselineReceivedQty > 0 && (line.serialNumbers ?? []).some((value) => value.trim()) ? (
                <div className="text-muted-foreground" data-testid="receive-asn-known-serials">
                  {t('wms.backend.asns.receive.summary.alreadyReceivedSerials', 'Already received')}:{' '}
                  {(line.serialNumbers ?? [])
                    .map((value) => value.trim())
                    .filter(Boolean)
                    .join(', ')}
                </div>
              ) : null}
            </div>

            <FormField
              label={t('wms.backend.asns.receive.form.receivedQty', 'Received quantity')}
              required
              disabled={submitting}
              error={fieldErrors.receivedQty}
            >
              <Input
                type="number"
                min={0.0001}
                step="any"
                value={receivedQty}
                onChange={(event) => setReceivedQty(Number(event.target.value))}
                data-testid="receive-asn-qty"
              />
            </FormField>

            <FormField
              label={t('wms.backend.asns.receive.form.qcStatus', 'QC outcome')}
              required
              disabled={submitting}
              error={fieldErrors.qcStatus}
            >
              <QcOutcomeSelect
                value={qcStatus}
                onValueChange={setQcStatus}
                options={allowedReceiveQcDecisions(line.qcStatus).map((value) => ({
                  value,
                  label: t(
                    value === 'passed' ? 'wms.backend.asns.qc.passed' : 'wms.backend.asns.qc.failed',
                    value === 'passed' ? 'Passed' : 'Failed',
                  ),
                }))}
              />
            </FormField>

            {qcStatus === 'passed' ? (
              <FormField
                label={t('wms.backend.asns.receive.form.staging', 'Staging location')}
                required
                disabled={submitting || !warehouseId}
                error={fieldErrors.targetStagingLocationId}
              >
                <ComboboxInput
                  value={targetStagingLocationId}
                  onChange={setTargetStagingLocationId}
                  loadSuggestions={async (query) =>
                    warehouseId ? loadStagingLocationOptions(warehouseId, query) : []
                  }
                  resolveLabel={async (value) => (await resolveLocationLabel(value)) ?? value}
                  placeholder={t(
                    'wms.backend.asns.receive.form.stagingPlaceholder',
                    'Select staging or dock',
                  )}
                  allowCustomValues={false}
                />
              </FormField>
            ) : (
              <FormField
                label={t('wms.backend.asns.receive.form.rejectionReason', 'Rejection reason')}
                required
                disabled={submitting}
                error={fieldErrors.rejectionReason}
              >
                <Textarea
                  value={rejectionReason}
                  onChange={(event) => setRejectionReason(event.target.value)}
                  rows={3}
                  data-testid="receive-asn-rejection"
                />
              </FormField>
            )}

            <FormField
              label={t('wms.backend.asns.receive.form.serialNumbers', 'Serial numbers')}
              disabled={submitting}
              error={fieldErrors.serialNumbers}
              description={t(
                'wms.backend.asns.receive.form.serialNumbersHint',
                'This batch only, one per line. Do not repeat serials already received. The count must match this quantity.',
              )}
            >
              <Textarea
                value={serialNumbersText}
                onChange={(event) => setSerialNumbersText(event.target.value)}
                rows={3}
                placeholder={t(
                  'wms.backend.asns.receive.form.serialNumbersPlaceholder',
                  'Enter one serial number per line',
                )}
                data-testid="receive-asn-serials"
              />
            </FormField>

            <FormField
              label={t('wms.backend.asns.receive.form.lotNumber', 'Lot number')}
              disabled={submitting}
              error={fieldErrors.lotNumber}
            >
              <Input
                value={lotNumber}
                onChange={(event) => setLotNumber(event.target.value)}
              />
            </FormField>
          </div>

          <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
            <span className="hidden text-xs text-muted-foreground sm:inline">
              <KbdShortcut keys={['Ctrl/⌘', 'Enter']} />{' '}
              {t('wms.backend.asns.receive.dialog.shortcutHint', 'to receive')}
            </span>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={closeDialog} disabled={submitting}>
                {t('wms.backend.asns.receive.dialog.cancel', 'Cancel')}
              </Button>
              <Button
                type="submit"
                disabled={submitting || access.loading || !access.scopeReady}
                data-testid="receive-asn-submit"
              >
                {t('wms.backend.asns.receive.dialog.submit', 'Receive line')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
