"use client"

import * as React from 'react'
import { cn } from '@open-mercato/shared/lib/utils'
import { Plus, Save, Target, Trash2 } from 'lucide-react'
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from '@open-mercato/ui/primitives/drawer'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectTriggerLeading, SelectValue } from '@open-mercato/ui/primitives/select'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  defaultKpi,
  KPI_INDICATOR_META,
  KPI_INDICATORS,
  VALUE_MODEL_KINDS,
  type KpiIndicator,
  type KpiStatistic,
  type ProcessKpiDefinition,
  type ProcessValueModel,
  type ValueModelKind,
} from '../../lib/processes/kpis/indicators'
import { EDITOR_UNIT_SUFFIX, fromEditorUnit, toEditorUnit } from './kpiFormat'

const LABEL_SPAN: Record<number, string> = { 1: 'sm:col-span-1', 2: 'sm:col-span-2' }

export type ProcessGoalDraft = {
  goal: string | null
  kpis: ProcessKpiDefinition[]
  valueModel: ProcessValueModel | null
}

type Props = {
  open: boolean
  initial: ProcessGoalDraft
  busy: boolean
  onOpenChange: (open: boolean) => void
  onSave: (draft: ProcessGoalDraft) => void | Promise<void>
}

type KpiRowDraft = {
  id: string
  indicator: KpiIndicator
  label: string
  target: string
  warnAt: string
  statistic: KpiStatistic | ''
  slaHours: string
}

function toRow(kpi: ProcessKpiDefinition): KpiRowDraft {
  const unit = KPI_INDICATOR_META[kpi.indicator].unit
  return {
    id: kpi.id,
    indicator: kpi.indicator,
    label: kpi.label ?? '',
    target: String(toEditorUnit(unit, kpi.target) ?? ''),
    warnAt: kpi.warnAt == null ? '' : String(toEditorUnit(unit, kpi.warnAt) ?? ''),
    statistic: kpi.statistic ?? '',
    slaHours: kpi.slaHours == null ? '' : String(kpi.slaHours),
  }
}

function parseNumber(raw: string): number | null {
  const trimmed = raw.trim().replace(',', '.')
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

function nextKpiId(rows: readonly KpiRowDraft[], indicator: KpiIndicator): string {
  let index = 1
  let candidate = indicator
  while (rows.some((row) => row.id === candidate)) {
    index += 1
    candidate = `${indicator}_${index}` as KpiIndicator
  }
  return candidate
}

export function ProcessGoalEditor({ open, initial, busy, onOpenChange, onSave }: Props) {
  const t = useT()
  const [goal, setGoal] = React.useState(initial.goal ?? '')
  const [rows, setRows] = React.useState<KpiRowDraft[]>(initial.kpis.map(toRow))
  const [valueKind, setValueKind] = React.useState<ValueModelKind>(initial.valueModel?.kind ?? 'none')
  const [amount, setAmount] = React.useState(initial.valueModel?.amountMinor != null ? String(initial.valueModel.amountMinor / 100) : '')
  const [percent, setPercent] = React.useState(initial.valueModel?.percent != null ? String(initial.valueModel.percent) : '')
  const [currency, setCurrency] = React.useState(initial.valueModel?.currency ?? '')
  const [valueLabel, setValueLabel] = React.useState(initial.valueModel?.label ?? '')
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    setGoal(initial.goal ?? '')
    setRows(initial.kpis.map(toRow))
    setValueKind(initial.valueModel?.kind ?? 'none')
    setAmount(initial.valueModel?.amountMinor != null ? String(initial.valueModel.amountMinor / 100) : '')
    setPercent(initial.valueModel?.percent != null ? String(initial.valueModel.percent) : '')
    setCurrency(initial.valueModel?.currency ?? '')
    setValueLabel(initial.valueModel?.label ?? '')
    setError(null)
  }, [open, initial])

  const updateRow = (index: number, patch: Partial<KpiRowDraft>) =>
    setRows((current) => current.map((row, position) => (position === index ? { ...row, ...patch } : row)))

  const addKpi = (indicator: KpiIndicator) =>
    setRows((current) => [...current, toRow(defaultKpi(indicator, nextKpiId(current, indicator)))])

  const build = (): ProcessGoalDraft | null => {
    const kpis: ProcessKpiDefinition[] = []
    for (const row of rows) {
      const meta = KPI_INDICATOR_META[row.indicator]
      const target = parseNumber(row.target)
      if (target == null || target < 0) {
        setError(t('agent_orchestrator.kpi.errors.target'))
        return null
      }
      const warnAt = parseNumber(row.warnAt)
      const slaHours = parseNumber(row.slaHours)
      kpis.push({
        id: row.id,
        indicator: row.indicator,
        label: row.label.trim() || null,
        target: fromEditorUnit(meta.unit, target),
        warnAt: warnAt == null ? null : fromEditorUnit(meta.unit, warnAt),
        statistic: meta.statistics.length && row.statistic ? row.statistic : null,
        slaHours: meta.usesSlaHours ? slaHours : null,
      })
    }
    let valueModel: ProcessValueModel | null = null
    if (valueKind !== 'none') {
      const amountValue = parseNumber(amount)
      const percentValue = parseNumber(percent)
      if (valueKind === 'fixed_per_case' && amountValue == null) {
        setError(t('agent_orchestrator.kpi.errors.amountRequired'))
        return null
      }
      if (valueKind === 'percent_of_subject' && percentValue == null) {
        setError(t('agent_orchestrator.kpi.errors.percentRequired'))
        return null
      }
      valueModel = {
        kind: valueKind,
        amountMinor: valueKind === 'fixed_per_case' && amountValue != null ? Math.round(amountValue * 100) : null,
        percent: valueKind === 'percent_of_subject' ? percentValue : null,
        currency: currency.trim() ? currency.trim().toUpperCase() : null,
        label: valueLabel.trim() || null,
      }
    }
    setError(null)
    return { goal: goal.trim() || null, kpis, valueModel }
  }

  const submit = () => {
    if (busy) return
    const draft = build()
    if (draft) void onSave(draft)
  }

  const unusedIndicators = KPI_INDICATORS.filter((indicator) => !rows.some((row) => row.indicator === indicator))

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        side="right"
        className="max-w-3xl"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            submit()
          }
        }}
      >
        <DrawerHeader leading={<Target className="size-5" />}>
          <DrawerTitle>{t('agent_orchestrator.kpi.editor.title')}</DrawerTitle>
          <DrawerDescription>{t('agent_orchestrator.kpi.editor.description')}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="space-y-6">
          <section className="space-y-2">
            <Label htmlFor="process-goal">{t('agent_orchestrator.kpi.editor.goal')}</Label>
            <Textarea
              id="process-goal"
              value={goal}
              rows={3}
              maxLength={2000}
              placeholder={t('agent_orchestrator.kpi.editor.goalPlaceholder')}
              onChange={(event) => setGoal(event.target.value)}
            />
          </section>

          <section className="space-y-3">
            <SectionHeader title={t('agent_orchestrator.kpi.editor.value')} />
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.kpi.editor.valueHelp')}</p>
            <Select value={valueKind} onValueChange={(value) => setValueKind(value as ValueModelKind)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {VALUE_MODEL_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>{t(`agent_orchestrator.kpi.valueKind.${kind}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {valueKind !== 'none' ? (
              <div className="grid grid-cols-2 gap-3">
                {valueKind === 'fixed_per_case' ? (
                  <div className="space-y-1">
                    <Label htmlFor="value-amount">{t('agent_orchestrator.kpi.editor.amount')}</Label>
                    <Input id="value-amount" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
                  </div>
                ) : null}
                {valueKind === 'percent_of_subject' ? (
                  <div className="space-y-1">
                    <Label htmlFor="value-percent">{t('agent_orchestrator.kpi.editor.percent')}</Label>
                    <Input id="value-percent" inputMode="decimal" value={percent} onChange={(event) => setPercent(event.target.value)} />
                  </div>
                ) : null}
                <div className="space-y-1">
                  <Label htmlFor="value-currency">{t('agent_orchestrator.kpi.editor.currency')}</Label>
                  <Input id="value-currency" maxLength={3} placeholder="PLN" value={currency} onChange={(event) => setCurrency(event.target.value)} />
                </div>
                <div className="col-span-2 space-y-1">
                  <Label htmlFor="value-label">{t('agent_orchestrator.kpi.editor.valueLabel')}</Label>
                  <Input id="value-label" maxLength={120} placeholder={t('agent_orchestrator.kpi.editor.valueLabelPlaceholder')} value={valueLabel} onChange={(event) => setValueLabel(event.target.value)} />
                </div>
              </div>
            ) : null}
          </section>

          <section className="space-y-3">
            <SectionHeader title={t('agent_orchestrator.kpi.editor.kpis')} count={rows.length} />
            {rows.map((row, index) => {
              const meta = KPI_INDICATOR_META[row.indicator]
              const suffix = EDITOR_UNIT_SUFFIX[meta.unit]
              const usedColumns = 2 + (meta.statistics.length ? 1 : 0) + (meta.usesSlaHours ? 1 : 0)
              return (
                <div key={row.id} className="space-y-3 rounded-lg border border-border p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">{t(`agent_orchestrator.kpi.indicator.${row.indicator}`)}</p>
                      <p className="text-xs text-muted-foreground">{t(`agent_orchestrator.kpi.indicatorHelp.${row.indicator}`)}</p>
                    </div>
                    <Button type="button" variant="ghost" size="sm" aria-label={t('agent_orchestrator.kpi.editor.remove')} onClick={() => setRows((current) => current.filter((_, position) => position !== index))}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-4">
                    <div className="space-y-1">
                      <Label htmlFor={`${row.id}-target`}>
                        {t(meta.direction === 'max' ? 'agent_orchestrator.kpi.editor.targetMin' : 'agent_orchestrator.kpi.editor.targetMax')}{suffix ? ` (${suffix})` : ''}
                      </Label>
                      <Input id={`${row.id}-target`} inputMode="decimal" value={row.target} onChange={(event) => updateRow(index, { target: event.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${row.id}-warn`}>{t('agent_orchestrator.kpi.editor.warnAt')}{suffix ? ` (${suffix})` : ''}</Label>
                      <Input id={`${row.id}-warn`} inputMode="decimal" value={row.warnAt} onChange={(event) => updateRow(index, { warnAt: event.target.value })} />
                    </div>
                    {meta.statistics.length ? (
                      <div className="space-y-1">
                        <Label>{t('agent_orchestrator.kpi.editor.statistic')}</Label>
                        <Select value={row.statistic || meta.defaultStatistic || 'avg'} onValueChange={(value) => updateRow(index, { statistic: value as KpiStatistic })}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {meta.statistics.map((statistic) => (
                              <SelectItem key={statistic} value={statistic}>{t(`agent_orchestrator.kpi.statistic.${statistic}`)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                    {meta.usesSlaHours ? (
                      <div className="space-y-1">
                        <Label htmlFor={`${row.id}-sla`}>{t('agent_orchestrator.kpi.editor.slaHours')}</Label>
                        <Input id={`${row.id}-sla`} inputMode="decimal" value={row.slaHours} onChange={(event) => updateRow(index, { slaHours: event.target.value })} />
                      </div>
                    ) : null}
                    <div className={cn('col-span-2 space-y-1', LABEL_SPAN[4 - usedColumns] ?? 'sm:col-span-4')}>
                      <Label htmlFor={`${row.id}-label`}>{t('agent_orchestrator.kpi.editor.label')}</Label>
                      <Input id={`${row.id}-label`} maxLength={120} value={row.label} placeholder={t(`agent_orchestrator.kpi.indicator.${row.indicator}`)} onChange={(event) => updateRow(index, { label: event.target.value })} />
                    </div>
                  </div>
                </div>
              )
            })}
            {unusedIndicators.length > 0 ? (
              <Select value="" onValueChange={(value) => addKpi(value as KpiIndicator)}>
                <SelectTrigger>
                  <SelectTriggerLeading>
                    <Plus className="size-4 text-muted-foreground" />
                  </SelectTriggerLeading>
                  <span className="text-muted-foreground">{t('agent_orchestrator.kpi.editor.add')}</span>
                </SelectTrigger>
                <SelectContent>
                  {unusedIndicators.map((indicator) => (
                    <SelectItem key={indicator} value={indicator}>{t(`agent_orchestrator.kpi.indicator.${indicator}`)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </section>
          {error ? <p className="text-sm text-status-error-text">{error}</p> : null}
        </DrawerBody>
        <DrawerFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('agent_orchestrator.kpi.editor.cancel')}
          </Button>
          <Button type="button" onClick={submit} disabled={busy}>
            <Save className="mr-2 size-4" />
            {t('agent_orchestrator.kpi.editor.save')}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

export default ProcessGoalEditor
