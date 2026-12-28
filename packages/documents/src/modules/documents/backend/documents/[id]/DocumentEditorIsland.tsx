"use client"

import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DocumentEditorSurface } from './DocumentEditorSurface'
import { resolveEditorMode, type CollaborationRetryScope, type DocumentEditorIslandProps, type EditorMode } from './editorTypes'
import { useDocumentCollaboration } from './useDocumentCollaboration'
import { useCollaborationDraft } from './useCollaborationDraft'
import type { DocumentContent } from '../documentUi'

export default function DocumentEditorIsland(props: DocumentEditorIslandProps) {
  const [retry, setRetry] = React.useState<{
    documentId: string
    content: DocumentContent
    scope: CollaborationRetryScope
    attempt: number
  } | null>(null)
  const session = retry?.documentId === props.documentId ? retry : null
  return (
    <EditorSession
      {...props}
      key={`${props.documentId}:${session?.attempt ?? 0}`}
      initialContentHtml={session ? session.content.contentHtml : props.initialContentHtml}
      contentUpdatedAt={session ? session.content.updatedAt : props.contentUpdatedAt}
      retryScope={session?.scope}
      restart={(content, scope) => {
        props.onContentRefresh?.(content)
        setRetry({ documentId: props.documentId, content, scope, attempt: (session?.attempt ?? 0) + 1 })
      }}
    />
  )
}

function EditorSession(props: DocumentEditorIslandProps & {
  retryScope?: CollaborationRetryScope
  restart: (content: DocumentContent, scope: CollaborationRetryScope) => void
}) {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const collaboration = useDocumentCollaboration(props.documentId, props.retryScope)
  const draft = useCollaborationDraft(collaboration, props)
  const requestedMode: EditorMode = searchParams.get('mode') === 'preview' ? 'preview' : 'edit'
  const serverReadOnly = collaboration.mode === 'collab'
    ? collaboration.serverReadOnly
    : collaboration.mode === 'fallback'
      ? collaboration.readOnly
      : false
  const forcedReadOnly = props.readOnly || serverReadOnly
  const mode = resolveEditorMode(props.readOnly, serverReadOnly, requestedMode)
  const changeMode = React.useCallback((nextMode: EditorMode) => {
    if (forcedReadOnly) return
    const next = new URLSearchParams(searchParams.toString())
    if (nextMode === 'preview') next.set('mode', 'preview')
    else next.delete('mode')
    const query = next.toString()
    router.replace(query ? `?${query}` : '?', { scroll: false })
  }, [forcedReadOnly, router, searchParams])

  if (
    collaboration.mode === 'connecting'
    || (collaboration.mode === 'collab' && collaboration.connectionStatus === 'connecting')
  ) return <LoadingMessage label={t('documents.editor.loading')} />
  return (
    <>
      {draft.notice}
      <DocumentEditorSurface
        {...props}
        onEditorReady={collaboration.mode === 'collab' ? draft.registerEditor : props.onEditorReady}
        readOnly={forcedReadOnly}
        key={`${collaboration.mode}:${props.documentId}`}
        transport={collaboration.mode}
        collabResources={collaboration.mode === 'collab' ? collaboration.resources : undefined}
        connectionStatus={collaboration.mode === 'collab' ? collaboration.connectionStatus : collaboration.reason}
        onRetryCollaboration={collaboration.mode === 'fallback' && collaboration.canRetry
          ? (content) => props.restart(content, collaboration)
          : undefined}
        presenceUsers={collaboration.mode === 'collab' ? collaboration.presenceUsers : []}
        mode={mode}
        onModeChange={changeMode}
      />
    </>
  )
}
