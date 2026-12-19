"use client"

import * as React from 'react'
import { FileJson, Loader2, Upload } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { CompanySelectField, type CompanySnapshot } from './formConfig'
import { CountrySelectField } from './CountrySelectField'
import { readJsonFileText } from './GeometryInput'

type ImportFailure = { index: number; name: string; errorKey: string }

type ImportResult = {
  created: number
  failed: ImportFailure[]
}

type QueuedImportResponse = {
  ok: true
  progressJobId: string
  message?: string
}

type ImportApiResponse = ImportResult | QueuedImportResponse

type ProgressJobPayload = {
  status?: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  processedCount?: number
  totalCount?: number | null
  resultSummary?: unknown
  meta?: Record<string, unknown> | null
  errorMessage?: string | null
}

type JobProgress = {
  processedCount: number
  totalCount: number
}

type ParsedImportInput =
  | { ok: true; value: unknown; featureCount: number }
  | { ok: false; errorKey: string }

export type PlotImportDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported?: () => void
}

const PROGRESS_POLL_INTERVAL_MS = 2000

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isQueuedImportResponse(value: unknown): value is QueuedImportResponse {
  return isRecord(value) && typeof value.progressJobId === 'string' && value.progressJobId.length > 0
}

function parseImportResult(value: unknown): ImportResult | null {
  if (!isRecord(value)) return null
  if (typeof value.created !== 'number' || !Number.isFinite(value.created)) return null
  const rawFailed = Array.isArray(value.failed) ? value.failed : []
  const failed: ImportFailure[] = rawFailed
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .map((entry, idx) => ({
      index: typeof entry.index === 'number' && Number.isInteger(entry.index) ? entry.index : idx,
      name: typeof entry.name === 'string' ? entry.name : `Plot ${idx + 1}`,
      errorKey: typeof entry.errorKey === 'string' && entry.errorKey.length > 0
        ? entry.errorKey
        : 'eudr.errors.plot_import_failed',
    }))
  return { created: value.created, failed }
}

function parseImportInput(raw: string): ParsedImportInput {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, errorKey: 'geometryInvalid' }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, errorKey: 'geometryInvalid' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errorKey: 'geometryInvalid' }
  }
  const record = parsed as Record<string, unknown>
  if (record.type !== 'FeatureCollection' || !Array.isArray(record.features)) {
    return { ok: false, errorKey: 'geometryInvalid' }
  }
  return { ok: true, value: parsed, featureCount: record.features.length }
}

function translateErrorKey(translate: ReturnType<typeof useT>, errorKey: string): string {
  return errorKey.startsWith('eudr.errors.')
    ? translate(errorKey)
    : translate(`eudr.errors.${errorKey}`)
}

export function PlotImportDialog({ open, onOpenChange, onImported }: PlotImportDialogProps) {
  const translate = useT()
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const handledJobIdRef = React.useRef<string | null>(null)
  const activeJobIdRef = React.useRef<string | null>(null)
  const dialogSessionRef = React.useRef(0)
  const notifiedImportRef = React.useRef(false)
  const [supplierEntityId, setSupplierEntityId] = React.useState('')
  const [, setSupplierSnapshot] = React.useState<CompanySnapshot | null>(null)
  const [defaultCountry, setDefaultCountry] = React.useState<string | null>(null)
  const [geoJsonText, setGeoJsonText] = React.useState('')
  const [result, setResult] = React.useState<ImportResult | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [activeJobId, setActiveJobId] = React.useState<string | null>(null)
  const [jobProgress, setJobProgress] = React.useState<JobProgress | null>(null)
  const [jobError, setJobError] = React.useState<string | null>(null)
  const [progressUnavailable, setProgressUnavailable] = React.useState(false)
  const parsedInput = React.useMemo(() => parseImportInput(geoJsonText), [geoJsonText])
  const mutationContextId = 'eudr-plots-import'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: translate('ui.forms.flash.saveBlocked'),
  })

  React.useEffect(() => {
    activeJobIdRef.current = activeJobId
  }, [activeJobId])

  React.useEffect(() => {
    dialogSessionRef.current += 1
    if (!open) {
      activeJobIdRef.current = null
      handledJobIdRef.current = null
      return
    }
    handledJobIdRef.current = null
    activeJobIdRef.current = null
    notifiedImportRef.current = false
    setSupplierEntityId('')
    setSupplierSnapshot(null)
    setDefaultCountry(null)
    setGeoJsonText('')
    setResult(null)
    setSubmitting(false)
    setActiveJobId(null)
    setJobProgress(null)
    setJobError(null)
    setProgressUnavailable(false)
  }, [open])

  const applyCompletedResult = React.useCallback((nextResult: ImportResult, notifyImmediately: boolean) => {
    setResult(nextResult)
    setJobError(null)
    setProgressUnavailable(false)
    if (nextResult.failed.length === 0) {
      flash(translate('eudr.plots.import.success'), 'success')
    } else {
      flash(translate('eudr.plots.import.partialResult', {
        created: nextResult.created,
        failed: nextResult.failed.length,
      }), nextResult.created > 0 ? 'warning' : 'error')
    }
    if (notifyImmediately && nextResult.created > 0 && !notifiedImportRef.current) {
      notifiedImportRef.current = true
      onImported?.()
    }
  }, [onImported, translate])

  const finishCompletedJob = React.useCallback((jobId: string, nextResult: ImportResult) => {
    if (handledJobIdRef.current === jobId || activeJobIdRef.current !== jobId) return
    handledJobIdRef.current = jobId
    activeJobIdRef.current = null
    setActiveJobId(null)
    setJobProgress(null)
    applyCompletedResult(nextResult, true)
  }, [applyCompletedResult])

  const finishFailedJob = React.useCallback((jobId: string, message?: string | null) => {
    if (handledJobIdRef.current === jobId || activeJobIdRef.current !== jobId) return
    handledJobIdRef.current = jobId
    activeJobIdRef.current = null
    const resolvedMessage = message && message.trim().length > 0
      ? message
      : translate('eudr.plots.import.error')
    setActiveJobId(null)
    setJobProgress(null)
    setProgressUnavailable(false)
    setJobError(resolvedMessage)
    flash(resolvedMessage, 'error')
  }, [translate])

  const finishCancelledJob = React.useCallback((jobId: string, partialResult: ImportResult | null) => {
    if (handledJobIdRef.current === jobId || activeJobIdRef.current !== jobId) return
    handledJobIdRef.current = jobId
    activeJobIdRef.current = null
    setActiveJobId(null)
    setJobProgress(null)
    setProgressUnavailable(false)
    if (partialResult) {
      setResult(partialResult)
      flash(translate('eudr.plots.import.cancelled', {
        created: partialResult.created,
        failed: partialResult.failed.length,
      }), 'warning')
      if (partialResult.created > 0 && !notifiedImportRef.current) {
        notifiedImportRef.current = true
        onImported?.()
      }
      return
    }
    flash(translate('eudr.plots.import.cancelledNoSummary'), 'warning')
  }, [onImported, translate])

  const fetchJobStatus = React.useCallback(async (jobId: string) => {
    const requestSession = dialogSessionRef.current
    const response = await apiCall<ProgressJobPayload>(`/api/eudr/plots/import/${encodeURIComponent(jobId)}`)
    if (
      dialogSessionRef.current !== requestSession
      || activeJobIdRef.current !== jobId
      || handledJobIdRef.current === jobId
    ) return
    if (!response.ok) {
      if (response.status === 403 || response.status === 404 || response.status === 503) {
        setProgressUnavailable(true)
      }
      return
    }
    const job = response.result
    if (!job) return
    if (typeof job.processedCount === 'number' && typeof job.totalCount === 'number' && job.totalCount > 0) {
      setJobProgress({ processedCount: job.processedCount, totalCount: job.totalCount })
    }
    if (job.status === 'completed') {
      const parsedResult = parseImportResult(job.resultSummary)
      if (parsedResult) finishCompletedJob(jobId, parsedResult)
      return
    }
    if (job.status === 'failed') {
      finishFailedJob(jobId, job.errorMessage)
      return
    }
    if (job.status === 'cancelled') {
      const partial = parseImportResult(job.resultSummary)
        ?? parseImportResult(job.meta?.resultSummary)
        ?? parseImportResult(job.meta?.checkpointSummary)
      finishCancelledJob(jobId, partial)
    }
  }, [finishCancelledJob, finishCompletedJob, finishFailedJob])

  // Keep polling alongside SSE while the dialog is open: Postgres LISTEN/NOTIFY
  // broadcasts have no replay across reconnect windows.
  React.useEffect(() => {
    if (!open || !activeJobId || progressUnavailable) return
    void fetchJobStatus(activeJobId)
    const timer = window.setInterval(() => {
      void fetchJobStatus(activeJobId)
    }, PROGRESS_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [activeJobId, fetchJobStatus, open, progressUnavailable])

  useAppEvent('progress.job.updated', (event) => {
    if (!open || !activeJobId) return
    const payload = event.payload as (ProgressJobPayload & { jobId?: string }) | undefined
    if (payload?.jobId !== activeJobId) return
    if (typeof payload.processedCount === 'number' && typeof payload.totalCount === 'number' && payload.totalCount > 0) {
      setJobProgress({ processedCount: payload.processedCount, totalCount: payload.totalCount })
    }
  }, [activeJobId, open])

  useAppEvent('progress.job.completed', (event) => {
    if (!open || !activeJobId) return
    const payload = event.payload as (ProgressJobPayload & { jobId?: string }) | undefined
    if (payload?.jobId !== activeJobId) return
    const parsedResult = parseImportResult(payload.resultSummary)
    if (parsedResult) {
      finishCompletedJob(activeJobId, parsedResult)
      return
    }
    if (!progressUnavailable) void fetchJobStatus(activeJobId)
  }, [activeJobId, fetchJobStatus, finishCompletedJob, open, progressUnavailable])

  useAppEvent('progress.job.failed', (event) => {
    if (!open || !activeJobId) return
    const payload = event.payload as (ProgressJobPayload & { jobId?: string }) | undefined
    if (payload?.jobId !== activeJobId) return
    finishFailedJob(activeJobId, payload.errorMessage)
  }, [activeJobId, finishFailedJob, open])

  useAppEvent('progress.job.cancelled', (event) => {
    if (!open || !activeJobId) return
    const payload = event.payload as (ProgressJobPayload & { jobId?: string }) | undefined
    if (payload?.jobId !== activeJobId) return
    const partial = parseImportResult(payload.resultSummary)
      ?? parseImportResult(payload.meta?.resultSummary)
      ?? parseImportResult(payload.meta?.checkpointSummary)
    if (partial) {
      finishCancelledJob(activeJobId, partial)
      return
    }
    if (!progressUnavailable) void fetchJobStatus(activeJobId)
  }, [activeJobId, fetchJobStatus, finishCancelledJob, open, progressUnavailable])

  useAppEvent(BRIDGE_RECONNECTED_EVENT_ID, () => {
    if (!open || !activeJobId || progressUnavailable) return
    void fetchJobStatus(activeJobId)
  }, [activeJobId, fetchJobStatus, open, progressUnavailable])

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    onOpenChange(nextOpen)
    if (!nextOpen && result && !notifiedImportRef.current) {
      notifiedImportRef.current = true
      onImported?.()
    }
  }, [onImported, onOpenChange, result])

  const handleFile = React.useCallback(async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    setGeoJsonText(await readJsonFileText(file))
  }, [])

  const handleSubmit = React.useCallback(async () => {
    if (submitting || activeJobId !== null) return
    if (!supplierEntityId || !parsedInput.ok) {
      flash(translate('eudr.plots.import.invalid'), 'error')
      return
    }
    const submitSession = dialogSessionRef.current
    setSubmitting(true)
    setJobError(null)
    setProgressUnavailable(false)
    handledJobIdRef.current = null
    notifiedImportRef.current = false
    try {
      const response = await runMutation({
        operation: async () => apiCallOrThrow<ImportApiResponse>(
          '/api/eudr/plots/import',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              supplierEntityId,
              ...(defaultCountry ? { defaultCountry } : {}),
              featureCollection: parsedInput.value,
              async: true,
            }),
          },
          { fallback: { created: 0, failed: [] }, errorMessage: translate('eudr.plots.import.error') },
        ),
        context: {
          formId: mutationContextId,
          resourceKind: 'eudr.plot',
          resourceId: 'import',
          retryLastMutation,
        },
        mutationPayload: {
          supplierEntityId,
          defaultCountry,
        },
      })
      const payload = response.result
      if (isQueuedImportResponse(payload)) {
        flash(translate('eudr.plots.import.queued'), 'info')
        if (dialogSessionRef.current !== submitSession) return
        setResult(null)
        activeJobIdRef.current = payload.progressJobId
        setActiveJobId(payload.progressJobId)
        setJobProgress({ processedCount: 0, totalCount: parsedInput.featureCount })
        return
      }
      if (dialogSessionRef.current !== submitSession) return
      const nextResult = parseImportResult(payload) ?? { created: 0, failed: [] }
      applyCompletedResult(nextResult, false)
    } catch (error) {
      if (dialogSessionRef.current !== submitSession) return
      const message = error instanceof Error && error.message.trim().length > 0
        ? error.message
        : translate('eudr.plots.import.error')
      flash(message, 'error')
    } finally {
      if (dialogSessionRef.current === submitSession) setSubmitting(false)
    }
  }, [
    activeJobId,
    applyCompletedResult,
    defaultCountry,
    mutationContextId,
    parsedInput,
    retryLastMutation,
    runMutation,
    submitting,
    supplierEntityId,
    translate,
  ])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      handleOpenChange(false)
    }
  }, [handleOpenChange, handleSubmit])

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg" onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{translate('eudr.plots.import.title')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="eudr-plot-import-supplier">
              {translate('eudr.evidenceSubmissions.form.supplier')}
            </label>
            <CompanySelectField
              id="eudr-plot-import-supplier"
              value={supplierEntityId || null}
              onChange={(nextValue) => setSupplierEntityId(nextValue ?? '')}
              onSnapshot={setSupplierSnapshot}
              placeholder={translate('eudr.evidenceSubmissions.form.supplierPlaceholder')}
              loadError={translate('eudr.evidenceSubmissions.form.supplierLoadError')}
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="eudr-plot-import-country">
              {translate('eudr.plots.import.defaultCountry')}
            </label>
            <CountrySelectField
              id="eudr-plot-import-country"
              value={defaultCountry}
              onChange={setDefaultCountry}
              placeholder={translate('eudr.plots.form.originCountryPlaceholder')}
            />
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" onClick={() => fileInputRef.current?.click()}>
                <Upload className="size-4" aria-hidden="true" />
                {translate('eudr.plots.geometry.upload')}
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                accept=".json,.geojson,application/json,application/geo+json"
                onChange={(event) => {
                  void handleFile(event.target.files)
                  event.target.value = ''
                }}
              />
            </div>
            <Textarea
              value={geoJsonText}
              rows={8}
              placeholder={translate('eudr.plots.import.placeholder')}
              onChange={(event) => setGeoJsonText(event.target.value)}
            />
            {geoJsonText.trim().length > 0 && parsedInput.ok ? (
              <p className="text-sm text-status-success-text">
                {translate('eudr.plots.import.featureCount', { count: parsedInput.featureCount })}
              </p>
            ) : null}
            {geoJsonText.trim().length > 0 && !parsedInput.ok ? (
              <p className="text-sm text-status-error-text">
                {translateErrorKey(translate, parsedInput.errorKey)}
              </p>
            ) : null}
          </div>

          {activeJobId ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-md border border-border bg-muted/30 p-3 text-sm text-foreground"
            >
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
              <span>
                {progressUnavailable
                  ? translate('eudr.plots.import.queuedNoProgress')
                  : translate('eudr.plots.import.inProgress', {
                    processed: jobProgress?.processedCount ?? 0,
                    total: jobProgress?.totalCount ?? (parsedInput.ok ? parsedInput.featureCount : 0),
                  })}
              </span>
            </div>
          ) : null}

          {jobError ? (
            <p role="alert" className="text-sm text-status-error-text">
              {jobError}
            </p>
          ) : null}

          {result ? (
            <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <FileJson className="size-4 text-muted-foreground" aria-hidden="true" />
                {translate('eudr.plots.import.createdCount', { count: result.created })}
              </div>
              {result.failed.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-status-warning-text">
                    {translate('eudr.plots.import.failedTitle', { count: result.failed.length })}
                  </p>
                  <div className="max-h-48 overflow-y-auto rounded-md border border-border bg-background">
                    {result.failed.map((failure) => (
                      <div key={`${failure.index}:${failure.name}`} className="grid gap-2 border-b border-border px-3 py-2 text-sm last:border-b-0 md:grid-cols-[5rem_1fr_1.5fr]">
                        <span className="text-muted-foreground">{failure.index + 1}</span>
                        <span className="truncate text-foreground">{failure.name}</span>
                        <span className="text-status-error-text">{translateErrorKey(translate, failure.errorKey)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            {translate('eudr.plots.import.close')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting || activeJobId !== null || !supplierEntityId || !parsedInput.ok}
          >
            {translate('eudr.plots.import.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default PlotImportDialog
