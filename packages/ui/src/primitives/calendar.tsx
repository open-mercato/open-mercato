"use client"

import * as React from 'react'
import { DayPicker, useDayPicker } from 'react-day-picker'
import type { DayPickerProps, CalendarMonth } from 'react-day-picker'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { format } from 'date-fns/format'
import type { Locale } from 'date-fns/locale'
import { cn } from '@open-mercato/shared/lib/utils'
import { useOptionalT, useT } from '@open-mercato/shared/lib/i18n/context'
import { resolveWeekStartsOn, useDateLocaleSettings } from './date-locale-settings'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { CompactButton } from './compact-button'

export type CalendarProps = DayPickerProps & { daySize?: 36 | 40 }

export type CalendarMonthSelectorProps = React.HTMLAttributes<HTMLDivElement> & {
  month: Date
  locale?: Locale
  onPreviousMonth?: () => void
  onNextMonth?: () => void
  disabledPrevious?: boolean
  disabledNext?: boolean
}

export function CalendarMonthSelector({
  month, locale, onPreviousMonth, onNextMonth, disabledPrevious, disabledNext, className, ...props
}: CalendarMonthSelectorProps) {
  const t = useT()
  return (
    <div data-slot="calendar-month-selector" className={cn('flex h-9 items-center gap-1.5 rounded-md bg-muted p-1.5', className)} {...props}>
      {onPreviousMonth
        ? <CompactButton appearance="white" size={24} className="shadow-xs" onClick={onPreviousMonth} disabled={disabledPrevious} aria-label={t('ui.calendar.previousMonth', 'Previous month')}><ChevronLeft className="size-5" aria-hidden="true" /></CompactButton>
        : <span className="size-6 shrink-0" aria-hidden="true" />}
      <span className="min-w-0 flex-1 text-center text-sm font-medium text-muted-foreground" aria-live="polite">{format(month, 'MMMM yyyy', locale ? { locale } : undefined)}</span>
      {onNextMonth
        ? <CompactButton appearance="white" size={24} className="shadow-xs" onClick={onNextMonth} disabled={disabledNext} aria-label={t('ui.calendar.nextMonth', 'Next month')}><ChevronRight className="size-5" aria-hidden="true" /></CompactButton>
        : <span className="size-6 shrink-0" aria-hidden="true" />}
    </div>
  )
}

// `LLLL`/`LLL`, not `MMMM`/`MMM`: these labels name a month on its own, and languages that
// inflect month names — Polish among the five this repo ships — spell that differently from a
// month inside a full date. `MMMM` is the inflected (genitive) form, so a Polish header read
// "stycznia" ("of January") where it should read "styczeń". The two tokens are identical in
// English, which is why the bug was invisible until a non-English tenant opened a picker.
const STANDALONE_MONTH_YEAR = 'LLLL yyyy'
const STANDALONE_MONTH_SHORT = 'LLL'

const fallbackTranslate = createTranslator({})

function useCalendarT(): TranslateFn {
  return useOptionalT() ?? fallbackTranslate
}

type CalendarLabels = DayPickerProps['labels']

const CalendarLabelsContext = React.createContext<CalendarLabels>(undefined)

const navButtonClassName = cn(
  'h-9 w-9 inline-flex items-center justify-center rounded-md shrink-0',
  'border border-border bg-background text-muted-foreground transition-colors',
  'hover:bg-accent hover:text-accent-foreground hover:border-input',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
  'disabled:opacity-30 disabled:pointer-events-none disabled:hover:bg-background',
)

function MonthNavButton({
  direction,
  locale,
}: {
  direction: 'prev' | 'next'
  locale?: Locale
}) {
  const t = useCalendarT()
  const labels = React.useContext(CalendarLabelsContext)
  const dayPicker = useDayPicker() as unknown as {
    previousMonth?: Date
    nextMonth?: Date
    goToMonth?: (month: Date) => void
  }
  const target = direction === 'prev' ? dayPicker.previousMonth : dayPicker.nextMonth
  const Icon = direction === 'prev' ? ChevronLeft : ChevronRight
  const targetLabel = format(target ?? new Date(), STANDALONE_MONTH_YEAR, locale ? { locale } : undefined)
  const customLabel = direction === 'prev' ? labels?.labelPrevious : labels?.labelNext
  const ariaLabel = customLabel
    ? customLabel(target)
    : direction === 'prev'
      ? t('ui.calendar.goToPreviousMonth', 'Go to previous month: {month}', { month: targetLabel })
      : t('ui.calendar.goToNextMonth', 'Go to next month: {month}', { month: targetLabel })
  return (
    <button
      type="button"
      disabled={!target}
      aria-label={ariaLabel}
      onClick={() => {
        if (target && dayPicker.goToMonth) dayPicker.goToMonth(target)
      }}
      className={navButtonClassName}
    >
      <Icon className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

function buildMonthCaption(
  locale: Locale | undefined,
  totalMonths: number,
  onOpenMonthGrid: (() => void) | null,
  monthGridTriggerRef: React.Ref<HTMLButtonElement>,
) {
  return function MonthCaption({
    calendarMonth,
    displayIndex,
  }: {
    calendarMonth: CalendarMonth
    displayIndex?: number
  }) {
    const t = useCalendarT()
    const label = format(calendarMonth.date, STANDALONE_MONTH_YEAR, locale ? { locale } : undefined)
    const index = typeof displayIndex === 'number' ? displayIndex : 0
    // For multi-month layouts (e.g. range pickers) only the leftmost month
    // exposes the previous-month chevron and only the rightmost exposes the
    // next-month chevron. Navigation is always global across all visible
    // months, so showing both arrows on every month is confusing.
    const showPrev = index === 0
    const showNext = index === totalMonths - 1
    // The month grid (fast navigation) is only offered on single-month
    // calendars; on the leftmost caption it owns the click target.
    const labelInteractive = onOpenMonthGrid !== null && index === 0
    return (
      <div className="flex items-center justify-between gap-2 mb-3">
        {showPrev ? (
          <MonthNavButton direction="prev" locale={locale} />
        ) : (
          <div className="h-9 w-9 shrink-0" aria-hidden="true" />
        )}
        {labelInteractive ? (
          <button
            ref={monthGridTriggerRef}
            type="button"
            onClick={onOpenMonthGrid ?? undefined}
            aria-label={t('ui.calendar.openMonthYearNavigation', '{month} – open month and year navigation', { month: label })}
            className={cn(
              'flex-1 flex items-center justify-center h-9 rounded-md bg-muted px-3 text-sm font-medium',
              'transition-colors hover:bg-accent hover:text-accent-foreground',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
            )}
          >
            {label}
          </button>
        ) : (
          <div
            className="flex-1 flex items-center justify-center h-9 rounded-md bg-muted px-3 text-sm font-medium"
            aria-live="polite"
          >
            {label}
          </div>
        )}
        {showNext ? (
          <MonthNavButton direction="next" locale={locale} />
        ) : (
          <div className="h-9 w-9 shrink-0" aria-hidden="true" />
        )}
      </div>
    )
  }
}

function MonthGrid({
  initialYear,
  selectedMonth,
  today,
  locale,
  onSelectMonth,
  onClose,
  onRestoreFocus,
}: {
  initialYear: number
  selectedMonth: Date
  today: Date
  locale?: Locale
  onSelectMonth: (month: Date) => void
  onClose: () => void
  onRestoreFocus: () => void
}) {
  const t = useCalendarT()
  const [year, setYear] = React.useState(initialYear)
  const gridRef = React.useRef<HTMLDivElement>(null)
  const selectedMonthRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    selectedMonthRef.current?.focus()
    return onRestoreFocus
  }, [onRestoreFocus])

  React.useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !(event.target instanceof Node) || !gridRef.current?.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', handleEscape, true)
    return () => window.removeEventListener('keydown', handleEscape, true)
  }, [onClose])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return

    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    const firstButton = buttons[0]
    const lastButton = buttons[buttons.length - 1]
    if (event.shiftKey && document.activeElement === firstButton) {
      event.preventDefault()
      lastButton?.focus()
    } else if (!event.shiftKey && document.activeElement === lastButton) {
      event.preventDefault()
      firstButton?.focus()
    }
  }
  const monthLabels = React.useMemo(
    () =>
      Array.from({ length: 12 }, (_, monthIndex) =>
        format(new Date(year, monthIndex, 1), STANDALONE_MONTH_SHORT, locale ? { locale } : undefined),
      ),
    [year, locale],
  )
  const yearLabel = format(new Date(year, 0, 1), 'yyyy', locale ? { locale } : undefined)
  return (
    <div
      ref={gridRef}
      className="absolute inset-0 z-10 flex flex-col rounded-md bg-popover p-3"
      role="dialog"
      aria-label={t('ui.calendar.selectMonthAndYear', 'Select month and year')}
      onKeyDown={handleKeyDown}
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <button
          type="button"
          aria-label={t('ui.calendar.goToPreviousYear', 'Go to previous year: {year}', { year: year - 1 })}
          onClick={() => setYear((current) => current - 1)}
          className={navButtonClassName}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('ui.calendar.backToDaySelection', '{year} – back to day selection', { year: yearLabel })}
          className={cn(
            'flex-1 flex items-center justify-center h-9 rounded-md bg-muted px-3 text-sm font-medium',
            'transition-colors hover:bg-accent hover:text-accent-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
          )}
        >
          {yearLabel}
        </button>
        <button
          type="button"
          aria-label={t('ui.calendar.goToNextYear', 'Go to next year: {year}', { year: year + 1 })}
          onClick={() => setYear((current) => current + 1)}
          className={navButtonClassName}
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {monthLabels.map((monthLabel, monthIndex) => {
          const isSelected =
            selectedMonth.getFullYear() === year && selectedMonth.getMonth() === monthIndex
          const isCurrentMonth =
            today.getFullYear() === year && today.getMonth() === monthIndex
          return (
            <button
              key={monthIndex}
              ref={monthIndex === selectedMonth.getMonth() ? selectedMonthRef : undefined}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectMonth(new Date(year, monthIndex, 1))}
              className={cn(
                'h-9 rounded-md text-sm font-normal transition-colors',
                'inline-flex items-center justify-center',
                'hover:bg-accent hover:text-accent-foreground',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                isCurrentMonth && !isSelected && 'font-semibold text-primary',
                isSelected && '!bg-primary !text-primary-foreground hover:!bg-primary',
              )}
            >
              {monthLabel}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  daySize = 36,
  fixedWeeks = true,
  locale,
  components,
  numberOfMonths = 1,
  pagedNavigation = true,
  month,
  defaultMonth,
  onMonthChange,
  labels,
  weekStartsOn: weekStartsOnProp,
  today,
  ...props
}: CalendarProps) {
  const dateLocaleSettings = useDateLocaleSettings()
  const weekStartsOn = weekStartsOnProp ?? resolveWeekStartsOn(dateLocaleSettings)
  const referenceToday = today ?? new Date()
  // The month/year grid (fast navigation) is only meaningful for single-month
  // calendars; multi-month layouts (range pickers) keep the static caption.
  const monthGridEnabled = numberOfMonths === 1
  const [displayMonth, setDisplayMonth] = React.useState<Date>(
    () => month ?? defaultMonth ?? referenceToday,
  )
  const [showMonthGrid, setShowMonthGrid] = React.useState(false)
  const monthGridTriggerRef = React.useRef<HTMLButtonElement>(null)
  const restoreDayViewFocus = React.useCallback(() => {
    monthGridTriggerRef.current?.focus()
  }, [])

  // Honor a controlled `month` prop when consumers drive navigation externally.
  React.useEffect(() => {
    if (month) setDisplayMonth(month)
  }, [month])

  const handleMonthChange = React.useCallback(
    (next: Date) => {
      setDisplayMonth(next)
      onMonthChange?.(next)
    },
    [onMonthChange],
  )

  const handleSelectMonth = React.useCallback(
    (next: Date) => {
      handleMonthChange(next)
      setShowMonthGrid(false)
    },
    [handleMonthChange],
  )

  const monthCaption = React.useMemo(
    () =>
      buildMonthCaption(
        locale as Locale | undefined,
        numberOfMonths,
        monthGridEnabled ? () => setShowMonthGrid(true) : null,
        monthGridTriggerRef,
      ),
    [locale, numberOfMonths, monthGridEnabled],
  )

  return (
    <CalendarLabelsContext.Provider value={labels}>
      <div className={monthGridEnabled ? 'relative' : 'contents'}>
        <div
          className={monthGridEnabled && showMonthGrid ? 'invisible pointer-events-none' : 'contents'}
          aria-hidden={monthGridEnabled && showMonthGrid ? true : undefined}
          inert={monthGridEnabled && showMonthGrid ? true : undefined}
        >
          <DayPicker
            showOutsideDays={showOutsideDays}
            fixedWeeks={fixedWeeks}
            pagedNavigation={pagedNavigation}
            hideNavigation
            locale={locale}
            weekStartsOn={weekStartsOn}
            labels={labels}
            numberOfMonths={numberOfMonths}
            month={displayMonth}
            onMonthChange={handleMonthChange}
            className={cn('p-3', className)}
            classNames={{
              months: 'flex flex-col sm:flex-row gap-4',
              month: 'space-y-2',
              month_caption: '',
              caption_label: 'sr-only',
              nav: 'sr-only',
              month_grid: 'w-full border-collapse',
              weekdays: 'flex',
              weekday: cn('text-muted-foreground rounded-md font-normal text-xs', daySize === 40 ? 'w-10' : 'w-9'),
              weeks: 'w-full border-collapse',
              week: 'flex w-full mt-1',
              day: cn('text-center text-sm p-0 relative focus-within:relative focus-within:z-20', daySize === 40 ? 'size-10' : 'size-9'),
              day_button: cn(
                'p-0 font-normal aria-selected:opacity-100',
                daySize === 40 ? 'size-10' : 'size-9',
                'inline-flex items-center justify-center rounded-md text-sm',
                'transition-colors focus:outline-none focus-visible:outline-none disabled:pointer-events-none',
                // Focus indicator is a soft accent fill instead of a ring overlay — keyboard
                // users get a visible cue, but mouse-click focus does not leave a stuck ring
                // on top of the selected cell.
                'hover:bg-accent hover:text-accent-foreground',
                'focus-visible:bg-accent focus-visible:text-accent-foreground',
              ),
              // React-day-picker v9 applies `classNames.selected` / `range_*` to the day
              // CELL (`<td>`) wrapper, not to the inner `<button>`. To keep the parent
              // fill visible through interaction, we (a) paint the cell with the desired
              // bg/text, and (b) force the inner button to render transparent — so the
              // button's own hover/focus-visible bg overrides cannot cover the cell fill.
              selected: cn(
                '!bg-primary !text-primary-foreground rounded-md',
                '[&_button]:!bg-transparent [&_button]:!text-primary-foreground',
                '[&_button:hover]:!bg-transparent [&_button:hover]:!text-primary-foreground',
                '[&_button:focus-visible]:!bg-transparent [&_button:focus-visible]:!text-primary-foreground',
              ),
              range_start: cn(
                '!bg-primary !text-primary-foreground rounded-l-md !rounded-r-none',
                '[&_button]:!bg-transparent [&_button]:!text-primary-foreground',
                '[&_button:hover]:!bg-transparent [&_button:hover]:!text-primary-foreground',
                '[&_button:focus-visible]:!bg-transparent [&_button:focus-visible]:!text-primary-foreground',
              ),
              range_end: cn(
                '!bg-primary !text-primary-foreground rounded-r-md !rounded-l-none',
                '[&_button]:!bg-transparent [&_button]:!text-primary-foreground',
                '[&_button:hover]:!bg-transparent [&_button:hover]:!text-primary-foreground',
                '[&_button:focus-visible]:!bg-transparent [&_button:focus-visible]:!text-primary-foreground',
              ),
              range_middle: cn(
                '!bg-accent !text-accent-foreground !rounded-none',
                '[&_button]:!bg-transparent [&_button]:!text-accent-foreground',
                '[&_button:hover]:!bg-transparent [&_button:hover]:!text-accent-foreground',
                '[&_button:focus-visible]:!bg-transparent [&_button:focus-visible]:!text-accent-foreground',
              ),
              today: 'font-semibold text-primary rounded-md',
              outside:
                'day-outside text-muted-foreground opacity-40 aria-selected:bg-accent/50 aria-selected:text-muted-foreground aria-selected:opacity-30',
              disabled: 'text-muted-foreground opacity-50',
              hidden: 'invisible',
              ...classNames,
            }}
            components={{
              MonthCaption: monthCaption,
              ...components,
            }}
            today={today}
            {...props}
          />
        </div>
        {monthGridEnabled && showMonthGrid ? (
          <MonthGrid
            initialYear={displayMonth.getFullYear()}
            selectedMonth={displayMonth}
            today={referenceToday}
            locale={locale as Locale | undefined}
            onSelectMonth={handleSelectMonth}
            onClose={() => setShowMonthGrid(false)}
            onRestoreFocus={restoreDayViewFocus}
          />
        ) : null}
      </div>
    </CalendarLabelsContext.Provider>
  )
}
