'use client'

import * as React from 'react'
import Form from 'next/form'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Combobox, type ComboboxItem } from '@open-mercato/storefront-ui/primitives/combobox'
import { SUGGESTION_MIN_LENGTH, normalizeSuggestionQuery, type SearchSuggestion, type SearchSuggestionPayload } from '@/lib/suggestions'
import { useT } from './translations'

const DEBOUNCE_MS = 200

type Loaded = { query: string; items: SearchSuggestion[] }

function useSuggestions(value: string): Loaded | null {
  const [loaded, setLoaded] = React.useState<Loaded | null>(null)
  const query = normalizeSuggestionQuery(value)

  React.useEffect(() => {
    if (!query) {
      setLoaded(null)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/search-suggest?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        const body = (await response.json()) as SearchSuggestionPayload
        setLoaded({ query, items: body.items })
      } catch {
        if (!controller.signal.aborted) setLoaded({ query, items: [] })
      }
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query])

  return loaded
}

export function HeaderSearch({ className, tone = 'quiet' }: { className?: string; tone?: 'default' | 'quiet' | 'inverse' }) {
  const t = useT()
  const router = useRouter()
  const [value, setValue] = React.useState('')
  const loaded = useSuggestions(value)
  const query = value.trim()
  const current = loaded && loaded.query === query ? loaded : null
  const suggestions = current?.items ?? []
  const byId = new Map(suggestions.map((suggestion) => [suggestion.id, suggestion]))

  const items: ComboboxItem[] = suggestions.map((suggestion) => ({
    id: suggestion.id,
    label: suggestion.label,
    group: suggestion.kind === 'category' ? t('search.categories') : t('listing.products'),
    description: suggestion.price ?? undefined,
    leading: suggestion.kind === 'product'
      ? (
        <span aria-hidden="true" className="h-14 w-12 shrink-0 overflow-hidden rounded-sf-field bg-sf-surface">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {suggestion.imageUrl ? <img src={suggestion.imageUrl} alt="" loading="lazy" decoding="async" className="size-full object-cover" /> : null}
        </span>
      )
      : undefined,
  }))

  const hasQuery = query.length >= SUGGESTION_MIN_LENGTH
  return (
    <Form action="/search" role="search" className={className}>
      <Combobox
        name="q"
        label={t('search.label')}
        placeholder={t('search.placeholder')}
        clearLabel={t('search.clear')}
        tone={tone}
        openOnFocus={false}
        enterKeyHint="search"
        value={value}
        onValueChange={setValue}
        items={items}
        onSelect={(item) => {
          const suggestion = byId.get(item.id)
          if (!suggestion) return
          setValue('')
          router.push(suggestion.href)
        }}
        empty={current && hasQuery ? t('listing.empty.titleSearch', { query }) : undefined}
        footer={suggestions.length ? <Link href={`/search?q=${encodeURIComponent(query)}`}>{t('search.seeAll', { query })}</Link> : undefined}
      />
    </Form>
  )
}
