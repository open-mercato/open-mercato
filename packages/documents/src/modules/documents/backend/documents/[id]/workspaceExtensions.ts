import * as React from 'react'
import type { Editor } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import type { CommentAnchor } from './CommentAnchorNavigation'
import type { DocumentDetail } from '../documentUi'

export type DocumentOutlineMarkerTone = 'error' | 'warning' | 'info'

export type DocumentOutlineMarker = {
  tones: readonly DocumentOutlineMarkerTone[]
  label: string
}

/**
 * Per-heading markers shown in the outline (for example severity dots contributed by another module).
 * `read` receives the document positions of the outline headings and returns
 * markers keyed by heading position. The outline re-reads markers after any
 * document update and after a transaction `isRefreshTransaction` accepts.
 */
export type DocumentOutlineMarkerSource = {
  read: (editor: Editor, headingPositions: readonly number[]) => ReadonlyMap<number, DocumentOutlineMarker>
  isRefreshTransaction: (transaction: Transaction) => boolean
}

/**
 * What a `detail:documents.document:workspace` widget contributes to the
 * document page. Every field is optional; widgets that contribute nothing
 * leave the page unchanged.
 *
 * - `layout: 'wide'` asks for the full-width workspace on wide screens:
 *   outline column, document, and side rail, with the navigator and related
 *   records folded into a collapsible secondary section.
 * - `renderCommentsRail` wraps the comments rail (for example in tabs).
 */
export type DocumentWorkspaceContribution = {
  layout?: 'default' | 'wide'
  headerActions?: React.ReactNode
  editorBanner?: React.ReactNode
  belowEditor?: React.ReactNode
  outlineMarkers?: DocumentOutlineMarkerSource
  outlineOpenByDefault?: boolean
  renderCommentsRail?: (commentsRail: React.ReactNode) => React.ReactNode
}

export type DocumentWorkspaceInjectionContext = {
  documentId: string
  document: DocumentDetail
  editor: Editor | null
  commentFocusRequestId: number | null
  requestComment?: (anchor: CommentAnchor) => void
  contribute: (contributorId: string, contribution: DocumentWorkspaceContribution | null) => void
}

export type ResolvedDocumentWorkspace = {
  layout: 'default' | 'wide'
  headerActions: React.ReactNode[]
  editorBanners: React.ReactNode[]
  belowEditor: React.ReactNode[]
  outlineMarkers: DocumentOutlineMarkerSource | null
  outlineOpenByDefault: boolean
  wrapsCommentsRail: boolean
  renderCommentsRail: (commentsRail: React.ReactNode) => React.ReactNode
}

export function resolveDocumentWorkspace(
  contributions: ReadonlyMap<string, DocumentWorkspaceContribution>,
): ResolvedDocumentWorkspace {
  const ordered = Array.from(contributions.entries()).sort(([left], [right]) => left.localeCompare(right))
  const railWrappers: Array<(commentsRail: React.ReactNode) => React.ReactNode> = []
  const resolved: ResolvedDocumentWorkspace = {
    layout: 'default',
    headerActions: [],
    editorBanners: [],
    belowEditor: [],
    outlineMarkers: null,
    outlineOpenByDefault: false,
    wrapsCommentsRail: false,
    renderCommentsRail: (commentsRail) => railWrappers.reduce((node, wrap) => wrap(node), commentsRail),
  }
  for (const [, contribution] of ordered) {
    if (contribution.layout === 'wide') resolved.layout = 'wide'
    if (contribution.headerActions) resolved.headerActions.push(contribution.headerActions)
    if (contribution.editorBanner) resolved.editorBanners.push(contribution.editorBanner)
    if (contribution.belowEditor) resolved.belowEditor.push(contribution.belowEditor)
    if (contribution.outlineMarkers && !resolved.outlineMarkers) resolved.outlineMarkers = contribution.outlineMarkers
    if (contribution.outlineOpenByDefault) resolved.outlineOpenByDefault = true
    if (contribution.renderCommentsRail) {
      railWrappers.push(contribution.renderCommentsRail)
      resolved.wrapsCommentsRail = true
    }
  }
  return resolved
}

export function useDocumentWorkspaceContributions(): {
  workspace: ResolvedDocumentWorkspace
  contribute: DocumentWorkspaceInjectionContext['contribute']
} {
  const [contributions, setContributions] = React.useState<ReadonlyMap<string, DocumentWorkspaceContribution>>(() => new Map())
  const contribute = React.useCallback((contributorId: string, contribution: DocumentWorkspaceContribution | null) => {
    setContributions((current) => {
      if (contribution === null) {
        if (!current.has(contributorId)) return current
        const next = new Map(current)
        next.delete(contributorId)
        return next
      }
      if (current.get(contributorId) === contribution) return current
      const next = new Map(current)
      next.set(contributorId, contribution)
      return next
    })
  }, [])
  const workspace = React.useMemo(() => resolveDocumentWorkspace(contributions), [contributions])
  return { workspace, contribute }
}
