"use client"
import * as React from 'react'
import { X } from 'lucide-react'
import { Input } from '@open-mercato/ui/primitives/input'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverAnchor, PopoverContent } from '@open-mercato/ui/primitives/popover'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('availability').child({ component: 'ScopePickers' })

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string | null | undefined): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value.trim())
}

type RemoteItem = Record<string, unknown>

type PickerOption = {
  value: string
  label: string
}

function pickString(item: RemoteItem, ...keys: string[]): string {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

function buildLookupParams(query: string | undefined, pageSize: string): Record<string, string> {
  const trimmed = (query ?? '').trim()
  if (isUuid(trimmed)) return { id: trimmed, pageSize: '1' }
  return { search: trimmed, pageSize }
}

async function loadOptions(
  path: string,
  params: Record<string, string>,
  mapItem: (item: RemoteItem) => PickerOption | null,
): Promise<PickerOption[]> {
  try {
    const search = new URLSearchParams(params)
    const call = await apiCall<{ items?: RemoteItem[] }>(
      `${path}?${search.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
    if (!call?.ok) return []
    const items = Array.isArray(call.result?.items) ? call.result.items : []
    return items.map(mapItem).filter((option): option is PickerOption => option !== null)
  } catch (err) {
    logger.error('availability.scopePicker.loadFailed', { err, path })
    reportTelemetryError(err, { module: 'availability', code: 'availability.scope_picker_load_failed' })
    return []
  }
}

async function resolveOne(
  path: string,
  idParam: string,
  id: string,
  mapItem: (item: RemoteItem) => PickerOption | null,
): Promise<string | null> {
  if (!isUuid(id)) return null
  const options = await loadOptions(path, { [idParam]: id.trim(), pageSize: '1' }, mapItem)
  return options.find((option) => option.value === id.trim())?.label ?? null
}

function SearchableScopeInput({
  id,
  value,
  onChange,
  disabled,
  autoFocus,
  lookupEnabled = true,
  placeholder,
  loadSuggestions,
  resolveLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
}: {
  id: string
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  autoFocus?: boolean
  lookupEnabled?: boolean
  placeholder: string
  loadSuggestions: (query: string) => Promise<PickerOption[]>
  resolveLabel: (id: string) => Promise<string | null>
  'aria-invalid'?: boolean
  'aria-describedby'?: string
}) {
  const t = useT()
  const listboxId = React.useId()
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [inputText, setInputText] = React.useState(value)
  const [selectedLabelById, setSelectedLabelById] = React.useState<Record<string, string>>({})
  const [open, setOpen] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [options, setOptions] = React.useState<PickerOption[]>([])
  const [activeIndex, setActiveIndex] = React.useState(-1)
  const isEditingRef = React.useRef(false)
  const suppressOpenOnFocusRef = React.useRef(Boolean(autoFocus && !disabled))
  const requestIdRef = React.useRef(0)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    if (isEditingRef.current) return
    const knownLabel = selectedLabelById[value]
    setInputText(knownLabel ?? value)
  }, [value, selectedLabelById])

  React.useEffect(() => {
    const trimmed = value.trim()
    if (!lookupEnabled || !isUuid(trimmed) || selectedLabelById[trimmed]) return
    let cancelled = false
    void resolveLabel(trimmed).then((label) => {
      if (cancelled || !label) return
      setSelectedLabelById((prev) => (prev[trimmed] === label ? prev : { ...prev, [trimmed]: label }))
    })
    return () => {
      cancelled = true
    }
  }, [value, lookupEnabled, resolveLabel, selectedLabelById])

  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelPendingFetch = React.useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    requestIdRef.current += 1
  }, [])

  const fetchSuggestions = React.useCallback(
    (query: string) => {
      if (!lookupEnabled) {
        cancelPendingFetch()
        setOptions([])
        setActiveIndex(-1)
        setLoading(false)
        return
      }
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
      const requestId = ++requestIdRef.current
      setLoading(true)
      void loadSuggestions(query).then((results) => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return
        setOptions(results)
        setActiveIndex(results.length > 0 ? 0 : -1)
        setLoading(false)
      })
    },
    [lookupEnabled, loadSuggestions, cancelPendingFetch],
  )

  const scheduleFetch = React.useCallback(
    (query: string) => {
      cancelPendingFetch()
      if (!lookupEnabled) return
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null
        fetchSuggestions(query)
      }, 150)
    },
    [cancelPendingFetch, lookupEnabled, fetchSuggestions],
  )

  React.useEffect(() => {
    cancelPendingFetch()
    setOptions([])
    setActiveIndex(-1)
    setLoading(false)
    setOpen(false)
  }, [loadSuggestions, lookupEnabled, cancelPendingFetch])

  React.useEffect(() => () => {
    cancelPendingFetch()
  }, [cancelPendingFetch])

  const selectOption = React.useCallback(
    (option: PickerOption) => {
      cancelPendingFetch()
      isEditingRef.current = false
      setSelectedLabelById((prev) => ({ ...prev, [option.value]: option.label }))
      setInputText(option.label)
      setLoading(false)
      setOpen(false)
      setActiveIndex(-1)
      onChange(option.value)
    },
    [cancelPendingFetch, onChange],
  )

  const handleClear = React.useCallback(() => {
    if (disabled) return
    cancelPendingFetch()
    isEditingRef.current = false
    setInputText('')
    setOptions([])
    setLoading(false)
    setOpen(false)
    setActiveIndex(-1)
    onChange('')
    inputRef.current?.focus()
  }, [cancelPendingFetch, disabled, onChange])

  return (
    <Popover open={open && lookupEnabled && !disabled} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div className="relative w-full">
          <Input
            ref={inputRef}
            id={id}
            role={lookupEnabled ? 'combobox' : undefined}
            aria-autocomplete={lookupEnabled ? 'list' : undefined}
            aria-expanded={lookupEnabled ? open && !disabled : undefined}
            aria-controls={lookupEnabled && open ? listboxId : undefined}
            aria-invalid={ariaInvalid}
            aria-describedby={ariaDescribedBy}
            autoFocus={autoFocus}
            disabled={disabled}
            value={inputText}
            placeholder={placeholder}
            className={inputText && !disabled ? 'pr-8' : undefined}
            onFocus={() => {
              if (disabled || !lookupEnabled) return
              if (suppressOpenOnFocusRef.current) {
                suppressOpenOnFocusRef.current = false
                return
              }
              setOpen(true)
              fetchSuggestions(isUuid(value) ? '' : inputText)
            }}
            onClick={() => {
              if (disabled || !lookupEnabled) return
              suppressOpenOnFocusRef.current = false
              if (!open) {
                setOpen(true)
                fetchSuggestions(isUuid(value) ? '' : inputText)
              }
            }}
            onChange={(event) => {
              const next = event.target.value
              isEditingRef.current = true
              setInputText(next)
              onChange(next.trim())
              if (!disabled && lookupEnabled) {
                setOpen(true)
                setLoading(true)
                setActiveIndex(-1)
                scheduleFetch(next)
              }
            }}
            onBlur={() => {
              isEditingRef.current = false
            }}
            onKeyDown={(event) => {
              if (disabled || !lookupEnabled) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                if (!open) {
                  setOpen(true)
                  fetchSuggestions(isUuid(value) ? '' : inputText)
                } else if (options.length > 0) {
                  setActiveIndex((prev) => (prev + 1) % options.length)
                }
              } else if (event.key === 'ArrowUp' && open && options.length > 0) {
                event.preventDefault()
                setActiveIndex((prev) => (prev <= 0 ? options.length - 1 : prev - 1))
              } else if (event.key === 'Enter' && open && activeIndex >= 0 && options[activeIndex]) {
                event.preventDefault()
                selectOption(options[activeIndex])
              } else if (event.key === 'Escape' && open) {
                event.preventDefault()
                setOpen(false)
              }
            }}
          />
          {inputText && !disabled ? (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t('ui.inputs.comboboxInput.clear', 'Clear value')}
              className="absolute right-1 top-1/2 -translate-y-1/2"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleClear}
            >
              <X className="size-3" aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      </PopoverAnchor>
      {lookupEnabled ? (
        <PopoverContent
          align="start"
          sideOffset={4}
          className="w-[var(--radix-popover-trigger-width)] p-1"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <div id={listboxId} role="listbox" className="max-h-60 overflow-y-auto">
            {loading ? (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">
                {t('ui.inputs.comboboxInput.loading', 'Loading suggestions…')}
              </div>
            ) : options.length === 0 ? (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">
                {t('ui.inputs.comboboxInput.noMatches', 'No matches found')}
              </div>
            ) : (
              options.map((option, index) => (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={option.value === value}
                  className={`flex w-full items-center rounded-sm px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground ${
                    index === activeIndex ? 'bg-accent text-accent-foreground' : ''
                  }`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectOption(option)}
                >
                  <span className="truncate">{option.label}</span>
                </button>
              ))
            )}
          </div>
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

export function AvailabilityProductSelect({
  id,
  value,
  onChange,
  disabled,
  autoFocus,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
}: {
  id: string
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  autoFocus?: boolean
  'aria-invalid'?: boolean
  'aria-describedby'?: string
}) {
  const t = useT()
  const catalogEnabled = useModuleEnabled('catalog') !== false
  const mapItem = React.useCallback((item: RemoteItem): PickerOption | null => {
    const itemId = pickString(item, 'id')
    if (!itemId) return null
    const title = pickString(item, 'title', 'name') || itemId
    const sku = pickString(item, 'sku')
    return { value: itemId, label: sku ? `${title} (${sku})` : title }
  }, [])
  const loadSuggestions = React.useCallback(
    (query: string) =>
      catalogEnabled
        ? loadOptions('/api/catalog/products', buildLookupParams(query, '10'), mapItem)
        : Promise.resolve([]),
    [catalogEnabled, mapItem],
  )
  const resolveLabel = React.useCallback(
    (candidate: string) =>
      catalogEnabled ? resolveOne('/api/catalog/products', 'id', candidate, mapItem) : Promise.resolve(null),
    [catalogEnabled, mapItem],
  )

  return (
    <SearchableScopeInput
      id={id}
      value={value}
      onChange={onChange}
      disabled={disabled}
      autoFocus={autoFocus}
      lookupEnabled={catalogEnabled}
      aria-invalid={ariaInvalid}
      aria-describedby={ariaDescribedBy}
      placeholder={
        catalogEnabled
          ? t('availability.policies.form.field.productId.placeholder')
          : t('availability.policies.form.field.productId.uuidPlaceholder')
      }
      loadSuggestions={loadSuggestions}
      resolveLabel={resolveLabel}
    />
  )
}

export function AvailabilityVariantSelect({
  id,
  productId,
  value,
  onChange,
  disabled,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
}: {
  id: string
  productId: string
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  'aria-invalid'?: boolean
  'aria-describedby'?: string
}) {
  const t = useT()
  const catalogEnabled = useModuleEnabled('catalog') !== false
  const mapItem = React.useCallback((item: RemoteItem): PickerOption | null => {
    const itemId = pickString(item, 'id')
    if (!itemId) return null
    const name = pickString(item, 'name', 'title') || itemId
    const sku = pickString(item, 'sku')
    return { value: itemId, label: sku ? `${name} (${sku})` : name }
  }, [])
  const hasValidProduct = isUuid(productId)
  const loadSuggestions = React.useCallback(
    (query: string) =>
      catalogEnabled && hasValidProduct
        ? loadOptions('/api/catalog/variants', { ...buildLookupParams(query, '10'), productId: productId.trim() }, mapItem)
        : Promise.resolve([]),
    [catalogEnabled, hasValidProduct, productId, mapItem],
  )
  const resolveLabel = React.useCallback(
    (candidate: string) =>
      catalogEnabled ? resolveOne('/api/catalog/variants', 'id', candidate, mapItem) : Promise.resolve(null),
    [catalogEnabled, mapItem],
  )

  return (
    <SearchableScopeInput
      id={id}
      value={value}
      onChange={onChange}
      disabled={disabled}
      lookupEnabled={catalogEnabled}
      aria-invalid={ariaInvalid}
      aria-describedby={ariaDescribedBy}
      placeholder={
        catalogEnabled && hasValidProduct
          ? t('availability.policies.form.field.variantId.searchPlaceholder')
          : t('availability.policies.form.field.variantId.placeholder')
      }
      loadSuggestions={loadSuggestions}
      resolveLabel={resolveLabel}
    />
  )
}
