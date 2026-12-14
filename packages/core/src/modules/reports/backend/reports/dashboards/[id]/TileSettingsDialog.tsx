"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { measureAlias, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { DashboardFilterInput, DashboardTileInput } from '../../../../data/validators'
import { definitionMeasures } from '../../../../lib/dashboard-tiles'
import { ThresholdEditor } from './ThresholdEditor'

export type TileDraft = DashboardTileInput

type DatasetField = { key: string; labelKey: string; kind: string }
type DatasetSummary = { id: string; labelKey: string }

const NONE = '__none__'
const RECORD_LIST_MAX_COLUMNS = 5

function useDatasetFields(datasetId: string | null): DatasetField[] {
  const [fields, setFields] = React.useState<DatasetField[]>([])
  React.useEffect(() => {
    if (!datasetId) {
      setFields([])
      return
    }
    let active = true
    apiCall<{ fields?: DatasetField[] }>(`/api/reports/datasets/${encodeURIComponent(datasetId)}`, undefined, { fallback: { fields: [] } })
      .then((call) => {
        if (active) setFields(call.ok && Array.isArray(call.result?.fields) ? call.result!.fields! : [])
      })
    return () => { active = false }
  }, [datasetId])
  return fields
}

function useDatasets(enabled: boolean): DatasetSummary[] {
  const [datasets, setDatasets] = React.useState<DatasetSummary[]>([])
  React.useEffect(() => {
    if (!enabled) return
    let active = true
    apiCall<{ items?: DatasetSummary[] }>('/api/reports/datasets', undefined, { fallback: { items: [] } }).then((call) => {
      if (active) setDatasets(call.ok && Array.isArray(call.result?.items) ? call.result!.items! : [])
    })
    return () => { active = false }
  }, [enabled])
  return datasets
}

function parseNumber(raw: string): number | undefined {
  if (raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * Settings of one tile by kind (metric / gauge / text / record list) plus the
 * mapping of every dashboard filter to a field of the tile's dataset.
 */
export function TileSettingsDialog({
  open,
  onOpenChange,
  tile,
  reportDefinition,
  reportDatasetId,
  filters,
  mapping,
  onApply,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tile: TileDraft
  reportDefinition: ReportDefinition | null
  reportDatasetId: string | null
  filters: readonly DashboardFilterInput[]
  mapping: Record<string, string>
  onApply: (tile: TileDraft, mapping: Record<string, string>) => void
}) {
  const t = useT()
  const [draft, setDraft] = React.useState<TileDraft>(tile)
  const [draftMapping, setDraftMapping] = React.useState<Record<string, string>>(mapping)
  const [thresholdsValid, setThresholdsValid] = React.useState(true)
  React.useEffect(() => {
    if (open) {
      setDraft(tile)
      setDraftMapping(mapping)
      setThresholdsValid(true)
    }
  }, [open, tile, mapping])

  const datasets = useDatasets(open && draft.kind === 'record_list')
  const datasetId = draft.kind === 'record_list' ? draft.recordList?.datasetId ?? null : reportDatasetId
  const fields = useDatasetFields(open ? datasetId : null)
  const measures = React.useMemo(() => (reportDefinition ? definitionMeasures(reportDefinition).map((measure) => measureAlias(measure)) : []), [reportDefinition])
  const fieldLabel = (field: DatasetField) => t(field.labelKey, field.key)

  const valid = (() => {
    if (draft.kind === 'metric') return Boolean(draft.metric?.measure) && thresholdsValid
    if (draft.kind === 'gauge') return Boolean(draft.gauge?.measure) && (draft.gauge?.max ?? 0) > (draft.gauge?.min ?? 0) && thresholdsValid
    if (draft.kind === 'record_list') return Boolean(draft.recordList?.datasetId) && (draft.recordList?.columns.length ?? 0) > 0
    return true
  })()

  const apply = () => {
    if (!valid) return
    const cleaned: Record<string, string> = {}
    for (const [filterId, field] of Object.entries(draftMapping)) if (field) cleaned[filterId] = field
    onApply(draft, cleaned)
    onOpenChange(false)
  }

  const metric = draft.metric ?? { measure: '', comparison: 'none' as const }
  const gauge = draft.gauge ?? { measure: '', min: 0, max: 100 }
  const recordList = draft.recordList ?? { datasetId: '', filters: [], columns: [], sort: [], limit: 10 }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-xl"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && event.currentTarget.contains(event.target as Node)) {
            event.preventDefault()
            apply()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('reports.dashboard.tile.settings', 'Tile settings')}</DialogTitle>
          <DialogDescription>{t(`reports.dashboard.tile.kind.${draft.kind}`, draft.kind)}</DialogDescription>
        </DialogHeader>
        <div className="max-h-96 space-y-4 overflow-y-auto">
          {draft.kind === 'metric' || draft.kind === 'gauge' ? (
            <div className="space-y-1">
              <Label>{t('reports.dashboard.tile.measure', 'Measure')}</Label>
              <Select
                value={(draft.kind === 'metric' ? metric.measure : gauge.measure) || NONE}
                onValueChange={(value) => setDraft((prev) => (prev.kind === 'metric'
                  ? { ...prev, metric: { ...metric, measure: value === NONE ? '' : value } }
                  : { ...prev, gauge: { ...gauge, measure: value === NONE ? '' : value } }))}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{t('reports.dashboard.tile.pickMeasure', 'Pick a measure')}</SelectItem>
                  {measures.map((alias) => <SelectItem key={alias} value={alias}>{alias}</SelectItem>)}
                </SelectContent>
              </Select>
              {measures.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('reports.dashboard.tile.noMeasures', 'The report has no measures. Pick an aggregated report.')}</p>
              ) : null}
            </div>
          ) : null}

          {draft.kind === 'metric' ? (
            <>
              <div className="space-y-1">
                <Label htmlFor="tile-metric-label">{t('reports.dashboard.tile.label', 'Label')}</Label>
                <Input id="tile-metric-label" value={metric.label ?? ''} onChange={(event) => setDraft((prev) => ({ ...prev, metric: { ...metric, label: event.target.value || undefined } }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="tile-metric-target">{t('reports.dashboard.tile.target', 'Target')}</Label>
                <Input
                  id="tile-metric-target"
                  type="number"
                  value={metric.target?.source === 'number' ? metric.target.value : ''}
                  onChange={(event) => {
                    const value = parseNumber(event.target.value)
                    setDraft((prev) => ({ ...prev, metric: { ...metric, target: value === undefined ? undefined : { source: 'number', value } } }))
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.comparison', 'Compare with')}</Label>
                <Select value={metric.comparison ?? 'none'} onValueChange={(value) => setDraft((prev) => ({ ...prev, metric: { ...metric, comparison: value as 'none' | 'previous_period' | 'same_period_last_year' } }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(['none', 'previous_period', 'same_period_last_year'] as const).map((value) => (
                      <SelectItem key={value} value={value}>{t(`reports.dashboard.tile.comparisonOption.${value}`, value)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.thresholds.title', 'Thresholds')}</Label>
                <ThresholdEditor value={metric.thresholds ?? []} onValidityChange={setThresholdsValid} onChange={(thresholds) => setDraft((prev) => ({ ...prev, metric: { ...metric, thresholds } }))} />
              </div>
            </>
          ) : null}

          {draft.kind === 'gauge' ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="tile-gauge-min">{t('reports.dashboard.tile.min', 'Minimum')}</Label>
                  <Input id="tile-gauge-min" type="number" value={gauge.min} onChange={(event) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, min: parseNumber(event.target.value) ?? 0 } }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="tile-gauge-max">{t('reports.dashboard.tile.max', 'Maximum')}</Label>
                  <Input id="tile-gauge-max" type="number" value={gauge.max} onChange={(event) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, max: parseNumber(event.target.value) ?? 0 } }))} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.bands', 'Bands')}</Label>
                <ThresholdEditor value={gauge.bands ?? []} onValidityChange={setThresholdsValid} bounds={{ min: gauge.min, max: gauge.max }} onChange={(bands) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, bands } }))} />
              </div>
            </>
          ) : null}

          {draft.kind === 'text' ? (
            <div className="space-y-1">
              <Label htmlFor="tile-text">{t('reports.dashboard.tile.markdown', 'Text (markdown)')}</Label>
              <Textarea id="tile-text" rows={8} value={draft.text?.markdown ?? ''} onChange={(event) => setDraft((prev) => ({ ...prev, text: { markdown: event.target.value } }))} />
              <p className="text-xs text-muted-foreground">{t('reports.dashboard.tile.markdownHint', 'Headings (#), lists (-), **bold**, *italic*, `code` and [links](https://…). HTML is not rendered.')}</p>
            </div>
          ) : null}

          {draft.kind === 'record_list' ? (
            <>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.dataset', 'Dataset')}</Label>
                <Select value={recordList.datasetId || NONE} onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, datasetId: value === NONE ? '' : value, columns: [], sort: [], filters: [] } }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t('reports.dashboard.tile.pickDataset', 'Pick a dataset')}</SelectItem>
                    {datasets.map((dataset) => <SelectItem key={dataset.id} value={dataset.id}>{t(dataset.labelKey, dataset.id)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {fields.length ? (
                <div className="space-y-1">
                  <Label>{t('reports.dashboard.tile.columns', 'Columns (up to 5)')}</Label>
                  <ul className="grid max-h-48 grid-cols-2 gap-1 overflow-y-auto">
                    {fields.map((field) => {
                      const checked = recordList.columns.includes(field.key)
                      const disabled = !checked && recordList.columns.length >= RECORD_LIST_MAX_COLUMNS
                      return (
                        <li key={field.key}>
                          <label className="flex items-center gap-2 text-sm">
                            <Checkbox
                              checked={checked}
                              disabled={disabled}
                              onCheckedChange={(next) => setDraft((prev) => ({
                                ...prev,
                                recordList: {
                                  ...recordList,
                                  columns: next === true ? [...recordList.columns, field.key] : recordList.columns.filter((column) => column !== field.key),
                                },
                              }))}
                            />
                            <span className="truncate">{fieldLabel(field)}</span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ) : null}
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2 space-y-1">
                  <Label>{t('reports.dashboard.tile.sort', 'Sort by')}</Label>
                  <Select
                    value={recordList.sort[0]?.field ?? NONE}
                    onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, sort: value === NONE ? [] : [{ field: value, dir: recordList.sort[0]?.dir ?? 'desc' }] } }))}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('reports.dashboard.tile.defaultSort', 'Default')}</SelectItem>
                      {fields.map((field) => <SelectItem key={field.key} value={field.key}>{fieldLabel(field)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>{t('reports.dashboard.tile.direction', 'Direction')}</Label>
                  <Select
                    value={recordList.sort[0]?.dir ?? 'desc'}
                    onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, sort: recordList.sort[0] ? [{ field: recordList.sort[0].field, dir: value as 'asc' | 'desc' }] : [] } }))}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asc">{t('reports.dashboard.tile.asc', 'Ascending')}</SelectItem>
                      <SelectItem value="desc">{t('reports.dashboard.tile.desc', 'Descending')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="tile-record-limit">{t('reports.dashboard.tile.limit', 'Rows (max 20)')}</Label>
                <Input
                  id="tile-record-limit"
                  type="number"
                  min={1}
                  max={20}
                  value={recordList.limit}
                  onChange={(event) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, limit: Math.min(20, Math.max(1, Math.round(parseNumber(event.target.value) ?? 10))) } }))}
                />
              </div>
            </>
          ) : null}

          {filters.length && draft.kind !== 'text' ? (
            <section className="space-y-2">
              <h3 className="text-overline text-muted-foreground">{t('reports.dashboard.filters.mapping', 'Dashboard filters')}</h3>
              {filters.map((filter) => (
                <div key={filter.id} className="flex items-center gap-2">
                  <span className="w-36 truncate text-sm">{filter.label}</span>
                  <Select value={draftMapping[filter.id] || NONE} onValueChange={(value) => setDraftMapping((prev) => ({ ...prev, [filter.id]: value === NONE ? '' : value }))}>
                    <SelectTrigger className="h-8 flex-1"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('reports.dashboard.filters.unmapped', 'Ignore this filter')}</SelectItem>
                      {fields.map((field) => <SelectItem key={field.key} value={field.key}>{fieldLabel(field)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </section>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('reports.dashboards.detail.bindings.cancel', 'Cancel')}</Button>
          <Button type="button" onClick={apply} disabled={!valid}>{t('reports.dashboards.detail.bindings.apply', 'Apply')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
