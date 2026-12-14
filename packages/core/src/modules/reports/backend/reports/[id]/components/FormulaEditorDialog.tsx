"use client"

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { FormulaDef, FormulaKind, MeasureExpr } from '@open-mercato/shared/modules/reports/dsl'
import { measureAlias } from '@open-mercato/shared/modules/reports/dsl'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  FORMULA_KINDS,
  buildFormulaValidateBody,
  emptyFormulaDraft,
  formulaFromDraft,
  readFormulaValidation,
  type FormulaDraft,
  type FormulaValidation,
} from './authoring-helpers'

export const FORMULA_VALIDATE_DEBOUNCE_MS = 400

export type FormulaIdentifier = { name: string; label: string }

/** Submit on Cmd/Ctrl+Enter inside an editor dialog (Escape is handled by the dialog). */
export function submitOnModEnter(submit: () => void): (event: React.KeyboardEvent) => void {
  return (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      submit()
    }
  }
}

/** Debounced server validation of a formula expression. */
export function useFormulaValidation(args: {
  enabled: boolean
  datasetId: string
  expr: string
  scope: 'row' | 'summary'
  kind: FormulaKind
  measures?: readonly MeasureExpr[]
  summaryAliases?: readonly string[]
  t: TranslateFn
}): FormulaValidation {
  const { enabled, datasetId, expr, scope, kind, measures, summaryAliases, t } = args
  const [state, setState] = React.useState<FormulaValidation>({ status: 'idle' })
  const body = React.useMemo(
    () => JSON.stringify(buildFormulaValidateBody({ datasetId, expr: expr.trim(), scope, kind, measures, summaryAliases })),
    [datasetId, expr, kind, measures, scope, summaryAliases],
  )
  const tRef = React.useRef(t)
  tRef.current = t
  React.useEffect(() => {
    if (!enabled || !expr.trim() || !datasetId) {
      setState({ status: 'idle' })
      return
    }
    setState({ status: 'checking' })
    let active = true
    const controller = new AbortController()
    const handle = setTimeout(async () => {
      const fallback = tRef.current('reports.authoring.formula.validateFailed', 'The formula could not be checked.')
      try {
        const call = await apiCall<unknown>('/api/reports/formulas/validate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: controller.signal,
        })
        if (!active) return
        setState(readFormulaValidation(call.ok, call.result, fallback))
      } catch {
        if (active && !controller.signal.aborted) setState({ status: 'invalid', message: fallback })
      }
    }, FORMULA_VALIDATE_DEBOUNCE_MS)
    return () => {
      active = false
      clearTimeout(handle)
      controller.abort()
    }
  }, [body, datasetId, enabled, expr])
  return state
}

type FormulaEditorDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Formula being edited; `null` adds a new one. */
  initial: FormulaDef | null
  scope: 'row' | 'summary'
  datasetId: string
  /** Aliases already used by other computed columns. */
  takenAliases: ReadonlySet<string>
  /** Identifiers the expression may reference (fields for row scope, measure aliases for summary scope). */
  identifiers: readonly FormulaIdentifier[]
  measures?: readonly MeasureExpr[]
  summaryAliases?: readonly string[]
  /** Currency a `money` expression would inherit; `mixed` shows a hint that it is shown without a symbol. */
  moneyCurrencyStatus?: (expr: string) => 'single' | 'mixed' | 'none'
  onSubmit: (formula: FormulaDef) => void
  t: TranslateFn
}

export function FormulaEditorDialog({
  open,
  onOpenChange,
  initial,
  scope,
  datasetId,
  takenAliases,
  identifiers,
  measures,
  summaryAliases,
  moneyCurrencyStatus,
  onSubmit,
  t,
}: FormulaEditorDialogProps) {
  const [draft, setDraft] = React.useState<FormulaDraft>(emptyFormulaDraft())
  React.useEffect(() => {
    if (!open) return
    setDraft(initial
      ? { alias: initial.alias, label: initial.label ?? '', kind: initial.kind, expr: initial.expr }
      : emptyFormulaDraft())
  }, [initial, open])
  const exprRef = React.useRef<HTMLTextAreaElement | null>(null)

  const validation = useFormulaValidation({
    enabled: open,
    datasetId,
    expr: draft.expr,
    scope,
    kind: draft.kind,
    measures,
    summaryAliases,
    t,
  })
  const local = formulaFromDraft(draft, takenAliases)
  const canSubmit = local.ok && validation.status === 'valid'

  const submit = () => {
    if (!local.ok || validation.status !== 'valid') return
    onSubmit(local.formula)
    onOpenChange(false)
  }

  const insertIdentifier = (name: string) => {
    const node = exprRef.current
    const start = node?.selectionStart ?? draft.expr.length
    const end = node?.selectionEnd ?? draft.expr.length
    const nextExpr = `${draft.expr.slice(0, start)}${name}${draft.expr.slice(end)}`
    setDraft((prev) => ({ ...prev, expr: nextExpr }))
  }

  const mixedCurrency = draft.kind === 'money' && draft.expr.trim().length > 0 && moneyCurrencyStatus?.(draft.expr) === 'mixed'

  const aliasIssue = !local.ok && local.issue.startsWith('alias') && draft.alias.length > 0
    ? t(`reports.authoring.formula.issue.${local.issue}`, local.issue)
    : null

  const title = scope === 'summary'
    ? t('reports.authoring.summaryFormula.title', 'Summary formula')
    : t('reports.authoring.formula.title', 'Formula column')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" onKeyDown={submitOnModEnter(submit)} data-testid="reports-formula-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {scope === 'summary'
              ? t('reports.authoring.summaryFormula.hint', 'Computed after aggregation from measure aliases, e.g. sum_margin / sum_revenue.')
              : t('reports.authoring.formula.hint', 'Computed per row from dataset fields. Supports + - * /, comparisons, AND / OR / NOT, IF, ROUND, ABS, COALESCE, DATE_DIFF and TODAY().')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.computed.alias', 'Alias')}</span>
              <Input
                value={draft.alias}
                onChange={(event) => setDraft((prev) => ({ ...prev, alias: event.target.value }))}
                className="font-mono text-sm"
                aria-invalid={!!aliasIssue}
                data-testid="reports-formula-alias"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.computed.label', 'Label')}</span>
              <Input
                value={draft.label}
                onChange={(event) => setDraft((prev) => ({ ...prev, label: event.target.value }))}
                data-testid="reports-formula-label"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.formula.kind', 'Result type')}</span>
              <select
                value={draft.kind}
                onChange={(event) => setDraft((prev) => ({ ...prev, kind: event.target.value as FormulaKind }))}
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                data-testid="reports-formula-kind"
              >
                {FORMULA_KINDS.map((kind) => (
                  <option key={kind} value={kind}>{t(`reports.authoring.formula.kinds.${kind}`, kind)}</option>
                ))}
              </select>
            </label>
          </div>
          {aliasIssue ? <p className="text-xs text-status-error-text">{aliasIssue}</p> : null}
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.formula.expr', 'Expression')}</span>
            <Textarea
              ref={exprRef}
              value={draft.expr}
              onChange={(event) => setDraft((prev) => ({ ...prev, expr: event.target.value }))}
              rows={3}
              className={cn('font-mono text-sm', validation.status === 'invalid' ? 'border-status-error-border' : '')}
              aria-invalid={validation.status === 'invalid'}
              data-testid="reports-formula-expr"
            />
          </label>
          <p
            className={cn(
              'text-xs',
              validation.status === 'invalid' ? 'text-status-error-text' : validation.status === 'valid' ? 'text-status-success-text' : 'text-muted-foreground',
            )}
            role={validation.status === 'invalid' ? 'alert' : undefined}
            data-testid="reports-formula-status"
          >
            {validation.status === 'checking'
              ? t('reports.authoring.formula.checking', 'Checking…')
              : validation.status === 'valid'
                ? t('reports.authoring.formula.valid', 'Valid formula ({type}).', { type: validation.type })
                : validation.status === 'invalid'
                  ? validation.position !== undefined
                    ? t('reports.authoring.formula.invalidAt', '{message} (at character {position})', { message: validation.message, position: validation.position + 1 })
                    : validation.message
                  : t('reports.authoring.formula.empty', 'Type an expression to check it.')}
          </p>
          {mixedCurrency ? (
            <p className="text-xs text-muted-foreground" data-testid="reports-formula-mixed-currency">
              {t('reports.authoring.formula.mixedCurrency', 'Mixed currencies: shown without a symbol.')}
            </p>
          ) : null}
          {identifiers.length > 0 ? (
            <div className="space-y-1">
              <span className="text-xs font-medium text-muted-foreground">
                {scope === 'summary'
                  ? t('reports.authoring.formula.insertMeasure', 'Insert a measure')
                  : t('reports.authoring.formula.insertField', 'Insert a field')}
              </span>
              <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
                {identifiers.map((identifier) => (
                  <button
                    key={identifier.name}
                    type="button"
                    className="rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-xs hover:bg-muted"
                    title={identifier.label}
                    onClick={() => insertIdentifier(identifier.name)}
                  >
                    {identifier.name}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.authoring.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={submit} disabled={!canSubmit} data-testid="reports-formula-submit">
            {initial ? t('reports.authoring.update', 'Update') : t('reports.authoring.add', 'Add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Summary-scope identifiers: measure aliases of the definition. */
export function measureIdentifiers(measures: readonly MeasureExpr[], label: (measure: MeasureExpr) => string): FormulaIdentifier[] {
  return measures.map((measure) => ({ name: measureAlias(measure), label: label(measure) }))
}
