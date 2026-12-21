"use client"

import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DocumentEditorSurface } from './DocumentEditorSurface'
import { resolveEditorMode, type DocumentEditorIslandProps, type EditorMode } from './editorTypes'
import { useDocumentCollaboration } from './useDocumentCollaboration'
import { useCollaborationDraft } from './useCollaborationDraft'

export default function DocumentEditorIsland(props: DocumentEditorIslandProps) {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const collaboration = useDocumentCollaboration(props.documentId)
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
        connectionStatus={collaboration.mode === 'collab' ? collaboration.connectionStatus : 'offline'}
        presenceUsers={collaboration.mode === 'collab' ? collaboration.presenceUsers : []}
        mode={mode}
        onModeChange={changeMode}
      />
    </>
  )
}
