"use client"

import * as React from 'react'
import { ChevronDown, FileDown, FileText } from 'lucide-react'
import type { Editor } from '@tiptap/core'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type ExportMenuProps = {
  documentId: string
  editor: Editor | null
  savedContentHtml?: string
  onBeforeExport?: () => Promise<boolean | 'stored'>
}

type ExportFormat = 'docx' | 'pdf'

function filenameFromDisposition(disposition: string | null, format: ExportFormat): string {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  if (encoded) {
    try { return decodeURIComponent(encoded) } catch { /* use the safe fallback */ }
  }
  const quoted = disposition?.match(/filename="([^"]+)"/i)?.[1]
  return quoted || `document.${format}`
}

export type DocxPaginationSnapshot = { contentHtml: string; pageBreakMarker: string }

export function buildDocxPaginationSnapshot(editor: Editor | null): DocxPaginationSnapshot | null {
  if (!editor || editor.isDestroyed) return null
  const root = editor.view.dom.cloneNode(true) as HTMLElement
  const pageBreaks = root.querySelectorAll<HTMLElement>('[data-document-page-break]')
  if (pageBreaks.length === 0) return null
  const pageBreakMarker = `OM_DOCX_PAGE_BREAK_${crypto.randomUUID()}`
  pageBreaks.forEach((pageBreak) => {
    const marker = document.createElement('p')
    marker.textContent = pageBreakMarker
    pageBreak.replaceWith(marker)
  })
  root.querySelectorAll('.collaboration-carets__caret, .ProseMirror-yjs-selection')
    .forEach((node) => node.remove())
  return { contentHtml: root.innerHTML, pageBreakMarker }
}

export async function downloadDocumentExport(
  documentId: string,
  format: ExportFormat,
  snapshot: DocxPaginationSnapshot | null,
  errorMessage: string,
): Promise<void> {
  const hasSnapshot = format === 'docx' && snapshot !== null
  // Intentionally outside useGuardedMutation: export is read-shaped (no record is
  // mutated); the POST variant only carries the client pagination snapshot payload.
  const call = await apiCallOrThrow<Blob>(
    `/api/documents/${encodeURIComponent(documentId)}/export?format=${format}`,
    {
      method: hasSnapshot ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: {
        'x-om-forbidden-redirect': '0',
        'x-om-unauthorized-redirect': '0',
        ...(hasSnapshot ? { 'content-type': 'application/json' } : {}),
      },
      ...(hasSnapshot ? { body: JSON.stringify(snapshot) } : {}),
    },
    { parse: (response) => response.blob(), errorMessage },
  )
  const response = call.response
  const expectedContentType = format === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'application/pdf'
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== expectedContentType || !call.result) throw new Error(errorMessage)

  const blob = call.result
  const objectUrl = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = filenameFromDisposition(response.headers.get('content-disposition'), format)
    document.body.append(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

export function ExportMenu({ documentId, editor, savedContentHtml, onBeforeExport }: ExportMenuProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [busy, setBusy] = React.useState(false)
  const label = t('documents.actions.export')
  const download = React.useCallback(async (format: ExportFormat) => {
    setBusy(true)
    try {
      // Only inline raster images are embedded by the export renderers.
      const hasLinkedImages = editor && !editor.isDestroyed
        ? Boolean(editor.view.dom.querySelector('img[src]:not([src^="data:" i])'))
        : /<img\b[^>]*\bsrc\s*=\s*["'](?!data:)/i.test(savedContentHtml ?? '')
      if (hasLinkedImages && !await confirm({
        title: t('documents.export.omittedImages'),
        confirmText: label,
      })) return
      const source = onBeforeExport ? await onBeforeExport() : 'stored'
      if (!source) {
        flash(t('documents.editor.error.save'), 'error')
        return
      }
      const snapshot = format === 'docx' && source !== 'stored' ? buildDocxPaginationSnapshot(editor) : null
      await downloadDocumentExport(documentId, format, snapshot, t('documents.export.error'))
    } catch (error) {
      flash(error instanceof Error ? error.message : t('documents.export.runtimeUnavailable'), 'error')
    } finally {
      setBusy(false)
    }
  }, [confirm, documentId, editor, label, onBeforeExport, savedContentHtml, t])
  const items = React.useMemo(() => [
    {
      id: 'docx',
      label: t('documents.export.docx'),
      icon: FileText,
      onSelect: () => download('docx'),
    },
    {
      id: 'pdf',
      label: t('documents.export.pdf'),
      icon: FileDown,
      onSelect: () => download('pdf'),
    },
  ], [download, t])

  return (
    <>
      {ConfirmDialogElement}
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm" aria-label={label} aria-haspopup="menu" disabled={busy}>
            {label}
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent role="menu" align="end" className="w-52 min-w-52 p-1">
          {items.map((item) => {
            const Icon = item.icon
            return (
              <PopoverClose key={item.id} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  role="menuitem"
                  className="h-auto min-h-8 w-full justify-start py-1.5 text-left leading-snug whitespace-normal"
                  onClick={item.onSelect}
                >
                  <Icon className="size-4" aria-hidden="true" />
                  {item.label}
                </Button>
              </PopoverClose>
            )
          })}
        </PopoverContent>
      </Popover>
    </>
  )
}
