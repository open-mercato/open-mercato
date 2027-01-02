'use client'

import * as React from 'react'
import { createPortal } from 'react-dom'
import NextLink from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Search,
  Loader2,
  Zap,
  User,
  Users,
  Building,
  StickyNote,
  Briefcase,
  CheckSquare,
  FileText,
  Mail,
  Phone,
  Calendar,
  Clock,
  Star,
  Tag,
  Flag,
  Heart,
  Bookmark,
  Package,
  Truck,
  ShoppingCart,
  CreditCard,
  DollarSign,
  Target,
  Award,
  Trophy,
  Rocket,
  Lightbulb,
  MessageSquare,
  Bell,
  Settings,
  Globe,
  MapPin,
  Link as LinkIcon,
  Folder,
  Database,
  Activity,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import type { SearchResult, SearchResultLink } from '@open-mercato/shared/modules/search'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { resolveEntityTypeLabel } from '../lib/entityTypeLabel'
import {
  getCurrentOrganizationScope,
  subscribeOrganizationScopeChanged,
} from '@open-mercato/shared/lib/frontend/organizationEvents'
import { isAllOrganizationsSelection } from '@open-mercato/core/modules/directory/constants'
import { parseSelectedOrganizationCookie } from '@open-mercato/core/modules/directory/utils/scopeCookies'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { resolveSearchMinTokenLength } from '@open-mercato/shared/lib/search/config'
import { fetchGlobalSearchResults, hasOnlyPartialMatches } from '../utils'

const MIN_QUERY_LENGTH = resolveSearchMinTokenLength()
const RESULTS_LISTBOX_ID = 'topbar-search-listbox'
const SEARCH_PANEL_ID = 'topbar-search-panel'
const resultOptionId = (index: number) => `topbar-search-option-${index}`

function normalizeLinks(links?: SearchResultLink[] | null): SearchResultLink[] {
  if (!Array.isArray(links)) return []
  return links.filter((link) => typeof link?.href === 'string')
}

function pickPrimaryLink(result: SearchResult): string | null {
  if (result.url) return result.url
  const links = normalizeLinks(result.links)
  if (!links.length) return null
  const primary = links.find((link) => link.kind === 'primary')
  return (primary ?? links[0]).href
}

function hasActiveOrganizationSelection(): boolean {
  const fromEvent = getCurrentOrganizationScope().organizationId
  if (typeof fromEvent === 'string' && fromEvent.trim().length > 0) return true
  const cookieHeader = typeof document === 'undefined' ? null : document.cookie
  const cookieValue = parseSelectedOrganizationCookie(cookieHeader)
  if (!cookieValue) return false
  return !isAllOrganizationsSelection(cookieValue)
}

const ICON_MAP: Record<string, LucideIcon> = {
  bolt: Zap,
  zap: Zap,
  user: User,
  users: Users,
  building: Building,
  'sticky-note': StickyNote,
  briefcase: Briefcase,
  'check-square': CheckSquare,
  'file-text': FileText,
  mail: Mail,
  phone: Phone,
  calendar: Calendar,
  clock: Clock,
  star: Star,
  tag: Tag,
  flag: Flag,
  heart: Heart,
  bookmark: Bookmark,
  package: Package,
  truck: Truck,
  'shopping-cart': ShoppingCart,
  'credit-card': CreditCard,
  'dollar-sign': DollarSign,
  target: Target,
  award: Award,
  trophy: Trophy,
  rocket: Rocket,
  lightbulb: Lightbulb,
  'message-square': MessageSquare,
  bell: Bell,
  settings: Settings,
  globe: Globe,
  'map-pin': MapPin,
  link: LinkIcon,
  folder: Folder,
  database: Database,
  activity: Activity,
}

function resolveIcon(name?: string): LucideIcon | null {
  if (!name) return null
  return ICON_MAP[name.toLowerCase()] ?? null
}

export type TopbarSearchInlineProps = {
  /** Whether embedding provider is configured for vector search */
  embeddingConfigured: boolean
  /** Warning text to show when vector search is enabled but not configured */
  missingConfigMessage: string
}

export function TopbarSearchInline({
  embeddingConfigured,
  missingConfigMessage,
}: TopbarSearchInlineProps) {
  const router = useRouter()
  const t = useT()
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState<SearchResult[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [open, setOpen] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const [showScopeHint, setShowScopeHint] = React.useState<boolean>(() => hasActiveOrganizationSelection())
  const [anchor, setAnchor] = React.useState<{ top: number; left: number; width: number } | null>(null)
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const popoverRef = React.useRef<HTMLDivElement | null>(null)
  const containerRef = React.useRef<HTMLElement | null>(null)
  const toggleRef = React.useRef<HTMLElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)

  const expandAndFocus = React.useCallback(() => {
    setExpanded(true)
    // Wait one tick so the input is mounted/transitioned before focusing
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }, [])

  const collapseAndReset = React.useCallback(() => {
    setOpen(false)
    setExpanded(false)
    setQuery('')
    inputRef.current?.blur()
  }, [])

  React.useEffect(() => {
    setShowScopeHint(hasActiveOrganizationSelection())
    return subscribeOrganizationScopeChanged((detail) => {
      setShowScopeHint(Boolean(detail.organizationId && detail.organizationId.trim().length > 0))
    })
  }, [])

  // Cmd/Ctrl+K expands + focuses the input
  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // A page with its own Cmd+K (such as the workflow editor's command
      // palette) handles it first and calls preventDefault; leave it to that page.
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        expandAndFocus()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [expandAndFocus])

  // Click outside closes the popover AND collapses input (unless user has typed something)
  React.useEffect(() => {
    if (!expanded) return
    const handler = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (containerRef.current?.contains(target)) return
      if (toggleRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      collapseAndReset()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [expanded, collapseAndReset])

  // Fetch results on query change (debounced)
  React.useEffect(() => {
    abortRef.current?.abort()
    const trimmed = query.trim()
    if (trimmed.length < MIN_QUERY_LENGTH) {
      setResults([])
      setError(null)
      setLoading(false)
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)

    const handle = setTimeout(async () => {
      try {
        const data = await fetchGlobalSearchResults(query, {
          limit: 10,
          signal: controller.signal,
        })
        setResults(data.results)
        setError(data.error ?? null)
        setSelectedIndex(0)
      } catch (err: unknown) {
        if (controller.signal.aborted) return
        const abortError = err as { name?: string }
        if (abortError?.name === 'AbortError') return
        if (err instanceof ForbiddenError) {
          setError(t('search.dialog.errors.noPermission'))
        } else {
          setError(err instanceof Error ? err.message : t('search.dialog.errors.searchFailed'))
        }
        setResults([])
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, 220)

    return () => {
      clearTimeout(handle)
      controller.abort()
    }
  }, [query, t])

  // Auto-scroll active item into view
  React.useEffect(() => {
    const container = listRef.current
    const active = container?.querySelector<HTMLElement>('[data-active="true"]')
    if (!container || !active) return
    const { top: containerTop, bottom: containerBottom } = container.getBoundingClientRect()
    const { top: activeTop, bottom: activeBottom } = active.getBoundingClientRect()
    if (activeTop < containerTop) {
      container.scrollTop -= containerTop - activeTop
    } else if (activeBottom > containerBottom) {
      container.scrollTop += activeBottom - containerBottom
    }
  }, [selectedIndex])

  const openResult = React.useCallback(
    (result: SearchResult | undefined) => {
      if (!result) return
      const href = pickPrimaryLink(result)
      if (!href) return
      router.push(href)
      collapseAndReset()
    },
    [router, collapseAndReset],
  )

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        if (!open) setOpen(true)
        setSelectedIndex((prev) => (results.length ? (prev + 1) % results.length : 0))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSelectedIndex((prev) => {
          if (!results.length) return 0
          return prev <= 0 ? results.length - 1 : prev - 1
        })
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        if (open) {
          setOpen(false)
        } else if (query) {
          setQuery('')
        } else {
          collapseAndReset()
        }
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        const target = results[selectedIndex]
        openResult(target)
        return
      }
    },
    [open, query, results, selectedIndex, openResult, collapseAndReset],
  )

  const showVectorWarning = !embeddingConfigured && !error
  const trimmed = query.trim()
  const tooShort = trimmed.length > 0 && trimmed.length < MIN_QUERY_LENGTH
  const showPopover =
    open && (trimmed.length > 0 || loading || results.length > 0 || error !== null || showVectorWarning)
  const showClear = query.length > 0
  // The combobox popup is the list of results. The panel also shows hints,
  // warnings and errors, which are not part of the listbox, so the field only
  // counts as expanded while there are results to choose from.
  const listboxVisible = showPopover && results.length > 0

  // The results panel is portaled to <body> so it escapes the sticky header's
  // stacking context (z-sticky) — rendered inline it stays trapped at the
  // header's z-index and page content with its own z-index paints over it
  // (#3097). Anchor it under the input and keep it aligned on scroll/resize.
  React.useEffect(() => {
    if (!showPopover) return
    const update = () => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const maxWidth = Math.max(window.innerWidth - 16, 0)
      const width = maxWidth > 0 ? Math.min(Math.max(rect.width, 320), maxWidth) : Math.max(rect.width, 320)
      const left = Math.min(Math.max(rect.left, 8), Math.max(window.innerWidth - width - 8, 8))
      setAnchor({ top: rect.bottom + 4, left, width })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [showPopover])

  if (!expanded) {
    return (
      <span
        ref={(el) => {
          containerRef.current = el
        }}
        className="inline-flex"
      >
        <IconButton
          type="button"
          variant="ghost"
          size="lg"
          onClick={expandAndFocus}
          aria-expanded={false}
          aria-controls={SEARCH_PANEL_ID}
          aria-label={t('search.dialog.actions.openGlobalSearch', 'Open global search')}
          title={t('search.dialog.actions.openGlobalSearch', 'Open global search')}
        >
          <Search className="size-4" aria-hidden="true" />
        </IconButton>
      </span>
    )
  }

  return (
    <>
      <span
        ref={(el) => {
          toggleRef.current = el
        }}
        className="inline-flex sm:hidden"
      >
        <IconButton
          type="button"
          variant="ghost"
          size="lg"
          onClick={collapseAndReset}
          aria-label={t('search.dialog.actions.cancel', 'Cancel (Esc)')}
          title={t('search.dialog.actions.cancel', 'Cancel (Esc)')}
          aria-expanded={true}
          aria-controls={SEARCH_PANEL_ID}
          className="bg-muted text-foreground"
        >
          <Search className="size-4" aria-hidden="true" />
        </IconButton>
      </span>
      <div
        id={SEARCH_PANEL_ID}
        ref={(el) => {
          containerRef.current = el
        }}
        data-search-expanded="true"
        className="relative min-w-0 sm:w-64 md:w-80 max-sm:absolute max-sm:inset-x-0 max-sm:top-full max-sm:z-popover max-sm:border-b max-sm:bg-background max-sm:px-3 max-sm:py-2 max-sm:shadow-sm"
      >
      <div
        className={cn(
          'flex h-9 items-center gap-2 rounded-md border border-input bg-background px-3 text-sm shadow-xs transition-colors hover:bg-muted/40',
          open ? 'border-foreground bg-background shadow-focus' : '',
        )}
        onClick={() => inputRef.current?.focus()}
      >
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            if (!open) setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder={t('search.dialog.actions.search', 'Search')}
          role="combobox"
          aria-label={t('search.dialog.actions.search', 'Search')}
          aria-autocomplete="list"
          aria-expanded={listboxVisible}
          aria-controls={listboxVisible ? RESULTS_LISTBOX_ID : undefined}
          aria-activedescendant={listboxVisible ? resultOptionId(selectedIndex) : undefined}
          className="flex-1 min-w-0 bg-transparent placeholder:text-muted-foreground/70 focus:outline-none"
          // Inline search; no need for native browser autocomplete or autocapitalize
          autoComplete="off"
          spellCheck={false}
        />
        {loading ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : showClear ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              setQuery('')
              inputRef.current?.focus()
            }}
            className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            aria-label={t('search.dialog.actions.clear', 'Clear search')}
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        ) : (
          <kbd className="hidden md:inline-flex shrink-0 items-center rounded border bg-muted/50 px-1.5 text-overline font-medium uppercase tracking-wider text-muted-foreground">
            ⌘K
          </kbd>
        )}
      </div>

      {showPopover && anchor ? createPortal(
        <div
          ref={popoverRef}
          id="topbar-search-results"
          style={{ position: 'fixed', top: anchor.top, left: anchor.left, width: anchor.width }}
          className="z-popover rounded-md border bg-popover text-popover-foreground shadow-md"
        >
          {error ? (
            <p className="border-b px-3 py-2 text-sm text-destructive">{error}</p>
          ) : null}
          {showVectorWarning && !error ? (
            <div className="border-b bg-status-warning-bg px-3 py-2 text-xs text-status-warning-text">
              <p>{missingConfigMessage}</p>
              <NextLink
                href="/backend/config/search"
                onClick={() => collapseAndReset()}
                className="mt-1 inline-flex items-center font-medium underline underline-offset-2 hover:no-underline"
              >
                {t('search.dialog.warnings.configureLink', 'Configure search settings')}
              </NextLink>
            </div>
          ) : null}
          {showScopeHint ? (
            <p className="border-b px-3 py-1.5 text-overline font-medium uppercase tracking-wider text-muted-foreground">
              {t('search.scopeHint.currentOrg', 'Scoped to current organization')}
            </p>
          ) : null}

          {tooShort && !error ? (
            <div className="px-3 py-3 text-sm text-muted-foreground">
              {t('search.dialog.empty.hint', { count: MIN_QUERY_LENGTH })}
            </div>
          ) : null}

          {trimmed.length >= MIN_QUERY_LENGTH && results.length === 0 && !loading && !error ? (
            <div role="status" className="px-3 py-3 text-sm text-muted-foreground">
              {t('search.dialog.empty.none', 'No results')}
            </div>
          ) : null}

          {!loading && hasOnlyPartialMatches(results) ? (
            <p role="status" className="border-b px-3 py-1.5 text-xs text-muted-foreground">
              {t('search.results.partialMatchHint', 'No results contain all the words. Showing results that match some of them.')}
            </p>
          ) : null}

          {results.length > 0 ? (
            <div
              ref={listRef}
              id={RESULTS_LISTBOX_ID}
              role="listbox"
              aria-label={t('search.dialog.results.label', 'Search results')}
              className="max-h-96 overflow-y-auto p-1"
            >
              {results.map((result, index) => {
                const presenter = result.presenter
                const isActive = index === selectedIndex
                const hasLink = pickPrimaryLink(result) !== null
                const Icon = presenter?.icon ? resolveIcon(presenter.icon) : null
                return (
                  <button
                    key={`${result.entityId}:${result.recordId}`}
                    type="button"
                    id={resultOptionId(index)}
                    data-active={isActive}
                    onClick={() => openResult(result)}
                    onMouseEnter={() => setSelectedIndex(index)}
                    role="option"
                    aria-selected={isActive}
                    // Focus stays in the field; the arrows move the highlight.
                    tabIndex={-1}
                    className={cn(
                      'flex w-full items-start gap-3 rounded-sm px-2 py-2 text-left transition-colors',
                      isActive ? 'bg-muted' : 'hover:bg-muted/60',
                      !hasLink && 'opacity-60',
                    )}
                  >
                    {Icon ? (
                      <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-background">
                        <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
                      </span>
                    ) : (
                      <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-background">
                        <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
                      </span>
                    )}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-center gap-2">
                        <span
                          className={cn(
                            'truncate text-sm font-medium',
                            !hasLink ? 'text-muted-foreground' : 'text-foreground',
                          )}
                        >
                          {presenter?.title ?? result.recordId}
                        </span>
                      </span>
                      <span className="flex min-w-0 items-center gap-2 text-overline text-muted-foreground">
                        <span
                          className={cn(
                            'truncate',
                            presenter?.subtitle ? 'max-w-[45%] shrink-0' : 'min-w-0',
                          )}
                        >
                          {resolveEntityTypeLabel(t, result.entityId)}
                        </span>
                        {presenter?.subtitle ? (
                          <>
                            <span aria-hidden="true" className="shrink-0">·</span>
                            <span className="min-w-0 flex-1 truncate">{presenter.subtitle}</span>
                          </>
                        ) : null}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>,
        document.body,
      ) : null}
      </div>
    </>
  )
}

export default TopbarSearchInline
