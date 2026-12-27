"use client"

import * as React from 'react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@open-mercato/ui/primitives/popover'
import { Button } from '@open-mercato/ui/primitives/button'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { todayInZone } from '@open-mercato/ui/primitives/date-format'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { ChipButton } from './ChipButton'
import { FilterPopoverShell } from './FilterPopoverShell'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'

export type CloseDateRange = {
  from: string | null
  to: string | null
}

type CloseDateFilterPopoverProps = {
  value: CloseDateRange
  onApply: (next: CloseDateRange) => void
}

type PresetKey = 'next-30' | 'next-90' | 'this-month' | 'this-quarter' | 'overdue' | 'custom'

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function todayAsUtcDay(): Date {
  return new Date(`${todayInZone()}T00:00:00.000Z`)
}

function formatCalendarDay(value: string, formatLocale: string): string {
  return new Intl.DateTimeFormat(formatLocale, { month: 'short', day: '2-digit', timeZone: 'UTC' }).format(new Date(value))
}

function startOfMonth(): Date {
  const d = todayAsUtcDay()
  d.setUTCDate(1)
  return d
}

function endOfMonth(): Date {
  const d = startOfMonth()
  d.setUTCMonth(d.getUTCMonth() + 1)
  d.setUTCDate(0)
  return d
}

function startOfQuarter(): Date {
  const d = todayAsUtcDay()
  d.setUTCDate(1)
  const m = d.getUTCMonth()
  d.setUTCMonth(m - (m % 3))
  return d
}

function endOfQuarter(): Date {
  const d = startOfQuarter()
  d.setUTCMonth(d.getUTCMonth() + 3)
  d.setUTCDate(0)
  return d
}

function buildPresetRange(key: PresetKey): CloseDateRange {
  const now = todayAsUtcDay()
  switch (key) {
    case 'next-30': {
      const to = new Date(now)
      to.setUTCDate(to.getUTCDate() + 30)
      return { from: ymd(now), to: ymd(to) }
    }
    case 'next-90': {
      const to = new Date(now)
      to.setUTCDate(to.getUTCDate() + 90)
      return { from: ymd(now), to: ymd(to) }
    }
    case 'this-month':
      return { from: ymd(startOfMonth()), to: ymd(endOfMonth()) }
    case 'this-quarter':
      return { from: ymd(startOfQuarter()), to: ymd(endOfQuarter()) }
    case 'overdue': {
      const yesterday = new Date(now)
      yesterday.setUTCDate(yesterday.getUTCDate() - 1)
      return { from: null, to: ymd(yesterday) }
    }
    default:
      return { from: null, to: null }
  }
}

export function CloseDateFilterPopover({ value, onApply }: CloseDateFilterPopoverProps): React.ReactElement {
  const t = useT()
  const locale = useLocale()
  const formatLocale = useDateLocaleSettings().locale ?? locale
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<CloseDateRange>(value)

  React.useEffect(() => {
    if (open) setDraft(value)
  }, [open, value])

  const isActive = !!(value.from || value.to)
  const chipLabel = translateWithFallback(t, 'customers.deals.kanban.filter.closeDate', 'Close')
  const chipValue = React.useMemo(() => {
    // Show "Any" (not "Next 90 days") when no filter is applied — the previous label was a
    // preset name, which read like the filter was already active and confused operators.
    if (!isActive) return translateWithFallback(t, 'customers.deals.kanban.filter.any', 'Any')
    if (value.from && value.to) {
      const f = formatCalendarDay(value.from, formatLocale)
      const tt = formatCalendarDay(value.to, formatLocale)
      return `${f} – ${tt}`
    }
    if (value.from && !value.to)
      return translateWithFallback(t, 'customers.deals.kanban.filter.from', 'From {date}', {
        date: formatCalendarDay(value.from, formatLocale),
      })
    if (!value.from && value.to)
      return translateWithFallback(t, 'customers.deals.kanban.filter.until', 'Until {date}', {
        date: formatCalendarDay(value.to, formatLocale),
      })
    return ''
  }, [value.from, value.to, isActive, formatLocale, t])

  const applyPreset = (key: PresetKey) => setDraft(buildPresetRange(key))

  const handleApply = () => {
    onApply({
      from: draft.from && draft.from.length ? draft.from : null,
      to: draft.to && draft.to.length ? draft.to : null,
    })
    setOpen(false)
  }
  const handleClear = () => setDraft({ from: null, to: null })

  // Cmd/Ctrl+Enter from anywhere inside the popover confirms — parity with the dialog
  // primary-action shortcut (`AGENTS.md` UI Interaction rules).
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      handleApply()
    }
  }

  const hasDraft = !!(draft.from || draft.to)
  const footerLeft = (
    <div className="flex flex-col items-start gap-1">
      <span>
        {hasDraft
          ? translateWithFallback(t, 'customers.deals.kanban.filter.dateRange.applied', 'Range set')
          : translateWithFallback(t, 'customers.deals.kanban.filter.any', 'Any')}
      </span>
      {hasDraft ? (
        <Button
          variant="link"
          size="sm"
          type="button"
          onClick={handleClear}
          className="h-auto px-0 py-0 text-xs font-medium leading-normal"
        >
          {translateWithFallback(t, 'customers.deals.kanban.filter.clear', 'Clear')}
        </Button>
      ) : null}
    </div>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ChipButton label={chipLabel} value={chipValue} active={isActive} />
      </PopoverTrigger>
      <PopoverContent
        className="w-80 rounded-2xl border-border bg-transparent p-0 shadow-xl"
        align="start"
        sticky="always"
        onKeyDown={handleKeyDown}
      >
        <FilterPopoverShell
          title={translateWithFallback(t, 'customers.deals.kanban.filter.close.title', 'Filter: Expected close')}
          onClose={() => setOpen(false)}
          onCancel={() => setOpen(false)}
          onApply={handleApply}
          footerLeft={footerLeft}
        >
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { key: 'next-30', label: translateWithFallback(t, 'customers.deals.kanban.filter.preset.next30', 'Next 30 days') },
                { key: 'next-90', label: translateWithFallback(t, 'customers.deals.kanban.filter.preset.next90', 'Next 90 days') },
                { key: 'this-month', label: translateWithFallback(t, 'customers.deals.kanban.filter.preset.thisMonth', 'This month') },
                { key: 'this-quarter', label: translateWithFallback(t, 'customers.deals.kanban.filter.preset.thisQuarter', 'This quarter') },
                { key: 'overdue', label: translateWithFallback(t, 'customers.deals.kanban.filter.preset.overdue', 'Overdue') },
              ] as Array<{ key: PresetKey; label: string }>
            ).map((preset) => (
              <Button
                variant="outline"
                size="sm"
                key={preset.key}
                type="button"
                onClick={() => applyPreset(preset.key)}
                className="h-auto rounded-full border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {preset.label}
              </Button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {translateWithFallback(t, 'customers.deals.kanban.filter.fromLabel', 'From')}
              <input
                type="date"
                value={draft.from ?? ''}
                onChange={(event) =>
                  setDraft((previous) => ({ ...previous, from: event.target.value || null }))
                }
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-sm font-normal leading-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {translateWithFallback(t, 'customers.deals.kanban.filter.to', 'To')}
              <input
                type="date"
                value={draft.to ?? ''}
                onChange={(event) =>
                  setDraft((previous) => ({ ...previous, to: event.target.value || null }))
                }
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-sm font-normal leading-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
          </div>
        </FilterPopoverShell>
      </PopoverContent>
    </Popover>
  )
}

export default CloseDateFilterPopover
