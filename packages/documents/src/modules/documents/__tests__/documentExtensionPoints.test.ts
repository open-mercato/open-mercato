import * as React from 'react'
import {
  registerDocumentContentRebuildHook,
  runDocumentContentRebuildHooks,
  unregisterDocumentContentRebuildHook,
  type DocumentContentRebuildInput,
} from '../lib/contentRebuildHooks'
import { resolveDocumentWorkspace, type DocumentWorkspaceContribution } from '../backend/documents/[id]/workspaceExtensions'
import { buildArchivedUndoGuard } from '../commands/interceptors'

describe('document content rebuild hooks', () => {
  afterEach(() => {
    unregisterDocumentContentRebuildHook('test.first')
    unregisterDocumentContentRebuildHook('test.second')
  })

  it('runs every registered hook once, in registration order, and replaces a hook by id', async () => {
    const calls: string[] = []
    registerDocumentContentRebuildHook('test.first', async () => { calls.push('first-old') })
    registerDocumentContentRebuildHook('test.second', async () => { calls.push('second') })
    registerDocumentContentRebuildHook('test.first', async () => { calls.push('first') })
    const input = { em: {}, documentId: 'doc-1', scope: { tenantId: 't', organizationId: 'o' }, yjsState: null } as unknown as DocumentContentRebuildInput
    await runDocumentContentRebuildHooks(input)
    expect(calls).toEqual(['first', 'second'])
  })

  it('propagates a hook failure so the content write rolls back', async () => {
    registerDocumentContentRebuildHook('test.first', async () => { throw new Error('boom') })
    const input = { em: {}, documentId: 'doc-1', scope: { tenantId: 't', organizationId: 'o' }, yjsState: null } as unknown as DocumentContentRebuildInput
    await expect(runDocumentContentRebuildHooks(input)).rejects.toThrow('boom')
  })
})

describe('document workspace contributions', () => {
  it('keeps the default layout and passes the comments rail through when nothing is contributed', () => {
    const workspace = resolveDocumentWorkspace(new Map())
    const rail = React.createElement('section', { key: 'rail' })
    expect(workspace.layout).toBe('default')
    expect(workspace.wrapsCommentsRail).toBe(false)
    expect(workspace.outlineMarkers).toBeNull()
    expect(workspace.renderCommentsRail(rail)).toBe(rail)
  })

  it('merges contributions deterministically by contributor id', () => {
    const markers = { read: () => new Map(), isRefreshTransaction: () => false }
    const contributions = new Map<string, DocumentWorkspaceContribution>([
      ['b.second', { headerActions: 'second-action', renderCommentsRail: (rail) => ['b', rail] as unknown as React.ReactNode }],
      ['a.first', {
        layout: 'wide',
        headerActions: 'first-action',
        outlineMarkers: markers,
        outlineOpenByDefault: true,
        renderCommentsRail: (rail) => ['a', rail] as unknown as React.ReactNode,
      }],
    ])
    const workspace = resolveDocumentWorkspace(contributions)
    expect(workspace.layout).toBe('wide')
    expect(workspace.headerActions).toEqual(['first-action', 'second-action'])
    expect(workspace.outlineMarkers).toBe(markers)
    expect(workspace.outlineOpenByDefault).toBe(true)
    expect(workspace.wrapsCommentsRail).toBe(true)
    expect(workspace.renderCommentsRail('rail')).toEqual(['b', ['a', 'rail']])
  })
})

describe('archived undo guard builder', () => {
  it('keeps the documents interceptor ids and derives ids for other modules', () => {
    expect(buildArchivedUndoGuard('documents.share.create').id).toBe('documents.share-create-archived-undo-guard')
    expect(buildArchivedUndoGuard('document_review.finding.apply').id).toBe('document_review.finding-apply-archived-undo-guard')
    expect(buildArchivedUndoGuard('document_review.finding.apply').targetCommand).toBe('document_review.finding.apply')
  })
})
