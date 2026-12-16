"use client"

import * as React from 'react'
import Link from 'next/link'
import type { Editor } from '@tiptap/core'
import { ListChecks, Lock, MessageSquare, UserRound } from 'lucide-react'
import { AiIcon } from '@open-mercato/ui/ai/AiIcon'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { CollapsibleSection } from '@open-mercato/ui/backend/SectionHeader'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Tabs, TabsList, TabsTrigger, useTabsContext } from '@open-mercato/ui/primitives/tabs'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import type { CommentAnchor } from '@open-mercato/documents/modules/documents/backend/documents/[id]/CommentAnchorNavigation'
import { FindingCard, findingCardElementId } from './FindingCard'
import {
  FINDING_SEVERITIES,
  groupFindings,
  openFindingTotal,
  type DocumentFindingItem,
  type FindingSeverity,
  type FindingSummary,
} from './findingModel'
import { firstOpenFindingId, isFindingCardExpanded, isReviewMode } from './reviewModeModel'
import { ReviewAssistantSlot, useReviewAssistant } from './ReviewAssistant'
import { useDocumentFindings, type DocumentFindingsModel } from './useDocumentFindings'

type RailTab = 'changes' | 'comments' | 'assistant'
type FindingGroupKey = FindingSeverity | 'decided'

const FINDING_NOTE_MAX_LENGTH = 2000
const RAIL_ASSISTANT_HEIGHT = '60vh'
const RAIL_TAB_TRIGGER_CLASS = 'min-w-0 flex-auto shrink justify-center gap-1.5 px-2'
const RAIL_TAB_LABEL_CLASS = 'sr-only @xs:not-sr-only'

const GROUP_TITLE_KEYS: Record<FindingGroupKey, string> = {
  blocking: 'document_review.findings.groups.blocking',
  warning: 'document_review.findings.groups.warning',
  info: 'document_review.findings.groups.info',
  decided: 'document_review.findings.groups.decided',
}

const GROUP_HINTS: Partial<Record<FindingGroupKey, { key: string; icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>; className: string }>> = {
  blocking: { key: 'document_review.findings.groups.blockingHint', icon: Lock, className: 'text-status-error-text' },
  warning: { key: 'document_review.findings.groups.warningHint', icon: UserRound, className: 'text-status-warning-text' },
}

function GroupHint({ group }: { group: FindingGroupKey }) {
  const t = useT()
  const hint = GROUP_HINTS[group]
  if (!hint) return null
  const Icon = hint.icon
  return (
    <span className={cn('flex items-center gap-1 text-xs font-medium', hint.className)} data-testid={`documents-findings-group-hint-${group}`}>
      <Icon className="size-3.5" aria-hidden />
      {t(hint.key)}
    </span>
  )
}

function RailTabPanel({ value, children }: { value: RailTab; children: React.ReactNode }) {
  const { value: selected, baseId } = useTabsContext()
  return (
    <div
      role="tabpanel"
      id={baseId ? `${baseId}-panel-${encodeURIComponent(value)}` : undefined}
      aria-labelledby={baseId ? `${baseId}-tab-${encodeURIComponent(value)}` : undefined}
      hidden={selected !== value}
      className="mt-3"
    >
      {children}
    </div>
  )
}

type DocumentReviewRailProps = {
  documentId: string
  editor: Editor | null
  canDecide: boolean
  commentFocusRequestId: number | null
  comments: React.ReactNode
  onNote?: (anchor: CommentAnchor) => void
  onSummaryChange?: (summary: FindingSummary | null) => void
  releaseFocusRequestId?: number | null
}

export function DocumentReviewRail({
  documentId,
  editor,
  canDecide,
  commentFocusRequestId,
  comments,
  onNote,
  onSummaryChange,
  releaseFocusRequestId = null,
}: DocumentReviewRailProps) {
  const t = useT()
  const assistant = useReviewAssistant()
  const assistantInRail = Boolean(assistant?.enabled && assistant.placement === 'rail')
  const [tab, setTab] = React.useState<RailTab>('comments')
  const [changesVisited, setChangesVisited] = React.useState(false)
  const [assistantVisited, setAssistantVisited] = React.useState(false)
  const userChoseTab = React.useRef(false)
  const showTab = React.useCallback((next: RailTab) => {
    setTab(next)
    if (next === 'changes') setChangesVisited(true)
    if (next === 'assistant') setAssistantVisited(true)
  }, [])
  const selectTab = React.useCallback((next: RailTab) => {
    userChoseTab.current = true
    showTab(next)
  }, [showTab])
  const findings = useDocumentFindings({
    documentId,
    editor,
    listEnabled: changesVisited,
    canDecide,
    onDecorationFocus: () => selectTab('changes'),
  })
  const openTotal = openFindingTotal(findings.summary)
  const reviewMode = isReviewMode(findings.summary)
  const [blockingFocusPending, setBlockingFocusPending] = React.useState(false)
  const onSummaryChangeRef = React.useRef(onSummaryChange)
  onSummaryChangeRef.current = onSummaryChange

  React.useEffect(() => {
    onSummaryChangeRef.current?.(findings.summary)
  }, [findings.summary])

  React.useEffect(() => () => onSummaryChangeRef.current?.(null), [])

  React.useEffect(() => {
    if (releaseFocusRequestId === null) return
    selectTab('changes')
    setBlockingFocusPending(true)
  }, [releaseFocusRequestId, selectTab])

  const { listState, findings: findingItems, revealFinding } = findings
  React.useEffect(() => {
    if (!blockingFocusPending || listState.status !== 'ready') return
    setBlockingFocusPending(false)
    const findingId = firstOpenFindingId(findingItems, ['blocking'])
    if (findingId) revealFinding(findingId)
  }, [blockingFocusPending, findingItems, listState.status, revealFinding])

  React.useEffect(() => {
    if (!findings.summaryLoaded || userChoseTab.current) return
    if (openTotal > 0) showTab('changes')
  }, [findings.summaryLoaded, openTotal, showTab])

  React.useEffect(() => {
    if (commentFocusRequestId === null) return
    selectTab('comments')
  }, [commentFocusRequestId, selectTab])

  const registerFindingsReload = assistant?.registerFindingsReload
  const { reload: reloadFindings } = findings
  React.useEffect(() => {
    if (!registerFindingsReload) return
    registerFindingsReload(reloadFindings)
    return () => registerFindingsReload(null)
  }, [registerFindingsReload, reloadFindings])

  const assistantOpenRequestId = assistant?.openRequestId ?? 0
  React.useEffect(() => {
    if (assistantOpenRequestId === 0 || !assistantInRail) return
    selectTab('assistant')
  }, [assistantInRail, assistantOpenRequestId, selectTab])

  React.useEffect(() => {
    if (!assistantInRail && tab === 'assistant') showTab('changes')
  }, [assistantInRail, showTab, tab])

  const askAssistant = assistant?.enabled ? assistant.ask : null
  const handleAskAi = React.useCallback((finding: DocumentFindingItem) => {
    askAssistant?.(finding)
  }, [askAssistant])

  const handleNote = React.useCallback((finding: DocumentFindingItem) => {
    if (!onNote || !finding.anchor) return
    onNote(finding.anchor)
    selectTab('comments')
  }, [onNote, selectTab])

  return (
    <div data-testid="documents-review-rail" className="@container">
      <Tabs
        value={tab}
        onValueChange={(value) => selectTab(value === 'changes' || value === 'assistant' ? value : 'comments')}
        variant="pill"
      >
        <TabsList aria-label={t('document_review.findings.rail.label')} className="flex w-full">
          <TabsTrigger
            value="changes"
            className={RAIL_TAB_TRIGGER_CLASS}
            leading={<ListChecks className="size-4" />}
            count={findings.summaryLoaded ? openTotal : undefined}
          >
            <span className={RAIL_TAB_LABEL_CLASS}>{t('document_review.findings.tab')}</span>
          </TabsTrigger>
          <TabsTrigger value="comments" className={RAIL_TAB_TRIGGER_CLASS} leading={<MessageSquare className="size-4" />}>
            <span className={RAIL_TAB_LABEL_CLASS}>{t('documents.comments.title')}</span>
          </TabsTrigger>
          {assistantInRail ? (
            <TabsTrigger value="assistant" className={RAIL_TAB_TRIGGER_CLASS} leading={<AiIcon className="size-4" />}>
              <span className={RAIL_TAB_LABEL_CLASS}>{t('document_review.assistant.tab')}</span>
            </TabsTrigger>
          ) : null}
        </TabsList>
        <RailTabPanel value="changes">
          {changesVisited ? (
            <FindingsPanel
              model={findings}
              canDecide={canDecide}
              editorEditable={Boolean(editor) && canDecide}
              onNote={onNote ? handleNote : undefined}
              onAskAi={askAssistant ? handleAskAi : undefined}
            />
          ) : null}
        </RailTabPanel>
        <RailTabPanel value="comments">{comments}</RailTabPanel>
        {assistantInRail ? (
          <RailTabPanel value="assistant">
            {assistantVisited ? (
              <div className="min-h-80" style={{ height: RAIL_ASSISTANT_HEIGHT }}>
                <ReviewAssistantSlot className="h-full" />
              </div>
            ) : null}
          </RailTabPanel>
        ) : null}
      </Tabs>
    </div>
  )
}

type FindingsPanelProps = {
  model: DocumentFindingsModel
  canDecide: boolean
  editorEditable: boolean
  onNote?: (finding: DocumentFindingItem) => void
  onAskAi?: (finding: DocumentFindingItem) => void
}

function ReviewProvenance({ model }: { model: DocumentFindingsModel }) {
  const t = useT()
  const reviewed = model.findings.find((finding) => finding.status !== 'superseded') ?? model.findings[0]
  if (!reviewed || (!reviewed.sourceWorkflowInstanceId && !reviewed.sourceAgentRunId)) return null
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="documents-findings-review-provenance">
      {reviewed.sourceWorkflowInstanceId ? (
        <p>
          {t('document_review.findings.header.workflowInstance')}{' '}
          <Link className="font-mono text-primary underline-offset-4 hover:underline" href={`/backend/instances/${encodeURIComponent(reviewed.sourceWorkflowInstanceId)}`}>
            {reviewed.sourceWorkflowInstanceId}
          </Link>
        </p>
      ) : null}
      {reviewed.sourceAgentRunId ? (
        <p>
          {t('document_review.findings.header.agentRun')}{' '}
          <span className="font-mono">{reviewed.sourceAgentRunId}</span>
        </p>
      ) : null}
    </div>
  )
}

export function FindingsPanel({ model, canDecide, editorEditable, onNote, onAskAi }: FindingsPanelProps) {
  const t = useT()
  const groups = React.useMemo(() => groupFindings(model.findings), [model.findings])
  const [collapsed, setCollapsed] = React.useState<Record<FindingGroupKey, boolean>>({
    blocking: false,
    warning: false,
    info: false,
    decided: true,
  })
  const [expandedOverrides, setExpandedOverrides] = React.useState<Record<string, boolean>>({})
  const firstOpenId = React.useMemo(() => firstOpenFindingId(model.findings), [model.findings])
  const cardExpanded = React.useCallback(
    (findingId: string) => isFindingCardExpanded(findingId, { firstOpenId, activeId: model.activeFindingId }, expandedOverrides),
    [expandedOverrides, firstOpenId, model.activeFindingId],
  )
  const { locateFinding } = model
  const toggleCard = React.useCallback((finding: DocumentFindingItem) => {
    const next = !cardExpanded(finding.id)
    setExpandedOverrides((current) => ({ ...current, [finding.id]: next }))
    if (next) void locateFinding(finding)
  }, [cardExpanded, locateFinding])
  const [keepTarget, setKeepTarget] = React.useState<DocumentFindingItem | null>(null)
  const [keepNote, setKeepNote] = React.useState('')
  const [keepAttempted, setKeepAttempted] = React.useState(false)
  const noteRequired = keepTarget?.severity === 'blocking'
  const noteMissing = noteRequired && keepNote.trim().length === 0

  React.useEffect(() => {
    const request = model.focusRequest
    if (!request) return
    const finding = model.findings.find((candidate) => candidate.id === request.findingId)
    if (!finding) return
    const group: FindingGroupKey = finding.status === 'open' ? finding.severity : 'decided'
    setCollapsed((current) => (current[group] ? { ...current, [group]: false } : current))
    setExpandedOverrides((current) => (current[finding.id] === false ? { ...current, [finding.id]: true } : current))
    window.requestAnimationFrame(() => {
      const card = document.getElementById(findingCardElementId(finding.id))
      if (!card) return
      card.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      card.focus({ preventScroll: true })
    })
  }, [model.findings, model.focusRequest])

  const openKeepDialog = React.useCallback((finding: DocumentFindingItem) => {
    setKeepTarget(finding)
    setKeepNote('')
    setKeepAttempted(false)
  }, [])
  const closeKeepDialog = React.useCallback(() => {
    setKeepTarget(null)
    setKeepNote('')
    setKeepAttempted(false)
  }, [])
  const submitKeep = React.useCallback(async () => {
    if (!keepTarget) return
    setKeepAttempted(true)
    if (noteMissing) return
    const kept = await model.keepFinding(keepTarget, keepNote)
    if (kept) closeKeepDialog()
  }, [closeKeepDialog, keepNote, keepTarget, model, noteMissing])
  const keepKeyDown = useDialogKeyHandler({
    onConfirm: () => { void submitKeep() },
    onCancel: closeKeepDialog,
    disabled: model.pendingFindingId !== null,
  })

  const renderCards = (items: DocumentFindingItem[]) => (
    <div className="space-y-3">
      {items.map((finding) => (
        <FindingCard
          key={finding.id}
          finding={finding}
          resolution={model.resolutions[finding.id]}
          active={model.activeFindingId === finding.id}
          expanded={cardExpanded(finding.id)}
          onToggle={toggleCard}
          canDecide={canDecide}
          editorEditable={editorEditable}
          pending={model.pendingFindingId === finding.id}
          revertable={model.revertableFindingId === finding.id}
          onLocate={(target) => { void model.locateFinding(target) }}
          onApply={(target) => { void model.applyFinding(target) }}
          onKeep={openKeepDialog}
          onReopen={(target) => { void model.reopenFinding(target) }}
          onRevert={() => { void model.revertFinding() }}
          onNote={onNote}
          onAskAi={onAskAi}
        />
      ))}
    </div>
  )

  const groupKeys: FindingGroupKey[] = [...FINDING_SEVERITIES, 'decided']
  const visibleGroups = groupKeys.filter((key) => groups[key].length > 0)

  return (
    <section className="rounded-lg border border-border bg-card p-3 sm:p-4" aria-label={t('document_review.findings.title')} data-testid="documents-findings-panel">
      <div className="space-y-4">
        {model.listState.status === 'loading' || model.listState.status === 'idle' ? (
          <LoadingMessage label={t('document_review.findings.loading')} />
        ) : null}
        {model.listState.status === 'error' ? (
          <ErrorMessage
            label={t('document_review.findings.error.load')}
            action={<Button type="button" size="sm" variant="outline" onClick={() => void model.reload()}>{t('documents.actions.retry')}</Button>}
          />
        ) : null}
        {model.listState.status === 'ready' && visibleGroups.length === 0 ? (
          <EmptyState size="sm" variant="subtle" title={t('document_review.findings.empty')} icon={<ListChecks className="size-5" />} />
        ) : null}
        {model.listState.status === 'ready' && visibleGroups.length > 0 ? (
          <>
            <ReviewProvenance model={model} />
            {visibleGroups.map((key) => (
              <div key={key} data-testid={`documents-findings-group-${key}`}>
                <CollapsibleSection
                  title={t(GROUP_TITLE_KEYS[key])}
                  count={groups[key].length}
                  collapsed={collapsed[key]}
                  onCollapsedChange={(next) => setCollapsed((current) => ({ ...current, [key]: next }))}
                  action={<GroupHint group={key} />}
                >
                  {renderCards(groups[key])}
                </CollapsibleSection>
              </div>
            ))}
          </>
        ) : null}
      </div>
      <Dialog open={keepTarget !== null} onOpenChange={(open) => { if (!open) closeKeepDialog() }}>
        <DialogContent onKeyDown={keepKeyDown} data-testid="documents-finding-keep-dialog">
          <DialogHeader>
            <DialogTitle>{t('document_review.findings.keep.title')}</DialogTitle>
            <DialogDescription>
              {t(noteRequired ? 'document_review.findings.keep.descriptionRequired' : 'document_review.findings.keep.description')}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault()
              void submitKeep()
            }}
          >
            <FormField
              id="documents-finding-keep-note"
              label={t(noteRequired ? 'document_review.findings.keep.noteRequiredLabel' : 'document_review.findings.keep.noteLabel')}
              error={keepAttempted && noteMissing ? t('document_review.findings.keep.noteMissing') : undefined}
            >
              <Textarea
                value={keepNote}
                maxLength={FINDING_NOTE_MAX_LENGTH}
                onChange={(event) => setKeepNote(event.target.value)}
                autoFocus
                rows={4}
              />
            </FormField>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeKeepDialog}>{t('documents.actions.cancel')}</Button>
              <Button type="submit" disabled={model.pendingFindingId !== null}>{t('document_review.findings.keep.submit')}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}

export default DocumentReviewRail
