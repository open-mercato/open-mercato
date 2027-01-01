"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { LookupSinglePicker } from '@open-mercato/ui/backend/inputs/LookupPickers'
import { createIdsLookupSource, pickLookupString } from '@open-mercato/ui/backend/inputs/lookupSources'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Label } from '@open-mercato/ui/primitives/label'
import { Tag, type TagVariant } from '@open-mercato/ui/primitives/tag'
import type { AccessScopeReportingLineItem } from '../data/validators'
import { readReportingLineError } from '../lib/reportingLineErrors'

export const REPORTING_LINES_API = '/api/access_scopes/reporting-lines'
const CONTEXT_ID = 'access_scopes.reporting-line'
const DIRECT_REPORTS_PAGE_SIZE = 100

type ReportingMutationContext = { retryLastMutation: () => Promise<boolean> }

type ReportingSource = AccessScopeReportingLineItem['source']

const sourceVariant: Record<ReportingSource, TagVariant> = {
  manual: 'neutral',
  sso: 'info',
  integration: 'brand',
}

const userLookupSource = createIdsLookupSource('access_scopes.reporting-line.users', '/api/auth/users', (item) => {
  const id = pickLookupString(item, 'id')
  if (!id) return null
  const email = pickLookupString(item, 'email')
  const name = pickLookupString(item, 'name')
  return { value: id, label: name || email || id, description: name && email ? email : null }
})

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export function SourceTag({ source }: { source: ReportingSource }) {
  const t = useT()
  const labels: Record<ReportingSource, string> = {
    manual: t('access_scopes.reportingLine.source.manual', 'Manual'),
    sso: t('access_scopes.reportingLine.source.sso', 'Single sign-on'),
    integration: t('access_scopes.reportingLine.source.integration', 'Integration'),
  }
  return <Tag variant={sourceVariant[source]} data-testid={`reporting-line-source-${source}`}>{labels[source]}</Tag>
}

type LoadedState = {
  line: AccessScopeReportingLineItem | null
  reports: AccessScopeReportingLineItem[]
  reportsTotal: number
  labels: Map<string, string>
}

export function ReportingLineEditor({ userId, canManage }: { userId: string; canManage: boolean }) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<ReportingMutationContext>({ contextId: CONTEXT_ID })
  const [state, setState] = React.useState<LoadedState | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [managerDraft, setManagerDraft] = React.useState('')
  const [isSaving, setIsSaving] = React.useState(false)
  const loadSeqRef = React.useRef(0)

  const load = React.useCallback(async () => {
    const seq = loadSeqRef.current + 1
    loadSeqRef.current = seq
    setIsLoading(true)
    setLoadFailed(false)
    const own = new URLSearchParams({ userId, pageSize: '1' })
    const reports = new URLSearchParams({ managerUserId: userId, pageSize: String(DIRECT_REPORTS_PAGE_SIZE) })
    let lineResponse: Awaited<ReturnType<typeof apiCall<{ items?: AccessScopeReportingLineItem[] }>>>
    let reportsResponse: Awaited<ReturnType<typeof apiCall<{ items?: AccessScopeReportingLineItem[]; total?: number }>>>
    try {
      ;[lineResponse, reportsResponse] = await Promise.all([
        apiCall<{ items?: AccessScopeReportingLineItem[] }>(`${REPORTING_LINES_API}?${own.toString()}`),
        apiCall<{ items?: AccessScopeReportingLineItem[]; total?: number }>(`${REPORTING_LINES_API}?${reports.toString()}`),
      ])
    } catch {
      if (loadSeqRef.current !== seq) return
      setLoadFailed(true)
      setIsLoading(false)
      return
    }
    if (loadSeqRef.current !== seq) return
    if (!lineResponse.ok || !reportsResponse.ok) {
      setLoadFailed(true)
      setIsLoading(false)
      return
    }
    const line = lineResponse.result?.items?.[0] ?? null
    const reportItems = Array.isArray(reportsResponse.result?.items) ? reportsResponse.result.items : []
    const ids = Array.from(new Set([...(line ? [line.managerUserId] : []), ...reportItems.map((item) => item.userId)]))
    let options: Array<{ value: string; label: string }> = []
    if (ids.length > 0) {
      try {
        options = await userLookupSource.resolve(ids)
      } catch {
        options = []
      }
    }
    if (loadSeqRef.current !== seq) return
    setState({
      line,
      reports: reportItems,
      reportsTotal: typeof reportsResponse.result?.total === 'number' ? reportsResponse.result.total : reportItems.length,
      labels: new Map(options.map((option) => [option.value, option.label])),
    })
    setManagerDraft(line?.managerUserId ?? '')
    setIsLoading(false)
  }, [userId])

  React.useEffect(() => {
    void load()
    return () => {
      loadSeqRef.current += 1
    }
  }, [load])

  const reportFailure = React.useCallback((error: unknown, fallback: string) => {
    if (surfaceRecordConflict(error, t, { onRefresh: () => void load() })) return
    const reporting = readReportingLineError(error)
    if (reporting?.kind === 'cycle') {
      flash(t('access_scopes.reportingLine.errors.cycle', 'This manager reports to the user, directly or indirectly. Choose another manager.'), 'error')
      return
    }
    if (reporting?.kind === 'depth_exceeded') {
      flash(t('access_scopes.reportingLine.errors.depth', 'This change makes the hierarchy deeper than the limit of {cap} levels.', { cap: reporting.cap ?? '?' }), 'error')
      return
    }
    if (reporting?.kind === 'reach_exceeded') {
      flash(t('access_scopes.reportingLine.errors.reach', 'This change gives a manager more than the limit of {cap} reports.', { cap: reporting.cap ?? '?' }), 'error')
      return
    }
    flash(readErrorMessage(error) ?? fallback, 'error')
  }, [load, t])

  const mutate = React.useCallback(async (method: 'PUT' | 'DELETE', body: Record<string, unknown>) => {
    const updatedAt = state?.line?.updatedAt ?? null
    const lockHeaders = method === 'PUT'
      ? buildUpsertOptimisticLockHeader(updatedAt)
      : buildOptimisticLockHeader(updatedAt)
    await runMutation({
      context: { retryLastMutation },
      mutationPayload: { method, ...body },
      operation: () => withScopedApiRequestHeaders(lockHeaders, () =>
        readApiResultOrThrow(REPORTING_LINES_API, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      ),
    })
  }, [retryLastMutation, runMutation, state?.line?.updatedAt])

  const handleSet = React.useCallback(async () => {
    if (!managerDraft) return
    setIsSaving(true)
    try {
      await mutate('PUT', { userId, managerUserId: managerDraft })
      flash(t('access_scopes.reportingLine.saved', 'Manager saved.'), 'success')
      await load()
    } catch (error) {
      reportFailure(error, t('access_scopes.reportingLine.errors.save', 'Could not save the manager.'))
    } finally {
      setIsSaving(false)
    }
  }, [load, managerDraft, mutate, reportFailure, t, userId])

  const handleClear = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('access_scopes.reportingLine.clearConfirm.title', 'Remove manager?'),
      text: t('access_scopes.reportingLine.clearConfirm.text', 'This user will no longer report to the selected manager.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsSaving(true)
    try {
      await mutate('DELETE', { userId })
      flash(t('access_scopes.reportingLine.cleared', 'Manager removed.'), 'success')
      await load()
    } catch (error) {
      reportFailure(error, t('access_scopes.reportingLine.errors.clear', 'Could not remove the manager.'))
    } finally {
      setIsSaving(false)
    }
  }, [confirm, load, mutate, reportFailure, t, userId])

  if (isLoading) return <LoadingMessage label={t('access_scopes.reportingLine.loading', 'Loading reporting line…')} />
  if (loadFailed || !state) return <ErrorMessage label={t('access_scopes.reportingLine.errors.load', 'Could not load the reporting line.')} />

  const { line, reports, reportsTotal, labels } = state
  const ssoManaged = line?.source === 'sso'
  const editable = canManage && !ssoManaged
  const disabled = !editable || isSaving
  const labelOf = (id: string) => labels.get(id) ?? id

  return (
    <div className="space-y-4" data-testid="access-scopes-reporting-line">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label>{t('access_scopes.reportingLine.manager', 'Manager')}</Label>
          {line ? <SourceTag source={line.source} /> : null}
        </div>
        {ssoManaged ? (
          <Alert status="information" data-testid="reporting-line-sso-hint">
            <AlertDescription>
              {t('access_scopes.reportingLine.ssoManaged', 'This manager comes from single sign-on provisioning and is changed in the identity provider.')}
            </AlertDescription>
          </Alert>
        ) : null}
        {editable ? (
          <div className="space-y-2">
            <LookupSinglePicker
              source={userLookupSource}
              value={managerDraft}
              onChange={setManagerDraft}
              placeholder={t('access_scopes.reportingLine.managerPlaceholder', 'Search users')}
              disabled={disabled}
              clearable
            />
            <div className="flex flex-wrap justify-end gap-2">
              {line ? (
                <Button type="button" variant="outline" onClick={() => void handleClear()} disabled={disabled} data-testid="reporting-line-clear">
                  {t('access_scopes.reportingLine.clear', 'Remove manager')}
                </Button>
              ) : null}
              <Button
                type="button"
                onClick={() => void handleSet()}
                disabled={disabled || !managerDraft || managerDraft === line?.managerUserId || managerDraft === userId}
                data-testid="reporting-line-save"
              >
                {t('access_scopes.reportingLine.save', 'Save manager')}
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm" data-testid="reporting-line-manager">
            {line ? labelOf(line.managerUserId) : t('access_scopes.reportingLine.noManager', 'No manager')}
          </p>
        )}
      </div>
      <div className="space-y-2">
        <Label>{t('access_scopes.reportingLine.directReports', 'Direct reports')}</Label>
        {reports.length === 0 ? (
          <EmptyState size="sm" title={t('access_scopes.reportingLine.noReports', 'No direct reports.')} />
        ) : (
          <ul className="space-y-1" data-testid="reporting-line-reports">
            {reports.map((report) => (
              <li key={report.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>{labelOf(report.userId)}</span>
                <SourceTag source={report.source} />
              </li>
            ))}
          </ul>
        )}
        {reportsTotal > reports.length ? (
          <p className="text-xs text-muted-foreground">
            {t('access_scopes.reportingLine.moreReports', 'Showing {shown} of {total} direct reports.', { shown: reports.length, total: reportsTotal })}
          </p>
        ) : null}
      </div>
      {ConfirmDialogElement}
    </div>
  )
}

export default ReportingLineEditor
