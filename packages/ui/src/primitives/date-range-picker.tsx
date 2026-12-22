"use client"

import * as React from 'react'
import type { Locale } from 'date-fns/locale'
import { CalendarIcon } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Popover, PopoverContent, PopoverTrigger } from './popover'
import { Calendar } from './calendar'
import { Button } from './button'
import type { DateRange as RDPRange } from 'react-day-picker'
import type { DateRange } from '../backend/date-range/dateRanges'
import {
  defaultDateRangePresets,
  type DateRangePresetItem,
} from './date-picker-helpers'
import { formatLocalDisplayValue, type DisplaySettings } from './date-format'
import { useDateLocaleSettings } from './date-locale-settings'
import { resolveDateFnsLocale, useDateFnsLocale } from './date-locale'

export type { DateRangePresetItem } from './date-picker-helpers'

export type DateRangePickerProps = {
  value?: DateRange | null
  onChange: (value: DateRange | null) => void
  presets?: DateRangePresetItem[]
  showPresets?: boolean
  placeholder?: string
  size?: 'sm' | 'default'
  disabled?: boolean
  readOnly?: boolean
  withFooter?: boolean
  align?: 'start' | 'center' | 'end'
  minDate?: Date
  maxDate?: Date
  /**
   * The day the picker treats as "today": highlighted in the calendar (and used
   * as the initial month when no value is set) and passed to
   * `preset.range(today)`. Defaults to the browser clock. Pass the
   * application's own current day (e.g. a tenant timezone's day) when the
   * viewer's device clock must not decide it. Default presets normalize to the
   * start/end of that day, whereas custom presets receive the supplied instant
   * including its time.
   */
  today?: Date
  numberOfMonths?: 1 | 2
  /**
   * date-fns locale for month/weekday names, the first day of the week and the
   * formatted range. Defaults to the active `I18nProvider` locale.
   */
  locale?: Locale
  formatRange?: (value: DateRange, locale?: Locale) => string
  className?: string
  popoverClassName?: string
  id?: string
  name?: string
  required?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
}

function defaultFormatRange(range: DateRange, locale?: Locale, settings?: DisplaySettings): string {
  return `${formatLocalDisplayValue(range.start, { locale, settings }) ?? ''} – ${formatLocalDisplayValue(range.end, { locale, settings }) ?? ''}`
}

function toRDPRange(range: DateRange | null | undefined): RDPRange | undefined {
  if (!range) return undefined
  return { from: range.start, to: range.end }
}

function fromRDPRange(rdp: RDPRange | undefined): DateRange | null {
  if (!rdp || !rdp.from) return null
  return { start: rdp.from, end: rdp.to ?? rdp.from }
}

function rangesEqual(a: DateRange | null, b: DateRange | null): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime()
}

export function DateRangePicker({
  value,
  onChange,
  presets,
  showPresets = true,
  placeholder,
  size = 'default',
  disabled = false,
  readOnly = false,
  withFooter = true,
  align = 'start',
  minDate,
  maxDate,
  today,
  numberOfMonths = 2,
  locale: localeProp,
  formatRange,
  className,
  popoverClassName,
  id,
  name,
  required,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: DateRangePickerProps) {
  const t = useT()
  const appLocale = useDateFnsLocale()
  const locale = localeProp ?? appLocale
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<DateRange | null>(value ?? null)
  const [activePresetId, setActivePresetId] = React.useState<string | null>(null)

  const isInteractive = !disabled && !readOnly
  const useDraft = withFooter

  React.useEffect(() => {
    if (open) {
      setDraft(value ?? null)
      setActivePresetId(null)
    }
  }, [open, value])

  const resolvedPresets = React.useMemo<DateRangePresetItem[]>(
    () => presets ?? defaultDateRangePresets(),
    [presets],
  )

  const placeholderText = placeholder ?? t('ui.dateRangePicker.placeholder', 'Pick a date range')
  const dateLocaleSettings = useDateLocaleSettings()
  const patternLocale = dateLocaleSettings.locale ? resolveDateFnsLocale(dateLocaleSettings.locale) ?? locale : locale
  const formatter = React.useCallback(
    (range: DateRange, rangeLocale?: Locale) =>
      formatRange ? formatRange(range, rangeLocale) : defaultFormatRange(range, patternLocale, dateLocaleSettings),
    [dateLocaleSettings, formatRange, patternLocale],
  )
  const formattedValue = React.useMemo(() => {
    if (!value) return null
    return formatter(value, locale)
  }, [value, formatter, locale])

  const selectedDate = useDraft ? draft : value
  const rdpSelected = toRDPRange(selectedDate)

  const handleRangeSelect = React.useCallback(
    (rdpRange: RDPRange | undefined) => {
      if (!isInteractive) return
      const next = fromRDPRange(rdpRange)
      setActivePresetId(null)
      if (useDraft) {
        setDraft(next)
      } else {
        onChange(next)
        if (next?.start && next?.end) setOpen(false)
      }
    },
    [isInteractive, useDraft, onChange],
  )

  const handlePresetClick = React.useCallback(
    (preset: DateRangePresetItem) => {
      if (!isInteractive) return
      const range = preset.range(today)
      setActivePresetId(preset.id)
      if (useDraft) {
        setDraft(range)
      } else {
        onChange(range)
        setOpen(false)
      }
    },
    [isInteractive, today, useDraft, onChange],
  )

  const handleApply = React.useCallback(() => {
    onChange(draft)
    setOpen(false)
  }, [draft, onChange])

  const handleCancel = React.useCallback(() => {
    setDraft(value ?? null)
    setActivePresetId(null)
    setOpen(false)
  }, [value])

  const disabledMatcher = React.useMemo(() => {
    if (!minDate && !maxDate) return undefined
    const matchers: import('react-day-picker').Matcher[] = []
    if (minDate) matchers.push({ before: minDate })
    if (maxDate) matchers.push({ after: maxDate })
    return matchers
  }, [minDate, maxDate])

  const heightClass = size === 'sm' ? 'h-8 px-3 text-xs' : 'h-9 px-3 text-sm'

  return (
    <Popover open={open} onOpenChange={isInteractive ? setOpen : undefined}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={id}
          name={name}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          aria-haspopup="dialog"
          aria-required={required ? true : undefined}
          data-crud-focus-target=""
          data-slot="date-range-picker-trigger"
          disabled={disabled}
          className={cn(
            'w-full inline-flex items-center gap-2 rounded-md border border-input bg-control shadow-xs transition-colors text-left',
            'focus-visible:outline-none focus-visible:shadow-focus focus-visible:border-foreground',
            'hover:border-muted-foreground/50',
            'disabled:bg-bg-disabled disabled:border-border-disabled disabled:shadow-none disabled:hover:bg-bg-disabled disabled:cursor-not-allowed',
            'aria-invalid:border-destructive',
            heightClass,
            readOnly && 'cursor-default opacity-70',
            !formattedValue && 'text-muted-foreground',
            className,
          )}
          onClick={isInteractive ? undefined : (event) => event.preventDefault()}
        >
          <CalendarIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="flex-1 truncate">
            {formattedValue ?? placeholderText}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        className={cn(
          'w-auto min-w-0 max-w-[var(--radix-popover-content-available-width)] p-0 flex flex-col overflow-hidden',
          'max-h-[var(--radix-popover-content-available-height)]',
          popoverClassName,
        )}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto md:flex-row">
          {showPresets ? (
            <div
              data-slot="date-range-presets"
              className="flex w-full shrink-0 flex-col gap-1 overflow-y-auto border-b p-2 md:w-48 md:border-b-0 md:border-r"
            >
              {resolvedPresets.map((preset) => {
                const isActive = activePresetId === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handlePresetClick(preset)}
                    className={cn(
                      'inline-flex h-8 items-center rounded-md px-3 text-left text-sm transition-colors shrink-0',
                      'hover:bg-accent hover:text-accent-foreground',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                      isActive && 'bg-muted font-medium text-foreground',
                    )}
                  >
                    {t(preset.labelKey, preset.id.replace(/_/g, ' '))}
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="min-w-0 p-3">
            <Calendar
              mode="range"
              selected={rdpSelected}
              onSelect={handleRangeSelect}
              locale={locale}
              today={today}
              disabled={disabledMatcher}
              numberOfMonths={numberOfMonths}
              autoFocus
            />
          </div>
        </div>
        {withFooter ? (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t bg-popover px-3 py-2">
            <span className="truncate text-xs text-muted-foreground">
              {selectedDate
                ? `${t('ui.dateRangePicker.rangeLabel', 'Range')}: ${formatter(selectedDate, locale)}`
                : t('ui.dateRangePicker.rangeEmpty', 'No range selected')}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={handleCancel}>
                {t('ui.dateRangePicker.cancelButton', 'Cancel')}
              </Button>
              <Button type="button" size="sm" onClick={handleApply}>
                {t('ui.dateRangePicker.applyButton', 'Apply')}
              </Button>
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
