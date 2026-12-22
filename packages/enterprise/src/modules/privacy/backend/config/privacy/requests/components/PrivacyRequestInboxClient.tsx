'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { DataExitSubjectCapabilities } from '../../../../../../../lib/data-exit-subject-contract'
import {
  PRIVACY_REQUEST_SOURCES,
  PRIVACY_REQUEST_STATES,
  PRIVACY_REQUESTED_RIGHTS,
  type PrivacyRequestedRight,
} from '../../../../../lib/constants'
import type { PrivacyRequestListRow } from '../../../../../lib/serialize'
import { formatIsoDate, privacyStateBadgeVariant } from '../../../../../lib/uiHelpers'

const intakeFormId = 'privacy-request-intake'

type ListResponse = { items: PrivacyRequestListRow[]; total: number; page: number; pageSize: number; totalPages: number }

export type PrivacyRequestInboxClientProps = {
  initialItems: PrivacyRequestListRow[]
  initialTotal: number
  initialPage?: number
  initialFilters?: { receipt: string; state: string; right: string; source: string }
  pageSize: number
  canIntake: boolean
  capabilities: DataExitSubjectCapabilities
  scopeLabel: 'tenant' | 'organization'
}

export function PrivacyRequestInboxClient({
  initialItems,
  initialTotal,
  initialPage = 1,
  initialFilters = { receipt: '', state: '', right: '', source: '' },
  pageSize,
  canIntake,
  capabilities,
  scopeLabel,
}: PrivacyRequestInboxClientProps) {
  const t = useT()
  const router = useRouter()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: intakeFormId,
    blockedMessage: t('privacy.errors.validation_failed', 'Check the highlighted inputs and try again.'),
  })
  const [items, setItems] = React.useState(initialItems)
  const [total, setTotal] = React.useState(initialTotal)
  const [page, setPage] = React.useState(initialPage)
  const [filters, setFilters] = React.useState(initialFilters)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [intakeOpen, setIntakeOpen] = React.useState(false)
  const intakeTriggerRef = React.useRef<HTMLButtonElement>(null)
  const [form, setForm] = React.useState<{
    requestedRight: PrivacyRequestedRight
    subjectKind: string
    subjectId: string
    controllerRef: string
    receivedAt: string
  }>({ requestedRight: 'access_export', subjectKind: '', subjectId: '', controllerRef: '', receivedAt: '' })
  const [intakeError, setIntakeError] = React.useState<string | null>(null)
  const [submitting, setSubmitting] = React.useState(false)

  const abortRef = React.useRef<AbortController | null>(null)
  const isFirstRender = React.useRef(true)

  const fetchList = React.useCallback(
    async (nextPage: number, nextFilters: typeof filters) => {
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setLoading(true)
      setError(null)
      const qs = new URLSearchParams({ page: String(nextPage), pageSize: String(pageSize) })
      if (nextFilters.receipt.trim()) qs.set('receipt', nextFilters.receipt.trim())
      if (nextFilters.state) qs.set('state', nextFilters.state)
      if (nextFilters.right) qs.set('right', nextFilters.right)
      if (nextFilters.source) qs.set('source', nextFilters.source)
      try {
        const res = await apiCall<ListResponse>(`/api/privacy/requests?${qs.toString()}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (!res.ok || !res.result) {
          setError(t('privacy.errors.validation_failed', 'Check the highlighted inputs and try again.'))
          return
        }
        setItems(res.result.items)
        setTotal(res.result.total)
      } catch {
        if (!controller.signal.aborted) setError(t('privacy.errors.validation_failed', 'Failed to load privacy requests.'))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    },
    [pageSize, t],
  )

  React.useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false
      return
    }
    void fetchList(page, filters)
    return () => abortRef.current?.abort()
  }, [fetchList, page, filters])

  const updateFilter = (key: keyof typeof filters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }))
    setPage(1)
  }

  const handleRecordSubmit = React.useCallback(async () => {
    setIntakeError(null)
    setSubmitting(true)
    const body: Record<string, unknown> = { requestedRight: form.requestedRight }
    if (form.subjectKind.trim() && form.subjectId.trim()) {
      body.subjectRef = { kind: form.subjectKind.trim(), id: form.subjectId.trim() }
    }
    if (form.controllerRef.trim()) body.controllerReference = form.controllerRef.trim()
    if (form.receivedAt.trim()) body.receivedAt = form.receivedAt.trim()
    const key = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `ui-${Date.now()}`
    const fallback = t('privacy.errors.validation_failed', 'Check the highlighted inputs and try again.')
    try {
      await runMutation({
        context: { formId: intakeFormId, entityId: 'privacy:privacy_request', operation: 'create', retryLastMutation },
        mutationPayload: { requestedRight: form.requestedRight },
        headerMode: 'request-local',
        operation: async (requestHeaders) => {
          const headers = new Headers(requestHeaders)
          headers.set('Content-Type', 'application/json')
          headers.set('Idempotency-Key', key)
          headers.set('x-om-privacy-source', 'staff_ui')
          await apiCallOrThrow('/api/privacy/requests', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          }, { errorMessage: fallback, inheritScopedHeaders: false })
        },
        onSuccess: () => {
          setIntakeError(null)
          setIntakeOpen(false)
          setForm({ requestedRight: 'access_export', subjectKind: '', subjectId: '', controllerRef: '', receivedAt: '' })
          setPage(1)
          void fetchList(1, filters)
        },
      })
    } catch (error) {
      setIntakeError(error instanceof Error ? error.message : fallback)
    } finally {
      setSubmitting(false)
    }
  }, [fetchList, filters, form, retryLastMutation, runMutation, t])

  const columns = React.useMemo<ColumnDef<PrivacyRequestListRow>[]>(
    () => [
      {
        accessorKey: 'receipt',
        header: t('privacy.columns.receipt', 'Receipt'),
        cell: ({ row }) => (
          <Link href={`/backend/config/privacy/requests/${row.original.id}`} className="font-mono text-xs font-medium underline">
            {row.original.receipt}
          </Link>
        ),
      },
      {
        accessorKey: 'requestedRight',
        header: t('privacy.columns.right', 'Right'),
        cell: ({ row }) => t(`privacy.rights.${row.original.requestedRight}`, row.original.requestedRight),
      },
      {
        accessorKey: 'source',
        header: t('privacy.columns.source', 'Source'),
        cell: ({ row }) => t(`privacy.sources.${row.original.source}`, row.original.source),
      },
      {
        accessorKey: 'receivedAt',
        header: t('privacy.columns.receivedAt', 'Received'),
        cell: ({ row }) => <span className="text-xs text-muted-foreground">{formatIsoDate(row.original.receivedAt)}</span>,
      },
      {
        accessorKey: 'reviewTargetAt',
        header: t('privacy.columns.reviewTarget', 'Review target'),
        cell: ({ row }) => <span className="text-xs text-muted-foreground">{formatIsoDate(row.original.reviewTargetAt)}</span>,
      },
      {
        accessorKey: 'state',
        header: t('privacy.columns.status', 'Status'),
        cell: ({ row }) => (
          <StatusBadge variant={privacyStateBadgeVariant(row.original.state)} dot>
            {t(`privacy.states.${row.original.state}`, row.original.state)}
          </StatusBadge>
        ),
      },
      {
        accessorKey: 'nextAction',
        header: t('privacy.columns.nextAction', 'Next action'),
        cell: ({ row }) => <span className="text-xs font-medium">{t(`privacy.nextActions.${row.original.nextAction}`, row.original.nextAction)}</span>,
      },
    ],
    [t],
  )

  return (
    <Page>
      <PageBody>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold">{t('privacy.title', 'Privacy requests')}</h1>
            <p className="text-sm text-muted-foreground">
              {t('privacy.description', 'Review data subject access and removal requests, verify subjects, and confirm Data Exit actions.')}{' '}
              <span className="font-medium">
                ({scopeLabel === 'tenant' ? t('privacy.detail.scopeTenantWide', 'Tenant-wide scope') : t('privacy.detail.scopeOrganization', 'Organization scope')})
              </span>
            </p>
          </div>
          {canIntake ? (
            <Button ref={intakeTriggerRef} type="button" onClick={() => setIntakeOpen(true)} data-testid="privacy-record-request-btn">
              {t('privacy.actions.record', 'Record request')}
            </Button>
          ) : null}
        </div>

        {!capabilities.available ? (
          <Alert className="mb-4">
            <AlertDescription>{t('privacy.detail.dataExitUnavailable', 'Data Exit subject service is unavailable.')}</AlertDescription>
          </Alert>
        ) : null}
        {error ? <Alert variant="destructive" className="mb-4"><AlertDescription>{error}</AlertDescription></Alert> : null}

        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Input value={filters.receipt} onChange={(e) => updateFilter('receipt', e.target.value)} placeholder={t('privacy.filters.receiptPlaceholder', 'Search by receipt…')} className="w-60" data-testid="privacy-filter-receipt" />
          <select aria-label={t('privacy.columns.status', 'Status')} value={filters.state} onChange={(e) => updateFilter('state', e.target.value)} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-filter-state">
            <option value="">{t('privacy.filters.allStates', 'All statuses')}</option>
            {PRIVACY_REQUEST_STATES.map((s) => <option key={s} value={s}>{t(`privacy.states.${s}`, s)}</option>)}
          </select>
          <select aria-label={t('privacy.columns.right', 'Right')} value={filters.right} onChange={(e) => updateFilter('right', e.target.value)} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-filter-right">
            <option value="">{t('privacy.filters.allRights', 'All rights')}</option>
            {PRIVACY_REQUESTED_RIGHTS.map((r) => <option key={r} value={r}>{t(`privacy.rights.${r}`, r)}</option>)}
          </select>
          <select aria-label={t('privacy.columns.source', 'Source')} value={filters.source} onChange={(e) => updateFilter('source', e.target.value)} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-filter-source">
            <option value="">{t('privacy.filters.allSources', 'All sources')}</option>
            {PRIVACY_REQUEST_SOURCES.map((src) => <option key={src} value={src}>{t(`privacy.sources.${src}`, src)}</option>)}
          </select>
        </div>

        <DataTable
          columns={columns}
          data={items}
          isLoading={loading}
          onRowClick={(row) => router.push(`/backend/config/privacy/requests/${row.id}`)}
          emptyState={<p className="py-8 text-center text-sm text-muted-foreground">{t('privacy.empty', 'No privacy requests match the current filters.')}</p>}
          pagination={{ page, pageSize, total, totalIsCapped: false, totalPages: Math.max(1, Math.ceil(total / pageSize)), onPageChange: setPage }}
        />

        <Dialog open={intakeOpen} onOpenChange={setIntakeOpen}>
          <DialogContent
            onCloseAutoFocus={(event) => {
              const trigger = intakeTriggerRef.current
              if (trigger?.isConnected) {
                event.preventDefault()
                trigger.focus()
              }
            }}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitting) { e.preventDefault(); void handleRecordSubmit() } }}
          >
            <DialogHeader><DialogTitle>{t('privacy.intake.title', 'Record privacy request')}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{t('privacy.intake.helper', 'Provide a scoped subject reference or an opaque controller reference. Recording a request does not run Data Exit.')}</p>
              {intakeError ? <Alert variant="destructive"><AlertDescription>{intakeError}</AlertDescription></Alert> : null}
              <label className="block text-sm">
                <span className="mb-1 block font-medium">{t('privacy.intake.rightLabel', 'Requested right')}</span>
                <select value={form.requestedRight} onChange={(e) => setForm((p) => ({ ...p, requestedRight: e.target.value as PrivacyRequestedRight }))} className="h-9 w-full rounded-md border bg-background px-2 text-sm" data-testid="privacy-intake-right">
                  <option value="access_export">{t('privacy.rights.access_export', 'Access / export')}</option>
                  <option value="removal">{t('privacy.rights.removal', 'Data removal')}</option>
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{t('privacy.intake.subjectKindLabel', 'Subject kind (optional)')}</span>
                  <Input value={form.subjectKind} onChange={(e) => setForm((p) => ({ ...p, subjectKind: e.target.value }))} placeholder="customers:person" data-testid="privacy-intake-subject-kind" />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">{t('privacy.intake.subjectIdLabel', 'Subject ID (optional)')}</span>
                  <Input value={form.subjectId} onChange={(e) => setForm((p) => ({ ...p, subjectId: e.target.value }))} placeholder="UUID" data-testid="privacy-intake-subject-id" />
                </label>
              </div>
              <label className="block text-sm">
                <span className="mb-1 block font-medium">{t('privacy.intake.controllerRefLabel', 'Controller reference (optional)')}</span>
                <Input value={form.controllerRef} onChange={(e) => setForm((p) => ({ ...p, controllerRef: e.target.value }))} placeholder="TICKET-2026-001" data-testid="privacy-intake-controller-ref" />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block font-medium">{t('privacy.intake.receivedAtLabel', 'Channel receipt time (optional ISO)')}</span>
                <Input value={form.receivedAt} onChange={(e) => setForm((p) => ({ ...p, receivedAt: e.target.value }))} placeholder="2026-12-10T10:00:00Z" data-testid="privacy-intake-received-at" />
              </label>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setIntakeOpen(false)}>{t('privacy.actions.cancel', 'Cancel')}</Button>
              <Button type="button" disabled={submitting} onClick={() => void handleRecordSubmit()} data-testid="privacy-intake-submit">{t('privacy.actions.submit', 'Submit')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </PageBody>
    </Page>
  )
}
