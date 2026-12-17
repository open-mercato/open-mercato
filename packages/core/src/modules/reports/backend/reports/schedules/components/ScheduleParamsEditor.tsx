"use client"

import * as React from 'react'
import type { ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ParameterValueInput, parameterLabel } from '../../../../widgets/injection/record-embed-host/ParameterValueInput'

export type ScheduleParamsEditorProps = {
  id: string
  reportId: string
  value: Record<string, unknown>
  disabled?: boolean
  onChange: (value: Record<string, unknown>) => void
}

/**
 * Values the schedule passes to the report's parameters on every run. Loads the chosen report's
 * parameter definitions; a report without parameters shows a short note instead.
 */
export function ScheduleParamsEditor({ id, reportId, value, disabled, onChange }: ScheduleParamsEditorProps) {
  const t = useT()
  const [parameters, setParameters] = React.useState<ParameterDef[] | null>(null)

  React.useEffect(() => {
    if (!reportId) {
      setParameters([])
      return
    }
    let cancelled = false
    setParameters(null)
    apiCall<{ items?: Array<{ parameters?: ParameterDef[] }> }>(
      `/api/reports/reports?id=${encodeURIComponent(reportId)}&pageSize=1`,
      undefined,
      { fallback: { items: [] } },
    ).then((call) => {
      if (cancelled) return
      const item = call.ok && Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
      setParameters(Array.isArray(item?.parameters) ? item!.parameters! : [])
    })
    return () => { cancelled = true }
  }, [reportId])

  if (parameters === null) {
    return <p className="text-sm text-muted-foreground">{t('reports.schedules.params.loading', 'Loading parameters…')}</p>
  }
  if (parameters.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" id={id}>
        {reportId
          ? t('reports.schedules.params.none', 'This report has no parameters.')
          : t('reports.schedules.params.pickReport', 'Pick a report to set its parameters.')}
      </p>
    )
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2" id={id} role="group">
      {parameters.map((param) => (
        <div key={param.key} className="flex flex-col gap-1">
          <label htmlFor={`${id}-${param.key}`} className="text-xs text-muted-foreground">
            {parameterLabel(param, t)}
            {param.required ? ' *' : ''}
          </label>
          <ParameterValueInput
            id={`${id}-${param.key}`}
            param={param}
            value={value[param.key]}
            disabled={disabled}
            onChange={(next) => {
              const copy = { ...value }
              if (next === undefined || next === null || next === '') delete copy[param.key]
              else copy[param.key] = next
              onChange(copy)
            }}
          />
        </div>
      ))}
    </div>
  )
}

export default ScheduleParamsEditor
