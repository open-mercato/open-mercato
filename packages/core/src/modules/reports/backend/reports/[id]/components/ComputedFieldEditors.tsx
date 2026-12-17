"use client"

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { measureAlias, type BucketDef, type FormulaDef, type MeasureExpr } from '@open-mercato/shared/modules/reports/dsl'
import { AUTHORING_LIMITS } from '../../../../data/validators'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import {
  SUMMARY_FORMULA_TYPES,
  claimedAliases,
  computedFieldReferenceCount,
  removeComputedField,
  replaceAliasReferences,
  withExtra,
  type AuthoringDefinition,
} from './authoring-helpers'
import { BucketEditorDialog, type BucketSourceField } from './BucketEditorDialog'
import { FormulaEditorDialog, measureIdentifiers, type FormulaIdentifier } from './FormulaEditorDialog'
import { formulaMoneyCurrency } from '../../../../lib/formula-currency'

export type ComputedKind = 'buckets' | 'formulas' | 'summaryFormulas'

/** Called with the alias of a computed field the author just created. */
export type ComputedCreatedHandler = (alias: string) => void

export type ComputedFieldEditors = {
  definition: AuthoringDefinition
  fields: readonly BucketSourceField[]
  canEdit: boolean
  /** Summary formulas exist for aggregated report types only. */
  supportsSummary: boolean
  measures: MeasureExpr[]
  canAdd: (kind: ComputedKind) => boolean
  /** Opens the editor for a new entry (`editing` null) or an existing one. */
  open: (kind: ComputedKind, editing: BucketDef | FormulaDef | null, onCreated?: ComputedCreatedHandler) => void
  /** Removes the field; when the report still uses it, asks first and then strips every reference. */
  remove: (kind: ComputedKind, alias: string) => Promise<void>
  t: TranslateFn
}

const ComputedFieldEditorsContext = React.createContext<ComputedFieldEditors | null>(null)

/** The computed field editors of the report being authored, or null outside the builder. */
export function useComputedFieldEditors(): ComputedFieldEditors | null {
  return React.useContext(ComputedFieldEditorsContext)
}

type ProviderProps = {
  definition: AuthoringDefinition
  datasetId: string
  /** Dataset + joined fields (sources for buckets, identifiers for formulas). */
  fields: readonly BucketSourceField[]
  canEdit: boolean
  onChange: (next: AuthoringDefinition) => void
  measureLabel: (measure: MeasureExpr) => string
  t: TranslateFn
  children: React.ReactNode
}

type EditorState = { kind: ComputedKind; editing: BucketDef | FormulaDef | null; onCreated?: ComputedCreatedHandler } | null

function definitionMeasures(definition: AuthoringDefinition): MeasureExpr[] {
  if (definition.type === 'grouped' || definition.type === 'chart' || definition.type === 'summary') return definition.measures
  return []
}

const LIMITS: Record<ComputedKind, number> = {
  buckets: AUTHORING_LIMITS.buckets,
  formulas: AUTHORING_LIMITS.formulas,
  summaryFormulas: AUTHORING_LIMITS.summaryFormulas,
}

/**
 * Owns the bucket / formula / summary formula editors so any part of the
 * builder can open them: the Computed section of the field palette, the
 * edit action of a computed chip, and "Add computed field" in a zone's
 * field picker (which then adds the new field to that zone).
 */
export function ComputedFieldEditorsProvider({ definition, datasetId, fields, canEdit, onChange, measureLabel, t, children }: ProviderProps) {
  const buckets = React.useMemo(() => definition.buckets ?? [], [definition.buckets])
  const formulas = React.useMemo(() => definition.formulas ?? [], [definition.formulas])
  const summaryFormulas = React.useMemo(() => definition.summaryFormulas ?? [], [definition.summaryFormulas])
  const measures = definitionMeasures(definition)
  const supportsSummary = SUMMARY_FORMULA_TYPES.has(definition.type)
  const [editor, setEditor] = React.useState<EditorState>(null)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const lists: Record<ComputedKind, ReadonlyArray<{ alias: string }>> = { buckets, formulas, summaryFormulas }

  const bucketSources = React.useMemo(() => {
    const formulaAliases = new Set(formulas.map((formula) => formula.alias))
    const bucketAliases = new Set(buckets.map((bucket) => bucket.alias))
    return fields.filter((field) => !bucketAliases.has(field.key) && (formulaAliases.has(field.key) || field.kind !== 'json'))
  }, [buckets, fields, formulas])
  const rowIdentifiers = React.useMemo<FormulaIdentifier[]>(() => {
    const computed = new Set([...buckets.map((bucket) => bucket.alias), ...formulas.map((formula) => formula.alias)])
    return fields
      .filter((field) => !computed.has(field.key) && field.kind !== 'json')
      .map((field) => ({ name: field.key, label: field.label ?? t(field.labelKey, field.key) }))
  }, [buckets, fields, formulas, t])
  const moneyCurrencyStatus = React.useCallback((expr: string) => {
    const byKey = new Map(fields.map((field) => [field.key, field]))
    return formulaMoneyCurrency(expr, (name) => byKey.get(name)).status
  }, [fields])
  const summaryIdentifiers = React.useMemo(() => measureIdentifiers(measures, measureLabel), [measureLabel, measures])
  const editingSummary = editor?.kind === 'summaryFormulas' ? editor.editing : null
  const editingSummaryIndex = editingSummary ? summaryFormulas.findIndex((entry) => entry.alias === editingSummary.alias) : summaryFormulas.length
  const earlierSummaryAliases = React.useMemo(
    () => summaryFormulas.slice(0, editingSummaryIndex < 0 ? summaryFormulas.length : editingSummaryIndex).map((entry) => entry.alias),
    [editingSummaryIndex, summaryFormulas],
  )

  const taken = (except?: string) => {
    const out = claimedAliases(definition, except)
    for (const measure of measures) out.add(measureAlias(measure))
    return out
  }

  const upsert = <T extends { alias: string }>(kind: ComputedKind, previous: T | null, entry: T) => {
    const list = lists[kind] as readonly T[]
    const index = previous ? list.findIndex((item) => item.alias === previous.alias) : -1
    const nextList = index >= 0 ? list.map((item, i) => (i === index ? entry : item)) : [...list, entry]
    let next = withExtra(definition, kind, nextList as never)
    if (previous && previous.alias !== entry.alias) next = replaceAliasReferences(next, previous.alias, entry.alias)
    onChange(next)
    if (!previous) editor?.onCreated?.(entry.alias)
  }

  const value: ComputedFieldEditors = {
    definition,
    fields,
    canEdit,
    supportsSummary,
    measures,
    canAdd: (kind) => canEdit
      && lists[kind].length < LIMITS[kind]
      && (kind !== 'summaryFormulas' || (supportsSummary && measures.length > 0)),
    open: (kind, editing, onCreated) => setEditor({ kind, editing, onCreated }),
    remove: async (kind, alias) => {
      const references = computedFieldReferenceCount(definition, alias)
      if (references > 0) {
        const entry = lists[kind].find((item) => item.alias === alias) as { alias: string; label?: string } | undefined
        const name = entry?.label || alias
        const confirmed = await confirm({
          title: t('reports.authoring.computed.removeConfirm.title', 'Remove {name}?', { name }),
          text: t('reports.authoring.computed.removeConfirm.text', '{name} is used in {count} places of this report. Removing it also removes it from columns, group keys, measures, sorting, filters and formatting.', { name, count: references }),
          confirmText: t('reports.authoring.computed.removeConfirm.confirm', 'Remove'),
          cancelText: t('reports.authoring.computed.removeConfirm.cancel', 'Cancel'),
          variant: 'destructive',
        })
        if (!confirmed) return
      }
      onChange(removeComputedField(definition, kind, alias))
    },
    t,
  }

  const close = (open: boolean) => { if (!open) setEditor(null) }

  return (
    <ComputedFieldEditorsContext.Provider value={value}>
      {children}
      {ConfirmDialogElement}
      <BucketEditorDialog
        open={editor?.kind === 'buckets'}
        onOpenChange={close}
        initial={editor?.kind === 'buckets' ? (editor.editing as BucketDef | null) : null}
        fields={bucketSources}
        takenAliases={taken(editor?.kind === 'buckets' ? editor.editing?.alias : undefined)}
        onSubmit={(bucket) => upsert('buckets', editor?.editing as BucketDef | null, bucket)}
        t={t}
      />
      <FormulaEditorDialog
        open={editor?.kind === 'formulas'}
        onOpenChange={close}
        initial={editor?.kind === 'formulas' ? (editor.editing as FormulaDef | null) : null}
        scope="row"
        datasetId={datasetId}
        takenAliases={taken(editor?.kind === 'formulas' ? editor.editing?.alias : undefined)}
        identifiers={rowIdentifiers}
        moneyCurrencyStatus={moneyCurrencyStatus}
        onSubmit={(formula) => upsert('formulas', editor?.editing as FormulaDef | null, formula)}
        t={t}
      />
      {supportsSummary ? (
        <FormulaEditorDialog
          open={editor?.kind === 'summaryFormulas'}
          onOpenChange={close}
          initial={editingSummary as FormulaDef | null}
          scope="summary"
          datasetId={datasetId}
          takenAliases={taken(editingSummary?.alias)}
          identifiers={[...summaryIdentifiers, ...earlierSummaryAliases.map((alias) => ({ name: alias, label: alias }))]}
          measures={measures}
          summaryAliases={earlierSummaryAliases}
          onSubmit={(formula) => upsert('summaryFormulas', editingSummary as FormulaDef | null, formula)}
          t={t}
        />
      ) : null}
    </ComputedFieldEditorsContext.Provider>
  )
}
