"use client"

import * as React from 'react'
import { CalendarDays, Check } from 'lucide-react'
import type { Locale } from 'date-fns/locale'
import { enUS } from 'date-fns/locale/en-US'
import { pl } from 'date-fns/locale/pl'
import { de } from 'date-fns/locale/de'
import { es } from 'date-fns/locale/es'
import type { DateRange as RDPRange } from 'react-day-picker'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useIsMobile } from '@open-mercato/ui/hooks/useIsMobile'
import { Button } from '@open-mercato/ui/primitives/button'
import { Calendar } from '@open-mercato/ui/primitives/calendar'
import { Label } from '@open-mercato/ui/primitives/label'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { formatWithPublicDateFormat, resolvePublicDateFormat } from '@open-mercato/ui/primitives/date-format'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import {
  canApplyCustomRange,
  GLOBAL_RANGE_COMPARE_OPTIONS,
  GLOBAL_RANGE_PRESETS,
  resolveGlobalDateRange,
  type DashboardDateRangeCompare,
  type DashboardDateRangePreset,
  type DashboardGlobalDateRange,
} from './dateRange'

type DateRangePickerProps = {
  value: DashboardGlobalDateRange
  onChange: (next: DashboardGlobalDateRange) => void
}

const DATE_FNS_LOCALES: Record<string, Locale> = { en: enUS, pl, de, es }

function isoToDate(iso: string): Date {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function dateToIso(date: Date): string {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function DateRangePicker({ value, onChange }: DateRangePickerProps) {
  const t = useT()
  const appLocale = useLocale()
  const dateFnsLocale = DATE_FNS_LOCALES[appLocale] ?? enUS
  const publicFormat = resolvePublicDateFormat(dateFnsLocale)
  const isMobile = useIsMobile()
  const [open, setOpen] = React.useState(false)
  const [preset, setPreset] = React.useState<DashboardDateRangePreset>(value.preset)
  const [from, setFrom] = React.useState(value.from)
  const [to, setTo] = React.useState(value.to)
  const [compare, setCompare] = React.useState<DashboardDateRangeCompare>(value.compare)

  const formatIso = React.useCallback((iso: string) => {
    return formatWithPublicDateFormat(isoToDate(iso), publicFormat, dateFnsLocale) ?? iso
  }, [dateFnsLocale, publicFormat])

  const resetDraft = React.useCallback(() => {
    setPreset(value.preset)
    setFrom(value.from)
    setTo(value.to)
    setCompare(value.compare)
  }, [value])

  const handleOpenChange = React.useCallback((next: boolean) => {
    resetDraft()
    setOpen(next)
  }, [resetDraft])

  const applyRange = React.useCallback((nextPreset: DashboardDateRangePreset, nextFrom: string, nextTo: string, nextCompare: DashboardDateRangeCompare) => {
    const resolved = resolveGlobalDateRange(nextPreset, nextFrom, nextTo)
    onChange({ preset: nextPreset, from: resolved.from, to: resolved.to, compare: nextCompare })
    setOpen(false)
  }, [onChange])

  // A preset click is the fast path: it applies immediately and closes.
  const handlePreset = React.useCallback((nextPreset: Exclude<DashboardDateRangePreset, 'custom'>) => {
    const resolved = resolveGlobalDateRange(nextPreset)
    applyRange(nextPreset, resolved.from, resolved.to, compare)
  }, [applyRange, compare])

  // Clicking days in the calendar implicitly switches to a custom range.
  const handleCalendarSelect = React.useCallback((range: RDPRange | undefined) => {
    if (!range?.from) return
    setPreset('custom')
    setFrom(dateToIso(range.from))
    setTo(dateToIso(range.to ?? range.from))
  }, [])

  const canApply = preset !== 'custom' || canApplyCustomRange(from, to)

  const handleApply = React.useCallback(() => {
    if (!canApply) return
    applyRange(preset, from, to, compare)
  }, [applyRange, canApply, compare, from, preset, to])

  const handleCancel = React.useCallback(() => {
    resetDraft()
    setOpen(false)
  }, [resetDraft])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      handleApply()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      handleCancel()
    }
  }, [handleApply, handleCancel])

  const selectedRange: RDPRange = { from: isoToDate(from), to: isoToDate(to) }
  const listPresets = GLOBAL_RANGE_PRESETS.filter((option): option is Exclude<DashboardDateRangePreset, 'custom'> => option !== 'custom')

  const triggerLabel = value.preset === 'custom'
    ? `${formatIso(value.from)} – ${formatIso(value.to)}`
    : t(`dashboard.v2.dateRange.preset.${value.preset}`)

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" aria-haspopup="dialog" title={`${value.from} - ${value.to}`}>
          <CalendarDays className="size-4" />
          <span>{triggerLabel}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="flex w-auto max-h-[var(--radix-popover-content-available-height)] max-w-[var(--radix-popover-content-available-width)] flex-col overflow-hidden p-0"
        onKeyDown={handleKeyDown}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-auto sm:flex-row">
          <div className="flex shrink-0 flex-wrap gap-0.5 border-b border-border p-2 sm:w-44 sm:flex-col sm:flex-nowrap sm:overflow-y-auto sm:border-b-0 sm:border-r">
            {listPresets.map((option) => {
              const active = preset === option
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => handlePreset(option)}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-sm transition-colors',
                    'hover:bg-accent hover:text-accent-foreground',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    active && 'bg-muted font-medium text-foreground',
                  )}
                >
                  <span className="flex-1 truncate">{t(`dashboard.v2.dateRange.preset.${option}`)}</span>
                  {active ? <Check className="size-4 shrink-0" aria-hidden="true" /> : null}
                </button>
              )
            })}
          </div>
          <div className="flex min-w-0 flex-col">
            <div className="flex justify-center p-3">
              <Calendar
                mode="range"
                numberOfMonths={isMobile ? 1 : 2}
                showOutsideDays={false}
                classNames={{ selected: '' }}
                selected={selectedRange}
                defaultMonth={isMobile ? selectedRange.to : selectedRange.from}
                onSelect={handleCalendarSelect}
                locale={dateFnsLocale}
                autoFocus
              />
            </div>
            <div className="flex items-center gap-2 border-t border-border px-3 py-2">
              <Label className="shrink-0 text-xs text-muted-foreground">{t('dashboard.v2.dateRange.compareLabel')}</Label>
              <Select value={compare} onValueChange={(next) => setCompare(next as DashboardDateRangeCompare)}>
                <SelectTrigger size="sm" className="min-w-0 flex-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GLOBAL_RANGE_COMPARE_OPTIONS.map((option) => (
                    <SelectItem key={option} value={option}>
                      {t(`dashboard.v2.dateRange.compare.${option}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-popover px-3 py-2">
          {canApply ? (
            <span className="truncate text-xs text-muted-foreground">
              {formatIso(from)} – {formatIso(to)}
            </span>
          ) : (
            <p role="status" className="truncate text-xs text-muted-foreground">{t('dashboard.v2.dateRange.invalidCustomRange')}</p>
          )}
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={handleCancel}>
              {t('dashboard.v2.dateRange.cancel')}
            </Button>
            <Button type="button" size="sm" disabled={!canApply} onClick={handleApply}>
              {t('dashboard.v2.dateRange.apply')}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
