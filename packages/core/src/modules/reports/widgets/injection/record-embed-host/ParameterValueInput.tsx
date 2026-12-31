"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { Input } from '@open-mercato/ui/primitives/input'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { parameterChoices, parameterDisplayLabel, type ParameterChoice } from '../../../lib/parameter-labels'

/** Date-range tokens a fixed value can carry (`custom` needs explicit bounds, so it is not offered). */
export const PARAMETER_DATE_RANGE_TOKENS = [
  'today',
  'yesterday',
  'last_24h',
  'last_7_days',
  'last_30_days',
  'mtd',
  'last_month',
  'qtd',
  'last_quarter',
  'ytd',
  'last_year',
] as const

/** Translation of a known label key, else the label the author typed, else the key. */
export function parameterLabel(param: ParameterDef, t: ReturnType<typeof useT>): string {
  return parameterDisplayLabel(param, (key, fallback) => t(key, fallback))
}

function optionValue(option: NonNullable<ParameterDef['options']>[number]): string | number {
  return typeof option === 'object' ? option.value : option
}

/** Dataset field whose distinct values (with fk labels) an fk parameter offers as choices. */
export type ParameterValueSource = { datasetId: string; field: string }

export type ParameterValueInputProps = {
  param: ParameterDef
  value: unknown
  onChange: (value: unknown) => void
  disabled?: boolean
  id?: string
  /** fk parameters: pick a labelled value of this field instead of typing a raw id. */
  valueSource?: ParameterValueSource | null
}

const ANY_VALUE = '__any__'

type ValueItems = { items: Array<{ value: unknown; label?: string | null }>; loading: boolean }

/** Distinct values of `source` (`GET /api/reports/datasets/:id/values`), loaded once per source. */
function useValueItems(source: ParameterValueSource | null | undefined): ValueItems {
  const [state, setState] = React.useState<ValueItems>({ items: [], loading: false })
  const datasetId = source?.datasetId ?? null
  const field = source?.field ?? null
  React.useEffect(() => {
    if (!datasetId || !field) return
    let active = true
    setState({ items: [], loading: true })
    const search = new URLSearchParams({ field, limit: '200' })
    apiCall<{ items?: Array<{ value: unknown; label?: string | null }> }>(
      `/api/reports/datasets/${encodeURIComponent(datasetId)}/values?${search.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        if (!active) return
        setState({ items: call.ok && Array.isArray(call.result?.items) ? call.result!.items! : [], loading: false })
      })
      .catch(() => {
        if (active) setState({ items: [], loading: false })
      })
    return () => { active = false }
  }, [datasetId, field])
  return state
}

/** An fk parameter as a picker of labelled values: the viewer sees names, never raw ids. */
function FkValuePicker({ param, value, onChange, disabled, id, source, ariaLabel }: {
  param: ParameterDef
  value: unknown
  onChange: (value: unknown) => void
  disabled?: boolean
  id?: string
  source: ParameterValueSource
  ariaLabel: string
}) {
  const t = useT()
  const { items, loading } = useValueItems(source)
  const choices: ParameterChoice[] = parameterChoices(items, value, loading ? t('reports.parameters.loading', 'Loading…') : undefined)
  const current = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  return (
    <Select
      value={current || (param.required ? '' : ANY_VALUE)}
      onValueChange={(next) => onChange(next === ANY_VALUE ? undefined : next)}
      disabled={disabled}
    >
      <SelectTrigger id={id} aria-label={ariaLabel}>
        <SelectValue placeholder={t('reports.parameters.choose', 'Choose…')} />
      </SelectTrigger>
      <SelectContent>
        {param.required ? null : (
          <SelectItem value={ANY_VALUE}>{t('reports.parameters.any', 'Any')}</SelectItem>
        )}
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** A typed input for one report parameter, chosen by `param.kind`. */
export function ParameterValueInput({ param, value, onChange, disabled, id, valueSource }: ParameterValueInputProps) {
  const t = useT()
  const ariaLabel = parameterLabel(param, t)

  if (param.kind === 'fk' && valueSource) {
    return <FkValuePicker param={param} value={value} onChange={onChange} disabled={disabled} id={id} source={valueSource} ariaLabel={ariaLabel} />
  }

  switch (param.kind) {
    case 'boolean':
      return (
        <Switch
          id={id}
          aria-label={ariaLabel}
          checked={value === true}
          onCheckedChange={(checked) => onChange(checked === true)}
          disabled={disabled}
        />
      )
    case 'number':
      return (
        <Input
          id={id}
          aria-label={ariaLabel}
          type="number"
          value={typeof value === 'number' ? String(value) : ''}
          onChange={(event) => {
            const raw = event.target.value
            if (raw === '') return onChange(undefined)
            const parsed = Number(raw)
            onChange(Number.isFinite(parsed) ? parsed : undefined)
          }}
          disabled={disabled}
        />
      )
    case 'date':
      return (
        <Input
          id={id}
          aria-label={ariaLabel}
          type="date"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value || undefined)}
          disabled={disabled}
        />
      )
    case 'date_range':
      return (
        <Select
          value={typeof value === 'string' ? value : undefined}
          onValueChange={(next) => onChange(next)}
          disabled={disabled}
        >
          <SelectTrigger id={id} aria-label={ariaLabel}>
            <SelectValue placeholder={t('reports.parameters.choose', 'Choose…')} />
          </SelectTrigger>
          <SelectContent>
            {PARAMETER_DATE_RANGE_TOKENS.map((token) => (
              <SelectItem key={token} value={token}>
                {t(`reports.detail.filters.dateRangeToken.${token}`, token)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )
    case 'enum': {
      const options = param.options ?? []
      return (
        <Select
          value={value === undefined || value === null ? undefined : String(value)}
          onValueChange={(next) => {
            const match = options.find((option) => String(optionValue(option)) === next)
            onChange(match === undefined ? next : optionValue(match))
          }}
          disabled={disabled}
        >
          <SelectTrigger id={id} aria-label={ariaLabel}>
            <SelectValue placeholder={t('reports.parameters.choose', 'Choose…')} />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => {
              const raw = optionValue(option)
              const labelKey = typeof option === 'object' ? option.labelKey : undefined
              return (
                <SelectItem key={String(raw)} value={String(raw)}>
                  {labelKey ? t(labelKey, String(raw)) : String(raw)}
                </SelectItem>
              )
            })}
          </SelectContent>
        </Select>
      )
    }
    default:
      return (
        <Input
          id={id}
          aria-label={ariaLabel}
          value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
          onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
          disabled={disabled}
        />
      )
  }
}

export default ParameterValueInput
