"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import type { DashboardFiltersInput } from '../../../../data/validators'
import { ParameterValueInput, parameterLabel } from '../../../../widgets/injection/record-embed-host/ParameterValueInput'
import { DashboardSettingsPanel, type RunAsState } from './DashboardSettingsPanel'

export type DashboardSettingsValues = {
  name: string
  description: string | null
  parameters: ParameterDef[]
  filters: DashboardFiltersInput
  refreshIntervalMinutes: number | null
}

export type DashboardSettingsDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  dashboardId: string
  /** Optimistic-lock version of the dashboard the dialog edits. */
  updatedAt: string | null
  version: number
  initial: DashboardSettingsValues
  /** Parameters the tile reports declare; the dashboard can expose any of them. */
  parameterCandidates: readonly ParameterDef[]
  /** Drops incomplete filters before saving (shared with the composer save). */
  cleanFilters: (filters: DashboardFiltersInput) => DashboardFiltersInput
  runAs: RunAsState
  canSetRunAs: boolean
  onRunAsSave: (next: RunAsState) => void
  runAsSaving: boolean
  onSaved: (values: DashboardSettingsValues) => void
  /** Reloads the dashboard after a conflict. */
  onRefresh: () => void
}

/**
 * Dashboard settings (reports review feedback round 2, #10): name,
 * description, dashboard parameters, filters, auto-refresh and run-as, opened
 * from the gear button in the dashboard header. Saves through
 * `reports.dashboard.update` with the dashboard's `updatedAt` as the
 * optimistic lock; Cmd/Ctrl+Enter saves, Escape cancels.
 */
export function DashboardSettingsDialog({
  open,
  onOpenChange,
  dashboardId,
  updatedAt,
  version,
  initial,
  parameterCandidates,
  cleanFilters,
  runAs,
  canSetRunAs,
  onRunAsSave,
  runAsSaving,
  onSaved,
  onRefresh,
}: DashboardSettingsDialogProps) {
  const t = useT()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'reports.dashboard.settings' })
  const [name, setName] = React.useState(initial.name)
  const [description, setDescription] = React.useState(initial.description ?? '')
  const [parameters, setParameters] = React.useState<ParameterDef[]>(initial.parameters)
  const [filters, setFilters] = React.useState<DashboardFiltersInput>(initial.filters)
  const [refreshInterval, setRefreshInterval] = React.useState<number | null>(initial.refreshIntervalMinutes)
  const [isSaving, setIsSaving] = React.useState(false)

  const candidates = React.useMemo(() => {
    const seen = new Map<string, ParameterDef>()
    for (const param of parameters) seen.set(param.key, param)
    for (const param of parameterCandidates) if (!seen.has(param.key)) seen.set(param.key, param)
    return Array.from(seen.values())
  }, [parameterCandidates, parameters])

  const toggleParameter = (param: ParameterDef, include: boolean) => {
    setParameters((prev) => (include ? [...prev.filter((entry) => entry.key !== param.key), { ...param }] : prev.filter((entry) => entry.key !== param.key)))
  }
  const setParameterDefault = (key: string, value: unknown) => {
    setParameters((prev) => prev.map((param) => (param.key === key ? { ...param, defaultValue: value } : param)))
  }

  const save = async () => {
    if (isSaving) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      flash(t('reports.dashboard.settings.nameRequired', 'Enter a dashboard name.'), 'error')
      return
    }
    setIsSaving(true)
    const values: DashboardSettingsValues = {
      name: trimmedName,
      description: description.trim() ? description.trim() : null,
      parameters,
      filters: cleanFilters(filters),
      refreshIntervalMinutes: refreshInterval,
    }
    const payload = {
      id: dashboardId,
      name: values.name,
      description: values.description,
      parameters: values.parameters,
      filters: values.filters,
      refreshIntervalMinutes: values.refreshIntervalMinutes,
      version,
    }
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(updatedAt), () =>
          apiCallOrThrow('/api/reports/dashboards', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })),
        context: { formId: 'reports.dashboard.settings', resourceKind: 'reports.dashboard', resourceId: dashboardId },
        mutationPayload: payload,
      })
      flash(t('reports.dashboard.settings.saved', 'Dashboard settings saved.'), 'success')
      onSaved(values)
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh })) return
      flash(err instanceof Error && err.message ? err.message : t('reports.dashboards.detail.error.save', 'Failed to save dashboard.'), 'error')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!isSaving) onOpenChange(next) }}>
      <DialogContent
        className="sm:max-w-2xl"
        data-testid="dashboard-settings-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void save()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('reports.dashboard.settings.title', 'Dashboard settings')}</DialogTitle>
          <DialogDescription>
            {t('reports.dashboard.settings.description', 'Name, parameters, filters and refresh apply to everyone who opens the dashboard.')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          <section className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="dashboard-settings-name">{t('reports.dashboards.detail.fields.name', 'Name')}</Label>
              <Input id="dashboard-settings-name" value={name} onChange={(event) => setName(event.target.value)} disabled={isSaving} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dashboard-settings-description">{t('reports.dashboards.detail.fields.description', 'Description')}</Label>
              <Textarea id="dashboard-settings-description" value={description} onChange={(event) => setDescription(event.target.value)} disabled={isSaving} rows={3} />
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-overline text-muted-foreground">{t('reports.dashboards.detail.sections.parameters', 'Dashboard parameters')}</h2>
            {candidates.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t('reports.dashboards.detail.parameters.none', 'Tile reports declare no parameters.')}
              </p>
            ) : (
              <ul className="space-y-2">
                {candidates.map((param) => {
                  const included = parameters.find((entry) => entry.key === param.key)
                  return (
                    <li key={param.key} className="space-y-1">
                      <CheckboxField
                        label={parameterLabel(param, t)}
                        sublabel={param.key}
                        checked={Boolean(included)}
                        onCheckedChange={(checked) => toggleParameter(param, checked === true)}
                      />
                      {included ? (
                        <ParameterValueInput
                          param={included}
                          value={included.defaultValue}
                          onChange={(value) => setParameterDefault(param.key, value)}
                        />
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">
              {t('reports.dashboards.detail.parameters.hint', 'Selected parameters appear in the bar above and apply to every tile whose report declares them.')}
            </p>
          </section>

          <DashboardSettingsPanel
            filters={filters}
            onFiltersChange={setFilters}
            refreshIntervalMinutes={refreshInterval}
            onRefreshIntervalChange={setRefreshInterval}
            runAs={runAs}
            canSetRunAs={canSetRunAs}
            onRunAsSave={onRunAsSave}
            runAsSaving={runAsSaving}
          />
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
            {t('reports.dashboard.settings.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void save()} disabled={isSaving} data-testid="dashboard-settings-save">
            {isSaving ? t('reports.dashboards.detail.actions.saving', 'Saving…') : t('reports.dashboard.settings.save', 'Save settings')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
