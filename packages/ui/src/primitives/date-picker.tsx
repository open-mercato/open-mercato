"use client"

import * as React from 'react'
import type { Locale } from 'date-fns/locale'
import { CalendarIcon } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Popover, PopoverContent, PopoverTrigger } from './popover'
import { Calendar } from './calendar'
import { Button } from './button'
import { LinkButton } from './link-button'
import { TimeInput } from '../backend/inputs/TimeInput'
import { formatLocalDisplayValue } from './date-format'
import { useDateLocaleSettings } from './date-locale-settings'
import { resolveDateFnsLocale, useDateFnsLocale } from './date-locale'

export type DatePickerFooter = 'apply-cancel' | 'today-clear' | 'none'

export type DatePickerDismissBehavior = 'discard' | 'commit'

export type DatePickerProps = {
  value?: Date | null
  onChange: (value: Date | null) => void
  placeholder?: string
  size?: 'sm' | 'default'
  disabled?: boolean
  readOnly?: boolean
  /** Controlled open state of the popover. Omit for the default uncontrolled
   * behavior. Pair with `onOpenChange` to drive it externally (e.g. closing the
   * picker when a surrounding dialog scrolls). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * Footer mode in the popover.
   * - `'apply-cancel'` (default, Figma-aligned): selecting a day stages a draft;
   *   Apply commits and closes; Cancel reverts and closes. What other closes
   *   do with the draft is controlled by `dismissBehavior`.
   * - `'today-clear'`: legacy behavior — Today commits today, Clear sets null.
   * - `'none'`: no footer; selecting a day commits immediately and closes.
   */
  footer?: DatePickerFooter
  /**
   * Whether selecting a day commits the value and closes the popover.
   * - In `footer='apply-cancel'`: ignored (commit happens via Apply).
   * - In `footer='today-clear'`: default `true` for backward compatibility.
   * - In `footer='none'`: always `true` (popover always closes after selection).
   */
  closeOnSelect?: boolean
  /**
   * What happens to an unapplied draft when the popover closes without Apply
   * or Cancel (pressing or tabbing outside it, clicking the trigger). Only
   * meaningful when `footer='apply-cancel'`.
   * - `'discard'` (default): the draft is dropped; `onChange` is not called.
   * - `'commit'`: a draft that differs from `value` is committed via
   *   `onChange`. Escape still discards. Use in forms that are saved by a
   *   separate Save action, so a picked day is not lost when the user clicks
   *   Save without pressing Apply.
   */
  dismissBehavior?: DatePickerDismissBehavior
  /**
   * Whether to show the "Today" link in `footer='today-clear'` mode. Default `true`.
   * Only meaningful when `footer='today-clear'`.
   */
  showTodayButton?: boolean
  /**
   * Whether to show the "Clear" link in `footer='today-clear'` mode. Default `true`.
   * Only meaningful when `footer='today-clear'`.
   */
  showClearButton?: boolean
  withTime?: boolean
  minuteStep?: number
  align?: 'start' | 'center' | 'end'
  minDate?: Date
  maxDate?: Date
  /**
   * The day the picker treats as "today": the highlighted day and the value the
   * "Today" footer action commits. Defaults to the browser clock. Pass the
   * application's own current day (e.g. a tenant timezone's day) when the
   * viewer's device clock must not decide it. With `withTime`, the "Today"
   * action commits the supplied instant including its time, so pass a current
   * timestamp rather than a midnight date.
   */
  today?: Date
  /**
   * date-fns locale for month/weekday names and the first day of the week.
   * Defaults to the active `I18nProvider` locale (`undefined` outside a
   * provider, matching pre-existing behavior); pass one explicitly to pin it
   * regardless of the app locale.
   */
  locale?: Locale
  displayFormat?: string
  className?: string
  popoverClassName?: string
  id?: string
  name?: string
  required?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
}

function extractTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function applyTimeToDate(base: Date, time: string): Date {
  const [hourStr = '0', minuteStr = '0'] = time.split(':')
  const hour = parseInt(hourStr, 10)
  const minute = parseInt(minuteStr, 10)
  const next = new Date(base)
  next.setHours(isNaN(hour) ? 0 : hour, isNaN(minute) ? 0 : minute, 0, 0)
  return next
}

function isSameInstant(left: Date | null, right: Date | null): boolean {
  return (left ? left.getTime() : null) === (right ? right.getTime() : null)
}

function startOfDay(date: Date): Date {
  const next = new Date(date)
  next.setHours(0, 0, 0, 0)
  return next
}

function isDayOutOfRange(day: Date, minDate?: Date, maxDate?: Date): boolean {
  const target = startOfDay(day).getTime()
  if (minDate && target < startOfDay(minDate).getTime()) return true
  if (maxDate && target > startOfDay(maxDate).getTime()) return true
  return false
}

export function DatePicker({
  value,
  onChange,
  placeholder,
  size = 'default',
  disabled = false,
  readOnly = false,
  open: controlledOpen,
  onOpenChange,
  footer = 'apply-cancel',
  closeOnSelect,
  dismissBehavior = 'discard',
  showTodayButton = true,
  showClearButton = true,
  withTime = false,
  minuteStep = 1,
  align = 'start',
  minDate,
  maxDate,
  today,
  locale: localeProp,
  displayFormat,
  className,
  popoverClassName,
  id,
  name,
  required,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: DatePickerProps) {
  const resolvedCloseOnSelect = closeOnSelect ?? footer === 'today-clear'
  const t = useT()
  // Callers may pin a locale explicitly (e.g. a field-level override); absent
  // that, fall back to the active app locale so every consumer of this
  // primitive — not just the ones that remember to thread a `locale` prop —
  // renders a localized month/weekday grid instead of silently defaulting to
  // English. Outside an `I18nProvider` this resolves to `undefined`, same as
  // not passing a locale at all today.
  const appLocale = useDateFnsLocale()
  const locale = localeProp ?? appLocale
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = React.useCallback((next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [controlledOpen, onOpenChange])
  const [draft, setDraft] = React.useState<Date | null>(value ?? null)

  const isInteractive = !disabled && !readOnly
  const useDraft = footer === 'apply-cancel'

  const valueTime = value ? value.getTime() : null
  const dismissedWithEscapeRef = React.useRef(false)

  React.useEffect(() => {
    if (open) setDraft(valueTime === null ? null : new Date(valueTime))
  }, [open, valueTime])

  const dateLocaleSettings = useDateLocaleSettings()
  const placeholderText = placeholder ?? (
    withTime
      ? t('ui.dateTimePicker.placeholder', 'Pick date and time')
      : t('ui.datePicker.placeholder', 'Pick a date')
  )

  const formattedValue = React.useMemo(() => {
    if (!value) return null
    const patternLocale = dateLocaleSettings.locale ? resolveDateFnsLocale(dateLocaleSettings.locale) ?? locale : locale
    return formatLocalDisplayValue(value, { withTime, locale: patternLocale, explicitFormat: displayFormat, settings: dateLocaleSettings })
  }, [value, withTime, locale, displayFormat, dateLocaleSettings])

  const handleDaySelect = React.useCallback(
    (day: Date | undefined) => {
      if (!day || !isInteractive) return
      const reference = withTime ? (useDraft ? draft : value) : null
      const base = withTime
        ? applyTimeToDate(day, reference ? extractTime(reference) : '00:00')
        : startOfDay(day)
      if (useDraft) {
        setDraft(base)
      } else {
        onChange(base)
        if (footer === 'none' || resolvedCloseOnSelect) setOpen(false)
      }
    },
    [isInteractive, withTime, useDraft, draft, value, footer, resolvedCloseOnSelect, onChange, setOpen],
  )

  const handleTimeChange = React.useCallback(
    (time: string) => {
      const target = useDraft ? draft : value
      if (!target) return
      const next = applyTimeToDate(target, time)
      if (useDraft) setDraft(next)
      else onChange(next)
    },
    [useDraft, draft, value, onChange],
  )

  const handleApply = React.useCallback(() => {
    onChange(draft)
    setOpen(false)
  }, [draft, onChange, setOpen])

  const handleCancel = React.useCallback(() => {
    setDraft(value ?? null)
    setOpen(false)
  }, [value, setOpen])

  const handlePopoverOpenChange = React.useCallback(
    (next: boolean) => {
      const dismissedWithEscape = dismissedWithEscapeRef.current
      dismissedWithEscapeRef.current = false
      const commitsOnDismiss = useDraft && dismissBehavior === 'commit'
      if (!next && commitsOnDismiss && !dismissedWithEscape && !isSameInstant(draft, value ?? null)) {
        onChange(draft)
      }
      setOpen(next)
    },
    [useDraft, dismissBehavior, draft, value, onChange, setOpen],
  )

  const handleEscapeKeyDown = React.useCallback(() => {
    dismissedWithEscapeRef.current = true
  }, [])

  const handleToday = React.useCallback(() => {
    const reference = today ?? new Date()
    if (isDayOutOfRange(reference, minDate, maxDate)) return
    onChange(withTime ? reference : startOfDay(reference))
    setOpen(false)
  }, [today, minDate, maxDate, withTime, onChange, setOpen])

  const handleClear = React.useCallback(() => {
    onChange(null)
    setOpen(false)
  }, [onChange, setOpen])

  const disabledMatcher = React.useMemo(() => {
    if (!minDate && !maxDate) return undefined
    const matchers: import('react-day-picker').Matcher[] = []
    if (minDate) matchers.push({ before: minDate })
    if (maxDate) matchers.push({ after: maxDate })
    return matchers
  }, [minDate, maxDate])

  const isTodayDisabled = (minDate || maxDate)
    ? isDayOutOfRange(today ?? new Date(), minDate, maxDate)
    : false
  const heightClass = size === 'sm' ? 'h-8 px-3 text-xs' : 'h-9 px-3 text-sm'
  const selectedDate = useDraft ? draft : value

  return (
    <Popover open={open} onOpenChange={isInteractive ? handlePopoverOpenChange : undefined}>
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
          data-slot="date-picker-trigger"
          disabled={disabled}
          className={cn(
            'w-full inline-flex items-center gap-2 rounded-field border border-input bg-control shadow-xs transition-colors text-left',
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
        className={cn('w-auto p-0', popoverClassName)}
        onEscapeKeyDown={handleEscapeKeyDown}
      >
        <Calendar
          mode="single"
          selected={selectedDate ?? undefined}
          defaultMonth={selectedDate ?? undefined}
          onSelect={handleDaySelect}
          locale={locale}
          today={today}
          disabled={disabledMatcher}
          autoFocus
        />
        {withTime && (
          <div className="flex items-center gap-2 border-t px-3 py-2">
            <span className="text-sm text-muted-foreground shrink-0">
              {t('ui.datePicker.timeLabel', 'Time')}:
            </span>
            <TimeInput
              value={selectedDate ? extractTime(selectedDate) : undefined}
              onChange={handleTimeChange}
              minuteStep={minuteStep}
              disabled={!isInteractive || !selectedDate}
            />
          </div>
        )}
        {footer === 'apply-cancel' && (
          <div className="flex items-center justify-end gap-2 border-t px-3 py-2">
            <Button type="button" variant="outline" size="sm" onClick={handleCancel}>
              {t('ui.datePicker.cancelButton', 'Cancel')}
            </Button>
            <Button type="button" size="sm" onClick={handleApply}>
              {t('ui.datePicker.applyButton', 'Apply')}
            </Button>
          </div>
        )}
        {footer === 'today-clear' && (showTodayButton || showClearButton) && (
          <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
            {showTodayButton ? (
              <LinkButton type="button" variant="primary" disabled={isTodayDisabled} onClick={handleToday}>
                {t('ui.datePicker.todayButton', 'Today')}
              </LinkButton>
            ) : null}
            {showClearButton ? (
              <LinkButton type="button" variant="gray" onClick={handleClear} className="ml-auto">
                {t('ui.datePicker.clearButton', 'Clear')}
              </LinkButton>
            ) : null}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
