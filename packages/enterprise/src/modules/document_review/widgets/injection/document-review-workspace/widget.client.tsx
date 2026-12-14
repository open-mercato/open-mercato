"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'
import { useAiAssistantAvailable } from '@open-mercato/ui/ai/useAiAssistantAvailable'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import type { DocumentDetail } from '@open-mercato/documents/modules/documents/backend/documents/documentUi'
import type {
  DocumentWorkspaceContribution,
  DocumentWorkspaceInjectionContext,
} from '@open-mercato/documents/modules/documents/backend/documents/[id]/workspaceExtensions'
import { DocumentReviewRail } from '../../../components/FindingsPanel'
import { ensureFindingDecorationsPlugin, FINDING_DECORATION_STYLES } from '../../../components/findingDecorations'
import { openFindingTotal, type FindingSummary } from '../../../components/findingModel'
import { createFindingOutlineMarkerSource } from '../../../components/findingOutlineMarkers'
import { ReleaseGate } from '../../../components/ReleaseGate'
import {
  ReviewAssistantContextProvider,
  ReviewAssistantDock,
  useReviewAssistantController,
} from '../../../components/ReviewAssistant'
import { ReviewSummaryBar } from '../../../components/ReviewSummaryBar'
import { isReviewMode, releaseGateState } from '../../../components/reviewModeModel'

export const DOCUMENT_REVIEW_WORKSPACE_CONTRIBUTOR_ID = 'document_review.workspace'

export function canReviewDocumentFindings(document: Pick<DocumentDetail, 'tier' | 'capabilities'>): boolean {
  return document.capabilities.canEdit || document.tier === 'owner' || document.tier === 'editor'
}

type Props = InjectionWidgetComponentProps<DocumentWorkspaceInjectionContext, DocumentDetail>

export default function DocumentReviewWorkspaceWidget({ context }: Props) {
  const t = useT()
  const nonce = useContentSecurityPolicyNonce()
  const { documentId, document, editor, commentFocusRequestId, requestComment, contribute } = context
  const canReview = canReviewDocumentFindings(document)
  const canDecide = document.capabilities.canEdit
  const aiAssistantAvailable = useAiAssistantAvailable()
  const assistant = useReviewAssistantController({
    documentId,
    editor,
    enabled: aiAssistantAvailable && canReview,
  })
  const [summary, setSummary] = React.useState<FindingSummary | null>(null)
  const [releaseFocusRequestId, setReleaseFocusRequestId] = React.useState<number | null>(null)
  const [openFindingsSeen, setOpenFindingsSeen] = React.useState(false)
  const activeSummary = canReview && isReviewMode(summary) ? summary : null
  const hasOpenFindings = openFindingTotal(activeSummary) > 0
  const outlineMarkers = React.useMemo(() => createFindingOutlineMarkerSource(t), [t])
  const assistantValue = assistant.value

  React.useEffect(() => {
    if (canReview) ensureFindingDecorationsPlugin(editor)
  }, [canReview, editor])

  React.useEffect(() => {
    if (hasOpenFindings) setOpenFindingsSeen(true)
  }, [hasOpenFindings])

  const focusReleaseBlockers = React.useCallback(() => {
    setReleaseFocusRequestId((current) => (current ?? 0) + 1)
  }, [])

  const contribution = React.useMemo<DocumentWorkspaceContribution | null>(() => {
    if (!canReview) return null
    const releaseGate = releaseGateState(activeSummary)
    const withAssistant = (node: React.ReactNode) => (
      <ReviewAssistantContextProvider value={assistantValue}>{node}</ReviewAssistantContextProvider>
    )
    return {
      layout: activeSummary ? 'wide' : 'default',
      headerActions: releaseGate ? <ReleaseGate state={releaseGate} onActivate={focusReleaseBlockers} /> : undefined,
      editorBanner: activeSummary ? <ReviewSummaryBar summary={activeSummary} editor={editor} /> : undefined,
      belowEditor: withAssistant(<ReviewAssistantDock />),
      outlineMarkers,
      outlineOpenByDefault: openFindingsSeen,
      renderCommentsRail: (commentsRail) => withAssistant(
        <DocumentReviewRail
          documentId={documentId}
          editor={editor}
          canDecide={canDecide}
          commentFocusRequestId={commentFocusRequestId}
          onNote={requestComment}
          onSummaryChange={setSummary}
          releaseFocusRequestId={releaseFocusRequestId}
          comments={commentsRail}
        />,
      ),
    }
  }, [
    activeSummary,
    assistantValue,
    canDecide,
    canReview,
    commentFocusRequestId,
    documentId,
    editor,
    focusReleaseBlockers,
    openFindingsSeen,
    outlineMarkers,
    releaseFocusRequestId,
    requestComment,
  ])

  React.useEffect(() => {
    contribute(DOCUMENT_REVIEW_WORKSPACE_CONTRIBUTOR_ID, contribution)
  }, [contribute, contribution])

  React.useEffect(() => () => contribute(DOCUMENT_REVIEW_WORKSPACE_CONTRIBUTOR_ID, null), [contribute])

  if (!canReview) return null
  return (
    <>
      <style nonce={nonce}>{FINDING_DECORATION_STYLES}</style>
      {assistant.chatPortal}
    </>
  )
}
