"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '../../primitives/button'
import { Tag } from '../../primitives/tag'

export type TagsInputOption = {
  value: string
  label: string
  description?: string | null
}

export type TagsInputProps = {
  id?: string
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  suggestions?: Array<string | TagsInputOption>
  loadSuggestions?: (query?: string) => Promise<Array<string | TagsInputOption>>
  selectedOptions?: TagsInputOption[]
  resolveLabel?: (value: string) => string
  resolveDescription?: (value: string) => string | null | undefined
  autoFocus?: boolean
  disabled?: boolean
  allowCustomValues?: boolean
  showSuggestionsOnFocus?: boolean
  suppressInitialSuggestionsOnFocus?: boolean
  closeSuggestionsOnSelect?: boolean
}

function normalizeOptions(input?: Array<string | TagsInputOption>): TagsInputOption[] {
  if (!Array.isArray(input)) return []
  return input
    .map((option) => {
      if (typeof option === 'string') {
        const trimmed = option.trim()
        if (!trimmed) return null
        return { value: trimmed, label: trimmed }
      }
      const value = typeof option.value === 'string' ? option.value.trim() : ''
      if (!value) return null
      return {
        value,
        label: option.label?.trim() || value,
        description: option.description ?? null,
      }
    })
    .filter((option): option is TagsInputOption => !!option)
}

export function TagsInput({
  id,
  value,
  onChange,
  placeholder,
  suggestions,
  loadSuggestions,
  selectedOptions,
  resolveLabel,
  resolveDescription,
  autoFocus,
  disabled = false,
  allowCustomValues = true,
  showSuggestionsOnFocus = true,
  suppressInitialSuggestionsOnFocus = false,
  closeSuggestionsOnSelect = false,
}: TagsInputProps) {
  const t = useT()
  const [input, setInput] = React.useState('')
  const [asyncOptions, setAsyncOptions] = React.useState<TagsInputOption[]>([])
  const [loading, setLoading] = React.useState(false)
  const [touched, setTouched] = React.useState(false)
  const [suggestionsDismissed, setSuggestionsDismissed] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const suppressBlurCommitRef = React.useRef(false)
  const suppressSuggestionsOnFocusRef = React.useRef(Boolean(autoFocus && suppressInitialSuggestionsOnFocus && !disabled))
  const valueRef = React.useRef(value)
  // Labels of the options this component has seen. Loaded suggestions are
  // replaced on every query, so a picked option must keep its label here to
  // survive the next load that no longer includes it. The cache is only
  // consulted for the currently picked values — it never puts stale options
  // back into the suggestion list.
  const seenOptionsRef = React.useRef<Map<string, TagsInputOption>>(new Map())

  React.useEffect(() => {
    valueRef.current = value
  }, [value])

  React.useEffect(() => {
    suppressSuggestionsOnFocusRef.current = Boolean(autoFocus && suppressInitialSuggestionsOnFocus && !disabled)
  }, [autoFocus, disabled, suppressInitialSuggestionsOnFocus])

  const staticOptions = React.useMemo(() => normalizeOptions(suggestions), [suggestions])
  const selectedOptionList = React.useMemo(
    () => normalizeOptions(selectedOptions),
    [selectedOptions]
  )

  const optionMap = React.useMemo(() => {
    const map = new Map<string, TagsInputOption>()
    const register = (option: TagsInputOption) => {
      if (!map.has(option.value)) {
        map.set(option.value, option)
      }
    }
    staticOptions.forEach(register)
    asyncOptions.forEach(register)
    selectedOptionList.forEach(register)
    value.forEach((val) => {
      if (map.has(val)) return
      // The seen-options cache is only consulted to keep the label of a value
      // that is currently picked, so options dropped by the latest async load
      // disappear from the suggestions unless they are selected.
      const cached = seenOptionsRef.current.get(val)
      map.set(val, cached ?? {
        value: val,
        label: resolveLabel?.(val) ?? val,
        description: resolveDescription?.(val) ?? null,
      })
    })
    return map
  }, [asyncOptions, resolveDescription, resolveLabel, selectedOptionList, staticOptions, value])

  const availableOptions = React.useMemo(() => {
    return Array.from(optionMap.values()).filter((option) => !value.includes(option.value))
  }, [optionMap, value])

  const filteredSuggestions = React.useMemo(() => {
    const query = input.toLowerCase().trim()
    if (!query) return availableOptions.slice(0, 8)
    return availableOptions.filter((option) => {
      const labelMatch = option.label.toLowerCase().includes(query)
      const descMatch = option.description?.toLowerCase().includes(query)
      return labelMatch || Boolean(descMatch)
    })
  }, [availableOptions, input])

  React.useEffect(() => {
    staticOptions.forEach((option) => seenOptionsRef.current.set(option.value, option))
  }, [staticOptions])

  React.useEffect(() => {
    if (!loadSuggestions || !touched || disabled) return
    const query = input.trim()
    let cancelled = false
    const handle = window.setTimeout(async () => {
      setLoading(true)
      try {
        const items = await loadSuggestions(query)
        if (!cancelled) {
          const options = normalizeOptions(items)
          // Overwrite so a renamed option keeps its current label.
          options.forEach((option) => seenOptionsRef.current.set(option.value, option))
          setAsyncOptions(options)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [disabled, input, loadSuggestions, touched])

  const suggestionsOpen = !suggestionsDismissed
    && ((loading && touched) || (!loading && filteredSuggestions.length > 0))

  React.useEffect(() => {
    if (!suggestionsOpen) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== inputRef.current) return
      event.preventDefault()
      event.stopPropagation()
      setSuggestionsDismissed(true)
    }
    window.addEventListener('keydown', handleEscape, { capture: true })
    return () => window.removeEventListener('keydown', handleEscape, { capture: true })
  }, [suggestionsOpen])

  const addValue = React.useCallback(
    (nextValue: string) => {
      if (disabled) return
      const trimmed = nextValue.trim()
      if (!trimmed) return
      const currentValue = valueRef.current
      if (currentValue.includes(trimmed)) return
      const next = [...currentValue, trimmed]
      valueRef.current = next
      onChange(next)
    },
    [disabled, onChange]
  )

  const findOptionForInput = React.useCallback(
    (raw: string): TagsInputOption | null => {
      const query = raw.trim().toLowerCase()
      if (!query) return null
      for (const option of optionMap.values()) {
        if (option.value === raw.trim()) return option
        if (option.label.toLowerCase() === query) return option
      }
      return null
    },
    [optionMap]
  )

  const addTag = React.useCallback(
    (raw: string) => {
      if (disabled) return
      const option = findOptionForInput(raw)
      if (option) {
        addValue(option.value)
        return
      }
      if (!allowCustomValues) return
      addValue(raw)
    },
    [addValue, allowCustomValues, disabled, findOptionForInput]
  )

  const removeTag = React.useCallback(
    (tag: string) => {
      if (disabled) return
      const next = valueRef.current.filter((candidate) => candidate !== tag)
      valueRef.current = next
      onChange(next)
    },
    [disabled, onChange]
  )

  return (
    <div
      className={[
        'w-full rounded border px-2 py-1',
        disabled ? 'bg-muted text-muted-foreground/80 cursor-not-allowed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      aria-disabled={disabled || undefined}
    >
      <div className="flex flex-wrap gap-1">
        {value.map((tag) => {
          const option = optionMap.get(tag)
          const label = option?.label ?? tag
          const description = option?.description
          return (
            <Tag
              key={tag}
              shape="square"
              variant="default"
              disabled={disabled}
              onRemove={() => removeTag(tag)}
              removeAriaLabel={t('ui.inputs.tagsInput.removeTag', 'Remove {label}', { label })}
              className="h-auto min-h-6 max-w-full py-0.5"
            >
              <span className="flex min-w-0 flex-col items-start leading-tight">
                <span className="wrap-anywhere">{label}</span>
                {description ? (
                  <span className="text-overline text-muted-foreground">{description}</span>
                ) : null}
              </span>
            </Tag>
          )
        })}
        <input
          id={id}
          ref={inputRef}
          className="flex-1 min-w-[80px] sm:min-w-[120px] border-0 py-1 text-sm outline-none disabled:bg-transparent"
          value={input}
          placeholder={placeholder || t('ui.inputs.tagsInput.placeholder', 'Add tag and press Enter')}
          autoFocus={autoFocus}
          data-crud-focus-target=""
          disabled={disabled}
          onFocus={() => {
            if (suppressSuggestionsOnFocusRef.current) {
              suppressSuggestionsOnFocusRef.current = false
              return
            }
            if (showSuggestionsOnFocus) {
              setTouched(true)
              setSuggestionsDismissed(false)
            }
          }}
          onMouseDown={() => {
            setTouched(true)
            setSuggestionsDismissed(false)
          }}
          onChange={(event) => {
            setTouched(true)
            setSuggestionsDismissed(false)
            setInput(event.target.value)
          }}
          onKeyDown={(event) => {
            if (disabled) return
            if (event.key === 'Enter' || event.key === ',') {
              event.preventDefault()
              addTag(input)
              setInput('')
              if (closeSuggestionsOnSelect) setSuggestionsDismissed(true)
            } else if (event.key === 'Backspace' && input === '' && value.length > 0) {
              removeTag(value[value.length - 1])
            }
          }}
          onBlur={() => {
            if (disabled) return
            if (suppressBlurCommitRef.current) {
              suppressBlurCommitRef.current = false
              setInput('')
              return
            }
            addTag(input)
            setInput('')
          }}
        />
        {suggestionsOpen && loading && touched ? (
          <div className="basis-full mt-1 text-xs text-muted-foreground">{t('ui.inputs.tagsInput.loading', 'Loading suggestions…')}</div>
        ) : null}
        {suggestionsOpen && !loading && filteredSuggestions.length ? (
          <div className="basis-full mt-1 flex flex-col gap-1">
            {filteredSuggestions.map((option) => (
              <Button
                key={option.value}
                type="button"
                variant="ghost"
                size="sm"
                className="w-full min-w-0 h-auto min-h-8 justify-start font-normal flex flex-col items-start whitespace-normal text-left text-xs px-1.5 py-1"
                onMouseDown={(event) => {
                  suppressBlurCommitRef.current = true
                  event.preventDefault()
                }}
                onClick={() => {
                  suppressBlurCommitRef.current = false
                  addValue(option.value)
                  setInput('')
                  if (closeSuggestionsOnSelect) setSuggestionsDismissed(true)
                }}
              >
                <span className="max-w-full wrap-anywhere">{option.label}</span>
                {option.description ? (
                  <span className="max-w-full wrap-anywhere text-overline text-muted-foreground">{option.description}</span>
                ) : null}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
