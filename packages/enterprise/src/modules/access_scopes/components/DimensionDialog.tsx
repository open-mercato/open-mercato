"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX, type AccessScopeDimensionItem } from '../data/validators'
import { compareCodeUnits } from '../lib/resolution'

export type DimensionFormValues = {
  code: string
  label: string
  valueSource: 'dictionary' | 'text'
  dictionaryId: string | null
  multiValue: boolean
}

type DictionaryOption = { id: string; name: string }

export type DimensionDialogProps = {
  open: boolean
  dimension: AccessScopeDimensionItem | null
  isSaving: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (values: DimensionFormValues) => void
}

export function initialDimensionValues(dimension: AccessScopeDimensionItem | null): DimensionFormValues {
  if (!dimension) {
    return { code: ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX, label: '', valueSource: 'dictionary', dictionaryId: null, multiValue: true }
  }
  return {
    code: dimension.code,
    label: dimension.label ?? '',
    valueSource: dimension.valueSource === 'text' ? 'text' : 'dictionary',
    dictionaryId: dimension.dictionaryId,
    multiValue: dimension.multiValue,
  }
}

function readDictionaries(value: unknown): DictionaryOption[] {
  const items = value && typeof value === 'object' ? (value as { items?: unknown }).items : null
  if (!Array.isArray(items)) return []
  return items
    .map((item) => {
      const record = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      const id = typeof record.id === 'string' ? record.id : ''
      const name = typeof record.name === 'string' && record.name.length > 0 ? record.name : id
      return id ? { id, name } : null
    })
    .filter((item): item is DictionaryOption => item !== null)
    .sort((left, right) => compareCodeUnits(left.name, right.name) || compareCodeUnits(left.id, right.id))
}

export function DimensionDialog({ open, dimension, isSaving, onOpenChange, onSubmit }: DimensionDialogProps) {
  const t = useT()
  const [values, setValues] = React.useState<DimensionFormValues>(() => initialDimensionValues(dimension))
  const [dictionaries, setDictionaries] = React.useState<DictionaryOption[]>([])
  const isEdit = dimension !== null

  React.useEffect(() => {
    if (open) setValues(initialDimensionValues(dimension))
  }, [dimension, open])

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    void apiCall('/api/dictionaries').then((response) => {
      if (!cancelled) setDictionaries(response.ok ? readDictionaries(response.result) : [])
    })
    return () => {
      cancelled = true
    }
  }, [open])

  const canSubmit = !isSaving
    && values.label.trim().length > 0
    && values.code.trim().length > ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX.length
    && (values.valueSource === 'text' || Boolean(values.dictionaryId))

  const submit = React.useCallback(() => {
    if (!canSubmit) return
    onSubmit({ ...values, code: values.code.trim(), label: values.label.trim(), dictionaryId: values.valueSource === 'dictionary' ? values.dictionaryId : null })
  }, [canSubmit, onSubmit, values])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!isSaving) onOpenChange(next) }}>
      <DialogContent
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            submit()
          }
        }}
        data-testid="access-scope-dimension-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {isEdit
              ? t('access_scopes.dimensions.dialog.editTitle', 'Edit dimension')
              : t('access_scopes.dimensions.dialog.createTitle', 'New dimension')}
          </DialogTitle>
          <DialogDescription>
            {t('access_scopes.dimensions.dialog.description', 'Admin-defined dimensions can be used in grant restrictions. Custom code reads them; they are not enforced automatically.')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="access-scope-dimension-code">{t('access_scopes.dimensions.fields.code', 'Code')}</Label>
            <Input
              id="access-scope-dimension-code"
              value={values.code}
              onChange={(event) => {
                const code = event.target.value
                setValues((current) => ({ ...current, code }))
              }}
              disabled={isEdit || isSaving}
            />
            <p className="text-xs text-muted-foreground">
              {t('access_scopes.dimensions.fields.codeHint', 'Starts with "custom.", for example custom.region. The code cannot be changed later.')}
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="access-scope-dimension-label">{t('access_scopes.dimensions.fields.label', 'Name')}</Label>
            <Input
              id="access-scope-dimension-label"
              value={values.label}
              onChange={(event) => {
                const label = event.target.value
                setValues((current) => ({ ...current, label }))
              }}
              disabled={isSaving}
            />
          </div>
          <div className="space-y-1">
            <Label>{t('access_scopes.dimensions.fields.valueSource', 'Values come from')}</Label>
            <SegmentedControl
              size="sm"
              value={values.valueSource}
              onValueChange={(next) => setValues((current) => ({ ...current, valueSource: next === 'text' ? 'text' : 'dictionary' }))}
              disabled={isSaving}
              aria-label={t('access_scopes.dimensions.fields.valueSource', 'Values come from')}
            >
              <SegmentedControlItem value="dictionary">{t('access_scopes.dimensions.valueSource.dictionary', 'Dictionary')}</SegmentedControlItem>
              <SegmentedControlItem value="text">{t('access_scopes.dimensions.valueSource.text', 'Free text')}</SegmentedControlItem>
            </SegmentedControl>
          </div>
          {values.valueSource === 'dictionary' ? (
            <div className="space-y-1">
              <Label>{t('access_scopes.dimensions.fields.dictionary', 'Dictionary')}</Label>
              <Select
                value={values.dictionaryId ?? ''}
                onValueChange={(dictionaryId) => setValues((current) => ({ ...current, dictionaryId: dictionaryId || null }))}
                disabled={isSaving}
              >
                <SelectTrigger aria-label={t('access_scopes.dimensions.fields.dictionary', 'Dictionary')}>
                  <SelectValue placeholder={t('access_scopes.dimensions.fields.dictionaryPlaceholder', 'Choose a dictionary')} />
                </SelectTrigger>
                <SelectContent>
                  {dictionaries.map((dictionary) => (
                    <SelectItem key={dictionary.id} value={dictionary.id}>{dictionary.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <SwitchField
            label={t('access_scopes.dimensions.fields.multiValue', 'Records can carry several values')}
            checked={values.multiValue}
            onCheckedChange={(checked) => setValues((current) => ({ ...current, multiValue: checked === true }))}
            disabled={isSaving}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
              {t('access_scopes.dimensions.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {t('access_scopes.dimensions.dialog.save', 'Save dimension')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default DimensionDialog
