"use client"

import * as React from 'react'
import { Upload, Trash2, File, FileText, FileSpreadsheet, FileArchive, FileAudio, FileVideo, FileCode } from 'lucide-react'
import { Button } from '../../primitives/button'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasMoreFromPage } from '@open-mercato/shared/lib/pagination/load-more'
import { buildAttachmentFileUrl } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { cn } from '@open-mercato/shared/lib/utils'
import { AttachmentVisualPreview, formatAttachmentFileSize } from './AttachmentVisualPreview'
import { AttachmentDeleteDialog } from './AttachmentDeleteDialog'
import { AttachmentMetadataDialog, type AttachmentItem, type AttachmentMetadataSavePayload } from './AttachmentMetadataDialog'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import { useRegisteredComponent } from '../injection/useRegisteredComponent'
import { useEffectiveDetailReadOnly } from './DetailReadOnly'

type AttachmentsResponse = {
  items?: AttachmentItem[]
  total?: number
  page?: number
  pageSize?: number
  totalPages?: number
  error?: string
}

const PAGE_SIZE = 24

type Props = {
  entityId: string
  recordId: string | null
  title?: string
  description?: string
  className?: string
  showHeader?: boolean
  compact?: boolean
  readOnly?: boolean
  readOnlyNotice?: React.ReactNode
  hideWhenUnavailable?: boolean
  onChanged?: () => void
}

function AttachmentsSectionImpl({
  entityId,
  recordId,
  title,
  description,
  className,
  showHeader = true,
  compact = false,
  readOnly: readOnlyProp = false,
  readOnlyNotice,
  hideWhenUnavailable = false,
  onChanged,
}: Props) {
  const readOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const t = useT()
  const [items, setItems] = React.useState<AttachmentItem[]>([])
  const [page, setPage] = React.useState(1)
  // Short-page termination instead of a `total`/`totalPages` bound — see
  // `hasMoreFromPage`. This endpoint clamps, so `load` also checks it was
  // served the page it asked for.
  const [hasMore, setHasMore] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [unavailableRecordId, setUnavailableRecordId] = React.useState<string | null>(null)
  const [isUploading, setIsUploading] = React.useState(false)
  const [isDragOver, setIsDragOver] = React.useState(false)
  const [metadataOpen, setMetadataOpen] = React.useState(false)
  const [selectedItem, setSelectedItem] = React.useState<AttachmentItem | null>(null)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const [deleteTarget, setDeleteTarget] = React.useState<AttachmentItem | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const uploadingRef = React.useRef(false)

  const load = React.useCallback(async (targetPage = 1, replace = true) => {
    if (!recordId) return
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({
        entityId,
        recordId,
        page: String(targetPage),
        pageSize: String(PAGE_SIZE),
      })
      const call = await apiCall<AttachmentsResponse>(
        `/api/attachments?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      if (hideWhenUnavailable && replace && call.status === 404) {
        setUnavailableRecordId(recordId)
        return
      }
      setUnavailableRecordId(null)
      if (!call.ok) {
        const message = call.result?.error || t('attachments.library.errors.load', 'Failed to load attachments.')
        throw new Error(message)
      }
      const payload = call.result ?? { items: [] }
      const nextItems = Array.isArray(payload.items) ? payload.items : []
      // `/api/attachments` clamps the requested page to the last one — for the
      // offset and for the page it echoes back — so a request past the end does
      // not come back short, it comes back full, re-serving the last page. Take
      // an echoed page below the one asked for as the end of the list: appending
      // it would duplicate every row, and its clamped page number would never
      // advance, leaving the affordance with no terminating state.
      const returnedPage = typeof payload.page === 'number' ? payload.page : targetPage
      const servedRequestedPage = returnedPage >= targetPage
      setItems((current) => {
        if (replace) return nextItems
        if (!servedRequestedPage) return current
        const merged = new Map(current.map((item) => [item.id, item]))
        nextItems.forEach((item) => merged.set(item.id, item))
        return Array.from(merged.values())
      })
      setPage(returnedPage)
      setHasMore(servedRequestedPage && hasMoreFromPage(nextItems.length, PAGE_SIZE))
    } catch (err: any) {
      setError(err?.message || t('attachments.library.errors.load', 'Failed to load attachments.'))
    } finally {
      setLoading(false)
    }
  }, [entityId, hideWhenUnavailable, recordId, t])

  React.useEffect(() => {
    if (recordId) {
      void load()
    } else {
      setItems([])
      setPage(1)
      setHasMore(false)
      setError(null)
    }
  }, [load, recordId])

  const acceptFiles = React.useCallback(
    async (files: FileList | null) => {
      if (readOnly || !files || !files.length || !recordId || uploadingRef.current) return
      uploadingRef.current = true
      setError(null)
      setIsUploading(true)
      let uploadedCount = 0
      let uploadError: string | null = null
      try {
        for (const file of Array.from(files)) {
          const fd = new FormData()
          fd.set('entityId', entityId)
          fd.set('recordId', recordId)
          fd.set('file', file)
          const call = await apiCall<{ ok?: boolean; item?: AttachmentItem; error?: string }>(
            '/api/attachments',
            { method: 'POST', body: fd },
            { fallback: null },
          )
          if (!call.ok) {
            const message = call.result?.error || t('attachments.library.upload.failed', 'Upload failed.')
            throw new Error(message)
          }
          uploadedCount += 1
        }
      } catch (err: any) {
        uploadError = err?.message || t('attachments.library.upload.failed', 'Upload failed.')
      }
      try {
        if (uploadedCount > 0) {
          await load(1, true)
          onChanged?.()
        }
      } finally {
        if (uploadError) setError(uploadError)
        uploadingRef.current = false
        setIsUploading(false)
        if (fileInputRef.current) {
          fileInputRef.current.value = ''
        }
      }
    },
    [entityId, load, onChanged, readOnly, recordId, t],
  )

  const handleDrop = React.useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      setIsDragOver(false)
      void acceptFiles(event.dataTransfer?.files ?? null)
    },
    [acceptFiles],
  )

  const handleDragOver = React.useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragOver(true)
  }, [])

  const handleDragLeave = React.useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragOver(false)
  }, [])

  const openMetadataDialog = React.useCallback((item: AttachmentItem) => {
    if (readOnly) return
    setSelectedItem(item)
    setMetadataOpen(true)
  }, [readOnly])

  const openDeleteDialog = React.useCallback((item: AttachmentItem) => {
    if (readOnly) return
    setDeleteTarget(item)
    setDeleteOpen(true)
  }, [readOnly])

  React.useEffect(() => {
    if (!readOnly) return
    setMetadataOpen(false)
    setDeleteOpen(false)
    setDeleteTarget(null)
    setIsDragOver(false)
  }, [readOnly])

  const handleDelete = React.useCallback(async () => {
    if (readOnly || !deleteTarget) return
    try {
      const call = await apiCall<{ error?: string }>(
        `/api/attachments?id=${encodeURIComponent(deleteTarget.id)}`,
        { method: 'DELETE' },
      )
      if (!call.ok) {
        const message = call.result?.error || t('attachments.library.errors.delete', 'Failed to delete attachment.')
        throw new Error(message)
      }
      setDeleteOpen(false)
      setDeleteTarget(null)
      await load(1, true)
      onChanged?.()
    } catch (err: any) {
      setError(err?.message || t('attachments.library.errors.delete', 'Failed to delete attachment.'))
    }
  }, [deleteTarget, load, onChanged, readOnly, t])

  const handleMetadataSave = React.useCallback(
    async (id: string, payload: AttachmentMetadataSavePayload) => {
      if (readOnly) return
      const body: Record<string, unknown> = {
        tags: payload.tags,
        assignments: payload.assignments,
      }
      if (payload.customFields && Object.keys(payload.customFields).length) {
        body.customFields = payload.customFields
      }
      const call = await apiCall<{ error?: string }>(`/api/attachments/library/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!call.ok) {
        const message = call.result?.error || t('attachments.library.metadata.error', 'Failed to update metadata.')
        throw new Error(message)
      }
      setMetadataOpen(false)
      await load(1, true)
      onChanged?.()
    },
    [load, onChanged, readOnly, t],
  )

  const sectionTitle = title ?? t('attachments.library.title', 'Attachments')

  if (hideWhenUnavailable && recordId && unavailableRecordId === recordId) return null

  return (
    <div className={cn('space-y-4', className)}>
      {showHeader ? (
        <div className="space-y-1">
          <div className="text-base font-medium">{sectionTitle}</div>
          {description ? <div className="text-sm text-muted-foreground">{description}</div> : null}
        </div>
      ) : null}

      {readOnly ? (readOnlyNotice ?? null) : !recordId ? (
        <div className="rounded-md border border-dashed border-border/70 px-4 py-6 text-sm text-muted-foreground">
          {t('attachments.library.upload.saveFirst', 'Save the record before uploading files.')}
        </div>
      ) : (
        <div
          className={cn(
            'flex flex-col items-center justify-center rounded-lg border border-dashed p-6 text-center transition-colors',
            isDragOver ? 'border-primary bg-primary/5' : 'border-muted-foreground/30',
          )}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          role="presentation"
        >
          <Upload className="mx-auto h-6 w-6 text-muted-foreground" />
          <p className="mt-2 text-sm text-muted-foreground">
            {t('attachments.library.upload.dropHint', 'Drag and drop files here or click to upload.')}
          </p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => fileInputRef.current?.click()} disabled={isUploading}>
            {isUploading ? t('attachments.library.upload.submitting', 'Uploading…') : t('attachments.library.upload.choose', 'Choose files')}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            disabled={isUploading}
            onChange={(event) => void acceptFiles(event.target.files)}
          />
        </div>
      )}

      {error ? <p role="alert" className="text-xs font-medium text-status-error-text">{error}</p> : null}

      {loading ? (
        <div className="text-sm text-muted-foreground">{t('attachments.library.loading', 'Loading attachments…')}</div>
      ) : items.length ? (
        <div className={cn(
          'grid gap-3',
          compact ? 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-5' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
        )}>
          {items.map((item) => {
            const preview = (
              <>
                <AttachmentVisualPreview
                  fileName={item.fileName}
                  mimeType={item.mimeType}
                  thumbnailUrl={item.thumbnailUrl}
                  className={compact ? 'aspect-[2/1] w-full' : 'aspect-[4/3] w-full'}
                />
                <div className={cn('space-y-1 w-full', compact ? 'p-2' : 'p-3')}>
                  <div className={cn('truncate font-medium', compact ? 'text-xs' : 'text-sm')} title={item.fileName}>
                    {item.fileName}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {formatAttachmentFileSize(item.fileSize)}
                  </div>
                </div>
              </>
            )
            return (
              <div
                key={item.id}
                role="group"
                className="group relative flex flex-col overflow-hidden rounded-lg border bg-card text-left transition-shadow hover:shadow-sm focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2"
              >
                {readOnly ? (
                  <Button variant="ghost" asChild className="flex h-auto w-full flex-col items-stretch rounded-lg p-0 text-left hover:bg-transparent focus-visible:outline-none focus-visible:ring-0">
                    <a href={buildAttachmentFileUrl(item.id, { download: true })} download aria-label={item.fileName}>
                      {preview}
                    </a>
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={item.fileName}
                      onClick={() => openMetadataDialog(item)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          openMetadataDialog(item)
                        }
                      }}
                      className="flex h-auto w-full flex-col items-stretch rounded-lg p-0 text-left hover:bg-transparent focus-visible:outline-none focus-visible:ring-0"
                    >
                      {preview}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute right-2 top-2 z-10 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100"
                      onClick={(event) => {
                        event.stopPropagation()
                        openDeleteDialog(item)
                      }}
                      aria-label={t('attachments.library.delete', 'Delete attachment')}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </>
                )}
              </div>
            )
          })}
        </div>
      ) : readOnly && readOnlyNotice ? null : (
        <div className="text-sm text-muted-foreground">
          {t('attachments.library.table.empty', 'No attachments found.')}
        </div>
      )}

      {items.length > 0 && hasMore ? (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => { void load(page + 1, false) }}
            disabled={loading}
          >
            {t('attachments.library.loadMore', 'Load more')}
          </Button>
        </div>
      ) : null}

      {!readOnly ? (
        <>
          <AttachmentMetadataDialog
            open={metadataOpen}
            onOpenChange={setMetadataOpen}
            item={selectedItem}
            availableTags={[]}
            onSave={handleMetadataSave}
          />
          <AttachmentDeleteDialog
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            fileName={deleteTarget?.fileName}
            onConfirm={handleDelete}
            isDeleting={false}
          />
        </>
      ) : null}
    </div>
  )
}

export function AttachmentsSection(props: Props) {
  const handle = ComponentReplacementHandles.section('ui.detail', 'AttachmentsSection')
  const Resolved = useRegisteredComponent<Props>(
    handle,
    AttachmentsSectionImpl as React.ComponentType<Props>,
  )

  return (
    <div data-component-handle={handle}>
      <Resolved {...props} />
    </div>
  )
}
