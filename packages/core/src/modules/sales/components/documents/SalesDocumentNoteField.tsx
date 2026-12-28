"use client"

import * as React from 'react'
import type { CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import MarkdownField from '@open-mercato/ui/backend/inputs/MarkdownField'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type EditorBoundaryProps = {
  onError: () => void
  children: React.ReactNode
}

type EditorBoundaryState = {
  hasError: boolean
}

class DocumentNoteEditorErrorBoundary extends React.Component<EditorBoundaryProps, EditorBoundaryState> {
  state: EditorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): EditorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(): void {
    this.props.onError()
  }

  render() {
    if (this.state.hasError) return null
    return this.props.children
  }
}

export type SalesDocumentNoteFieldProps = CrudCustomFieldRenderProps & {
  t: Translator
}

/**
 * Sales-local Document note field used when an inbox prefill supplies nonempty notes.
 * Opens in source mode before mounting MDXEditor so untouched prefill text passes through
 * unchanged, keeps the source-mode toggle outside the formatted editor, and falls back to
 * the localized source textarea without blanking the value if MDXEditor cannot import it.
 */
export function SalesDocumentNoteField({
  id,
  labelId,
  value,
  setValue,
  disabled,
  t,
}: SalesDocumentNoteFieldProps) {
  const [mode, setMode] = React.useState<'source' | 'formatted'>('source')
  const [importFailed, setImportFailed] = React.useState(false)
  const importFailedRef = React.useRef(false)
  const formattedWrapperRef = React.useRef<HTMLDivElement | null>(null)
  const stringValue = typeof value === 'string' ? value : value == null ? '' : String(value)

  const handleImportFailure = React.useCallback(() => {
    importFailedRef.current = true
    setImportFailed(true)
    setMode('source')
  }, [])

  React.useEffect(() => {
    if (mode !== 'formatted') return
    const wrapper = formattedWrapperRef.current
    if (!wrapper) return

    const detectParseError = () => {
      if (wrapper.querySelector('[data-testid="mdx-parse-error-banner"]')) {
        handleImportFailure()
      }
    }

    detectParseError()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(detectParseError)
    observer.observe(wrapper, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [handleImportFailure, mode])

  const handleFormattedChange = React.useCallback(
    (next: string) => {
      if (importFailedRef.current) return
      if (formattedWrapperRef.current?.querySelector('[data-testid="mdx-parse-error-banner"]')) {
        handleImportFailure()
        return
      }
      if (next === stringValue) return
      setValue(next)
    },
    [handleImportFailure, setValue, stringValue],
  )

  return (
    <div className="space-y-2" data-testid="sales-document-note-prefill-field">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {mode === 'source' ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => {
              importFailedRef.current = false
              setImportFailed(false)
              setMode('formatted')
            }}
          >
            {t('sales.documents.form.comments.formattedMode', 'Formatted editor')}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => setMode('source')}
          >
            {t('sales.documents.form.comments.sourceMode', 'Source text')}
          </Button>
        )}
      </div>

      {importFailed ? (
        <Alert status="warning" style="lighter" size="xs" data-testid="sales-document-note-import-fallback">
          {t(
            'sales.documents.form.comments.importFailed',
            'The formatted editor could not import this note. Edit the original text in source mode.',
          )}
        </Alert>
      ) : null}

      {mode === 'source' ? (
        <Textarea
          id={id}
          aria-labelledby={labelId}
          appearance="source"
          rows={5}
          value={stringValue}
          disabled={disabled}
          onChange={(event) => setValue(event.target.value)}
        />
      ) : (
        <DocumentNoteEditorErrorBoundary onError={handleImportFailure}>
          <div ref={formattedWrapperRef}>
            <MarkdownField
              id={id}
              ariaLabelledBy={labelId}
              value={stringValue}
              readOnly={disabled}
              onChange={handleFormattedChange}
            />
          </div>
        </DocumentNoteEditorErrorBoundary>
      )}
    </div>
  )
}
