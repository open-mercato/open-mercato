"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { TagsInput } from '@open-mercato/ui/backend/inputs/TagsInput'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { CrudForm, type CrudField, type CrudFormGroup, type CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { hasFeature } from '@open-mercato/shared/security/features'
import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import type { LucideIcon } from 'lucide-react'
import { Download, Plus, Upload, Trash2, File, FileText, FileSpreadsheet, FileArchive, FileAudio, FileVideo, FileCode } from 'lucide-react'
import { buildAttachmentFileUrl, buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { cn } from '@open-mercato/shared/lib/utils'
import { AttachmentDeleteDialog, AttachmentMetadataDialog, type AttachmentItem, type AttachmentMetadataSavePayload, type AssignmentDraft } from '@open-mercato/ui/backend/detail'

type AttachmentAssignment = {
  type: string
  id: string
  href?: string | null
  label?: string | null
}

type AttachmentRow = AttachmentItem

type AttachmentLibraryResponse = {
  items: AttachmentRow[]
  page: number
  pageSize: number
  total: number
  totalPages: number
  totalIsCapped?: boolean
  availableTags: string[]
  partitions: Array<{ code: string; title: string; description?: string | null; isPublic?: boolean }>
  error?: string
}

const PAGE_SIZE = 25
const ENV_APP_URL = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
const LIBRARY_ENTITY_ID = 'attachments:library'

function filterLibraryAssignments(assignments?: AttachmentAssignment[] | null): AttachmentAssignment[] {
  return (assignments ?? []).filter((assignment) => assignment.type !== LIBRARY_ENTITY_ID)
}

function formatFileSize(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let current = value
  while (current >= 1024 && idx < units.length - 1) {
    current /= 1024
    idx += 1
  }
  return `${current.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}

function humanDate(value: string, locale?: string): string {
  return formatDisplayDateTime(value, locale) ?? value
}

function buildFilterSignature(values: FilterValues): string {
  return JSON.stringify(values, Object.keys(values).sort((a, b) => a.localeCompare(b)))
}

function resolveAbsoluteUrl(path: string): string {
  if (!path) return path
  if (/^https?:\/\//i.test(path)) return path
  const base =
    ENV_APP_URL ||
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '')
  if (!base) return path
  const normalizedBase = base.replace(/\/$/, '')
  return `${normalizedBase}${path.startsWith('/') ? path : `/${path}`}`
}

function resolveFileExtension(fileName?: string | null): string {
  if (!fileName) return ''
  const normalized = fileName.trim()
  if (!normalized) return ''
  const lastDot = normalized.lastIndexOf('.')
  if (lastDot === -1 || lastDot === normalized.length - 1) return ''
  return normalized.slice(lastDot + 1).toLowerCase()
}

const EXTENSION_ICON_MAP: Record<string, LucideIcon> = {
  pdf: FileText,
  doc: FileText,
  docx: FileText,
  txt: FileText,
  md: FileText,
  rtf: FileText,
  xls: FileSpreadsheet,
  xlsx: FileSpreadsheet,
  csv: FileSpreadsheet,
  ods: FileSpreadsheet,
  ppt: FileText,
  pptx: FileText,
  zip: FileArchive,
  gz: FileArchive,
  rar: FileArchive,
  tgz: FileArchive,
  '7z': FileArchive,
  tar: FileArchive,
  json: FileCode,
  js: FileCode,
  ts: FileCode,
  jsx: FileCode,
  tsx: FileCode,
  html: FileCode,
  css: FileCode,
  xml: FileCode,
  yaml: FileCode,
  yml: FileCode,
  mp3: FileAudio,
  wav: FileAudio,
  flac: FileAudio,
  ogg: FileAudio,
  mp4: FileVideo,
  mov: FileVideo,
  avi: FileVideo,
  webm: FileVideo,
}

const MIME_FALLBACK_ICONS: Record<string, LucideIcon> = {
  audio: FileAudio,
  video: FileVideo,
  text: FileText,
  application: FileText,
}

function resolveAttachmentPlaceholder(mimeType?: string | null, fileName?: string | null): { icon: LucideIcon; label: string } {
  const extension = resolveFileExtension(fileName)
  const normalizedMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : ''
  if (extension && EXTENSION_ICON_MAP[extension]) {
    return { icon: EXTENSION_ICON_MAP[extension], label: extension.toUpperCase() }
  }
  if (!extension && normalizedMime.includes('pdf')) {
    return { icon: FileText, label: 'PDF' }
  }
  if (!extension && normalizedMime.includes('zip')) {
    return { icon: FileArchive, label: 'ZIP' }
  }
  if (!extension && normalizedMime.includes('json')) {
    return { icon: FileCode, label: 'JSON' }
  }
  const mimeRoot = normalizedMime.split('/')[0] || ''
  if (mimeRoot && MIME_FALLBACK_ICONS[mimeRoot]) {
    return { icon: MIME_FALLBACK_ICONS[mimeRoot], label: mimeRoot.toUpperCase() }
  }
  const fallbackSource = extension || mimeRoot || 'file'
  const fallbackLabel = fallbackSource.slice(0, 6).toUpperCase()
  return { icon: File, label: fallbackLabel }
}

function normalizeCustomFieldSubmitValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((entry) => entry !== undefined)
  }
  if (value === undefined) return null
  return value
}


type AttachmentUploadFormValues = {
  files: File[]
  partitionCode?: string
  tags?: string[]
  assignments?: AssignmentDraft[]
} & Record<string, unknown>

type AssignmentsEditorProps = {
  value: AssignmentDraft[]
  onChange: (next: AssignmentDraft[]) => void
  labels: {
    title: string
    description: string
    empty?: string
    type: string
    id: string
    href: string
    label?: string
    add: string
    remove: string
  }
  disabled?: boolean
}

export function AttachmentAssignmentsEditor({ value, onChange, labels, disabled }: AssignmentsEditorProps) {
  const t = useT()
  const handleChange = React.useCallback(
    (index: number, patch: Partial<AssignmentDraft>) => {
      onChange(value.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)))
    },
    [onChange, value],
  )

  const handleRemove = React.useCallback(
    (index: number) => {
      onChange(value.filter((_, idx) => idx !== index))
    },
    [onChange, value],
  )

  const handleAdd = React.useCallback(() => {
    onChange([...value, { type: '', id: '', href: '', label: '' }])
  }, [onChange, value])

  return (
    <div className="space-y-2">
      <div>
        <div className="text-sm font-medium">{labels.title}</div>
        <div className="text-xs text-muted-foreground">{labels.description}</div>
      </div>
      <div className="space-y-3">
        {value.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            {labels.empty ?? t('attachments.library.upload.assignments.empty', 'No assignments yet.')}
          </div>
        ) : (
          value.map((entry, index) => (
            <div key={index} className="rounded border p-3 space-y-2">
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium">{labels.type}</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    value={entry.type}
                    disabled={disabled}
                    onChange={(event) => handleChange(index, { type: event.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">{labels.id}</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    value={entry.id}
                    disabled={disabled}
                    onChange={(event) => handleChange(index, { id: event.target.value })}
                  />
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium">{labels.href}</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    value={entry.href ?? ''}
                    disabled={disabled}
                    onChange={(event) => handleChange(index, { href: event.target.value })}
                  />
                </div>
                {labels.label ? (
                  <div className="space-y-1">
                    <label className="text-xs font-medium">{labels.label}</label>
                    <input
                      className="w-full rounded border px-2 py-1 text-sm"
                      value={entry.label ?? ''}
                      disabled={disabled}
                      onChange={(event) => handleChange(index, { label: event.target.value })}
                    />
                  </div>
                ) : null}
              </div>
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => handleRemove(index)}
                  className="inline-flex items-center gap-1 text-muted-foreground"
                >
                  <Trash2 className="h-4 w-4" />
                  {labels.remove}
                </Button>
              </div>
            </div>
          ))
        )}
      </div>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={handleAdd} className="inline-flex items-center gap-1">
        <Plus className="h-4 w-4" />
        {labels.add}
      </Button>
    </div>
  )
}

type AttachmentFilesFieldProps = CrudCustomFieldRenderProps & {
  labels: {
    dropHint: string
    choose: string
    uploading: string
    empty: string
    removeFile: (fileName: string) => string
  }
  uploading: boolean
  uploadedFiles: ReadonlySet<File>
}

function AttachmentFilesField({
  value,
  setValue,
  disabled,
  labels,
  uploading,
  uploadedFiles,
}: AttachmentFilesFieldProps) {
  const files = React.useMemo(() => (Array.isArray(value) ? (value as File[]) : []), [value])
  const pendingFiles = React.useMemo(() => files.filter((file) => !uploadedFiles.has(file)), [files, uploadedFiles])
  const [isDragOver, setDragOver] = React.useState(false)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)

  const acceptFiles = React.useCallback(
    (list: FileList | null) => {
      if (!list?.length) return
      const dedupe = new Map<string, File>(files.map((file) => [`${file.name}:${file.size}`, file]))
      Array.from(list).forEach((file) => {
        dedupe.set(`${file.name}:${file.size}`, file)
      })
      setValue(Array.from(dedupe.values()))
    },
    [files, setValue],
  )

  const handleDrop = React.useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || uploading) return
      event.preventDefault()
      event.stopPropagation()
      setDragOver(false)
      acceptFiles(event.dataTransfer?.files ?? null)
    },
    [acceptFiles, disabled, uploading],
  )

  const handleDragOver = React.useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || uploading) return
      event.preventDefault()
      event.stopPropagation()
      setDragOver(true)
    },
    [disabled, uploading],
  )

  const handleDragLeave = React.useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setDragOver(false)
  }, [])

  const removeFile = React.useCallback(
    (name: string, size: number) => {
      if (disabled || uploading) return
      setValue(files.filter((file) => !(file.name === name && file.size === size)))
    },
    [disabled, files, setValue, uploading],
  )

  const pickFiles = React.useCallback(() => {
    if (disabled || uploading) return
    fileInputRef.current?.click()
  }, [disabled, uploading])

  const renderFileList = () => {
    if (!pendingFiles.length) {
      return <p className="text-xs text-muted-foreground">{labels.empty}</p>
    }
    return (
      <div className="space-y-2">
        {pendingFiles.map((candidate) => (
          <div key={`${candidate.name}-${candidate.size}`} className="flex items-center justify-between rounded border px-3 py-2 text-sm">
            <div>
              <div className="font-medium">{candidate.name}</div>
              <div className="text-xs text-muted-foreground">{formatFileSize(candidate.size)}</div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => removeFile(candidate.name, candidate.size)}
              disabled={disabled || uploading}
              aria-label={labels.removeFile(candidate.name)}
              title={labels.removeFile(candidate.name)}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <div
        className={cn(
          'flex flex-col items-center justify-center rounded-lg border border-dashed p-6 text-center transition-colors',
          isDragOver ? 'border-primary bg-primary/5' : 'border-muted-foreground/30',
          disabled || uploading ? 'opacity-70' : '',
        )}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        role="presentation"
      >
        <Upload className="mx-auto h-6 w-6 text-muted-foreground" />
        <p className="mt-2 text-sm text-muted-foreground">{labels.dropHint}</p>
        <Button type="button" variant="outline" size="sm" className="mt-4" onClick={pickFiles} disabled={disabled || uploading}>
          {uploading ? labels.uploading : labels.choose}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          multiple
          onChange={(event) => {
            acceptFiles(event.target.files)
            event.currentTarget.value = ''
          }}
          disabled={disabled || uploading}
        />
      </div>
      {renderFileList()}
    </div>
  )
}

type AttachmentUploadFormProps = {
  partitions: Array<{ code: string; title: string }>
  availableTags: string[]
  onUploaded: () => void
  onCancel: () => void
}

function AttachmentUploadForm({ partitions, availableTags, onUploaded, onCancel }: AttachmentUploadFormProps) {
  const t = useT()
  const [isUploading, setIsUploading] = React.useState(false)
  const [uploadProgress, setUploadProgress] = React.useState<{ completed: number; total: number }>({ completed: 0, total: 0 })
  const [uploadedFiles, setUploadedFiles] = React.useState<ReadonlySet<File>>(() => new Set())

  const partitionOptions = React.useMemo(
    () =>
      partitions.map((entry) => ({
        value: entry.code,
        label: entry.title || entry.code,
      })),
    [partitions],
  )

  const assignmentLabels = React.useMemo(
    () => ({
      title: t('attachments.library.upload.assignments.title', 'Assignments'),
      description: t(
        'attachments.library.upload.assignments.description',
        'Optionally link this file to existing records now or add them later.',
      ),
      empty: t('attachments.library.upload.assignments.empty', 'No assignments yet.'),
      type: t('attachments.library.upload.assignments.type', 'Type'),
      id: t('attachments.library.upload.assignments.id', 'Record ID'),
      href: t('attachments.library.upload.assignments.href', 'Link'),
      label: t('attachments.library.upload.assignments.label', 'Label'),
      add: t('attachments.library.upload.assignments.add', 'Add assignment'),
      remove: t('attachments.library.upload.assignments.remove', 'Remove'),
    }),
    [t],
  )

  const formSchema = React.useMemo(
    () =>
      z
        .object({
          files: z.array(z.any()).min(1, { message: t('attachments.library.upload.fileRequired', 'Select at least one file to upload.') }),
          partitionCode: z.string().optional(),
          tags: z.array(z.string()).optional(),
          assignments: z
            .array(
              z.object({
                type: z.string().min(1),
                id: z.string().min(1),
                href: z.string().optional(),
                label: z.string().optional(),
              }),
            )
            .optional(),
        })
        .passthrough(),
    [t],
  )

  const fields = React.useMemo<CrudField[]>(() => {
    return [
      {
        id: 'files',
        label: t('attachments.library.upload.file', 'Files'),
        type: 'custom',
        component: (props) => (
          <AttachmentFilesField
            {...props}
            uploading={isUploading}
            uploadedFiles={uploadedFiles}
            labels={{
              dropHint: t('attachments.library.upload.dropHint', 'Drag and drop files here or click to upload.'),
              choose: t('attachments.library.upload.choose', 'Choose files'),
              uploading: t('attachments.library.upload.submitting', 'Uploading…'),
              empty: t('attachments.library.upload.noFiles', 'No files selected yet.'),
              removeFile: (fileName: string) =>
                t('attachments.library.upload.removeFile', 'Remove {name}', { name: fileName }),
            }}
          />
        ),
      },
      {
        id: 'partitionCode',
        label: t('attachments.library.upload.partition', 'Partition'),
        type: 'select',
        options: [
          { value: '', label: t('attachments.library.upload.partitionDefault', 'Default (private)') },
          ...partitionOptions,
        ],
      },
      {
        id: 'tags',
        label: t('attachments.library.table.tags', 'Tags'),
        type: 'custom',
        component: ({ value, setValue, disabled }) => (
          <TagsInput
            value={Array.isArray(value) ? (value as string[]) : []}
            onChange={(next) => setValue(next)}
            suggestions={availableTags}
            placeholder={t('attachments.library.upload.tagsPlaceholder', 'Add tags')}
            disabled={Boolean(disabled) || isUploading}
          />
        ),
      },
      {
        id: 'assignments',
        label: '',
        type: 'custom',
        component: ({ value, setValue, disabled }) => (
          <AttachmentAssignmentsEditor
            value={Array.isArray(value) ? (value as AssignmentDraft[]) : []}
            onChange={(next) => setValue(next)}
            labels={assignmentLabels}
            disabled={Boolean(disabled) || isUploading}
          />
        ),
      },
    ]
  }, [assignmentLabels, availableTags, isUploading, partitionOptions, t, uploadedFiles])

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    return [
      {
        id: 'details',
        title: t('attachments.library.upload.title', 'Upload attachment'),
        column: 1,
        fields: ['files', 'partitionCode', 'tags', 'assignments'],
      },
      {
        id: 'customFields',
        title: t('entities.customFields.title', 'Custom attributes'),
        column: 2,
        kind: 'customFields',
      },
    ]
  }, [t])

  const uploadPercentage = uploadProgress.total
    ? Math.min(100, Math.round((uploadProgress.completed / uploadProgress.total) * 100))
    : 0

  const handleSubmit = React.useCallback(
    async (values: AttachmentUploadFormValues) => {
      const files = (Array.isArray(values.files) ? values.files : []).filter((file) => !uploadedFiles.has(file))
      if (!files.length) {
        throw new Error(t('attachments.library.upload.fileRequired', 'Select at least one file to upload.'))
      }
      setUploadProgress({ completed: 0, total: files.length })
      setIsUploading(true)
      const acknowledged: File[] = []
      try {
        const tags = Array.isArray(values.tags)
          ? values.tags
              .map((tag) => (typeof tag === 'string' ? tag.trim() : ''))
              .filter((tag) => tag.length > 0)
          : []
        const cleanedAssignments =
          Array.isArray(values.assignments) && values.assignments.length
            ? values.assignments
                .map((assignment) => ({
                  type: assignment.type?.trim() ?? '',
                  id: assignment.id?.trim() ?? '',
                  href: assignment.href?.trim() || undefined,
                  label: assignment.label?.trim() || undefined,
                }))
                .filter((assignment) => assignment.type && assignment.id)
            : []
        const customFields = collectCustomFieldValues(values, {
          transform: (value) => normalizeCustomFieldSubmitValue(value),
        })
        let completed = 0
        for (const file of files) {
          const fd = new FormData()
          fd.set('entityId', LIBRARY_ENTITY_ID)
          fd.set(
            'recordId',
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()),
          )
          fd.set('file', file)
          if (typeof values.partitionCode === 'string' && values.partitionCode.trim().length) {
            fd.set('partitionCode', values.partitionCode.trim())
          }
          if (tags.length) fd.set('tags', JSON.stringify(tags))
          if (cleanedAssignments.length) fd.set('assignments', JSON.stringify(cleanedAssignments))
          if (Object.keys(customFields).length) fd.set('customFields', JSON.stringify(customFields))
          const call = await apiCall<{ error?: string }>('/api/attachments', {
            method: 'POST',
            body: fd,
          })
          if (!call.ok) {
            const message = call.result?.error || t('attachments.library.upload.failed', 'Upload failed.')
            throw new Error(message)
          }
          acknowledged.push(file)
          completed += 1
          setUploadProgress({ completed, total: files.length })
        }
        flash(t('attachments.library.upload.success', 'Attachment uploaded.'), 'success')
        onUploaded()
        onCancel()
      } catch (err: any) {
        const message = err?.message || t('attachments.library.upload.failed', 'Upload failed.')
        flash(message, 'error')
        if (acknowledged.length) {
          setUploadedFiles((current) => new Set([...current, ...acknowledged]))
          onUploaded()
        }
        throw new Error(message)
      } finally {
        setIsUploading(false)
      }
    },
    [onCancel, onUploaded, t, uploadedFiles],
  )

  return (
    <div
      className="relative"
      onKeyDownCapture={(event) => {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        const form = target.closest('form')
        if (!form) return
        event.preventDefault()
        event.stopPropagation()
        if (!isUploading) form.requestSubmit()
      }}
    >
      <CrudForm<AttachmentUploadFormValues>
        embedded
        schema={formSchema}
        entityId={E.attachments.attachment}
        fields={fields}
        groups={groups}
        initialValues={{ files: [], tags: [], assignments: [], partitionCode: '' }}
        submitLabel={
          isUploading
            ? t('attachments.library.upload.submitting', 'Uploading…')
            : t('attachments.library.upload.submit', 'Upload')
        }
        extraActions={
          <Button type="button" variant="outline" onClick={onCancel} disabled={isUploading}>
            {t('attachments.library.upload.cancel', 'Cancel')}
          </Button>
        }
        onSubmit={handleSubmit}
      />
      {isUploading ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-background/80 px-6 text-center backdrop-blur">
          <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-xl border border-border/70 bg-card/95 px-6 py-8 shadow-2xl">
            <Spinner size="lg" className="border-primary/50 border-t-primary" />
            <div className="w-full space-y-3">
              <p className="text-base font-semibold">
                {t('attachments.library.upload.progressLabel', 'Uploading files')}
              </p>
              {uploadProgress.total > 0 ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    {uploadProgress.completed}/{uploadProgress.total}
                  </p>
                  <div className="h-2 w-full rounded bg-muted">
                    <div
                      className="h-2 rounded bg-primary transition-all"
                      style={{
                        width: `${uploadPercentage}%`,
                      }}
                    />
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
type UploadDialogProps = {
  open: boolean
  onOpenChange: (next: boolean) => void
  partitions: Array<{ code: string; title: string }>
  availableTags: string[]
  onUploaded: () => void
}

function AttachmentUploadDialog({ open, onOpenChange, partitions, availableTags, onUploaded }: UploadDialogProps) {
  const t = useT()
  const [formResetKey, setFormResetKey] = React.useState(0)
  const previousOpen = React.useRef(open)

  React.useEffect(() => {
    if (previousOpen.current && !open) {
      setFormResetKey((prev) => prev + 1)
    }
    previousOpen.current = open
  }, [open])

  const handleDialogChange = React.useCallback(
    (next: boolean) => {
      onOpenChange(next)
    },
    [onOpenChange],
  )

  const handleUploaded = React.useCallback(() => {
    onUploaded()
  }, [onUploaded])

  return (
    <Dialog open={open} onOpenChange={handleDialogChange}>
      <DialogContent className="sm:max-w-[54.6rem]">
        <DialogHeader>
          <DialogTitle>{t('attachments.library.upload.title', 'Upload attachment')}</DialogTitle>
        </DialogHeader>
        <AttachmentUploadForm
          key={formResetKey}
          partitions={partitions}
          availableTags={availableTags}
          onUploaded={handleUploaded}
          onCancel={() => handleDialogChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

export function AttachmentLibrary() {
  const t = useT()
  const locale = useLocale()
  const queryClient = useQueryClient()
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'createdAt', desc: true }])
  const [metadataDialogOpen, setMetadataDialogOpen] = React.useState(false)
  const [selectedRow, setSelectedRow] = React.useState<AttachmentRow | null>(null)
  const [uploadDialogOpen, setUploadDialogOpen] = React.useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = React.useState(false)
  const [deleteTarget, setDeleteTarget] = React.useState<AttachmentRow | null>(null)
  const [deletePending, setDeletePending] = React.useState(false)

  const { data: featureCheckData } = useQuery({
    queryKey: ['attachments-feature-check'],
    queryFn: async () => {
      const call = await apiCall<{ granted?: string[] }>('/api/auth/feature-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: ['attachments.manage'] }),
      })
      return call.result ?? {}
    },
    staleTime: 60_000,
  })
  const canManage = hasFeature(featureCheckData?.granted, 'attachments.manage')
  const filterSignature = React.useMemo(() => buildFilterSignature(filterValues), [filterValues])
  const sortingSignature = React.useMemo(() => JSON.stringify(sorting), [sorting])

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['attachments-library', page, search, filterSignature, sortingSignature],
    queryFn: async () => {
      const params = new URLSearchParams()
      params.set('page', String(page))
      params.set('pageSize', String(PAGE_SIZE))
      if (search.trim().length > 0) params.set('search', search.trim())
      const partition = typeof filterValues.partition === 'string' ? filterValues.partition : ''
      if (partition) params.set('partition', partition)
      const tags = Array.isArray(filterValues.tags) ? filterValues.tags : []
      if (tags.length > 0) params.set('tags', tags.join(','))
      if (sorting.length > 0) {
        const primary = sorting[0]
        params.set('sortField', primary.id)
        params.set('sortDir', primary.desc ? 'desc' : 'asc')
      }
      const call = await apiCall<AttachmentLibraryResponse>(`/api/attachments/library?${params.toString()}`)
      if (!call.ok || !call.result) {
        const message = call.result?.error || t('attachments.library.errors.load', 'Failed to load attachments.')
        throw new Error(message)
      }
      return call.result
    },
  })

  const partitions = data?.partitions ?? []
  const availableTags = data?.availableTags ?? []

  const filters = React.useMemo<FilterDef[]>(() => {
    const partitionOptions = partitions.map((entry) => ({
      value: entry.code,
      label: entry.title || entry.code,
    }))
    return [
      {
        id: 'partition',
        label: t('attachments.library.filters.partition', 'Partition'),
        type: 'select',
        options: partitionOptions,
      },
      {
        id: 'tags',
        label: t('attachments.library.filters.tags', 'Tags'),
        type: 'tags',
        placeholder: t('attachments.library.filters.tagsPlaceholder', 'Filter by tag'),
        options: availableTags.map((tag) => ({ value: tag, label: tag })),
      },
    ]
  }, [availableTags, partitions, t])

  const items = data?.items ?? []

  const columns = React.useMemo<ColumnDef<AttachmentRow>[]>(() => {
    return [
      {
        id: 'preview',
        header: '',
        enableSorting: false,
        cell: ({ row }) => {
          const value = row.original
          if (value.thumbnailUrl) {
            return (
              <div className="h-16 w-16 overflow-hidden rounded border bg-muted">
                <img
                  src={value.thumbnailUrl}
                  alt={value.fileName}
                  className="h-full w-full object-cover"
                  loading="lazy"
                />
              </div>
            )
          }
          const placeholder = resolveAttachmentPlaceholder(value.mimeType, value.fileName)
          const PlaceholderIcon = placeholder.icon
          return (
            <div className="flex h-16 w-16 flex-col items-center justify-center rounded border bg-muted text-overline font-semibold uppercase text-muted-foreground">
              <PlaceholderIcon className="mb-1 h-5 w-5 text-muted-foreground" aria-hidden />
              {placeholder.label}
            </div>
          )
        },
      },
      {
        id: 'fileName',
        accessorKey: 'fileName',
        header: t('attachments.library.table.file', 'File'),
        cell: ({ row }) => {
          const value = row.original
          return (
            <div className="space-y-1 min-w-0 max-w-[280px]">
              <div className="font-medium truncate" title={value.fileName}>
                {value.fileName}
              </div>
              <div className="text-xs text-muted-foreground">
                {formatFileSize(value.fileSize)} • {value.mimeType || 'application/octet-stream'}
              </div>
              <div className="text-xs text-muted-foreground line-clamp-2">
                {value.content?.trim()
                  ? value.content
                  : t('attachments.library.metadata.noContent', 'No text extracted')}
              </div>
            </div>
          )
        },
      },
      {
        id: 'tags',
        accessorKey: 'tags',
        header: t('attachments.library.table.tags', 'Tags'),
        enableSorting: false,
        cell: ({ row }) => {
          const tags = row.original.tags ?? []
          if (!tags.length) return <span className="text-xs text-muted-foreground">—</span>
          return (
            <div className="flex flex-wrap gap-1">
              {tags.map((tag) => (
                <Badge key={tag} variant="outline">
                  {tag}
                </Badge>
              ))}
            </div>
          )
        },
      },
      {
        id: 'assignments',
        accessorKey: 'assignments',
        header: t('attachments.library.table.assignments', 'Assignments'),
        enableSorting: false,
        cell: ({ row }) => {
          const assignments = filterLibraryAssignments(row.original.assignments)
          if (!assignments.length) return <span className="text-xs text-muted-foreground">—</span>
          return (
            <div className="flex flex-col gap-1">
              {assignments.map((assignment) => {
                const label = assignment.label?.trim() || assignment.id
                const hideType =
                  assignment.type === (E as any).catalog?.catalog_product ||
                  assignment.type === (E as any).catalog?.catalog_product_variant
                const content = hideType ? label : `${assignment.type}: ${label}`
                return assignment.href ? (
                  <a
                    key={`${assignment.type}-${assignment.id}-${assignment.href}`}
                    href={assignment.href}
                    className="text-sm text-blue-600 underline"
                    target="_blank"
                    rel="noreferrer"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {content}
                  </a>
                ) : (
                  <div key={`${assignment.type}-${assignment.id}`} className="text-sm">
                    {content}
                  </div>
                )
              })}
            </div>
          )
        },
      },
      {
        id: 'partitionCode',
        accessorKey: 'partitionCode',
        header: t('attachments.library.table.partition', 'Partition'),
        cell: ({ row }) => (
          <div className="text-sm text-muted-foreground">
            {row.original.partitionTitle ?? row.original.partitionCode}
          </div>
        ),
      },
      {
        id: 'createdAt',
        accessorKey: 'createdAt',
        header: t('attachments.library.table.created', 'Created'),
        cell: ({ row }) => {
          const createdAt = row.original.createdAt
          return (
            <div className="text-sm text-muted-foreground">
              {createdAt ? humanDate(createdAt, locale) : '—'}
            </div>
          )
        },
      },
      {
        id: 'download',
        header: t('attachments.library.table.download', 'Download'),
        enableSorting: false,
        cell: ({ row }) => {
          const downloadPath = buildAttachmentFileUrl(row.original.id, { download: true })
          const absolute = resolveAbsoluteUrl(downloadPath)
          return (
            <Button variant="ghost" size="icon" asChild>
              <a
                href={absolute}
                download
                aria-label={t('attachments.library.table.download', 'Download')}
                onClick={(event) => event.stopPropagation()}
              >
                <Download className="h-4 w-4" />
              </a>
            </Button>
          )
        },
      },
    ]
  }, [locale, t])

  const openMetadataDialog = React.useCallback((row: AttachmentRow) => {
    setSelectedRow(row)
    setMetadataDialogOpen(true)
  }, [])

  const openDeleteDialog = React.useCallback((row: AttachmentRow) => {
    setDeleteTarget(row)
    setDeleteDialogOpen(true)
  }, [])

  const handleMetadataSave = React.useCallback(
    async (id: string, payload: AttachmentMetadataSavePayload) => {
      try {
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
          const message =
            call.result?.error || t('attachments.library.metadata.error', 'Failed to update metadata.')
          flash(message, 'error')
          return
        }
        flash(t('attachments.library.metadata.success', 'Attachment updated.'), 'success')
        await queryClient.invalidateQueries({ queryKey: ['attachments-library'], exact: false })
        setMetadataDialogOpen(false)
      } catch (err: any) {
        flash(err?.message || t('attachments.library.metadata.error', 'Failed to update metadata.'), 'error')
      }
    },
    [queryClient, t],
  )

  const handleUploadCompleted = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ['attachments-library'], exact: false })
  }, [queryClient])

  const handleDelete = React.useCallback(async () => {
    if (!deleteTarget) return
    try {
      setDeletePending(true)
      const call = await apiCall<{ error?: string }>(
        `/api/attachments/library/${encodeURIComponent(deleteTarget.id)}`,
        { method: 'DELETE' },
      )
      if (!call.ok) {
        const message =
          call.result?.error || t('attachments.library.errors.delete', 'Failed to delete attachment.')
        flash(message, 'error')
        return
      }
      flash(t('attachments.library.messages.deleted', 'Attachment removed.'), 'success')
      if (selectedRow?.id === deleteTarget.id) {
        setSelectedRow(null)
        setMetadataDialogOpen(false)
      }
      setDeleteDialogOpen(false)
      setDeleteTarget(null)
      await queryClient.invalidateQueries({ queryKey: ['attachments-library'], exact: false })
    } catch (err: any) {
      flash(err?.message || t('attachments.library.errors.delete', 'Failed to delete attachment.'), 'error')
    } finally {
      setDeletePending(false)
    }
  }, [deleteTarget, queryClient, selectedRow, t])

  const total = data?.total ?? 0
  const totalPages = data?.totalPages ?? 0
  const totalIsCapped = data?.totalIsCapped === true
  return (
    <>
      <DataTable<AttachmentRow>
        stickyActionsColumn
        title={t('attachments.library.title', 'Attachments')}
        titleHeadingLevel={1}
        refreshButton={{
          label: t('attachments.library.actions.refresh', 'Refresh'),
          onRefresh: () => { void refetch() },
          isRefreshing: isLoading,
        }}
        actions={
          canManage ? (
            <Button onClick={() => setUploadDialogOpen(true)}>
              {t('attachments.library.actions.upload', 'Upload')}
            </Button>
          ) : undefined
        }
        columns={columns}
        data={items}
        sorting={sorting}
        onSortingChange={setSorting}
        rowActions={(row) => (
          <RowActions
            items={[
              {
                id: 'open',
                label: t('attachments.library.actions.open', 'Open'),
                onSelect: () => {
                  if (!row.url) return
                  window.open(row.url, '_blank', 'noopener,noreferrer')
                },
              },
              {
                id: 'edit',
                label: t('attachments.library.actions.edit', 'Edit metadata'),
                onSelect: () => openMetadataDialog(row),
              },
              {
                id: 'copy-url',
                label: t('attachments.library.actions.copyUrl', 'Copy URL'),
                onSelect: () => {
                  if (!row.url) {
                    flash(t('attachments.library.actions.copyError', 'Unable to copy link.'), 'error')
                    return
                  }
                  const absolute = resolveAbsoluteUrl(row.url)
                  navigator.clipboard
                    .writeText(absolute)
                    .then(() =>
                      flash(
                        t('attachments.library.actions.copied', 'Link copied.'),
                        'success',
                      ),
                    )
                    .catch(() =>
                      flash(
                        t('attachments.library.actions.copyError', 'Unable to copy link.'),
                        'error',
                      ),
                    )
                },
              },
              {
                id: 'delete',
                label: t('attachments.library.actions.delete', 'Delete'),
                destructive: true,
                onSelect: () => openDeleteDialog(row),
              },
            ]}
          />
        )}
        onRowClick={(row) => openMetadataDialog(row)}
        isLoading={isLoading}
        error={error?.message}
        emptyState={
          <div className="py-10 text-center text-sm text-muted-foreground">
            {t('attachments.library.table.empty', 'No attachments found.')}
          </div>
        }
        searchValue={search}
        onSearchChange={(value) => {
          setPage(1)
          setSearch(value)
        }}
        searchPlaceholder={t('attachments.library.table.search', 'Search files…')}
        filters={filters}
        filterValues={filterValues}
        onFiltersApply={(values) => {
          setFilterValues(values)
          setPage(1)
        }}
        onFiltersClear={() => {
          setFilterValues({})
          setPage(1)
        }}
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total,
          totalPages,
          totalIsCapped,
          onPageChange: (next) => setPage(next),
        }}
      />
      <AttachmentMetadataDialog
        open={metadataDialogOpen}
        onOpenChange={setMetadataDialogOpen}
        item={selectedRow}
        availableTags={availableTags}
        onSave={handleMetadataSave}
        canManageStructure={canManage}
      />
      <AttachmentDeleteDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        fileName={deleteTarget?.fileName}
        onConfirm={handleDelete}
        isDeleting={deletePending}
      />
      <AttachmentUploadDialog
        open={uploadDialogOpen}
        onOpenChange={setUploadDialogOpen}
        partitions={partitions}
        availableTags={availableTags}
        onUploaded={handleUploadCompleted}
      />
    </>
  )
}
