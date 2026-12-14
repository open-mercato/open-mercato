'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SwitchableMarkdownInput } from '@open-mercato/ui/backend/inputs'
import type { LegalDocumentLocalesMap } from '../data/entities'

const AVAILABLE_LOCALES = ['en', 'pl', 'de', 'es', 'ko'] as const

type LegalDocumentLocaleTabsProps = {
  locales: LegalDocumentLocalesMap
  onChange?: (next: LegalDocumentLocalesMap) => void
  readOnly?: boolean
}

export function LegalDocumentLocaleTabs({
  locales,
  onChange,
  readOnly = false,
}: LegalDocumentLocaleTabsProps) {
  const t = useT()
  const localeKeys = React.useMemo(() => {
    const keys = Object.keys(locales)
    return keys.length > 0 ? keys : ['en']
  }, [locales])

  const [activeLocale, setActiveLocale] = React.useState<string>(() => localeKeys[0] ?? 'en')

  React.useEffect(() => {
    if (!localeKeys.includes(activeLocale)) {
      setActiveLocale(localeKeys[0] ?? 'en')
    }
  }, [activeLocale, localeKeys])

  const remainingLocales = AVAILABLE_LOCALES.filter((code) => !localeKeys.includes(code))
  const activeEntry = locales[activeLocale] ?? { title: '', markdown: '' }

  const updateField = (field: 'title' | 'markdown', value: string) => {
    if (readOnly || !onChange) return
    onChange({
      ...locales,
      [activeLocale]: {
        title: field === 'title' ? value : activeEntry.title,
        markdown: field === 'markdown' ? value : activeEntry.markdown,
      },
    })
  }

  const handleAddLocale = (code: string) => {
    if (readOnly || !onChange || locales[code]) return
    onChange({
      ...locales,
      [code]: { title: activeEntry.title || '', markdown: '' },
    })
    setActiveLocale(code)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label={t('content.legalDocuments.editor.localesLabel', 'Translations')}>
          {localeKeys.map((code) => {
            const isActive = code === activeLocale
            return (
              <button
                key={code}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveLocale(code)}
                className={
                  isActive
                    ? 'rounded-md bg-accent-indigo px-3 py-1.5 text-xs font-semibold uppercase text-accent-indigo-foreground'
                    : 'rounded-md px-3 py-1.5 text-xs font-medium uppercase text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground'
                }
              >
                {code}
              </button>
            )
          })}
        </div>

        {!readOnly && remainingLocales.length > 0 ? (
          <div className="flex items-center gap-1">
            {remainingLocales.map((code) => (
              <Button
                key={code}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => handleAddLocale(code)}
              >
                <Plus className="mr-1 size-3" aria-hidden="true" />
                {code.toUpperCase()}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      {!readOnly ? (
        <Alert status="information" style="light">
          <AlertTitle>{t('content.legalDocuments.editor.tokenHintTitle', 'Controller identity tokens')}</AlertTitle>
          <AlertDescription>
            {t(
              'content.legalDocuments.editor.tokenHintBody',
              'Use {{controllerName}}, {{controllerEmail}}, {{controllerAddress}}, and {{controllerRegistration}}. Tokens are baked into an immutable snapshot when published.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2">
        <Label htmlFor={`legal-doc-title-${activeLocale}`}>
          {t('content.legalDocuments.editor.titleLabel', 'Document title')} ({activeLocale.toUpperCase()})
        </Label>
        <Input
          id={`legal-doc-title-${activeLocale}`}
          value={activeEntry.title}
          onChange={(e) => updateField('title', e.target.value)}
          disabled={readOnly}
          required
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor={`legal-doc-markdown-${activeLocale}`}>
          {t('content.legalDocuments.editor.markdownLabel', 'Document content (Markdown)')} ({activeLocale.toUpperCase()})
        </Label>
        {readOnly ? (
          <pre
            id={`legal-doc-markdown-${activeLocale}`}
            className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/30 p-4 font-mono text-sm text-foreground"
          >
            {activeEntry.markdown}
          </pre>
        ) : (
          <SwitchableMarkdownInput
            value={activeEntry.markdown}
            onChange={(next) => updateField('markdown', next)}
            isMarkdownEnabled
            height={260}
            placeholder={t('content.legalDocuments.editor.markdownPlaceholder', 'Write legal document markdown here...')}
          />
        )}
      </div>
    </div>
  )
}
