"use client"
import * as React from 'react'
import { ListFilter } from 'lucide-react'
import { Button } from '../primitives/button'
import { SearchInput } from '../primitives/search-input'
import { FilterDef, FilterOption, FilterOverlay, FilterValues } from './FilterOverlay'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type OptionsLoader = NonNullable<FilterDef['loadOptions']>

export type FilterBarProps = {
  searchValue?: string
  onSearchChange?: (v: string) => void
  /** Notify the host of a user edit before the debounced search runs. */
  onSearchEdit?: () => void
  searchPlaceholder?: string
  searchAlign?: 'left' | 'right'
  filters?: FilterDef[]
  values?: FilterValues
  onApply?: (values: FilterValues) => void
  onClear?: () => void
  className?: string
  leadingItems?: React.ReactNode
  trailingItems?: React.ReactNode
  /**
   * Items rendered immediately after the search input on the same row.
   * Intended for compact, icon-sized triggers (AI assistants, saved view
   * shortcuts). Stays adjacent to the search input regardless of
   * `searchAlign` and is suppressed when no search input is rendered.
   */
  searchTrailing?: React.ReactNode
  layout?: 'stacked' | 'inline'
  filtersExtraContent?: React.ReactNode
  /**
   * Renders the built-in row of removable chips for the active filters.
   * Defaults to `true`. Hosts that draw their own chip layer (for example via
   * `DataTable`'s `activeFilterChips`) set it to `false` so each filter shows once.
   */
  showActiveFilterChips?: boolean
}

export function FilterBar({
  searchValue,
  onSearchChange,
  onSearchEdit,
  searchPlaceholder,
  searchAlign = 'left',
  filters = [],
  values = {},
  onApply,
  onClear,
  className,
  leadingItems,
  trailingItems,
  searchTrailing,
  layout = 'stacked',
  filtersExtraContent,
  showActiveFilterChips = true,
}: FilterBarProps) {
  const t = useT()
  const resolvedSearchPlaceholder = searchPlaceholder ?? t('ui.filterBar.searchPlaceholder', 'Search')
  const [open, setOpen] = React.useState(false)
  const [searchDraft, setSearchDraft] = React.useState(searchValue ?? '')
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const lastAppliedSearchRef = React.useRef<string | null>(null)

  // The overlay keeps only the latest page of async options and drops it with the search query, so
  // every label a loader returned is remembered here for the chips of the values picked from it.
  const [loadedLabels, setLoadedLabels] = React.useState<Record<string, Record<string, string>>>({})
  const recordingLoadersRef = React.useRef(new Map<string, { source: OptionsLoader; recording: OptionsLoader }>())
  const overlayFilters = React.useMemo(() => {
    const rememberLabels = (filterId: string, options: FilterOption[]) => setLoadedLabels((prev) => ({
      ...prev,
      [filterId]: { ...prev[filterId], ...Object.fromEntries(options.map((option) => [option.value, option.label])) },
    }))
    return filters.map((filter) => {
      const source = filter.loadOptions
      if (!source) return filter
      // The overlay reloads whenever the loader identity changes, so one source keeps one wrapper.
      const known = recordingLoadersRef.current.get(filter.id)
      if (known?.source === source) return { ...filter, loadOptions: known.recording }
      const recording: OptionsLoader = async (query) => {
        const options = await source(query)
        if (Array.isArray(options)) rememberLabels(filter.id, options)
        return options
      }
      recordingLoadersRef.current.set(filter.id, { source, recording })
      return { ...filter, loadOptions: recording }
    })
  }, [filters])

  React.useLayoutEffect(() => {
    const next = searchValue ?? ''
    if (lastAppliedSearchRef.current === next) return
    // The server-rendered input can already contain edits when React attaches.
    // Adopt them once, then let later URL or saved-view changes replace the draft.
    const draft = lastAppliedSearchRef.current === null ? searchInputRef.current?.value ?? next : next
    lastAppliedSearchRef.current = next
    if (draft !== next) onSearchEdit?.()
    setSearchDraft(draft)
  }, [searchValue, onSearchEdit])

  React.useEffect(() => {
    if (!onSearchChange) return
    const handle = window.setTimeout(() => {
      if (lastAppliedSearchRef.current === searchDraft) return
      lastAppliedSearchRef.current = searchDraft
      onSearchChange(searchDraft)
    }, 1000)
    return () => {
      window.clearTimeout(handle)
    }
  }, [searchDraft, onSearchChange])

  const activeCount = React.useMemo(() => {
    const isActive = (v: any) => {
      if (v == null) return false
      if (typeof v === 'boolean') return true
      if (typeof v === 'string') return v.trim() !== ''
      if (Array.isArray(v)) return v.length > 0
      if (typeof v === 'object') return Object.values(v).some((x) => x != null && x !== '')
      return Boolean(v)
    }
    return Object.values(values).filter(isActive).length
  }, [values])

  const containerClass = `flex flex-col ${layout === 'inline' ? 'gap-1 sm:gap-2' : 'gap-2'} w-full`
  const searchBlock = onSearchChange ? (
    <div className={`flex items-center gap-2 ${searchAlign === 'right' ? 'sm:ml-auto' : ''}`}>
      <div className="w-full sm:w-72 lg:w-80">
        <SearchInput
          ref={searchInputRef}
          value={searchDraft}
          onChange={(value) => {
            onSearchEdit?.()
            setSearchDraft(value)
          }}
          placeholder={resolvedSearchPlaceholder}
          suppressHydrationWarning
        />
      </div>
      {searchTrailing ? (
        <div className="flex items-center gap-1">{searchTrailing}</div>
      ) : null}
    </div>
  ) : null
  const controls = (
    <div className={`flex min-w-0 max-w-full flex-wrap items-center gap-2 ${searchAlign === 'left' && searchBlock ? 'sm:ml-auto' : ''}`}>
      {filters.length > 0 && (
        <Button type="button" variant="outline" onClick={() => setOpen(true)}>
          <ListFilter aria-hidden="true" className="size-4 opacity-80" />
          {activeCount
            ? t('ui.filterBar.filtersWithCount', 'Filters {count}', { count: activeCount })
            : t('ui.filterBar.filters', 'Filters')
          }
        </Button>
      )}
      {leadingItems}
      {trailingItems}
    </div>
  )

  return (
    <div className={`${containerClass} ${className ?? ''}`}>
      <div className="flex flex-wrap items-center gap-2 w-full">
        {searchAlign === 'left' ? searchBlock : null}
        {controls}
        {searchAlign === 'right' ? searchBlock : null}
      </div>
      {/* Active filter chips */}
      {showActiveFilterChips && filters.length > 0 && activeCount > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {filters.map((f) => {
            const v = (values as any)[f.id]
            if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) return null
            const toLabel = (val: any) => {
              if (typeof f.formatValue === 'function' && (typeof val === 'string' || typeof val === 'number')) {
                const formatted = f.formatValue(String(val))
                if (formatted) return formatted
              }
              if (typeof val === 'string') {
                const optionLabel = f.options?.find((o) => o.value === val)?.label ?? loadedLabels[f.id]?.[val]
                if (optionLabel) return optionLabel
              }
              if (typeof val === 'object' && val.from == null && val.to == null) return null
              if (typeof val === 'object') {
                const from = val.from ?? ''
                const to = val.to ? ` → ${val.to}` : ''
                return `${from}${to}`.trim()
              }
              if (val === true) return t('common.yes', 'Yes')
              if (val === false) return t('common.no', 'No')
              return String(val)
            }
            const removeValue = (val?: any) => {
              const next = { ...(values || {}) }
              if (Array.isArray(v) && val !== undefined) next[f.id] = v.filter((x: any) => x !== val)
              else delete (next as any)[f.id]
              onApply?.(next)
            }
            if (Array.isArray(v)) {
              return v.map((item) => (
                <Button key={`${f.id}:${item}`} type="button" size="sm" variant="outline" className="max-w-[calc(100vw-4rem)] truncate" onClick={() => removeValue(item)}>
                  {f.label}: {toLabel(item)} ×
                </Button>
              ))
            }
            const label = toLabel(v)
            if (!label) return null
            return (
              <Button key={f.id} type="button" size="sm" variant="outline" className="max-w-[calc(100vw-4rem)] truncate" onClick={() => removeValue()}>
                {f.label}: {label} ×
              </Button>
            )
          })}
        </div>
      )}
      <FilterOverlay
        title={t('ui.filterOverlay.title', 'Filters')}
        filters={overlayFilters}
        initialValues={values}
        open={open}
        onOpenChange={setOpen}
        onApply={(v) => onApply?.(v)}
        onClear={onClear}
        extraContent={filtersExtraContent}
      />
    </div>
  )
}

export type { FilterDef, FilterValues } from './FilterOverlay'
