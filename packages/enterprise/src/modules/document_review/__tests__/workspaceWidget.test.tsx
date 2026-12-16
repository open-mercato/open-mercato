/** @jest-environment jsdom */

import * as React from 'react'
import { act, render } from '@testing-library/react'
import type { DocumentWorkspaceContribution } from '@open-mercato/documents/modules/documents/backend/documents/[id]/workspaceExtensions'
import type { FindingSummary } from '../components/findingModel'

const mockReanchorOpenFindings = jest.fn(async () => ({ checked: 0, changed: 0, located: 0, unlocated: 0 }))
let capturedOnSummaryChange: ((summary: FindingSummary | null) => void) | null = null

const mockTranslate = (key: string) => key
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))
jest.mock('@open-mercato/ui/theme/ContentSecurityPolicyProvider', () => ({
  useContentSecurityPolicyNonce: () => undefined,
}))
jest.mock('@open-mercato/ui/ai/useAiAssistantAvailable', () => ({
  useAiAssistantAvailable: () => false,
}))
jest.mock('../lib/findingReanchoring', () => ({
  reanchorOpenFindings: (...args: unknown[]) => mockReanchorOpenFindings(...(args as [])),
}))
jest.mock('../components/FindingsPanel', () => ({
  DocumentReviewRail: (props: { comments: React.ReactNode; onSummaryChange?: (summary: FindingSummary | null) => void }) => {
    capturedOnSummaryChange = props.onSummaryChange ?? null
    return <div data-testid="review-rail">{props.comments}</div>
  },
}))
jest.mock('../components/ReviewAssistant', () => {
  const ReactModule = jest.requireActual('react') as typeof React
  const Context = ReactModule.createContext(null)
  return {
    ReviewAssistantContextProvider: Context.Provider,
    ReviewAssistantDock: () => null,
    useReviewAssistantController: () => ({ value: null, chatPortal: null }),
  }
})
jest.mock('../components/ReviewSummaryBar', () => ({ ReviewSummaryBar: () => null }))

import DocumentReviewWorkspaceWidget from '../widgets/injection/document-review-workspace/widget.client'
import { register } from '../di'
import { runDocumentContentRebuildHooks } from '@open-mercato/documents/modules/documents/lib/contentRebuildHooks'

type WidgetContext = React.ComponentProps<typeof DocumentReviewWorkspaceWidget>['context']

function documentDetail(canEdit: boolean, tier: 'owner' | 'editor' | 'commenter' | 'viewer') {
  return {
    id: 'doc-1',
    tier,
    capabilities: { canEdit, canComment: true, canShare: false, canDelete: false, canArchive: false, canDuplicate: false, canView: true },
  } as unknown as WidgetContext['document']
}

function renderWidget(document: WidgetContext['document']) {
  const contributions: Array<DocumentWorkspaceContribution | null> = []
  const contribute = jest.fn((_id: string, contribution: DocumentWorkspaceContribution | null) => {
    contributions.push(contribution)
  })
  const context = {
    documentId: 'doc-1',
    document,
    editor: null,
    commentFocusRequestId: null,
    requestComment: undefined,
    contribute,
  } as WidgetContext
  const view = render(<DocumentReviewWorkspaceWidget context={context} />)
  return { view, contribute, contributions, context }
}

describe('document review workspace widget', () => {
  beforeEach(() => {
    capturedOnSummaryChange = null
  })

  it('contributes nothing for a viewer', () => {
    const { contributions } = renderWidget(documentDetail(false, 'viewer'))
    expect(contributions.every((contribution) => contribution === null)).toBe(true)
  })

  it('wraps the comments rail for a reviewer and switches to the wide layout once a review exists', () => {
    const { contributions } = renderWidget(documentDetail(true, 'editor'))
    const first = contributions.at(-1)
    expect(first?.layout).toBe('default')
    expect(first?.headerActions).toBeUndefined()
    const rail = render(<>{first?.renderCommentsRail?.(<span data-testid="comments" />)}</>)
    expect(rail.getByTestId('review-rail')).toBeTruthy()
    expect(rail.getByTestId('comments')).toBeTruthy()
    act(() => {
      capturedOnSummaryChange?.({
        reviewId: 'review-1',
        reviewedAt: '2026-11-12T10:00:00.000Z',
        source: 'ai',
        playbook: null,
        coverage: { rules: null, references: null },
        open: { blocking: 1, warning: 0, info: 0 },
        decided: { applied: 0, kept: 0 },
        unlocated: 0,
      } as unknown as FindingSummary)
    })
    const latest = contributions.at(-1)
    expect(latest?.layout).toBe('wide')
    expect(latest?.headerActions).toBeTruthy()
    expect(latest?.outlineOpenByDefault).toBe(true)
  })

  it('does not re-contribute when the host re-renders with the same inputs', () => {
    const { view, contribute, context } = renderWidget(documentDetail(true, 'owner'))
    const calls = contribute.mock.calls.length
    view.rerender(<DocumentReviewWorkspaceWidget context={{ ...context }} />)
    view.rerender(<DocumentReviewWorkspaceWidget context={{ ...context }} />)
    expect(contribute.mock.calls.length).toBe(calls)
  })

  it('withdraws its contribution on unmount', () => {
    const { view, contribute } = renderWidget(documentDetail(true, 'owner'))
    view.unmount()
    expect(contribute).toHaveBeenLastCalledWith('document_review.workspace', null)
  })
})

describe('document review DI registration', () => {
  it('re-anchors open findings whenever documents rebuilds a Yjs state', async () => {
    register({} as Parameters<typeof register>[0])
    const yjsState = Buffer.from([1, 2, 3])
    const em = {}
    await runDocumentContentRebuildHooks({
      em: em as never,
      documentId: 'doc-1',
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      yjsState,
    })
    expect(mockReanchorOpenFindings).toHaveBeenCalledWith(em, 'doc-1', { tenantId: 'tenant-1', organizationId: 'org-1' }, yjsState)
  })
})
