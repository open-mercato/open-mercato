"use client"

import * as React from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { LoadingMessage, ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { LeaveScheduledEvents } from '@open-mercato/core/modules/staff/components/LeaveScheduledEvents'
import { LeaveRequestForm, buildLeaveRequestPayload, type LeaveRequestFormValues } from '@open-mercato/core/modules/staff/components/LeaveRequestForm'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { type LeaveRequestRecord, type LeaveRequestsResponse, type NormalizedLeaveRequest, normalizeLeaveRequest, leaveStatusBadgeVariant, formatDateLabel, formatDateRange } from '../../../../lib/leaveRequestHelpers'

export default function StaffLeaveRequestDetailPage({ params }: { params?: { id?: string } }) {
  const id = params?.id
  const t = useT()
  const router = useRouter()
  const pathname = usePathname()
  const scopeVersion = useOrganizationScopeVersion()
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [record, setRecord] = React.useState<NormalizedLeaveRequest | null>(null)
  const [isDeciding, setIsDeciding] = React.useState(false)
  const [decisionComment, setDecisionComment] = React.useState('')
  const [reloadToken, setReloadToken] = React.useState(0)
  const reloadRecord = React.useCallback(() => setReloadToken((token) => token + 1), [])

  React.useEffect(() => {
    if (!id) {
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    const requestId = id
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setError(null)
      setIsNotFound(false)
      try {
        const params = new URLSearchParams({ page: '1', pageSize: '1', ids: requestId })
        const payload = await readApiResultOrThrow<LeaveRequestsResponse>(
          `/api/staff/leave-requests?${params.toString()}`,
          undefined,
          { errorMessage: t('staff.leaveRequests.errors.load', 'Failed to load leave request.') },
        )
        const entry = Array.isArray(payload.items) ? payload.items[0] : null
        if (!entry) {
          if (!cancelled) {
            setIsNotFound(true)
            setRecord(null)
          }
          return
        }
        if (!cancelled) {
          const normalized = normalizeLeaveRequest(entry)
          setRecord(normalized)
          setDecisionComment(normalized.decisionComment ?? '')
        }
      } catch (err) {
        if (!cancelled) {
          if ((err as { status?: number }).status === 404) {
            setIsNotFound(true)
            setRecord(null)
          } else {
            const message = err instanceof Error ? err.message : t('staff.leaveRequests.errors.load', 'Failed to load leave request.')
            setError(message)
            setRecord(null)
          }
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [id, reloadToken, scopeVersion, t])

  const status = record?.status ?? 'pending'
  const memberLabel = record?.member?.displayName ?? null
  const dateSummary = formatDateRange(record?.startDate, record?.endDate)
  const initialValues = React.useMemo<LeaveRequestFormValues>(() => ({
    id: record?.id,
    memberId: record?.memberId ?? null,
    memberLabel,
    startDate: record?.startDate ?? null,
    endDate: record?.endDate ?? null,
    timezone: record?.timezone ?? null,
    unavailabilityReasonEntryId: record?.unavailabilityReasonEntryId ?? null,
    unavailabilityReasonValue: record?.unavailabilityReasonValue ?? null,
    note: record?.note ?? null,
    updatedAt: record?.updatedAt ?? null,
  }), [record, memberLabel])

  const handleSubmit = React.useCallback(async (values: LeaveRequestFormValues) => {
    if (!record?.id) return
    const payload = buildLeaveRequestPayload(values, { id: record.id })
    await updateCrud('staff/leave-requests', payload, {
      errorMessage: t('staff.leaveRequests.form.errors.update', 'Failed to update leave request.'),
    })
    flash(t('staff.leaveRequests.form.flash.updated', 'Leave request updated.'), 'success')
    router.push('/backend/staff/leave-requests')
  }, [record?.id, router, t])

  const handleDecision = React.useCallback(async (action: 'accept' | 'reject') => {
    if (!record?.id || isDeciding || record.status !== 'pending') return
    setIsDeciding(true)
    const endpoint = action === 'accept' ? '/api/staff/leave-requests/accept' : '/api/staff/leave-requests/reject'
    const fallbackError = action === 'accept'
      ? t('staff.leaveRequests.errors.accept', 'Failed to approve leave request.')
      : t('staff.leaveRequests.errors.reject', 'Failed to reject leave request.')
    try {
      await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(record.updatedAt),
        () => apiCallOrThrow(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: record.id, decisionComment: decisionComment || null }),
        }, { errorMessage: fallbackError }),
      )
    } catch (err) {
      if (!surfaceRecordConflict(err, t, { onRefresh: reloadRecord })) {
        flash(err instanceof Error && err.message ? err.message : fallbackError, 'error')
        if ((err as { status?: number })?.status !== 409) reloadRecord()
      }
      return
    } finally {
      setIsDeciding(false)
    }
    flash(
      action === 'accept'
        ? t('staff.leaveRequests.messages.accepted', 'Leave request approved.')
        : t('staff.leaveRequests.messages.rejected', 'Leave request rejected.'),
      'success',
    )
    reloadRecord()
  }, [decisionComment, isDeciding, record?.id, record?.status, record?.updatedAt, reloadRecord, t])

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `staff.leaveRequest` + id
  // explicitly. The resourceKind follows the module's camelCase version-history
  // convention so the held lock matches the leave request's save-time conflict surface.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'staff.leaveRequest',
      resourceId: id || null,
      updatedAt: record?.updatedAt ?? null,
      data: record as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('staff.leaveRequests.form.loading', 'Loading leave request...')} />
        </PageBody>
      </Page>
    )
  }

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('staff.leaveRequests.errors.notFound', 'Leave request not found.')}
            backHref="/backend/staff/leave-requests"
            backLabel={t('staff.leaveRequests.actions.backToList', 'Back to leave requests')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error || !record) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error ?? t('staff.leaveRequests.errors.load', 'Failed to load leave request.')} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <div className="mb-6 space-y-2 rounded-lg border bg-card p-4">
          <div className="flex flex-wrap items-center gap-3">
            <StatusBadge variant={leaveStatusBadgeVariant(status)}>
              {t(`staff.leaveRequests.status.${status}`, status)}
            </StatusBadge>
            {record.decidedAt ? (
              <span className="text-xs text-muted-foreground">
                {t('staff.leaveRequests.decision.at', 'Decision at')} {formatDateLabel(record.decidedAt)}
              </span>
            ) : null}
          </div>
          {memberLabel ? (
            <p className="text-sm text-muted-foreground">
              {t('staff.leaveRequests.detail.member', 'Team member')}: {memberLabel}
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            {t('staff.leaveRequests.detail.dates', 'Dates')}: {dateSummary}
          </p>
        </div>

        {record.member?.userId && record.organizationId && record.startDate && record.endDate ? (
          <LeaveScheduledEvents
            userId={record.member.userId}
            organizationId={record.organizationId}
            startDate={record.startDate}
            endDate={record.endDate}
            timezone={record.timezone}
          />
        ) : null}

        {status === 'pending' ? (
          <div className="mb-6 rounded-lg border bg-card p-4">
            <div className="mb-3 text-sm font-medium">{t('staff.leaveRequests.decision.title', 'Decision')}</div>
            <Textarea
              value={decisionComment}
              onChange={(event) => setDecisionComment(event.target.value)}
              placeholder={t('staff.leaveRequests.decision.placeholder', 'Add a comment (optional)')}
              className="mb-3"
            />
            <div className="flex flex-wrap gap-2">
              <Button disabled={isDeciding} onClick={() => handleDecision('accept')}>
                {t('staff.leaveRequests.actions.accept', 'Approve')}
              </Button>
              <Button variant="destructive" disabled={isDeciding} onClick={() => handleDecision('reject')}>
                {t('staff.leaveRequests.actions.reject', 'Reject')}
              </Button>
            </div>
          </div>
        ) : record.decisionComment ? (
          <div className="mb-6 rounded-lg border bg-card p-4 text-sm text-muted-foreground">
            <div className="mb-1 font-medium text-foreground">{t('staff.leaveRequests.decision.comment', 'Decision comment')}</div>
            <p>{record.decisionComment}</p>
          </div>
        ) : null}

        <LeaveRequestForm
          readOnly={status !== 'pending'}
          title={t('staff.leaveRequests.form.editTitle', 'Leave request')}
          submitLabel={t('staff.leaveRequests.form.actions.save', 'Save')}
          backHref="/backend/staff/leave-requests"
          cancelHref="/backend/staff/leave-requests"
          initialValues={initialValues}
          onSubmit={handleSubmit}
          allowMemberSelect
          memberLabel={memberLabel}
          extraActions={record.id && status === 'pending' ? (
            <SendObjectMessageDialog
              object={{
                entityModule: 'staff',
                entityType: 'leave_request',
                entityId: record.id,
                sourceEntityType: 'staff:leave_request',
                sourceEntityId: record.id,
                previewData: {
                  title: memberLabel || t('staff.leaveRequests.messages.contextTitle', 'Linked leave request'),
                  subtitle: dateSummary || undefined,
                  status: record?.status ?? undefined,
                },
              }}
              viewHref={`/backend/staff/leave-requests/${record.id}`}
              lockedType="staff.leave_request_approval"
              requiredActionConfig={{
                mode: 'required',
                options: [
                  { id: 'approve', label: t('staff.notifications.leaveRequest.actions.approve', 'Approve') },
                  { id: 'reject', label: t('staff.notifications.leaveRequest.actions.reject', 'Reject') },
                ],
              }}
              defaultValues={{
                type: 'staff.leave_request_approval',
                subject: t('staff.leaveRequests.messages.compose.subject', 'Leave request approval needed'),
                body: t('staff.leaveRequests.messages.compose.body', 'Please review this leave request and take action.'),
              }}
            />
          ) : null}
        />
      </PageBody>
    </Page>
  )
}
