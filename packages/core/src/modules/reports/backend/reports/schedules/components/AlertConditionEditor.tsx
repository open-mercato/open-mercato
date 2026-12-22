"use client"

import * as React from 'react'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { alertMeasuresOf, type AlertMeasureInfo } from '../../../../lib/alert-condition'
import { measureLabel, type ResultField } from '../../[id]/components/ResultView'
import {
  ALERT_CHANNELS,
  ALERT_CONDITION_OPS,
  ALERT_CONDITION_SCOPES,
  type AlertChannel,
  type AlertCondition,
  type AlertConditionOp,
  type AlertConditionScope,
} from '../../../../data/validators'

export type AlertConditionEditorProps = {
  id: string
  reportId: string
  value: AlertCondition | null
  disabled?: boolean
  error?: string
  onChange: (next: AlertCondition | null) => void
}

type ReportItem = { id: string; datasetId?: string; definition?: ReportDefinition | null }

/** Display name of a measure: the author's alias, else "aggregation · field label". */
export function alertMeasureLabel(measure: AlertMeasureInfo, fieldByKey: ReadonlyMap<string, ResultField>, t: ReturnType<typeof useT>): string {
  if (measure.customAlias || !measure.field || !measure.aggregation) return measure.alias
  return measureLabel({ field: measure.field, aggregation: measure.aggregation } as Parameters<typeof measureLabel>[0], fieldByKey, t)
}

type ReportMeasuresState = { measures: AlertMeasureInfo[]; fields: ReadonlyMap<string, ResultField>; loading: boolean; hasGroups: boolean }

const NO_FIELDS: ReadonlyMap<string, ResultField> = new Map()

/** Measures of the selected report a condition can watch (loaded from the report definition), with the dataset fields for their labels. */
function useReportMeasures(reportId: string): ReportMeasuresState {
  const [state, setState] = React.useState<ReportMeasuresState>({ measures: [], fields: NO_FIELDS, loading: false, hasGroups: false })
  React.useEffect(() => {
    if (!reportId) {
      setState({ measures: [], fields: NO_FIELDS, loading: false, hasGroups: false })
      return
    }
    let cancelled = false
    setState((prev) => ({ ...prev, loading: true }))
    apiCall<{ items?: ReportItem[] }>(`/api/reports/reports?id=${encodeURIComponent(reportId)}`, undefined, { fallback: { items: [] } })
      .then(async (call) => {
        if (cancelled) return
        const report = call.ok ? call.result?.items?.[0] ?? null : null
        const definition = report?.definition ?? null
        const hasGroups = Boolean(definition && definition.type !== 'summary' && definition.type !== 'flat_list')
        let fields: ReadonlyMap<string, ResultField> = NO_FIELDS
        if (report?.datasetId) {
          const datasetCall = await apiCall<{ fields?: ResultField[] }>(`/api/reports/datasets/${encodeURIComponent(report.datasetId)}`, undefined, { fallback: { fields: [] } })
          if (cancelled) return
          if (datasetCall.ok) fields = new Map((datasetCall.result?.fields ?? []).map((field) => [field.key, field]))
        }
        setState({ measures: definition ? alertMeasuresOf(definition) : [], fields, loading: false, hasGroups })
      })
      .catch(() => {
        if (!cancelled) setState({ measures: [], fields: NO_FIELDS, loading: false, hasGroups: false })
      })
    return () => {
      cancelled = true
    }
  }, [reportId])
  return state
}

/**
 * Optional "send only when" condition of a schedule (spec 8 conditional
 * alerts): a measure of the report, an operator, a threshold (or the previous
 * run), the rows it is evaluated on, notify-once and the delivery channels.
 */
export function AlertConditionEditor({ id, reportId, value, disabled, error, onChange }: AlertConditionEditorProps) {
  const t = useT()
  const { measures, fields, loading, hasGroups } = useReportMeasures(reportId)
  const enabled = value !== null

  const patch = React.useCallback((next: Partial<AlertCondition>) => {
    if (!value) return
    onChange({ ...value, ...next })
  }, [onChange, value])

  const toggle = React.useCallback((checked: boolean) => {
    if (!checked) {
      onChange(null)
      return
    }
    onChange({ measure: measures[0]?.alias ?? '', op: '>', value: 0, scope: 'total', channels: ['email', 'in_app'] })
  }, [measures, onChange])

  // The condition can be switched on before the report's measures arrive (or the report
  // changes under it): fill an empty measure with the first one as soon as they load.
  React.useEffect(() => {
    if (!value || value.measure || loading || measures.length === 0) return
    onChange({ ...value, measure: measures[0].alias })
  }, [loading, measures, onChange, value])

  const opLabel = (op: AlertConditionOp) => t(`reports.schedules.alert.ops.${op}`, op)
  const scopeLabel = (scope: AlertConditionScope) => t(`reports.schedules.alert.scopes.${scope}`, scope)
  const channels = value?.channels ?? ['email', 'in_app']
  const toggleChannel = (channel: AlertChannel, checked: boolean) => {
    const next = checked ? Array.from(new Set([...channels, channel])) : channels.filter((entry) => entry !== channel)
    if (next.length) patch({ channels: ALERT_CHANNELS.filter((entry) => next.includes(entry)) })
  }

  return (
    <div className="flex flex-col gap-3" data-testid="reports-schedule-alert">
      <label className="flex items-center gap-2 text-sm" htmlFor={`${id}-enabled`}>
        <Checkbox
          id={`${id}-enabled`}
          checked={enabled}
          disabled={disabled || !reportId || loading || measures.length === 0}
          onCheckedChange={(checked) => toggle(checked === true)}
        />
        <span>{t('reports.schedules.alert.enable', 'Send only when a condition is met')}</span>
      </label>
      {reportId && !loading && measures.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.schedules.alert.notSupported', 'Conditions need a grouped, chart or summary report with at least one measure.')}
        </p>
      ) : null}
      {value ? (
        <div className="flex flex-col gap-3 rounded-md border border-border p-3">
          <div className="grid gap-3 md:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm text-muted-foreground" id={`${id}-measure-label`}>{t('reports.schedules.alert.fields.measure', 'Measure')}</span>
              <Select value={value.measure} onValueChange={(next) => patch({ measure: next })} disabled={disabled}>
                <SelectTrigger id={`${id}-measure`} aria-labelledby={`${id}-measure-label`} data-crud-focus-target="">
                  <SelectValue placeholder={t('reports.schedules.alert.fields.measurePlaceholder', 'Pick a measure')} />
                </SelectTrigger>
                <SelectContent>
                  {measures.map((measure) => (
                    <SelectItem key={measure.alias} value={measure.alias}>{alertMeasureLabel(measure, fields, t)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm text-muted-foreground" id={`${id}-op-label`}>{t('reports.schedules.alert.fields.op', 'Condition')}</span>
              <Select value={value.op} onValueChange={(next) => patch({ op: next as AlertConditionOp })} disabled={disabled}>
                <SelectTrigger aria-labelledby={`${id}-op-label`}>
                  <SelectValue>{opLabel(value.op)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {ALERT_CONDITION_OPS.map((op) => (
                    <SelectItem key={op} value={op}>{opLabel(op)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-sm text-muted-foreground" htmlFor={`${id}-value`}>
                {value.op === 'changed_by_pct'
                  ? t('reports.schedules.alert.fields.percent', 'Change (%)')
                  : t('reports.schedules.alert.fields.value', 'Value')}
              </label>
              <Input
                id={`${id}-value`}
                type="number"
                value={Number.isFinite(value.value) ? String(value.value) : ''}
                disabled={disabled || (value.compareTo === 'previous_run' && value.op !== 'changed_by_pct')}
                onChange={(event) => {
                  const parsed = Number(event.target.value)
                  if (Number.isFinite(parsed)) patch({ value: parsed })
                }}
              />
            </div>
          </div>
          {value.op !== 'changed_by_pct' ? (
            <label className="flex items-center gap-2 text-sm" htmlFor={`${id}-previous`}>
              <Checkbox
                id={`${id}-previous`}
                checked={value.compareTo === 'previous_run'}
                disabled={disabled}
                onCheckedChange={(checked) => patch({ compareTo: checked === true ? 'previous_run' : undefined })}
              />
              <span>{t('reports.schedules.alert.fields.compareToPrevious', 'Compare with the previous run instead of a fixed value')}</span>
            </label>
          ) : null}
          {hasGroups ? (
            <div className="flex flex-col gap-1.5 md:max-w-xs">
              <span className="text-sm text-muted-foreground" id={`${id}-scope-label`}>{t('reports.schedules.alert.fields.scope', 'Evaluate on')}</span>
              <Select value={value.scope ?? 'total'} onValueChange={(next) => patch({ scope: next as AlertConditionScope })} disabled={disabled}>
                <SelectTrigger aria-labelledby={`${id}-scope-label`}>
                  <SelectValue>{scopeLabel(value.scope ?? 'total')}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {ALERT_CONDITION_SCOPES.map((scope) => (
                    <SelectItem key={scope} value={scope}>{scopeLabel(scope)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <label className="flex items-center gap-2 text-sm" htmlFor={`${id}-once`}>
            <Checkbox
              id={`${id}-once`}
              checked={value.notifyOnce === true}
              disabled={disabled}
              onCheckedChange={(checked) => patch({ notifyOnce: checked === true ? true : undefined })}
            />
            <span>{t('reports.schedules.alert.fields.notifyOnce', 'Notify once until the condition clears')}</span>
          </label>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm text-muted-foreground">{t('reports.schedules.alert.fields.channels', 'Channels')}</span>
            <div className="flex flex-wrap gap-4">
              {ALERT_CHANNELS.map((channel) => (
                <label key={channel} className="flex items-center gap-2 text-sm" htmlFor={`${id}-channel-${channel}`}>
                  <Checkbox
                    id={`${id}-channel-${channel}`}
                    checked={channels.includes(channel)}
                    disabled={disabled || (channels.length === 1 && channels.includes(channel))}
                    onCheckedChange={(checked) => toggleChannel(channel, checked === true)}
                  />
                  <span>{t(`reports.schedules.alert.channels.${channel}`, channel)}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {error ? <p className="text-xs text-status-error-text">{error}</p> : null}
    </div>
  )
}
