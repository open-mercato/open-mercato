'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { ArrowLeft, Copy, Send } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import type { LegalDocumentLocalesMap } from '../data/entities'
import { LegalDocumentLocaleTabs } from './LegalDocumentLocaleTabs'
import { useLegalDocumentMutation } from './useLegalDocumentMutation'
import {
  createNewVersionFromDocumentRequest,
  publishLegalDocumentRequest,
  type LegalDocumentDetail,
} from './legalDocumentsApi'

const STATUS_MAP: StatusMap<'draft' | 'published'> = {
  draft: 'warning',
  published: 'success',
}

function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function LegalDocumentEditorClient({
  mode,
  documentId,
}: {
  mode: 'create' | 'edit'
  documentId?: string
}) {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const isInstanceScope = searchParams.get('scope') === 'instance'
  const scopeQuery = isInstanceScope ? '?scope=instance' : ''
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const mutateDocument = useLegalDocumentMutation(`content:legal-documents:editor:${documentId ?? mode}${scopeQuery}`)

  const [loading, setLoading] = React.useState(mode === 'edit')
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [publishing, setPublishing] = React.useState(false)
  const [doc, setDoc] = React.useState<LegalDocumentDetail | null>(null)
  const [kind, setKind] = React.useState('privacy')
  const [effectiveAtLocal, setEffectiveAtLocal] = React.useState('')
  const [locales, setLocales] = React.useState<LegalDocumentLocalesMap>({
    en: { title: 'Privacy Policy', markdown: '' },
  })

  const loadDocument = React.useCallback(async () => {
    if (mode !== 'edit' || !documentId) return
    setLoading(true)
    setLoadError(null)
    try {
      const url = `/api/content/legal-documents?id=${encodeURIComponent(documentId)}${isInstanceScope ? '&scope=instance' : ''}`
      const res = await apiCall<{ items?: LegalDocumentDetail[] }>(url)
      const found = res.result?.items?.[0] ?? null
      if (!res.ok || !found) {
        setLoadError(t('content.legalDocuments.errors.loadFailed', 'Failed to load legal documents.'))
        return
      }
      setDoc(found)
      setKind(found.kind)
      setEffectiveAtLocal(toDatetimeLocalValue(found.effectiveAt))
      setLocales(found.status === 'published' ? (found.publishedLocales ?? found.locales) : found.locales)
    } catch {
      setLoadError(t('content.legalDocuments.errors.loadFailed', 'Failed to load legal documents.'))
    } finally {
      setLoading(false)
    }
  }, [documentId, isInstanceScope, mode, t])

  React.useEffect(() => {
    void loadDocument()
  }, [loadDocument])

  const isPublished = doc?.status === 'published'

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    if (isPublished) return
    const effectiveAt = effectiveAtLocal ? new Date(effectiveAtLocal).toISOString() : null
    const scope = isInstanceScope ? { scope: 'instance' } : {}
    const errorMessage = t('content.legalDocuments.errors.saveFailed', 'Failed to save legal document.')
    if (mode === 'create') {
      const payload = { kind, locales, effectiveAt, ...scope }
      await mutateDocument({
        operation: () => apiCall<{ id?: string; error?: string }>('/api/content/legal-documents', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        entityId: 'content:legal_document',
        mutationPayload: payload,
        errorMessage,
        setPending: setSaving,
        onSuccess: (result) => {
          if (!result?.id) {
            flash(errorMessage, 'error')
            return
          }
          flash(t('content.legalDocuments.flash.created', 'Legal document draft created.'), 'success')
          router.push(`/backend/content/legal-documents/${result.id}${scopeQuery}`)
        },
      })
    } else if (doc) {
      const payload = { id: doc.id, locales, effectiveAt, ...scope }
      await mutateDocument({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(doc.updatedAt), () =>
          apiCall<{ ok?: boolean; error?: string }>('/api/content/legal-documents', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        ),
        entityId: 'content:legal_document',
        recordId: doc.id,
        mutationPayload: payload,
        errorMessage,
        setPending: setSaving,
        onConflict: loadDocument,
        onSuccess: async () => {
          flash(t('content.legalDocuments.flash.updated', 'Legal document draft saved.'), 'success')
          await loadDocument()
        },
      })
    }
  }

  const handlePublish = async () => {
    if (!doc || doc.status === 'published') return
    const confirmed = await confirm({
      title: t('content.legalDocuments.confirm.publishTitle', 'Publish version {version}?', { version: String(doc.version) }),
      text: t('content.legalDocuments.confirm.publishText', 'Publishing bakes the current controller identity tokens into an immutable snapshot and activates this version. Published documents cannot be edited or deleted.'),
      confirmText: t('content.legalDocuments.confirm.publishAction', 'Publish now'),
    })
    if (!confirmed) return

    const effectiveAt = effectiveAtLocal ? new Date(effectiveAtLocal).toISOString() : undefined
    await mutateDocument({
      operation: () => publishLegalDocumentRequest({ id: doc.id, updatedAt: doc.updatedAt, effectiveAt, isInstanceScope }),
      entityId: 'content:legal_document',
      recordId: doc.id,
      mutationPayload: { id: doc.id, expectedUpdatedAt: doc.updatedAt, effectiveAt },
      errorMessage: t('content.legalDocuments.errors.publishFailed', 'Failed to publish legal document.'),
      setPending: setPublishing,
      onConflict: loadDocument,
      onSuccess: async () => {
        flash(t('content.legalDocuments.flash.published', 'Legal document published.'), 'success')
        await loadDocument()
      },
    })
  }

  const handleNewVersion = async () => {
    if (!doc) return
    const payload = { kind: doc.kind, sourceDocumentId: doc.id }
    const errorMessage = t('content.legalDocuments.errors.saveFailed', 'Failed to save legal document.')
    await mutateDocument({
      operation: () => createNewVersionFromDocumentRequest({ ...payload, isInstanceScope }),
      entityId: 'content:legal_document',
      mutationPayload: payload,
      errorMessage,
      onSuccess: (result) => {
        if (!result?.id) {
          flash(errorMessage, 'error')
          return
        }
        flash(
          t('content.legalDocuments.flash.newVersionCreated', 'Created draft v{version} from previous version.', {
            version: String(result.version ?? doc.version + 1),
          }),
          'success',
        )
        router.push(`/backend/content/legal-documents/${result.id}${scopeQuery}`)
      },
    })
  }

  if (loading) return <LoadingMessage label={t('common.loading', 'Loading...')} />
  if (loadError) return <ErrorMessage label={loadError} />

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Button asChild variant="ghost" size="sm">
            <Link href="/backend/content/legal-documents">
              <ArrowLeft className="mr-1 size-4" aria-hidden="true" />
              {t('content.legalDocuments.actions.back', 'Back to list')}
            </Link>
          </Button>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">
            {mode === 'create'
              ? t('content.legalDocuments.createTitle', 'New legal document')
              : isPublished
                ? t('content.legalDocuments.viewTitle', 'Published legal document')
                : t('content.legalDocuments.editTitle', 'Edit legal document')}
          </h1>
          {doc ? (
            <StatusBadge variant={STATUS_MAP[doc.status]} dot>
              {doc.status === 'published'
                ? `${t('content.legalDocuments.status.published', 'Published')} — v${doc.version}`
                : `${t('content.legalDocuments.status.draft', 'Draft')} — v${doc.version}`}
            </StatusBadge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {doc && doc.status === 'draft' ? (
            <Button type="button" variant="outline" disabled={publishing || saving} onClick={() => void handlePublish()}>
              <Send className="mr-1 size-4" aria-hidden="true" />
              {t('content.legalDocuments.actions.publish', 'Publish')}
            </Button>
          ) : null}
          {doc && doc.status === 'published' ? (
            <Button type="button" onClick={() => void handleNewVersion()}>
              <Copy className="mr-1 size-4" aria-hidden="true" />
              {t('content.legalDocuments.actions.newVersion', 'New version from this')}
            </Button>
          ) : null}
        </div>
      </div>

      {isPublished && doc ? (
        <Alert status="information" style="light">
          <AlertTitle>{t('content.legalDocuments.editor.publishedNoticeTitle', 'Published version is immutable')}</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{t('content.legalDocuments.editor.publishedNoticeBody', 'Published snapshots cannot be edited or deleted because consent evidence references their hash. Create a new version to make changes.')}</p>
            {doc.contentHash ? (
              <p className="font-mono text-xs">{t('content.legalDocuments.editor.contentHashLabel', 'Content hash')}: {doc.contentHash}</p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <form onSubmit={(e) => void handleSave(e)} className="space-y-6 rounded-lg border border-border bg-card p-6 shadow-sm">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="legal-doc-kind">{t('content.legalDocuments.editor.kindLabel', 'Document kind')}</Label>
            <select
              id="legal-doc-kind"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground disabled:opacity-50"
              value={kind}
              disabled={mode === 'edit'}
              onChange={(e) => {
                const nextKind = e.target.value
                setKind(nextKind)
                if (mode === 'create') {
                  setLocales((prev) => ({
                    ...prev,
                    en: { title: nextKind === 'terms' ? 'Terms of Service' : 'Privacy Policy', markdown: prev.en?.markdown ?? '' },
                  }))
                }
              }}
            >
              <option value="privacy">{t('content.legalDocuments.kinds.privacy', 'Privacy Policy')}</option>
              <option value="terms">{t('content.legalDocuments.kinds.terms', 'Terms of Service')}</option>
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="legal-doc-effective-at">{t('content.legalDocuments.editor.effectiveAtLabel', 'Effective date (optional)')}</Label>
            <Input id="legal-doc-effective-at" type="datetime-local" value={effectiveAtLocal} disabled={isPublished} onChange={(e) => setEffectiveAtLocal(e.target.value)} />
            <p className="text-xs text-muted-foreground">{t('content.legalDocuments.editor.effectiveAtHint', 'Defaults to publish time when left blank. Future dates delay public activation until that timestamp.')}</p>
          </div>
        </div>

        <LegalDocumentLocaleTabs locales={locales} onChange={setLocales} readOnly={isPublished} />

        {!isPublished ? (
          <div className="flex items-center justify-end gap-2 border-t border-border pt-4">
            <Button type="submit" disabled={saving}>{t('content.legalDocuments.actions.saveDraft', 'Save draft')}</Button>
          </div>
        ) : null}
      </form>
      {ConfirmDialogElement}
    </div>
  )
}
