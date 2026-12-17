"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Plus, TrendingDown, TrendingUp, X } from 'lucide-react'
import { thresholdRanges, type DashboardTone, type Threshold, type ThresholdRange } from '../../../../lib/dashboard-tiles'
import { useNumberFormat } from './TileKinds'

export const TONE_SWATCH: Record<DashboardTone, string> = {
  success: 'bg-status-success-icon',
  warning: 'bg-status-warning-icon',
  error: 'bg-status-error-icon',
  neutral: 'bg-muted-foreground/40',
}

const TONES: DashboardTone[] = ['success', 'warning', 'error', 'neutral']
const MAX_BANDS = 10

type Bounds = { min: number; max: number }
type BandRow = { id: number; draft: string; tone: DashboardTone; open: boolean }

function parseDraft(raw: string): number | undefined {
  if (raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function sortThresholds(thresholds: readonly Threshold[]): Threshold[] {
  return [...thresholds].sort((a, b) => {
    if (a.upTo === null) return b.upTo === null ? 0 : 1
    if (b.upTo === null) return -1
    return a.upTo - b.upTo
  })
}

function canonical(thresholds: readonly Threshold[]): string {
  return JSON.stringify(sortThresholds(thresholds).map((threshold) => [threshold.upTo, threshold.tone]))
}

function splitPoint(from: number, to: number, fraction: number): number {
  const raw = from + (to - from) * fraction
  if (Number.isInteger(from) && Number.isInteger(to) && (to - from) * fraction >= 1) return Math.round(raw)
  return Number(raw.toPrecision(6))
}

function sortRows(rows: readonly BandRow[]): BandRow[] {
  const bounded = rows.filter((row) => !row.open)
  const parsed = bounded.filter((row) => parseDraft(row.draft) !== undefined)
    .sort((a, b) => (parseDraft(a.draft) as number) - (parseDraft(b.draft) as number))
  const unparsed = bounded.filter((row) => parseDraft(row.draft) === undefined)
  return [...parsed, ...unparsed, ...rows.filter((row) => row.open)]
}

function rowsToThresholds(rows: readonly BandRow[]): Threshold[] | null {
  const thresholds: Threshold[] = []
  for (const row of rows) {
    if (row.open) {
      thresholds.push({ upTo: null, tone: row.tone })
      continue
    }
    const upTo = parseDraft(row.draft)
    if (upTo === undefined) return null
    thresholds.push({ upTo, tone: row.tone })
  }
  return thresholds
}

function parsedThresholds(rows: readonly BandRow[]): Threshold[] {
  return rows.flatMap((row): Threshold[] => {
    if (row.open) return [{ upTo: null, tone: row.tone }]
    const upTo = parseDraft(row.draft)
    return upTo === undefined ? [] : [{ upTo, tone: row.tone }]
  })
}

/**
 * Rows from stored thresholds, ascending, with at most one open-ended band last.
 * A final band whose end equals the gauge maximum is shown (and saved) as open-ended.
 */
function toRows(value: readonly Threshold[], bounds: Bounds | undefined, nextId: () => number): BandRow[] {
  const rows: BandRow[] = []
  for (const threshold of sortThresholds(value)) {
    if (threshold.upTo === null) {
      if (!rows.some((row) => row.open)) rows.push({ id: nextId(), draft: '', tone: threshold.tone, open: true })
      continue
    }
    rows.push({ id: nextId(), draft: String(threshold.upTo), tone: threshold.tone, open: false })
  }
  const last = rows[rows.length - 1]
  if (bounds && last && !last.open && parseDraft(last.draft) === bounds.max) {
    rows[rows.length - 1] = { ...last, draft: '', open: true }
  }
  return rows
}

/**
 * Editor of metric thresholds and gauge bands. Bands read top-down as ascending
 * ranges ("From {start} to {end}"); the stored shape stays `{ upTo, tone }[]`,
 * with the last band open-ended (`upTo: null`).
 */
export function ThresholdEditor({
  value,
  onChange,
  bounds,
  onValidityChange,
}: {
  value: Threshold[]
  onChange: (next: Threshold[]) => void
  bounds?: Bounds
  onValidityChange?: (valid: boolean) => void
}) {
  const t = useT()
  const format = useNumberFormat()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const idPrefix = React.useId()
  const idCounter = React.useRef(0)
  const nextId = React.useCallback(() => {
    idCounter.current += 1
    return idCounter.current
  }, [])
  const [rows, setRows] = React.useState<BandRow[]>([])
  const lastEmitted = React.useRef<string | null>(null)
  const latest = React.useRef({ bounds, onChange })
  latest.current = { bounds, onChange }

  const valueKey = canonical(value)
  React.useEffect(() => {
    if (valueKey === lastEmitted.current) return
    const next = toRows(value, latest.current.bounds, nextId)
    setRows(next)
    const thresholds = rowsToThresholds(next) ?? []
    const nextKey = canonical(thresholds)
    lastEmitted.current = nextKey
    if (nextKey !== valueKey) latest.current.onChange(thresholds)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valueKey])

  const commit = (next: BandRow[]) => {
    setRows(next)
    const thresholds = rowsToThresholds(next)
    if (!thresholds) return
    lastEmitted.current = canonical(thresholds)
    onChange(thresholds)
  }

  const isGauge = bounds !== undefined
  const boundsValid = bounds !== undefined && bounds.max > bounds.min
  const hasOpenEnd = rows.some((row) => row.open)

  const starts: Array<number | null> = []
  const errors: Array<string | null> = []
  {
    let start: number | null = bounds ? bounds.min : null
    for (const row of rows) {
      starts.push(start)
      if (row.open) {
        errors.push(null)
        continue
      }
      const end = parseDraft(row.draft)
      if (end === undefined) {
        errors.push(t('reports.dashboard.tile.bands.errors.number', 'Enter a number'))
        continue
      }
      if (start !== null && end <= start) errors.push(t('reports.dashboard.tile.bands.errors.aboveStart', 'Must be above {start}', { start: format(start) }))
      else if (bounds && end >= bounds.max) errors.push(t('reports.dashboard.tile.bands.errors.belowMax', 'Must be below {max}', { max: format(bounds.max) }))
      else errors.push(null)
      start = end
    }
  }
  const valid = errors.every((error) => error === null)

  React.useEffect(() => {
    onValidityChange?.(valid)
  }, [valid, onValidityChange])

  const resort = () => {
    setRows((prev) => {
      const sorted = sortRows(prev)
      return sorted.every((row, index) => row.id === prev[index]?.id) ? prev : sorted
    })
  }

  const remove = (index: number) => {
    const removed = rows[index]
    const next = rows.filter((_, i) => i !== index)
    const last = next[next.length - 1]
    if (removed?.open && last) next[next.length - 1] = { ...last, draft: '', open: true }
    commit(next)
  }

  const addBand = () => {
    if (rows.length >= MAX_BANDS) return
    if (rows.length === 0) {
      if (bounds && boundsValid) {
        commit([
          { id: nextId(), draft: String(splitPoint(bounds.min, bounds.max, 1 / 2)), tone: 'warning', open: false },
          { id: nextId(), draft: '', tone: 'success', open: true },
        ])
      } else {
        commit([{ id: nextId(), draft: '', tone: 'success', open: true }])
      }
      return
    }
    const sorted = sortRows(rows)
    if (!sorted.some((row) => row.open)) {
      commit([...sorted, { id: nextId(), draft: '', tone: 'warning', open: true }])
      return
    }
    let widest: { index: number; from: number; to: number } | null = null
    let start: number | null = bounds ? bounds.min : null
    sorted.forEach((row, index) => {
      const end = row.open ? (bounds ? bounds.max : null) : parseDraft(row.draft) ?? null
      if (start !== null && end !== null && end > start && (!widest || end - start > widest.to - widest.from)) {
        widest = { index, from: start, to: end }
      }
      if (end !== null) start = end
    })
    const target = widest as { index: number; from: number; to: number } | null
    if (target) {
      const inserted: BandRow = { id: nextId(), draft: String(splitPoint(target.from, target.to, 1 / 2)), tone: 'warning', open: false }
      commit([...sorted.slice(0, target.index), inserted, ...sorted.slice(target.index)])
      return
    }
    const ends = sorted.flatMap((row) => {
      const end = row.open ? undefined : parseDraft(row.draft)
      return end === undefined ? [] : [end]
    })
    const previous = ends.length ? Math.max(...ends) : 0
    const openIndex = sorted.findIndex((row) => row.open)
    const inserted: BandRow = { id: nextId(), draft: String(previous + 1), tone: 'warning', open: false }
    commit([...sorted.slice(0, openIndex), inserted, ...sorted.slice(openIndex)])
  }

  const applyPreset = async (tones: [DashboardTone, DashboardTone, DashboardTone]) => {
    if (!bounds || !boundsValid) return
    if (rows.length > 0) {
      const confirmed = await confirm({
        title: t('reports.dashboard.tile.bands.presets.confirmTitle', 'Replace the current bands?'),
        text: t('reports.dashboard.tile.bands.presets.confirmText', 'The preset replaces every band with three equal ranges.'),
        confirmText: t('reports.dashboard.tile.bands.presets.confirm', 'Replace'),
        variant: 'warning',
      })
      if (!confirmed) return
    }
    commit([
      { id: nextId(), draft: String(splitPoint(bounds.min, bounds.max, 1 / 3)), tone: tones[0], open: false },
      { id: nextId(), draft: String(splitPoint(bounds.min, bounds.max, 2 / 3)), tone: tones[1], open: false },
      { id: nextId(), draft: '', tone: tones[2], open: true },
    ])
  }

  const toneLabel = (range: ThresholdRange) => (range.covered
    ? t(`reports.dashboard.tile.tone.${range.tone}`, range.tone)
    : t('reports.dashboard.tile.thresholds.uncovered', 'No colour'))
  const describe = (range: ThresholdRange) => {
    if (range.from === null && range.to === null) return t('reports.dashboard.tile.thresholds.range.any', 'Any value')
    if (range.from === null) return t('reports.dashboard.tile.thresholds.range.upTo', 'Up to {to}', { to: format(range.to) })
    if (range.to === null) return t('reports.dashboard.tile.thresholds.range.above', 'Above {from}', { from: format(range.from) })
    return t('reports.dashboard.tile.thresholds.range.between', 'Above {from} up to {to}', { from: format(range.from), to: format(range.to) })
  }

  const current = parsedThresholds(rows)
  const ranges = thresholdRanges(current, boundsValid ? bounds : undefined)
  const lastBounded = [...current].reverse().find((threshold) => threshold.upTo !== null)

  return (
    <div className="space-y-2">
      {isGauge ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{t('reports.dashboard.tile.bands.presets.label', 'Presets')}</span>
          <Button type="button" variant="outline" size="sm" disabled={!boundsValid} onClick={() => { void applyPreset(['error', 'warning', 'success']) }}>
            <TrendingUp className="size-3.5" aria-hidden />
            <span>{t('reports.dashboard.tile.bands.presets.higherIsBetter', 'Higher is better')}</span>
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={!boundsValid} onClick={() => { void applyPreset(['success', 'warning', 'error']) }}>
            <TrendingDown className="size-3.5" aria-hidden />
            <span>{t('reports.dashboard.tile.bands.presets.lowerIsBetter', 'Lower is better')}</span>
          </Button>
        </div>
      ) : null}
      {rows.map((row, index) => {
        const number = index + 1
        const start = starts[index]
        const error = errors[index]
        const errorId = `${idPrefix}-band-${row.id}-error`
        const startText = index === 0 && !isGauge ? t('reports.dashboard.tile.bands.lowest', 'lowest') : format(start ?? null)
        return (
          <div key={row.id} className="space-y-1" data-testid="reports-band-row">
            <div className="flex items-center gap-2">
              <span className="w-28 shrink-0 truncate text-sm text-muted-foreground" data-testid="reports-band-start">
                {t('reports.dashboard.tile.bands.from', 'From {start}', { start: startText })}
              </span>
              {row.open && !isGauge ? (
                <span className="flex h-8 w-36 items-center text-sm" data-testid="reports-band-end">{t('reports.dashboard.tile.thresholds.above', 'and above')}</span>
              ) : (
                <>
                  <span className="text-sm text-muted-foreground">{t('reports.dashboard.tile.bands.to', 'to')}</span>
                  {row.open ? (
                    <span className="flex h-8 w-28 items-center text-sm" data-testid="reports-band-end">{format(bounds ? bounds.max : null)}</span>
                  ) : (
                    <Input
                      type="number"
                      className="h-8 w-28"
                      value={row.draft}
                      aria-label={t('reports.dashboard.tile.bands.endAria', 'End of band {n}', { n: number })}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? errorId : undefined}
                      onChange={(event) => commit(rows.map((entry) => (entry.id === row.id ? { ...entry, draft: event.target.value } : entry)))}
                      onBlur={resort}
                    />
                  )}
                </>
              )}
              <Select value={row.tone} onValueChange={(tone) => commit(rows.map((entry) => (entry.id === row.id ? { ...entry, tone: tone as DashboardTone } : entry)))}>
                <SelectTrigger className="h-8 w-32" aria-label={t('reports.dashboard.tile.bands.toneAria', 'Colour of band {n}', { n: number })}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TONES.map((tone) => <SelectItem key={tone} value={tone}>{t(`reports.dashboard.tile.tone.${tone}`, tone)}</SelectItem>)}
                </SelectContent>
              </Select>
              <IconButton type="button" variant="ghost" size="sm" aria-label={t('reports.dashboard.tile.bands.removeAria', 'Remove band {n}', { n: number })} onClick={() => remove(index)}>
                <X className="size-3.5" aria-hidden />
              </IconButton>
            </div>
            {error ? <p id={errorId} className="text-xs text-status-error-text">{error}</p> : null}
          </div>
        )
      })}
      {rows.length < MAX_BANDS ? (
        <Button type="button" variant="outline" size="sm" onClick={addBand}>
          <Plus className="size-3.5" aria-hidden />
          <span>{isGauge ? t('reports.dashboard.tile.bands.add', 'Add band') : t('reports.dashboard.tile.thresholds.add', 'Add threshold')}</span>
        </Button>
      ) : null}
      {isGauge && boundsValid && bounds && ranges.length > 0 ? (
        <div className="space-y-1">
          <div
            role="img"
            aria-label={t('reports.dashboard.tile.bands.preview.aria', 'Band preview: {ranges}', {
              ranges: ranges.map((range) => t('reports.dashboard.tile.bands.preview.range', '{from} to {to}: {tone}', { from: format(range.from), to: format(range.to), tone: toneLabel(range) })).join(', '),
            })}
            className="flex h-3 w-full overflow-hidden rounded-full bg-muted"
            data-testid="reports-band-preview"
          >
            {ranges.map((range, index) => (
              <div
                key={index}
                className={`h-full ${TONE_SWATCH[range.covered ? range.tone : 'neutral']}`}
                style={{ width: `${(((range.to ?? bounds.max) - (range.from ?? bounds.min)) / (bounds.max - bounds.min)) * 100}%` }}
                data-tone={range.covered ? range.tone : 'none'}
              />
            ))}
          </div>
          <div className="relative h-4 text-xs tabular-nums text-muted-foreground" aria-hidden>
            {[bounds.min, ...ranges.map((range) => range.to ?? bounds.max)].map((point, index, points) => {
              const position = index === 0 ? 'left-0' : index === points.length - 1 ? 'right-0' : '-translate-x-1/2'
              const style = index === 0 || index === points.length - 1 ? undefined : { left: `${((point - bounds.min) / (bounds.max - bounds.min)) * 100}%` }
              return <span key={index} className={`absolute top-0 ${position}`} style={style}>{format(point)}</span>
            })}
          </div>
        </div>
      ) : null}
      {!isGauge && ranges.length > 0 ? (
        <ul className="space-y-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs" data-testid="reports-threshold-ranges">
          {ranges.map((range, index) => (
            <li key={index} className="flex items-center gap-2">
              <span className={`size-2.5 shrink-0 rounded-full ${TONE_SWATCH[range.covered ? range.tone : 'neutral']}`} aria-hidden />
              <span className="text-muted-foreground">{describe(range)}</span>
              <span className="font-medium">{toneLabel(range)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {rows.length > 0 && !hasOpenEnd && lastBounded?.upTo != null ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.dashboard.tile.bands.uncoveredHint', 'Values above {value} get no colour. Add a band to colour them.', { value: format(lastBounded.upTo) })}
        </p>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}
