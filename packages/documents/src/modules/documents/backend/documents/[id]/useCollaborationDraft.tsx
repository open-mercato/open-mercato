"use client"

import * as React from 'react'
import type { Editor } from '@tiptap/core'
import type { Transaction } from 'yjs'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { downloadDocumentDraft } from './downloadDocumentDraft'
import type { CollabState, DocumentEditorIslandProps } from './editorTypes'
import { useDocumentNavigationGuard } from './useDocumentNavigationGuard'
import { COLLABORATION_RECONNECT_GRACE_MS } from './useDocumentCollaboration'

type Draft = { owner: string; key: string; text: string }

// Keep a text copy for manual recovery only. Never feed an old draft back
// into the current Y.Doc. Tab-scoped storage can be disabled or over quota.
function readDraft(owner: string, key: string): Draft | null {
  try {
    const text = window.sessionStorage.getItem(key)
    return text === null ? null : { owner, key, text }
  } catch {
    return null
  }
}

function forgetDraft(key: string) {
  try { window.sessionStorage.removeItem(key) } catch { /* Storage unavailable. */ }
}

export function useCollaborationDraft(state: CollabState, props: DocumentEditorIslandProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const resources = state.mode === 'collab' && state.connectionStatus !== 'connecting' ? state.resources : null
  const scope = state.mode !== 'connecting' ? state.draftScope : undefined
  const owner = scope ? JSON.stringify([scope.userId, scope.documentId]) : ''
  const key = `om.documents.draft:${owner}:${scope?.generation}`
  const pending = React.useRef(false)
  const leaving = React.useRef(false)
  const editor = React.useRef<Editor | null>(null)
  const retained = React.useRef<Draft | null>(null)
  const [recovery, setRecovery] = React.useState<Draft | null>(null)
  const [unsent, setUnsent] = React.useState(false)
  const { onEditorReady, documentId } = props
  const registerEditor = React.useCallback((instance: Editor | null) => {
    if (instance) editor.current = instance
    onEditorReady?.(instance)
  }, [onEditorReady])

  React.useLayoutEffect(() => {
    if (!owner) return
    // A reset may replace this session in place. Offer the previous
    // generation's copy separately to its original owner. On a new mount
    // only read storage for the exact generation we just authenticated.
    setRecovery(retained.current?.owner === owner ? retained.current : readDraft(owner, key))
    retained.current = null
  }, [key, owner])

  React.useLayoutEffect(() => {
    setUnsent(false)
    if (!resources) return
    const { provider, ydoc } = resources
    let timer: ReturnType<typeof setTimeout> | undefined
    let checkpointed = false
    function checkpoint() {
      if (!pending.current || !editor.current) return
      const text = editor.current.getText()
      retained.current = { owner, key, text }
      try {
        window.sessionStorage.setItem(key, text)
        checkpointed = true
      } catch { /* Keep the in-memory copy for a reset. */ }
    }
    function changed(_update: Uint8Array, _origin: unknown, _doc: unknown, transaction: Transaction) {
      if (!transaction.local) return
      leaving.current = false
      if (pending.current) return
      pending.current = true
      // Avoid flashing a warning for every normal round trip.
      timer = setTimeout(() => setUnsent(true), COLLABORATION_RECONNECT_GRACE_MS)
    }
    function acknowledged({ number }: { number: number }) {
      // 'synced' only means we received the server's state. Wait for the
      // provider's positive acknowledgements of our own updates as well.
      if (number !== 0 || !pending.current) return
      pending.current = false
      clearTimeout(timer)
      setUnsent(false)
      retained.current = null
      if (checkpointed) forgetDraft(key)
    }
    ydoc.on('update', changed)
    provider.on('unsyncedChanges', acknowledged)
    window.addEventListener('pagehide', checkpoint)
    return () => {
      checkpoint()
      clearTimeout(timer)
      window.removeEventListener('pagehide', checkpoint)
      ydoc.off('update', changed)
      provider.off('unsyncedChanges', acknowledged)
      pending.current = false
      leaving.current = false
      editor.current = null
    }
  }, [key, owner, resources])

  const needsGuard = React.useCallback(() => pending.current && !leaving.current, [])
  const beforeNavigate = React.useCallback(async () => {
    const approved = await confirm({
      title: t('documents.editor.realtime.confirmLeave'),
      description: t('documents.editor.realtime.unsent'),
      variant: 'warning',
    })
    leaving.current = approved
    return approved
  }, [confirm, t])
  useDocumentNavigationGuard(Boolean(resources), needsGuard, beforeNavigate)

  const notice = owner ? (
    <>
      {ConfirmDialogElement}
      {resources && unsent ? (
        <Alert status="warning" style="lighter" action={(
          <Button type="button" variant="outline" onClick={() => {
            if (editor.current) downloadDocumentDraft(documentId, editor.current.getText())
          }}>{t('documents.editor.conflict.download')}</Button>
        )}>{t('documents.editor.realtime.unsent')}</Alert>
      ) : null}
      {recovery?.owner === owner ? (
        <Alert status="warning" style="lighter" dismissible dismissAriaLabel={t('documents.actions.close')}
          onDismiss={() => { forgetDraft(recovery.key); setRecovery(null) }}
          action={(
            <Button type="button" variant="outline" onClick={() => downloadDocumentDraft(documentId, recovery.text)}>
              {t('documents.editor.conflict.download')}
            </Button>
          )}
        >{t('documents.editor.realtime.recovery')}</Alert>
      ) : null}
    </>
  ) : null
  return { notice, registerEditor }
}
