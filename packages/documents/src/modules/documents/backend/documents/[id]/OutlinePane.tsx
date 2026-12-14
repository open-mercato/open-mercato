"use client"

import * as React from 'react'
import type { Editor } from '@tiptap/core'
import { Button } from '@open-mercato/ui/primitives/button'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import type { DocumentOutlineMarker, DocumentOutlineMarkerSource, DocumentOutlineMarkerTone } from './workspaceExtensions'

type OutlineHeading = {
  level: number
  text: string
  pos: number
}

type OutlinePaneProps = {
  editor: Editor | null
  markerSource?: DocumentOutlineMarkerSource | null
  variant?: 'card' | 'column'
}

const EMPTY_MARKERS: ReadonlyMap<number, DocumentOutlineMarker> = new Map()

const MARKER_DOT_CLASS: Record<DocumentOutlineMarkerTone, string> = {
  error: 'bg-status-error-icon',
  warning: 'bg-status-warning-icon',
  info: 'bg-status-info-icon',
}

const OUTLINE_REFRESH_DELAY_MS = 300

function collectHeadings(editor: Editor): OutlineHeading[] {
  const headings: OutlineHeading[] = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return
    const text = node.textContent.trim()
    if (!text) return
    const rawLevel = node.attrs.level
    const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel)
      ? Math.min(Math.max(rawLevel, 1), 6)
      : 1
    headings.push({ level, text, pos })
  })
  return headings
}

function collectMarkers(
  editor: Editor,
  headings: OutlineHeading[],
  markerSource: DocumentOutlineMarkerSource | null,
): ReadonlyMap<number, DocumentOutlineMarker> {
  if (!markerSource) return EMPTY_MARKERS
  return markerSource.read(editor, headings.map((heading) => heading.pos))
}

function getIndentClass(level: number): string {
  if (level <= 1) return 'pl-2'
  if (level === 2) return 'pl-5'
  return 'pl-8'
}

export function OutlinePane({ editor, markerSource = null, variant = 'card' }: OutlinePaneProps) {
  const t = useT()
  const [headings, setHeadings] = React.useState<OutlineHeading[]>([])
  const [markers, setMarkers] = React.useState<ReadonlyMap<number, DocumentOutlineMarker>>(EMPTY_MARKERS)

  React.useEffect(() => {
    if (!editor) {
      setHeadings([])
      setMarkers(EMPTY_MARKERS)
      return
    }

    let timer: number | null = null
    const collect = () => {
      const nextHeadings = collectHeadings(editor)
      setHeadings(nextHeadings)
      setMarkers(collectMarkers(editor, nextHeadings, markerSource))
    }
    const refresh = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        collect()
      }, OUTLINE_REFRESH_DELAY_MS)
    }
    const refreshOnMarkerChange = ({ transaction }: { transaction: Parameters<DocumentOutlineMarkerSource['isRefreshTransaction']>[0] }) => {
      if (markerSource?.isRefreshTransaction(transaction)) refresh()
    }

    collect()
    editor.on('update', refresh)
    if (markerSource) editor.on('transaction', refreshOnMarkerChange)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      editor.off('update', refresh)
      if (markerSource) editor.off('transaction', refreshOnMarkerChange)
    }
  }, [editor, markerSource])

  const jumpToHeading = React.useCallback((heading: OutlineHeading) => {
    editor?.chain().focus().setTextSelection(heading.pos + 1).scrollIntoView().run()
  }, [editor])

  return (
    <aside
      className={variant === 'column'
        ? 'w-48 shrink-0 overflow-y-auto border-r border-border bg-card p-3 2xl:w-56'
        : 'rounded-lg border border-border bg-card p-3 shadow-sm lg:sticky lg:top-20 lg:w-64 lg:shrink-0'}
      data-testid="documents-outline-pane"
      data-variant={variant}
    >
      <h2 className="mb-3 text-sm font-semibold text-foreground">{t('documents.editor.outline.title')}</h2>
      {headings.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('documents.editor.outline.empty')}</p>
      ) : (
        <nav aria-label={t('documents.editor.outline.title')}>
          <div className="space-y-1">
            {headings.map((heading) => (
              <Button
                key={`${heading.pos}:${heading.text}`}
                type="button"
                size="sm"
                variant="ghost"
                className={cn('h-auto w-full justify-start py-1 pr-2 text-left text-sm', getIndentClass(heading.level))}
                onClick={() => jumpToHeading(heading)}
              >
                <span className="truncate">{heading.text}</span>
                <OutlineMarkerDots marker={markers.get(heading.pos)} />
              </Button>
            ))}
          </div>
        </nav>
      )}
    </aside>
  )
}

function OutlineMarkerDots({ marker }: { marker: DocumentOutlineMarker | undefined }) {
  if (!marker || marker.tones.length === 0) return null
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1 pl-2" data-testid="documents-outline-markers">
      {marker.tones.map((tone) => (
        <span key={tone} className={cn('size-1.5 rounded-full', MARKER_DOT_CLASS[tone])} aria-hidden="true" data-tone={tone} />
      ))}
      <span className="sr-only">{marker.label}</span>
    </span>
  )
}
