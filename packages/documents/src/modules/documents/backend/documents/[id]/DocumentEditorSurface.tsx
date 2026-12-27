"use client"

import * as React from 'react'
import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'
import { Link2, Unlink } from 'lucide-react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { DOCUMENTS_REALTIME_SETUP_GUIDE_URL } from '@open-mercato/documents/modules/documents/lib/constants'
import { EntityPicker } from '../components/EntityPicker'
import { DocumentCanvas } from './DocumentCanvas'
import { EditorStatusPresence } from './EditorStatusPresence'
import { EditorToolbar } from './EditorToolbar'
import { RecordFieldsDialog } from './RecordFieldsDialog'
import { EDITOR_PRESENCE_STYLES } from './editorPresenceStyles'
import { canCreateSelectionComment, type CollabResources, type ConnectionStatus, type DocumentEditorIslandProps, type EditorMode, type FallbackReason, type PresenceUser } from './editorTypes'
import type { DocumentContent } from '../documentUi'
import { useDocumentEditor } from './useDocumentEditor'
import { useFallbackContentPersistence } from './useFallbackContentPersistence'
import { useDocumentTitle } from './useDocumentTitle'
import { useEditorInsertions } from './useEditorInsertions'
import { saveCollaborativeContent } from './saveCollaborativeContent'
import { downloadDocumentDraft } from './downloadDocumentDraft'

type Props = DocumentEditorIslandProps & {
  transport: 'collab' | 'fallback'
  collabResources?: CollabResources
  connectionStatus: ConnectionStatus | FallbackReason
  onRetryCollaboration?: (content: DocumentContent) => void
  presenceUsers: PresenceUser[]
  mode: EditorMode
  onModeChange: (mode: EditorMode) => void
}

export function DocumentEditorSurface(input: Props) {
  const t = useT()
  const nonce = useContentSecurityPolicyNonce()
  const [outlineOpen, setOutlineOpen] = React.useState(false)
  const [suggestionRange, setSuggestionRange] = React.useState<{ from: number; to: number } | null>(null)
  const modeChangeInFlightRef = React.useRef(false)
  const openSuggestion = React.useCallback((range: { from: number; to: number }) => setSuggestionRange(range), [])
  const closeSuggestion = React.useCallback(() => setSuggestionRange(null), [])
  const fallbackPersistence = useFallbackContentPersistence({
    documentId: input.documentId,
    initialUpdatedAt: input.contentUpdatedAt ?? null,
    enabled: input.transport === 'fallback' && !input.readOnly,
    onConflictRefresh: input.onContentConflict,
  })
  const { conflictDraft } = fallbackPersistence
  const effectiveReadOnly = input.readOnly || input.mode === 'preview' || Boolean(input.archiving || conflictDraft)
  const editorModel = useDocumentEditor({
    documentId: input.documentId,
    initialContentHtml: input.initialContentHtml,
    editorMode: input.transport,
    collabResources: input.collabResources,
    readOnly: effectiveReadOnly,
    onEditorReady: input.onEditorReady,
    onUpdate: fallbackPersistence.onEditorUpdate,
    onEntitySuggestion: openSuggestion,
    onSuggestionClose: closeSuggestion,
  })
  const title = useDocumentTitle({
    documentId: input.documentId,
    title: input.title,
    updatedAt: input.documentUpdatedAt ?? null,
    readOnly: effectiveReadOnly,
    onTitleChange: input.onTitleChange,
  })
  const insertions = useEditorInsertions({
    documentId: input.documentId,
    editorRef: editorModel.editorRef,
    disabled: effectiveReadOnly,
    suggestionRange,
    setSuggestionRange,
  })
  const { hasPendingInsertions } = insertions
  const { cancelRetry, retryCollaboration, retrying } = fallbackPersistence
  React.useLayoutEffect(() => cancelRetry, [cancelRetry, input.archiving, input.mode, title.value, title.saving])
  const retry = input.onRetryCollaboration
  React.useEffect(() => {
    const controller = new AbortController()
    input.onSaveReady?.(async () => {
      if (controller.signal.aborted || input.readOnly || !editorModel.editorRef.current || hasPendingInsertions()) return false
      return input.transport === 'fallback'
        ? fallbackPersistence.saveNow()
        : input.collabResources
          ? saveCollaborativeContent(input.collabResources, controller.signal)
          : false
    }, { readOnly: input.readOnly, hasPendingInsertions })
    return () => {
      controller.abort()
      input.onSaveReady?.(null)
    }
  }, [editorModel.editorRef, fallbackPersistence.saveNow, hasPendingInsertions, input.collabResources, input.onSaveReady, input.readOnly, input.transport])
  React.useEffect(() => {
    if (suggestionRange && !effectiveReadOnly) insertions.setPickerOpen(true)
  }, [effectiveReadOnly, insertions.setPickerOpen, suggestionRange])

  const status = input.connectionStatus
  const notice = input.transport === 'fallback'
    ? t(input.readOnly ? 'documents.editor.realtime.readOnlyFallback' : 'documents.editor.realtime.singleUserFallback')
    : input.readOnly
      ? t('documents.editor.readOnly')
      : input.mode === 'preview'
        ? t('documents.editor.mode.previewNotice')
        : null
  const availabilityNotice = input.transport === 'fallback' && status !== 'denied' ? (
    <>
      <p>{notice ?? t('documents.editor.realtime.offline')}</p>
      <p className="mt-2">
        {t('documents.editor.realtime.setupHint')}{' '}
        <LinkButton asChild underline="always">
          <a href={DOCUMENTS_REALTIME_SETUP_GUIDE_URL} target="_blank" rel="noopener noreferrer">
            {t('documents.editor.realtime.setupGuide')}
          </a>
        </LinkButton>
      </p>
    </>
  ) : notice
  const selectionCommentHandler = canCreateSelectionComment({
    permissionReadOnly: input.readOnly,
    mode: input.mode,
    transport: input.transport,
    hasCommentHandler: Boolean(input.onComment),
  }) ? input.onComment : undefined
  const handleModeChange = React.useCallback(async (nextMode: EditorMode) => {
    if (nextMode === input.mode || modeChangeInFlightRef.current) return
    if (nextMode !== 'preview') {
      input.onModeChange(nextMode)
      return
    }

    const insertionBlocksPreview = () => {
      if (!hasPendingInsertions()) return false
      flash(t('documents.editor.error.insertionPending'), 'warning')
      return true
    }
    if (insertionBlocksPreview()) return
    modeChangeInFlightRef.current = true
    try {
      if (input.transport === 'fallback') {
        if (!await fallbackPersistence.saveNow()) return
        // An insertion can also start while a previous edit is being saved.
        if (insertionBlocksPreview()) return
      }
      input.onModeChange(nextMode)
    } finally {
      modeChangeInFlightRef.current = false
    }
  }, [fallbackPersistence.saveNow, hasPendingInsertions, input.mode, input.onModeChange, input.transport, t])

  return (
    <div className={cn('space-y-3', input.transport === 'collab' && 'om-doc-collab', input.mode === 'preview' && 'om-doc-preview')}>
      <style nonce={nonce}>{EDITOR_PRESENCE_STYLES}</style>
      {conflictDraft ? (
        <Alert status="warning" style="lighter">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1">{t('documents.editor.conflict.hint')}</p>
            <Button type="button" variant="outline" onClick={() => downloadDocumentDraft(input.documentId, conflictDraft.contentText)}>
              {t('documents.editor.conflict.download')}
            </Button>
            {input.onContentConflict ? (
              <Button type="button" onClick={input.onContentConflict}>{t('documents.editor.conflict.reload')}</Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      <div className="overflow-hidden rounded-lg border border-border bg-muted shadow-sm">
        <div className="sticky top-0 z-sticky border-b border-border bg-card/95">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <EditorStatusPresence
              status={status}
              users={input.presenceUsers}
              counts={editorModel.counts}
              mode={input.mode}
              canEdit={!input.readOnly && !conflictDraft && !input.archiving}
              onModeChange={(nextMode) => { void handleModeChange(nextMode) }}
              retry={retry && !conflictDraft && !input.archiving && !title.saving && editorModel.editor ? {
                pending: retrying,
                onRetry: () => { void retryCollaboration(retry, hasPendingInsertions) },
              } : undefined}
              fallbackSave={input.transport === 'fallback' && !input.readOnly && !conflictDraft ? {
                status: fallbackPersistence.status,
                onSave: fallbackPersistence.saveNow,
              } : undefined}
            />
          </div>
          {input.mode === 'edit' ? (
            <EditorToolbar
              editor={editorModel.editor}
              disabled={effectiveReadOnly || !editorModel.editor}
              outlineOpen={outlineOpen}
              uploading={insertions.uploading}
              onToggleOutline={() => setOutlineOpen((value) => !value)}
              onOpenEntityPicker={insertions.openEntityPicker}
              onOpenLink={insertions.openLink}
              onImage={() => insertions.fileInputRef.current?.click()}
            />
          ) : null}
          {insertions.linkOpen && !effectiveReadOnly ? (
            <div className="flex flex-col gap-3 border-t border-border bg-muted/30 p-3 md:flex-row md:items-end" onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); insertions.applyLink() }
              if (event.key === 'Escape') { event.preventDefault(); insertions.setLinkOpen(false) }
            }}>
              <div className="min-w-0 flex-1 space-y-2">
                <Label htmlFor={`document-link-${input.documentId}`}>{t('documents.editor.link.url')}</Label>
                <Input id={`document-link-${input.documentId}`} type="url" value={insertions.linkHref} onChange={(event) => insertions.setLinkHref(event.target.value)} placeholder={t('documents.editor.link.placeholder')} />
              </div>
              <Button type="button" onClick={insertions.applyLink}><Link2 />{t('documents.editor.link.apply')}</Button>
              <Button type="button" variant="outline" onClick={insertions.removeLink}><Unlink />{t('documents.editor.link.remove')}</Button>
              <Button type="button" variant="ghost" onClick={() => insertions.setLinkOpen(false)}>{t('documents.actions.cancel')}</Button>
            </div>
          ) : null}
        </div>
        <DocumentCanvas editor={editorModel.editor} title={title} readOnly={effectiveReadOnly} outlineOpen={outlineOpen} notice={availabilityNotice} onOpenLink={insertions.openLink} onComment={selectionCommentHandler} />
      </div>
      <EntityPicker open={insertions.entityPickerOpen} onOpenChange={insertions.setPickerOpen} onPick={(pick) => { void insertions.handleEntityPick(pick) }} />
      <RecordFieldsDialog
        documentId={input.documentId}
        linkId={insertions.recordFieldsLinkId}
        editor={editorModel.editor}
        canInsert={!effectiveReadOnly && Boolean(editorModel.editor)}
        onOpenChange={(open) => { if (!open) insertions.closeRecordFields() }}
      />
      <input ref={insertions.fileInputRef} type="file" accept="image/*" className="hidden" aria-label={t('documents.editor.imageInput')} onChange={(event) => { void insertions.handleFiles(event.target.files) }} />
    </div>
  )
}
