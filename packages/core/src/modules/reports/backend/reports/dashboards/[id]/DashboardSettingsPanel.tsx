"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Plus, X } from 'lucide-react'
import type { DashboardFilterInput, DashboardFiltersInput } from '../../../../data/validators'

type DatasetSummary = { id: string; labelKey: string }
type DatasetField = { key: string; labelKey: string; kind: string; groupable?: boolean }
export type PrincipalUser = { id: string; label: string; email: string | null }

export type RunAsState = { mode: 'viewer' | 'specified_user'; runAsUserId: string | null; allowViewAs: boolean }

const MAX_FILTERS = 5
const NONE = '__none__'

function nextFilterId(filters: readonly DashboardFilterInput[]): string {
  let counter = 1
  const used = new Set(filters.map((filter) => filter.id))
  while (used.has(`filter_${counter}`)) counter += 1
  return `filter_${counter}`
}

/**
 * Users the dashboard can run as (`organization`) or be viewed as (`subtree`:
 * also users of organizations below the active one). Requires `reports.share`,
 * as folder sharing does.
 */
export function usePrincipalUsers(enabled: boolean, scope: 'organization' | 'subtree' = 'organization'): PrincipalUser[] {
  const [users, setUsers] = React.useState<PrincipalUser[]>([])
  React.useEffect(() => {
    if (!enabled) return
    let active = true
    const url = scope === 'subtree' ? '/api/reports/share-principals?scope=subtree' : '/api/reports/share-principals'
    apiCall<{ users?: PrincipalUser[] }>(url, undefined, { fallback: { users: [] } }).then((call) => {
      if (active) setUsers(call.ok && Array.isArray(call.result?.users) ? call.result!.users! : [])
    })
    return () => { active = false }
  }, [enabled, scope])
  return users
}

function FieldSourceEditor({ datasets, datasetId, field, onChange }: { datasets: DatasetSummary[]; datasetId: string; field: string; onChange: (datasetId: string, field: string) => void }) {
  const t = useT()
  const [fields, setFields] = React.useState<DatasetField[]>([])
  React.useEffect(() => {
    if (!datasetId) {
      setFields([])
      return
    }
    let active = true
    apiCall<{ fields?: DatasetField[] }>(`/api/reports/datasets/${encodeURIComponent(datasetId)}`, undefined, { fallback: { fields: [] } }).then((call) => {
      if (active) setFields(call.ok && Array.isArray(call.result?.fields) ? call.result!.fields!.filter((candidate) => candidate.groupable !== false) : [])
    })
    return () => { active = false }
  }, [datasetId])
  return (
    <div className="grid grid-cols-2 gap-2">
      <Select value={datasetId || NONE} onValueChange={(value) => onChange(value === NONE ? '' : value, '')}>
        <SelectTrigger className="h-8" aria-label={t('reports.dashboard.filters.dataset', 'Values from dataset')}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>{t('reports.dashboard.tile.pickDataset', 'Pick a dataset')}</SelectItem>
          {datasets.map((dataset) => <SelectItem key={dataset.id} value={dataset.id}>{t(dataset.labelKey, dataset.id)}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={field || NONE} onValueChange={(value) => onChange(datasetId, value === NONE ? '' : value)}>
        <SelectTrigger className="h-8" aria-label={t('reports.dashboard.filters.field', 'Field')}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>{t('reports.dashboard.filters.pickField', 'Pick a field')}</SelectItem>
          {fields.map((candidate) => <SelectItem key={candidate.key} value={candidate.key}>{t(candidate.labelKey, candidate.key)}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )
}

/** Edit-mode settings: dashboard filters, auto-refresh and (for `reports.dashboard.run_as` holders) the run-as identity. */
export function DashboardSettingsPanel({
  filters,
  onFiltersChange,
  refreshIntervalMinutes,
  onRefreshIntervalChange,
  runAs,
  canSetRunAs,
  onRunAsSave,
  runAsSaving,
}: {
  filters: DashboardFiltersInput
  onFiltersChange: (next: DashboardFiltersInput) => void
  refreshIntervalMinutes: number | null
  onRefreshIntervalChange: (minutes: number | null) => void
  runAs: RunAsState
  canSetRunAs: boolean
  onRunAsSave: (next: RunAsState) => void
  runAsSaving: boolean
}) {
  const t = useT()
  const [datasets, setDatasets] = React.useState<DatasetSummary[]>([])
  React.useEffect(() => {
    let active = true
    apiCall<{ items?: DatasetSummary[] }>('/api/reports/datasets', undefined, { fallback: { items: [] } }).then((call) => {
      if (active) setDatasets(call.ok && Array.isArray(call.result?.items) ? call.result!.items! : [])
    })
    return () => { active = false }
  }, [])
  const users = usePrincipalUsers(canSetRunAs)
  const [runAsDraft, setRunAsDraft] = React.useState<RunAsState>(runAs)
  const runAsUserLabelId = React.useId()
  React.useEffect(() => { setRunAsDraft(runAs) }, [runAs])

  const updateFilter = (id: string, patch: Partial<DashboardFilterInput>) => {
    onFiltersChange({ ...filters, filters: filters.filters.map((filter) => (filter.id === id ? ({ ...filter, ...patch } as DashboardFilterInput) : filter)) })
  }
  const removeFilter = (id: string) => {
    const mappings: DashboardFiltersInput['mappings'] = {}
    for (const [tileId, mapping] of Object.entries(filters.mappings)) {
      const rest = { ...mapping }
      delete rest[id]
      if (Object.keys(rest).length) mappings[tileId] = rest
    }
    onFiltersChange({ filters: filters.filters.filter((filter) => filter.id !== id), mappings })
  }
  const addFilter = () => {
    const filter: DashboardFilterInput = {
      id: nextFilterId(filters.filters),
      label: t('reports.dashboard.filters.newLabel', 'New filter'),
      source: { type: 'field', datasetId: '', field: '' },
      mode: 'single',
    }
    onFiltersChange({ ...filters, filters: [...filters.filters, filter] })
  }

  return (
    <>
      <section className="space-y-2">
        <h2 className="text-overline text-muted-foreground">{t('reports.dashboard.filters.title', 'Dashboard filters')}</h2>
        <ul className="space-y-3">
          {filters.filters.map((filter) => (
            <li key={filter.id} className="space-y-2 rounded-md border border-border/60 p-2">
              <div className="flex items-center gap-2">
                <Input
                  className="h-8 flex-1"
                  value={filter.label}
                  aria-label={t('reports.dashboard.filters.label', 'Label')}
                  onChange={(event) => updateFilter(filter.id, { label: event.target.value })}
                />
                <IconButton variant="ghost" size="sm" aria-label={t('reports.dashboard.filters.remove', 'Remove filter')} onClick={() => removeFilter(filter.id)}>
                  <X className="size-3.5" aria-hidden />
                </IconButton>
              </div>
              <Select value={filter.mode} onValueChange={(mode) => updateFilter(filter.id, { mode: mode as DashboardFilterInput['mode'], defaultValue: undefined })}>
                <SelectTrigger className="h-8" aria-label={t('reports.dashboard.filters.mode', 'Selection')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(['single', 'multi', 'date_range'] as const).map((mode) => (
                    <SelectItem key={mode} value={mode}>{t(`reports.dashboard.filters.modes.${mode}`, mode)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {filter.mode !== 'date_range' ? (
                <>
                  <Select
                    value={filter.source.type}
                    onValueChange={(type) => updateFilter(filter.id, { source: type === 'static' ? { type: 'static', options: [{ value: '' }] } : { type: 'field', datasetId: '', field: '' } })}
                  >
                    <SelectTrigger className="h-8" aria-label={t('reports.dashboard.filters.source', 'Values')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="field">{t('reports.dashboard.filters.sourceField', 'Values of a field')}</SelectItem>
                      <SelectItem value="static">{t('reports.dashboard.filters.sourceStatic', 'Fixed list')}</SelectItem>
                    </SelectContent>
                  </Select>
                  {filter.source.type === 'field' ? (
                    <FieldSourceEditor
                      datasets={datasets}
                      datasetId={filter.source.datasetId}
                      field={filter.source.field}
                      onChange={(datasetId, field) => updateFilter(filter.id, { source: { type: 'field', datasetId, field } })}
                    />
                  ) : (
                    <Input
                      className="h-8"
                      value={filter.source.options.map((option) => String(option.value)).join(', ')}
                      placeholder={t('reports.dashboard.filters.staticPlaceholder', 'Comma-separated values')}
                      aria-label={t('reports.dashboard.filters.sourceStatic', 'Fixed list')}
                      onChange={(event) => {
                        const values = event.target.value.split(',').map((value) => value.trim()).filter(Boolean)
                        updateFilter(filter.id, { source: { type: 'static', options: (values.length ? values : ['']).map((value) => ({ value })) } })
                      }}
                    />
                  )}
                </>
              ) : null}
            </li>
          ))}
        </ul>
        {filters.filters.length < MAX_FILTERS ? (
          <Button type="button" variant="outline" size="sm" onClick={addFilter}>
            <Plus className="size-3.5" aria-hidden />
            <span>{t('reports.dashboard.filters.add', 'Add filter')}</span>
          </Button>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {t('reports.dashboard.filters.hint', 'Map each filter to a field of every tile in the tile settings. Tiles without a mapping ignore the filter.')}
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-overline text-muted-foreground">{t('reports.dashboard.refresh.title', 'Auto-refresh')}</h2>
        <Select value={refreshIntervalMinutes ? String(refreshIntervalMinutes) : 'off'} onValueChange={(value) => onRefreshIntervalChange(value === 'off' ? null : Number(value))}>
          <SelectTrigger className="h-8" aria-label={t('reports.dashboard.refresh.title', 'Auto-refresh')}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="off">{t('reports.dashboard.refresh.off', 'Off')}</SelectItem>
            {[5, 15, 60].map((minutes) => (
              <SelectItem key={minutes} value={String(minutes)}>{t('reports.dashboard.refresh.every', 'Every {minutes} min', { minutes })}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </section>

      {canSetRunAs ? (
        <section className="space-y-2">
          <h2 className="text-overline text-muted-foreground">{t('reports.dashboard.runAs.title', 'Run dashboard as')}</h2>
          <Select value={runAsDraft.mode} onValueChange={(mode) => setRunAsDraft((prev) => ({ ...prev, mode: mode as RunAsState['mode'] }))}>
            <SelectTrigger className="h-8" aria-label={t('reports.dashboard.runAs.title', 'Run dashboard as')}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="viewer">{t('reports.dashboard.runAs.viewer', 'The viewer (default)')}</SelectItem>
              <SelectItem value="specified_user">{t('reports.dashboard.runAs.specifiedUser', 'A specified user')}</SelectItem>
            </SelectContent>
          </Select>
          {runAsDraft.mode === 'specified_user' ? (
            <>
              <div className="space-y-1">
                <Label id={runAsUserLabelId}>{t('reports.dashboard.runAs.user', 'User')}</Label>
                <Select value={runAsDraft.runAsUserId ?? NONE} onValueChange={(value) => setRunAsDraft((prev) => ({ ...prev, runAsUserId: value === NONE ? null : value }))}>
                  <SelectTrigger className="h-8" aria-labelledby={runAsUserLabelId}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t('reports.dashboard.runAs.pickUser', 'Pick a user')}</SelectItem>
                    {users.map((user) => <SelectItem key={user.id} value={user.id}>{user.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <CheckboxField
                label={t('reports.dashboard.runAs.allowViewAs', 'Let viewers with "view as" switch the user')}
                checked={runAsDraft.allowViewAs}
                onCheckedChange={(checked) => setRunAsDraft((prev) => ({ ...prev, allowViewAs: checked === true }))}
              />
              <p className="text-xs text-status-warning-text">
                {t('reports.dashboard.runAs.warning', 'Every viewer sees the data this user can see. Fields hidden from a viewer stay hidden. Changes are audited.')}
              </p>
            </>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={runAsSaving || (runAsDraft.mode === 'specified_user' && !runAsDraft.runAsUserId) || JSON.stringify(runAsDraft) === JSON.stringify(runAs)}
            onClick={() => onRunAsSave(runAsDraft)}
          >
            {t('reports.dashboard.runAs.save', 'Apply identity')}
          </Button>
        </section>
      ) : null}
    </>
  )
}
