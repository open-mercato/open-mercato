import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider, useT } from '@open-mercato/shared/lib/i18n/context'
import { Label } from '../../src/primitives/label'
import { TagInput } from '../../src/primitives/tag-input'

type HarnessConfig = {
  locale: 'en' | 'pl'
  mode: 'default' | 'quote-cc'
  initialCount: number
  maxTags: number
  dict: Record<string, string>
}

declare global {
  interface Window {
    __TAG_INPUT_HARNESS__: HarnessConfig
  }
}

function Harness({ config }: { config: HarnessConfig }) {
  const t = useT()
  const initialTags = React.useMemo(
    () => Array.from({ length: config.initialCount }, (_, index) => `copy-${index + 1}@example.test`),
    [config.initialCount],
  )
  const [tags, setTags] = React.useState<string[]>(initialTags)
  const [draft, setDraft] = React.useState('')
  const inputId = React.useId()
  const isQuoteCc = config.mode === 'quote-cc'

  return (
    <main className="mx-auto max-w-form rounded-xl border border-border bg-card p-card shadow-sm">
      <div className="space-y-2">
        <Label htmlFor={inputId}>
          {isQuoteCc
            ? t('sales.quotes.send.cc', 'Send a copy to')
            : config.locale === 'pl'
              ? 'Tagi'
              : 'Tags'}
        </Label>
        <TagInput
          id={inputId}
          value={tags}
          onChange={setTags}
          inputValue={draft}
          onInputValueChange={setDraft}
          maxTags={config.maxTags}
          maxTagsMessage={
            isQuoteCc
              ? t('sales.quotes.send.ccLimit', 'You can send copies to up to {limit} addresses', { limit: config.maxTags })
              : undefined
          }
          separator={/[,;]/}
          placeholder={
            isQuoteCc
              ? t('sales.quotes.send.ccPlaceholder', 'Add an e-mail and press Enter')
              : config.locale === 'pl'
                ? 'Dodaj tag i naciśnij Enter'
                : 'Add a tag and press Enter'
          }
          removeTagLabel={(tag) =>
            isQuoteCc
              ? t('sales.quotes.send.ccRemove', 'Remove {email}', { email: tag })
              : config.locale === 'pl'
                ? `Usuń ${tag}`
                : `Remove ${tag}`
          }
        />
        <span data-testid="pending-draft" className="block text-xs text-muted-foreground">
          {draft}
        </span>
        <span data-testid="tag-count" className="block text-xs text-muted-foreground">
          {tags.length}
        </span>
      </div>
    </main>
  )
}

const config = window.__TAG_INPUT_HARNESS__
createRoot(document.getElementById('app')!).render(
  <I18nProvider locale={config.locale} dict={config.dict}>
    <Harness config={config} />
  </I18nProvider>,
)
