"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowLeft, Check, CircleAlert, Info, Minus, Paperclip, RefreshCw, ShieldCheck, Trash2, TriangleAlert, X } from 'lucide-react'
import { replaceWithPageReload } from '@open-mercato/core/modules/portal/lib/navigation'
import { useLocale, useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isPortalEvidenceEditableStatus } from '@open-mercato/core/modules/warranty_claims/data/constants'
import { localizeDictionaryLabel } from '@open-mercato/core/modules/warranty_claims/lib/dictionaryLabels'
import { formatQuantity } from '@open-mercato/core/modules/warranty_claims/lib/quantity'
import {
  ATTACHMENT_ACCEPT_TYPES,
  validateAttachmentFile,
} from '@open-mercato/core/modules/warranty_claims/lib/portalAttachmentValidation'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { PortalEmptyState } from '@open-mercato/ui/portal/components/PortalEmptyState'
import { usePortalAppEvent } from '@open-mercato/ui/portal/hooks/usePortalAppEvent'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'
import { usePortalLiveRefetch } from '@open-mercato/ui/portal/hooks/usePortalLiveRefetch'

type Props = { params: { orgSlug: string; id: string } }

type PortalClaimLine = {
  id: string
  lineNo: number
  sku: string | null
  productName: string | null
  serialNumber: string | null
  faultCode: string | null
  faultDescription: string | null
  qtyClaimed: string
  qtyApproved: string | null
  lineStatus: string
  disposition: string | null
  creditAmount: string | null
}

type PortalClaim = {
  id: string
  claimNumber: string
  claimType: string
  status: string
  priority: string
  orderId: string | null
  orderNumber: string | null
  reasonCode: string | null
  rejectionReasonCode: string | null
  rejectionReasonLabel?: string | null
  resolutionSummary: string | null
  submittedAt: string | null
  resolvedAt: string | null
  closedAt: string | null
  createdAt: string | null
  updatedAt: string | null
  lines: PortalClaimLine[]
}

type PortalClaimEvent = {
  id: string
  kind: string
  body: string | null
  payload: Record<string, unknown> | null
  actorCustomerId: string | null
  createdAt: string | null
}

type PortalAttachment = {
  id: string
  url: string
  downloadUrl: string
  fileName: string
  fileSize: number
  mimeType: string | null
  thumbnailUrl: string
  createdAt: string | null
}

type ClaimResponse = { item: PortalClaim }
type StatusTransition = Pick<PortalClaimEvent, 'kind' | 'payload' | 'createdAt'>
type EventResponse = { items: PortalClaimEvent[]; nextCursor?: string | null; endingTransitions?: StatusTransition[] }
type AttachmentResponse = { items: PortalAttachment[] }
type MutationOkResponse = { ok: boolean; error?: string }
type UploadResponse = MutationOkResponse & { item?: PortalAttachment }
type ClaimActionResponse = MutationOkResponse & { claimId?: string; status?: string }
type PortalOption = { value: string; label: string }
type PortalOptionsResponse = { ok: boolean; result?: { reasons: PortalOption[] } }

type PortalClaimAction = 'submit' | 'withdraw'

type TrackerStepState = 'complete' | 'current' | 'pending' | 'ended' | 'closed'

type TrackerStep = {
  id: string
  title: string
  description: string | null
  outcomeLabel: string | null
  state: TrackerStepState
  dateLabel: string | null
}

type ClaimEnding = {
  outcome: 'rejected' | 'cancelled' | 'closed'
  endedAt: string | null
  stoppedAtStatus: string | null
}

type BannerTone = 'info' | 'success' | 'warning' | 'error'

type BannerContent = {
  message: string
  details: string[]
}

type ActivityEntry = {
  id: string
  title: string
  description: string
  createdAt: string | null
  href?: string
  attachment?: PortalAttachment
}

const TRACKER_STEP_KEYS = ['received', 'review', 'decision', 'return', 'resolved'] as const

const STATUS_STEP_INDEX: Record<string, number> = {
  draft: 0,
  submitted: 1,
  in_review: 1,
  info_requested: 1,
  rejected: 2,
  cancelled: 2,
  approved: 3,
  awaiting_return: 3,
  received: 4,
  inspecting: 4,
  resolved: 5,
  closed: 5,
}

const LINE_STATUS_DOT_CLASSES: Record<string, string> = {
  pending: 'bg-status-neutral-icon',
  approved: 'bg-status-success-icon',
  rejected: 'bg-status-error-icon',
  received: 'bg-status-info-icon',
  inspected: 'bg-status-info-icon',
  resolved: 'bg-status-success-icon',
}

const BANNER_TONE_CLASSES: Record<BannerTone, { wrapper: string; text: string; icon: string }> = {
  info: {
    wrapper: 'bg-status-info-bg',
    text: 'text-status-info-text',
    icon: 'text-status-info-icon',
  },
  success: {
    wrapper: 'bg-status-success-bg',
    text: 'text-status-success-text',
    icon: 'text-status-success-icon',
  },
  warning: {
    wrapper: 'bg-status-warning-bg',
    text: 'text-status-warning-text',
    icon: 'text-status-warning-icon',
  },
  error: {
    wrapper: 'bg-status-error-bg',
    text: 'text-status-error-text',
    icon: 'text-status-error-icon',
  },
}

function findLastStatusChange(
  events: StatusTransition[],
  toStatus: string,
): { from: string | null; createdAt: string | null } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'status_changed' || event.payload?.to !== toStatus) continue
    return {
      from: typeof event.payload?.from === 'string' ? event.payload.from : null,
      createdAt: event.createdAt,
    }
  }
  return null
}

function resolveClaimEnding(claim: PortalClaim, events: StatusTransition[]): ClaimEnding | null {
  if (claim.status === 'cancelled') {
    const cancellation = findLastStatusChange(events, 'cancelled')
    return {
      outcome: 'cancelled',
      endedAt: cancellation?.createdAt ?? null,
      stoppedAtStatus: cancellation?.from ?? null,
    }
  }
  const closure = claim.status === 'closed' ? findLastStatusChange(events, 'closed') : null
  const closureOrigin = closure && (
    !claim.closedAt || (closure.createdAt && Date.parse(closure.createdAt) >= Date.parse(claim.closedAt))
  ) ? closure.from : null
  if (claim.status === 'closed' && closureOrigin !== 'rejected' && closureOrigin !== 'resolved') {
    return { outcome: 'closed', endedAt: claim.closedAt, stoppedAtStatus: null }
  }
  if (claim.status === 'rejected' || closureOrigin === 'rejected') {
    return {
      outcome: 'rejected',
      endedAt: findLastStatusChange(events, 'rejected')?.createdAt ?? null,
      stoppedAtStatus: null,
    }
  }
  return null
}

function bannerTone(status: string, ending: ClaimEnding | null): BannerTone {
  if (ending?.outcome === 'closed') return 'info'
  if (ending) return 'error'
  if (status === 'info_requested') return 'warning'
  if (status === 'approved' || status === 'resolved' || status === 'closed') return 'success'
  return 'info'
}

function bannerContent(claim: PortalClaim, ending: ClaimEnding | null, t: TranslateFn): BannerContent {
  if (ending?.outcome === 'rejected') {
    const reason = claim.rejectionReasonCode
      ? localizeDictionaryLabel(t, 'rejection', claim.rejectionReasonCode, claim.rejectionReasonLabel || claim.rejectionReasonCode)
      : null
    return {
      message: t('warranty_claims.portal.detail.terminal.rejected'),
      details: [
        reason ? t('warranty_claims.portal.tracker.banner.rejectionReason', { reason }) : null,
        claim.resolutionSummary,
      ].filter((detail): detail is string => Boolean(detail)),
    }
  }
  if (ending?.outcome === 'cancelled') {
    return { message: t('warranty_claims.portal.detail.terminal.cancelled'), details: [] }
  }
  if (ending?.outcome === 'closed') {
    return {
      message: t('warranty_claims.portal.detail.terminal.closed'),
      details: claim.resolutionSummary ? [claim.resolutionSummary] : [],
    }
  }
  switch (claim.status) {
    case 'draft':
      return { message: t('warranty_claims.portal.tracker.banner.draft'), details: [] }
    case 'info_requested':
      return { message: t('warranty_claims.portal.tracker.banner.infoRequested'), details: [] }
    case 'approved':
      return { message: t('warranty_claims.portal.tracker.banner.approved'), details: [] }
    case 'awaiting_return':
      return { message: t('warranty_claims.portal.tracker.banner.awaitingReturn'), details: [] }
    case 'received':
    case 'inspecting':
      return { message: t('warranty_claims.portal.tracker.banner.goodsFlow'), details: [] }
    case 'resolved':
    case 'closed':
      return { message: claim.resolutionSummary ?? t('warranty_claims.portal.tracker.banner.resolved'), details: [] }
    default:
      return { message: t('warranty_claims.portal.tracker.banner.review'), details: [] }
  }
}

function formatShortDate(value: string | null, locale: string): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(locale || undefined, { month: 'short', day: 'numeric', timeZone: resolveDisplayTimeZone() }).format(date)
}

function formatLongDate(value: string | null, locale: string): string | null {
  if (!value) return null
  return formatDisplayDate(value, locale || undefined)
}

function buildEndedTrackerSteps(claim: PortalClaim, ending: ClaimEnding, t: TranslateFn, locale: string): TrackerStep[] {
  const rejected = ending.outcome === 'rejected'
  const completedCount = rejected
    ? STATUS_STEP_INDEX.rejected
    : ending.stoppedAtStatus !== null && ending.stoppedAtStatus in STATUS_STEP_INDEX
      ? STATUS_STEP_INDEX[ending.stoppedAtStatus]
      : claim.submittedAt ? 1 : 0
  const completedSteps: TrackerStep[] = TRACKER_STEP_KEYS.slice(0, completedCount).map((key, index) => ({
    id: key,
    title: t(`warranty_claims.portal.tracker.step.${key}.title`),
    description: t(`warranty_claims.portal.tracker.step.${key}.description`),
    outcomeLabel: null,
    state: 'complete',
    dateLabel: index === 0 ? formatShortDate(claim.submittedAt, locale) : null,
  }))
  const endingStep: TrackerStep = rejected
    ? {
        id: 'decision',
        title: t('warranty_claims.portal.tracker.step.decision.title'),
        description: null,
        outcomeLabel: t('warranty_claims.status.rejected'),
        state: 'ended',
        dateLabel: formatShortDate(ending.endedAt, locale),
      }
    : {
        id: ending.outcome,
        title: t(`warranty_claims.status.${ending.outcome}`),
        description: null,
        outcomeLabel: null,
        state: ending.outcome === 'closed' ? 'closed' : 'ended',
        dateLabel: formatShortDate(ending.endedAt, locale),
      }
  return [...completedSteps, endingStep]
}

function buildTrackerSteps(claim: PortalClaim, ending: ClaimEnding | null, t: TranslateFn, locale: string): TrackerStep[] {
  if (ending) return buildEndedTrackerSteps(claim, ending, t, locale)
  const currentIndex = STATUS_STEP_INDEX[claim.status] ?? 1
  const terminalComplete = claim.status === 'resolved' || claim.status === 'closed'
  return TRACKER_STEP_KEYS.map((key, index) => {
    const state: TrackerStepState = index < currentIndex || (terminalComplete && index === currentIndex)
      ? 'complete'
      : index === currentIndex
        ? 'current'
        : 'pending'
    let dateLabel: string | null = null
    if (index === 0 && state === 'complete') dateLabel = formatShortDate(claim.submittedAt, locale)
    if (index === TRACKER_STEP_KEYS.length - 1 && state === 'complete') {
      dateLabel = formatShortDate(
        claim.status === 'closed'
          ? claim.closedAt ?? claim.resolvedAt
          : claim.resolvedAt ?? claim.closedAt,
        locale,
      )
    }
    if (state === 'current') dateLabel = t('warranty_claims.portal.tracker.step.now')
    return {
      id: key,
      title: t(`warranty_claims.portal.tracker.step.${key}.title`),
      description: t(`warranty_claims.portal.tracker.step.${key}.description`),
      outcomeLabel: null,
      state,
      dateLabel,
    }
  })
}

function displayedLineStatus(lineStatus: string, ending: ClaimEnding | null): { status: string; labelKey: string } {
  if (lineStatus === 'pending' && ending?.outcome === 'rejected') {
    return { status: 'rejected', labelKey: 'warranty_claims.lineStatus.rejected' }
  }
  if (lineStatus === 'pending' && (ending?.outcome === 'cancelled' || ending?.outcome === 'closed')) {
    return { status: ending.outcome, labelKey: `warranty_claims.status.${ending.outcome}` }
  }
  return { status: lineStatus, labelKey: `warranty_claims.lineStatus.${lineStatus}` }
}

function buildClaimTitle(claim: PortalClaim, reasonOptions: PortalOption[], t: TranslateFn): string {
  const typeLabel = t(`warranty_claims.claimType.${claim.claimType}`)
  if (claim.reasonCode) {
    const reasonCode = claim.reasonCode
    const dictionaryLabel = reasonOptions.find((option) => option.value === reasonCode)?.label ?? reasonCode
    const reasonLabel = localizeDictionaryLabel(t, 'reason', reasonCode, dictionaryLabel)
    return t('warranty_claims.portal.tracker.titleWithReason', { reason: reasonLabel, type: typeLabel })
  }
  return t('warranty_claims.portal.tracker.titleFallback', { type: typeLabel })
}

function buildClaimSubtitle(claim: PortalClaim, t: TranslateFn, locale: string): string {
  if (claim.status === 'draft') {
    const created = formatLongDate(claim.createdAt, locale)
    return created
      ? t('warranty_claims.portal.tracker.draftCreated', { date: created })
      : t('warranty_claims.portal.detail.notSubmitted')
  }
  const submitted = formatLongDate(claim.submittedAt, locale) ?? formatLongDate(claim.createdAt, locale)
  if (!submitted) return t('warranty_claims.portal.value.notAvailable')
  if (claim.orderNumber) {
    return t('warranty_claims.portal.tracker.submittedFromOrder', { date: submitted, order: claim.orderNumber })
  }
  return t('warranty_claims.portal.tracker.submittedOn', { date: submitted })
}

function formatEventBody(event: PortalClaimEvent, t: TranslateFn): string {
  if (event.body) return event.body
  const payload = event.payload
  const from = typeof payload?.from === 'string' ? payload.from : null
  const to = typeof payload?.to === 'string' ? payload.to : null
  if (from && to) {
    return t('warranty_claims.portal.event.transition', {
      from: t(`warranty_claims.status.${from}`),
      to: t(`warranty_claims.status.${to}`),
    })
  }
  return t('warranty_claims.portal.event.noDetails')
}

function eventTitle(event: PortalClaimEvent, t: TranslateFn): string {
  if (event.kind === 'comment') {
    return event.actorCustomerId
      ? t('warranty_claims.portal.tracker.event.youReplied')
      : t('warranty_claims.portal.tracker.event.teamReplied')
  }
  return t(`warranty_claims.portal.event.${event.kind}`)
}

function buildActivityEntries(
  events: PortalClaimEvent[],
  attachments: PortalAttachment[],
  t: TranslateFn,
): ActivityEntry[] {
  const eventEntries: ActivityEntry[] = events.map((event) => ({
    id: `event-${event.id}`,
    title: eventTitle(event, t),
    description: formatEventBody(event, t),
    createdAt: event.createdAt,
  }))
  const attachmentEntries: ActivityEntry[] = attachments.map((attachment) => ({
    id: `attachment-${attachment.id}`,
    title: t('warranty_claims.portal.tracker.event.attachmentAdded'),
    description: attachment.fileName,
    createdAt: attachment.createdAt,
    href: attachment.downloadUrl,
    attachment,
  }))
  return [...eventEntries, ...attachmentEntries].sort((left, right) => {
    const leftTime = left.createdAt ? new Date(left.createdAt).getTime() : 0
    const rightTime = right.createdAt ? new Date(right.createdAt).getTime() : 0
    return rightTime - leftTime
  })
}

function LineStatusBadge({ lineStatus, ending, t }: { lineStatus: string; ending: ClaimEnding | null; t: TranslateFn }) {
  const displayed = displayedLineStatus(lineStatus, ending)
  return (
    <div
      className="flex shrink-0 items-center gap-2 rounded-sm border border-border bg-background px-2 py-1"
      data-claim-line-status={displayed.status}
    >
      <span
        className={`size-2 shrink-0 rounded-full ${LINE_STATUS_DOT_CLASSES[displayed.status] ?? 'bg-status-neutral-icon'}`}
        aria-hidden="true"
      />
      <span className="text-xs font-medium text-foreground">
        {t(displayed.labelKey)}
      </span>
    </div>
  )
}

const DETAIL_MUTATION_CONTEXT_ID = 'warranty_claims.portal.claim.detail'

const SECTION_CLASS = 'flex w-full flex-col gap-3 border-t border-border px-6 pb-6 pt-5'
const SECTION_HEADING_CLASS = 'text-sm font-semibold text-foreground'
const DARK_BUTTON_CLASS = 'rounded-md px-3 py-2 text-sm font-medium'

export default function WarrantyClaimPortalDetailPage({ params }: Props) {
  const t = useT()
  const locale = useLocale()
  const { auth } = usePortalContext()
  const { user, loading } = auth
  const canManage = hasFeature(auth.resolvedFeatures, 'portal.warranty_claims.manage')
  const guardedMutation = useGuardedMutation<Record<string, unknown>>({
    contextId: DETAIL_MUTATION_CONTEXT_ID,
    blockedMessage: t('warranty_claims.portal.detail.blocked'),
  })
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [claim, setClaim] = React.useState<PortalClaim | null>(null)
  const [timeline, setTimeline] = React.useState<EventResponse>({ items: [] })
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const [attachments, setAttachments] = React.useState<PortalAttachment[]>([])
  const [reasonOptions, setReasonOptions] = React.useState<PortalOption[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [notFound, setNotFound] = React.useState(false)
  const [comment, setComment] = React.useState('')
  const [commentSubmitting, setCommentSubmitting] = React.useState(false)
  const [fileInputKey, setFileInputKey] = React.useState(0)
  const [uploading, setUploading] = React.useState(false)
  const [attachmentMutationId, setAttachmentMutationId] = React.useState<string | null>(null)
  const [claimAction, setClaimAction] = React.useState<PortalClaimAction | null>(null)
  const [actionSubmitting, setActionSubmitting] = React.useState(false)
  const claimActionTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const replacementInputRef = React.useRef<HTMLInputElement | null>(null)
  const replacementTargetRef = React.useRef<PortalAttachment | null>(null)
  const claimRequestSequenceRef = React.useRef(0)
  const eventsRequestSequenceRef = React.useRef(0)
  const canEditEvidence = canManage && isPortalEvidenceEditableStatus(claim?.status)

  // Leaving an authenticated page for the login page crosses the public/authenticated
  // boundary, so it must be a full page load — see `replaceWithPageReload`.
  React.useEffect(() => {
    if (!loading && !user) {
      replaceWithPageReload(`/${params.orgSlug}/portal/login`)
    }
  }, [loading, user, params.orgSlug])

  const refreshEvents = React.useCallback(async (claimId: string, cursor?: string) => {
    const requestSequence = ++eventsRequestSequenceRef.current
    setLoadingOlder(!!cursor)
    try {
      const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const { ok, result } = await apiCall<EventResponse>(
        `/api/warranty_claims/portal/events?claimId=${encodeURIComponent(claimId)}&pageSize=50${suffix}`,
      )
      if (requestSequence !== eventsRequestSequenceRef.current) return
      if (!ok || !result) {
        if (cursor) flash(t('warranty_claims.detail.error.loadEvents'), 'error')
        return
      }
      setTimeline((current) => cursor
        ? { ...current, items: [...result.items, ...current.items], nextCursor: result.nextCursor }
        : result)
    } catch (error) {
      if (requestSequence !== eventsRequestSequenceRef.current) return
      if (!cursor) throw error
      reportTelemetryError(error, { module: 'warranty_claims', code: 'warranty_claims.portal_older_events_load_failed' })
      flash(t('warranty_claims.detail.error.loadEvents'), 'error')
    } finally {
      if (cursor && requestSequence === eventsRequestSequenceRef.current) setLoadingOlder(false)
    }
  }, [t])

  const refreshAttachments = React.useCallback(async (claimId: string) => {
    const result = await apiCall<AttachmentResponse>(`/api/warranty_claims/portal/attachments?claimId=${encodeURIComponent(claimId)}`)
    if (result.ok && result.result) setAttachments(result.result.items)
  }, [])

  const loadClaim = React.useCallback(async (showLoading = true) => {
    const requestSequence = ++claimRequestSequenceRef.current
    if (showLoading) setIsLoading(true)
    setError(null)
    setNotFound(false)
    try {
      const detail = await apiCall<ClaimResponse>(`/api/warranty_claims/portal/claims/${encodeURIComponent(params.id)}`)
      if (requestSequence !== claimRequestSequenceRef.current) return
      if (detail.status === 404) {
        setClaim(null)
        setNotFound(true)
        return
      }
      if (!detail.ok || !detail.result) {
        setError(t('warranty_claims.portal.detail.loadError'))
        return
      }
      setClaim(detail.result.item)
      await Promise.all([
        refreshEvents(detail.result.item.id),
        refreshAttachments(detail.result.item.id),
      ])
    } catch {
      if (requestSequence === claimRequestSequenceRef.current) {
        setError(t('warranty_claims.portal.detail.loadError'))
      }
    } finally {
      if (requestSequence === claimRequestSequenceRef.current) setIsLoading(false)
    }
  }, [params.id, refreshAttachments, refreshEvents, t])

  React.useEffect(() => {
    if (user) void loadClaim()
  }, [loadClaim, user])

  usePortalLiveRefetch(
    'warranty_claims.claim.portal_status_changed',
    () => {
      if (user) void loadClaim(false)
    },
    { filter: (event) => event.payload.claimId === params.id },
  )

  usePortalAppEvent('warranty_claims.claim.comment_added', (event) => {
    if (!user || event.payload.claimId !== params.id) return
    void refreshEvents(params.id).catch((error) => {
      reportTelemetryError(error, {
        module: 'warranty_claims',
        code: 'warranty_claims.portal_timeline_refresh_failed',
        attributes: { claimId: params.id },
      })
      setError(t('warranty_claims.portal.detail.loadError'))
    })
  })

  React.useEffect(() => {
    if (!user) return
    let cancelled = false
    apiCall<PortalOptionsResponse>('/api/warranty_claims/portal/options')
      .then((result) => {
        if (cancelled) return
        setReasonOptions(result.result?.ok ? result.result.result?.reasons ?? [] : [])
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [user])

  const submitComment = React.useCallback(async () => {
    if (!claim || !canManage || commentSubmitting) return
    const body = comment.trim()
    if (!body) return
    setCommentSubmitting(true)
    setError(null)
    try {
      const result = await guardedMutation.runMutation({
        operation: () => apiCall<MutationOkResponse>('/api/warranty_claims/portal/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ claimId: claim.id, body }),
        }),
        context: {
          moduleId: 'warranty_claims',
          entityId: 'warranty_claims.claim_event',
          operation: 'portal_comment',
          claimId: claim.id,
          formId: DETAIL_MUTATION_CONTEXT_ID,
          resourceKind: 'warranty_claims.claim_event',
          resourceId: claim.id,
          retryLastMutation: guardedMutation.retryLastMutation,
        },
        mutationPayload: { claimId: claim.id, body },
      })
      if (!result.ok || !result.result?.ok) {
        setError(t('warranty_claims.portal.detail.commentError'))
        return
      }
      setComment('')
      flash(t('warranty_claims.portal.detail.commentSuccess'), 'success')
      await loadClaim(false)
    } catch {
      setError(t('warranty_claims.portal.detail.commentError'))
    } finally {
      setCommentSubmitting(false)
    }
  }, [canManage, claim, comment, commentSubmitting, guardedMutation, loadClaim, t])

  const uploadAttachment = React.useCallback(async (file: File, replacementTarget?: PortalAttachment) => {
    if (!claim || !canManage || (replacementTarget && !canEditEvidence) || uploading) return
    const validationError = await validateAttachmentFile(file, t)
    if (validationError) {
      setError(validationError)
      flash(validationError, 'error')
      return
    }
    setUploading(true)
    setAttachmentMutationId(replacementTarget?.id ?? 'new')
    setError(null)
    try {
      const form = new FormData()
      form.set('claimId', claim.id)
      form.set('file', file)
      if (replacementTarget) form.set('attachmentId', replacementTarget.id)
      const result = await guardedMutation.runMutation({
        operation: () => apiCall<UploadResponse>('/api/warranty_claims/portal/attachments', {
          method: replacementTarget ? 'PUT' : 'POST',
          credentials: 'include',
          body: form,
        }),
        context: {
          moduleId: 'warranty_claims',
          entityId: 'attachments.attachment',
          operation: replacementTarget ? 'portal_attachment_replace' : 'portal_attachment_upload',
          claimId: claim.id,
          formId: DETAIL_MUTATION_CONTEXT_ID,
          resourceKind: 'attachments.attachment',
          resourceId: replacementTarget?.id ?? claim.id,
          retryLastMutation: guardedMutation.retryLastMutation,
        },
        mutationPayload: {
          claimId: claim.id,
          attachmentId: replacementTarget?.id,
          fileName: file.name,
          fileSize: file.size,
        },
      })
      if (!result.ok || !result.result?.ok) {
        setError(replacementTarget
          ? t('warranty_claims.portal.detail.attachmentReplaceError', 'Attachment replacement failed.')
          : t('warranty_claims.portal.detail.attachmentError'))
        return
      }
      flash(
        replacementTarget
          ? t('warranty_claims.portal.detail.attachmentReplaceSuccess', 'Attachment replaced.')
          : t('warranty_claims.portal.detail.attachmentSuccess'),
        'success',
      )
      await refreshAttachments(claim.id)
    } catch {
      setError(replacementTarget
        ? t('warranty_claims.portal.detail.attachmentReplaceError', 'Attachment replacement failed.')
        : t('warranty_claims.portal.detail.attachmentError'))
    } finally {
      setUploading(false)
      setAttachmentMutationId(null)
      setFileInputKey((current) => current + 1)
    }
  }, [canEditEvidence, canManage, claim, guardedMutation, refreshAttachments, t, uploading])

  const deleteAttachment = React.useCallback(async (attachment: PortalAttachment) => {
    if (!claim || !canEditEvidence || uploading) return
    const confirmed = await confirm({
      title: t('warranty_claims.portal.detail.attachmentDelete', 'Delete attachment'),
      text: t(
        'warranty_claims.portal.detail.attachmentDeleteConfirm',
        'Delete "{name}"? This action cannot be undone.',
        { name: attachment.fileName },
      ),
      confirmText: t('warranty_claims.portal.detail.attachmentDelete', 'Delete attachment'),
      cancelText: t('warranty_claims.portal.detail.dialogCancel', 'Cancel'),
      variant: 'destructive',
    })
    if (!confirmed) return
    setUploading(true)
    setAttachmentMutationId(attachment.id)
    setError(null)
    try {
      const result = await guardedMutation.runMutation({
        operation: () => apiCall<MutationOkResponse>(
          `/api/warranty_claims/portal/attachments?attachmentId=${encodeURIComponent(attachment.id)}`,
          { method: 'DELETE', credentials: 'include' },
        ),
        context: {
          moduleId: 'warranty_claims',
          entityId: 'attachments.attachment',
          operation: 'portal_attachment_delete',
          claimId: claim.id,
          formId: DETAIL_MUTATION_CONTEXT_ID,
          resourceKind: 'attachments.attachment',
          resourceId: attachment.id,
          retryLastMutation: guardedMutation.retryLastMutation,
        },
        mutationPayload: { claimId: claim.id, attachmentId: attachment.id },
      })
      if (!result.ok || !result.result?.ok) {
        setError(t('warranty_claims.portal.detail.attachmentDeleteError', 'Attachment deletion failed.'))
        return
      }
      flash(t('warranty_claims.portal.detail.attachmentDeleteSuccess', 'Attachment deleted.'), 'success')
      await refreshAttachments(claim.id)
    } catch {
      setError(t('warranty_claims.portal.detail.attachmentDeleteError', 'Attachment deletion failed.'))
    } finally {
      setUploading(false)
      setAttachmentMutationId(null)
    }
  }, [canEditEvidence, claim, confirm, guardedMutation, refreshAttachments, t, uploading])

  const requestAttachmentReplacement = React.useCallback((attachment: PortalAttachment) => {
    if (!canEditEvidence || uploading) return
    replacementTargetRef.current = attachment
    replacementInputRef.current?.click()
  }, [canEditEvidence, uploading])

  const runClaimAction = React.useCallback(async (action: PortalClaimAction) => {
    if (!claim || !canManage || commentSubmitting || uploading || actionSubmitting) return
    setActionSubmitting(true)
    setError(null)
    try {
      const endpoint = `/api/warranty_claims/portal/claims/${encodeURIComponent(claim.id)}/${action}`
      const result = await guardedMutation.runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(claim.updatedAt),
          () => apiCall<ClaimActionResponse>(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({}),
          }),
        ),
        context: {
          moduleId: 'warranty_claims',
          entityId: 'warranty_claims.claim',
          operation: action === 'submit' ? 'portal_submit' : 'portal_withdraw',
          mutationSurface: 'customer_portal',
          claimId: claim.id,
          formId: DETAIL_MUTATION_CONTEXT_ID,
          resourceKind: 'warranty_claims.claim',
          resourceId: claim.id,
          retryLastMutation: guardedMutation.retryLastMutation,
        },
        mutationPayload: { claimId: claim.id, action },
      })
      if (!result.ok || !result.result?.ok) {
        const message = result.status === 409
          ? t('warranty_claims.portal.detail.actionConflict', 'This claim changed in the meantime. It has been reloaded — please try again.')
          : action === 'submit'
            ? t('warranty_claims.portal.detail.submitError', 'The claim could not be submitted.')
            : t('warranty_claims.portal.detail.withdrawError', 'The claim could not be withdrawn.')
        setError(message)
        flash(message, 'error')
        if (result.status === 409) {
          setClaimAction(null)
          await loadClaim()
        }
        return
      }
      setClaimAction(null)
      flash(
        action === 'submit'
          ? t('warranty_claims.portal.detail.submitSuccess', 'Your claim has been submitted.')
          : t('warranty_claims.portal.detail.withdrawSuccess', 'Your claim has been withdrawn.'),
        'success',
      )
      await loadClaim()
    } catch {
      const message = action === 'submit'
        ? t('warranty_claims.portal.detail.submitError', 'The claim could not be submitted.')
        : t('warranty_claims.portal.detail.withdrawError', 'The claim could not be withdrawn.')
      setError(message)
      flash(message, 'error')
    } finally {
      setActionSubmitting(false)
    }
  }, [actionSubmitting, canManage, claim, commentSubmitting, guardedMutation, loadClaim, t, uploading])

  const handleSelectedFileChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null
    if (!file) return
    void uploadAttachment(file)
  }, [uploadAttachment])

  const handleReplacementFileChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const replacementTarget = replacementTargetRef.current
    replacementTargetRef.current = null
    const file = event.target.files?.[0] ?? null
    event.target.value = ''
    if (!replacementTarget || !file) return
    void uploadAttachment(file, replacementTarget)
  }, [uploadAttachment])

  const handleCommentSubmit = React.useCallback((event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitComment()
  }, [submitComment])

  const handleCommentKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void submitComment()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setComment('')
    }
  }, [submitComment])

  if (loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (!user) return null

  if (isLoading) {
    return <LoadingMessage label={t('warranty_claims.portal.detail.loading')} />
  }

  if (notFound) {
    return (
      <PortalEmptyState
        icon={<ShieldCheck className="size-5" />}
        title={t('warranty_claims.portal.detail.notFoundTitle')}
        description={t('warranty_claims.portal.detail.notFoundDescription')}
        action={
          <Button asChild>
            <Link href={`/${params.orgSlug}/portal/claims`}>
              <ArrowLeft className="size-4" aria-hidden="true" />
              {t('warranty_claims.portal.detail.back')}
            </Link>
          </Button>
        }
      />
    )
  }

  if (!claim) {
    return <ErrorMessage label={error ?? t('warranty_claims.portal.detail.loadError')} />
  }

  const ending = resolveClaimEnding(claim, timeline.endingTransitions ?? timeline.items)
  const trackerSteps = buildTrackerSteps(claim, ending, t, locale)
  const isDraft = claim.status === 'draft'
  const canWithdraw = claim.status === 'draft' || claim.status === 'submitted'
  const tone = bannerTone(claim.status, ending)
  const banner = bannerContent(claim, ending, t)
  const toneClasses = BANNER_TONE_CLASSES[tone]
  const BannerIcon = tone === 'error' ? CircleAlert : tone === 'warning' ? TriangleAlert : Info
  const activityEntries = buildActivityEntries(timeline.items, attachments, t)

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <Link
        href={`/${params.orgSlug}/portal/claims`}
        className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        {'←'}  {t('warranty_claims.portal.listTitle')}
      </Link>

      {error ? <ErrorMessage label={error} /> : null}

      <div className="w-full overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex w-full flex-col gap-3 px-6 pb-5 pt-6">
          <div className="flex w-full flex-wrap items-center gap-2">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-sm border border-border bg-background px-3 py-1">
              <span className="text-xs font-medium text-muted-foreground">
                {t(`warranty_claims.claimType.${claim.claimType}`)}
              </span>
              <span className="text-sm font-semibold text-foreground">
                {claim.claimNumber}
              </span>
            </div>
            <div className="min-w-px flex-1" />
            {canManage && isDraft ? (
              <Button
                type="button"
                size="sm"
                className={DARK_BUTTON_CLASS}
                onClick={(event) => {
                  claimActionTriggerRef.current = event.currentTarget
                  setClaimAction('submit')
                }}
                disabled={actionSubmitting || commentSubmitting || uploading}
              >
                {t('warranty_claims.portal.submit')}
              </Button>
            ) : null}
            {canManage && canWithdraw ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="rounded-md px-3 py-2 text-sm font-medium"
                onClick={(event) => {
                  claimActionTriggerRef.current = event.currentTarget
                  setClaimAction('withdraw')
                }}
                disabled={actionSubmitting || commentSubmitting || uploading}
              >
                {t('warranty_claims.portal.detail.withdraw', 'Withdraw claim')}
              </Button>
            ) : null}
          </div>
          <h1 className="text-xl font-bold text-foreground">
            {buildClaimTitle(claim, reasonOptions, t)}
          </h1>
          <p className="text-sm text-muted-foreground">
            {buildClaimSubtitle(claim, t, locale)}
          </p>
        </div>

        <div className="w-full px-6 pb-6">
          <div
            className={`flex w-full items-start gap-3 rounded-lg px-4 py-3 ${toneClasses.wrapper}`}
            data-claim-banner-tone={tone}
          >
            <BannerIcon className={`mt-px size-4 shrink-0 ${toneClasses.icon}`} aria-hidden="true" />
            <div className={`flex min-w-px flex-1 flex-col gap-1 text-sm ${toneClasses.text}`}>
              <p>{banner.message}</p>
              {banner.details.map((detail, index) => (
                <p key={index} className="whitespace-pre-wrap break-words">{detail}</p>
              ))}
            </div>
          </div>
        </div>

        <div className="flex w-full flex-col px-6 pb-6">
          {trackerSteps.map((step, index) => (
            <div
              key={step.id}
              className="flex w-full items-stretch gap-4"
              data-tracker-step={step.id}
              data-tracker-state={step.state}
            >
              <div className="flex flex-col items-center">
                {step.state === 'complete' ? (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-status-success-icon">
                    <Check className="size-3 text-status-success-bg" strokeWidth={2.5} aria-hidden="true" />
                  </span>
                ) : step.state === 'ended' ? (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-status-error-icon">
                    <X className="size-3 text-status-error-bg" strokeWidth={2.5} aria-hidden="true" />
                  </span>
                ) : step.state === 'closed' ? (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-status-neutral-icon">
                    <Minus className="size-3 text-status-neutral-bg" strokeWidth={2.5} aria-hidden="true" />
                  </span>
                ) : step.state === 'current' ? (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                    {index + 1}
                  </span>
                ) : (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold text-muted-foreground">
                    {index + 1}
                  </span>
                )}
                {index < trackerSteps.length - 1 ? (
                  <span
                    className={`min-h-2 w-px flex-1 ${step.state === 'complete' ? 'bg-status-success-icon' : 'bg-border'}`}
                  />
                ) : null}
              </div>
              <div className="flex min-w-px flex-1 flex-col gap-1 pb-4">
                <div className="flex w-full items-center gap-2">
                  <p
                    className={
                      step.state === 'pending'
                        ? 'text-sm font-medium text-muted-foreground'
                        : 'text-sm font-semibold text-foreground'
                    }
                  >
                    {step.title}
                    {step.outcomeLabel ? <span className="sr-only"> {step.outcomeLabel}</span> : null}
                  </p>
                  <div className="min-w-px flex-1" />
                  {step.dateLabel ? (
                    <p className="text-xs text-muted-foreground">{step.dateLabel}</p>
                  ) : null}
                </div>
                {step.description ? (
                  <p className="w-full text-xs text-muted-foreground">{step.description}</p>
                ) : null}
              </div>
            </div>
          ))}
        </div>

        <div className={SECTION_CLASS}>
          <p className={SECTION_HEADING_CLASS}>{t('warranty_claims.portal.tracker.items')}</p>
          {claim.lines.length > 0 ? (
            claim.lines.map((line) => (
              <div
                key={line.id}
                className="flex w-full items-center gap-3 rounded-lg border border-border px-4 py-3"
              >
                <div className="flex min-w-px flex-1 flex-col gap-1">
                  <p className="text-sm font-medium text-foreground">
                    {line.productName ?? line.sku ?? t('warranty_claims.portal.value.unnamedLine')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {line.sku
                      ? t('warranty_claims.portal.tracker.itemMeta', {
                          sku: line.sku,
                          qty: formatQuantity(line.qtyClaimed, t('warranty_claims.portal.value.notAvailable')),
                        })
                      : t('warranty_claims.portal.tracker.itemQty', {
                          qty: formatQuantity(line.qtyClaimed, t('warranty_claims.portal.value.notAvailable')),
                        })}
                  </p>
                </div>
                <LineStatusBadge lineStatus={line.lineStatus} ending={ending} t={t} />
              </div>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('warranty_claims.portal.detail.linesEmpty.description')}
            </p>
          )}
        </div>

        <div className={SECTION_CLASS}>
          <p className={SECTION_HEADING_CLASS}>{t('warranty_claims.portal.tracker.activity')}</p>
          {activityEntries.length > 0 ? (
            activityEntries.map((entry) => (
              <div key={entry.id} className="flex w-full items-start gap-3">
                <span className="mt-1 size-2 shrink-0 rounded-full bg-status-neutral-icon" aria-hidden="true" />
                <div className="flex min-w-px flex-1 flex-col gap-px">
                  <div className="flex w-full items-start gap-2">
                    <p className="text-sm font-medium text-foreground">{entry.title}</p>
                    <div className="min-w-px flex-1" />
                    {entry.createdAt ? (
                      <p className="text-xs text-muted-foreground">{formatShortDate(entry.createdAt, locale)}</p>
                    ) : null}
                  </div>
                  {entry.href ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={entry.href}
                        target="_blank"
                        rel="noreferrer"
                        className="min-w-0 whitespace-pre-wrap text-xs text-muted-foreground underline-offset-2 hover:underline"
                      >
                        {entry.description}
                      </a>
                      {entry.attachment && canEditEvidence ? (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="px-2 text-xs"
                            aria-label={t(
                              'warranty_claims.portal.detail.attachmentReplaceNamed',
                              'Replace {name}',
                              { name: entry.attachment.fileName },
                            )}
                            onClick={() => requestAttachmentReplacement(entry.attachment!)}
                            disabled={uploading}
                          >
                            {attachmentMutationId === entry.attachment.id ? (
                              <Spinner className="size-3" />
                            ) : (
                              <RefreshCw className="size-3" aria-hidden="true" />
                            )}
                            {t('warranty_claims.portal.detail.attachmentReplace', 'Replace')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="px-2 text-xs text-status-error-text"
                            aria-label={t(
                              'warranty_claims.portal.detail.attachmentDeleteNamed',
                              'Delete {name}',
                              { name: entry.attachment.fileName },
                            )}
                            onClick={() => { void deleteAttachment(entry.attachment!) }}
                            disabled={uploading}
                          >
                            <Trash2 className="size-3" aria-hidden="true" />
                            {t('warranty_claims.portal.detail.attachmentDelete', 'Delete attachment')}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="whitespace-pre-wrap text-xs text-muted-foreground">{entry.description}</p>
                  )}
                </div>
              </div>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('warranty_claims.portal.detail.timelineEmpty.description')}
            </p>
          )}
          {timeline.nextCursor ? (
            <Button type="button" variant="outline" disabled={loadingOlder} onClick={() => void refreshEvents(claim.id, timeline.nextCursor ?? undefined)}>
              {t('warranty_claims.detail.timeline.loadOlder')}
            </Button>
          ) : null}
          {canEditEvidence ? (
            <input
              ref={replacementInputRef}
              type="file"
              accept={ATTACHMENT_ACCEPT_TYPES}
              onChange={handleReplacementFileChange}
              disabled={uploading}
              className="sr-only"
              aria-label={t('warranty_claims.portal.detail.attachmentChooseReplacement', 'Choose replacement file')}
            />
          ) : null}
        </div>

        {canManage ? (
          <div className={SECTION_CLASS}>
            <p className={SECTION_HEADING_CLASS}>{t('warranty_claims.portal.tracker.message')}</p>
            <form id="warranty-claim-comment-box" className="flex w-full flex-col gap-3" onSubmit={handleCommentSubmit}>
              <Textarea
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                onKeyDown={handleCommentKeyDown}
                placeholder={t('warranty_claims.portal.tracker.messagePlaceholder')}
                disabled={commentSubmitting}
                maxLength={8000}
                className="h-40 resize-none rounded-lg border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground"
              />
              <div className="flex w-full items-center gap-2">
                <label className={`flex items-center gap-2 ${uploading ? 'cursor-default opacity-70' : 'cursor-pointer'}`}>
                  {uploading ? (
                    <Spinner className="size-4" />
                  ) : (
                    <Paperclip className="size-4 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                    {uploading
                      ? t('warranty_claims.portal.detail.uploading')
                      : t('warranty_claims.portal.tracker.attachFiles')}
                  </span>
                  <input
                    key={fileInputKey}
                    type="file"
                    accept={ATTACHMENT_ACCEPT_TYPES}
                    onChange={handleSelectedFileChange}
                    disabled={uploading}
                    className="sr-only"
                  />
                </label>
                <div className="min-w-px flex-1" />
                <Button type="submit" size="sm" className={DARK_BUTTON_CLASS} disabled={commentSubmitting || !comment.trim()}>
                  {commentSubmitting
                    ? t('warranty_claims.portal.tracker.sending')
                    : t('warranty_claims.portal.tracker.send')}
                </Button>
              </div>
            </form>
          </div>
        ) : null}
      </div>

      <Dialog
        open={claimAction !== null}
        onOpenChange={(open) => {
          if (!open && !actionSubmitting) setClaimAction(null)
        }}
      >
        <DialogContent
          className="max-w-lg"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            claimActionTriggerRef.current?.focus()
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              if (claimAction && !actionSubmitting) void runClaimAction(claimAction)
            }
            if (event.key === 'Escape' && !actionSubmitting) {
              setClaimAction(null)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {claimAction === 'withdraw'
                ? t('warranty_claims.portal.detail.withdrawDialog.title', 'Withdraw this claim?')
                : t('warranty_claims.portal.detail.submitDialog.title', 'Submit this claim?')}
            </DialogTitle>
            <DialogDescription>
              {claimAction === 'withdraw'
                ? t('warranty_claims.portal.detail.withdrawDialog.description', 'The claim will be cancelled and cannot be reopened. This cannot be undone.')
                : t('warranty_claims.portal.detail.submitDialog.description', 'Your claim will be sent to our support team for review. You can still add comments and photos afterwards.')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setClaimAction(null)}
              disabled={actionSubmitting || commentSubmitting || uploading}
            >
              {t('warranty_claims.portal.detail.dialogCancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant={claimAction === 'withdraw' ? 'destructive' : 'default'}
              onClick={() => {
                if (claimAction) void runClaimAction(claimAction)
              }}
              disabled={actionSubmitting || commentSubmitting || uploading}
            >
              {claimAction === 'withdraw'
                ? (actionSubmitting
                  ? t('warranty_claims.portal.detail.withdrawing', 'Withdrawing...')
                  : t('warranty_claims.portal.detail.withdrawConfirm', 'Withdraw claim'))
                : (actionSubmitting
                  ? t('warranty_claims.portal.detail.submitting', 'Submitting...')
                  : t('warranty_claims.portal.detail.submitConfirm', 'Submit claim'))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </div>
  )
}
