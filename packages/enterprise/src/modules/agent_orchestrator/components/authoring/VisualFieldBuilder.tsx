"use client"

import * as React from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { VisualFieldRow, VisualFieldType } from './types'
import { nextVisualFieldId } from './schemaValidation'

const FIELD_TYPES: VisualFieldType[] = ['string', 'number', 'integer', 'boolean', 'array', 'object']
const ARRAY_ITEM_TYPES: Array<'string' | 'number' | 'integer' | 'boolean'> = ['string', 'number', 'integer', 'boolean']

type VisualFieldBuilderProps = {
  fields: VisualFieldRow[]
  onChange: (next: VisualFieldRow[]) => void
  depth?: number
  disabled?: boolean
}

export function VisualFieldBuilder({
  fields,
  onChange,
  depth = 1,
  disabled = false,
}: VisualFieldBuilderProps) {
  const t = useT()

  const addField = () => {
    const existing = new Set(fields.map((field) => field.name.trim()))
    let nextIndex = fields.length + 1
    while (existing.has(`field_${nextIndex}`)) {
      nextIndex += 1
    }
    onChange([
      ...fields,
      {
        id: nextVisualFieldId(),
        name: `field_${nextIndex}`,
        type: 'string',
        required: true,
        nullable: false,
        description: '',
      },
    ])
  }

  const updateRow = (id: string, patch: Partial<VisualFieldRow>) => {
    onChange(
      fields.map((row) => {
        if (row.id !== id) return row
        const merged: VisualFieldRow = { ...row, ...patch }
        if (patch.type === 'array' && !merged.itemType) merged.itemType = 'string'
        if (patch.type === 'object' && (!merged.children || merged.children.length === 0)) {
          merged.children = [
            {
              id: nextVisualFieldId(),
              name: 'value',
              type: 'string',
              required: true,
              nullable: false,
            },
          ]
        }
        return merged
      }),
    )
  }

  const removeRow = (id: string) => {
    onChange(fields.filter((row) => row.id !== id))
  }

  const allowedTypes = depth >= 2 ? FIELD_TYPES.filter((ft) => ft !== 'object') : FIELD_TYPES

  return (
    <div className="space-y-3">
      {fields.map((field) => (
        <div
          key={field.id}
          className="space-y-2 rounded-lg border border-border bg-card p-3"
          data-testid={`visual-field-row-${field.name}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="min-w-36 flex-1"
              value={field.name}
              disabled={disabled}
              onChange={(e) => updateRow(field.id, { name: e.target.value })}
              placeholder={t('agent_orchestrator.authoring.outcome.fieldNamePlaceholder', 'field_name')}
              aria-label={t('agent_orchestrator.authoring.outcome.fieldName', 'Field name')}
            />
            <Select
              value={field.type}
              disabled={disabled}
              onValueChange={(value) => updateRow(field.id, { type: value as VisualFieldType })}
            >
              <SelectTrigger className="w-32" aria-label={t('agent_orchestrator.authoring.outcome.fieldType', 'Field type')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {allowedTypes.map((ft) => (
                  <SelectItem key={ft} value={ft}>
                    {ft}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox
                checked={field.required}
                disabled={disabled}
                onCheckedChange={(checked) => updateRow(field.id, { required: checked === true })}
              />
              {t('agent_orchestrator.authoring.outcome.required', 'Required')}
            </label>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox
                checked={field.nullable}
                disabled={disabled}
                onCheckedChange={(checked) => updateRow(field.id, { nullable: checked === true })}
              />
              {t('agent_orchestrator.authoring.outcome.nullable', 'Nullable')}
            </label>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={disabled}
              onClick={() => removeRow(field.id)}
              aria-label={t('agent_orchestrator.authoring.outcome.removeField', 'Remove field')}
            >
              <Trash2 className="size-4 text-muted-foreground" />
            </Button>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              value={field.description ?? ''}
              disabled={disabled}
              onChange={(e) => updateRow(field.id, { description: e.target.value })}
              placeholder={t('agent_orchestrator.authoring.outcome.descriptionPlaceholder', 'Description (optional)')}
            />
            {field.type === 'string' ? (
              <Input
                value={field.enumValues ?? ''}
                disabled={disabled}
                onChange={(e) => updateRow(field.id, { enumValues: e.target.value })}
                placeholder={t('agent_orchestrator.authoring.outcome.enumPlaceholder', 'Enum values (comma-separated)')}
              />
            ) : field.type === 'number' || field.type === 'integer' ? (
              <div className="grid grid-cols-2 gap-2">
                <Input
                  type="number"
                  value={field.minimum ?? ''}
                  disabled={disabled}
                  onChange={(e) => updateRow(field.id, { minimum: e.target.value })}
                  placeholder={t('agent_orchestrator.authoring.outcome.minPlaceholder', 'Min')}
                />
                <Input
                  type="number"
                  value={field.maximum ?? ''}
                  disabled={disabled}
                  onChange={(e) => updateRow(field.id, { maximum: e.target.value })}
                  placeholder={t('agent_orchestrator.authoring.outcome.maxPlaceholder', 'Max')}
                />
              </div>
            ) : field.type === 'array' ? (
              <Select
                value={field.itemType ?? 'string'}
                disabled={disabled}
                onValueChange={(value) =>
                  updateRow(field.id, { itemType: value as 'string' | 'number' | 'integer' | 'boolean' })
                }
              >
                <SelectTrigger aria-label={t('agent_orchestrator.authoring.outcome.arrayItemType', 'Array item type')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ARRAY_ITEM_TYPES.map((it) => (
                    <SelectItem key={it} value={it}>
                      {t('agent_orchestrator.authoring.outcome.itemsOf', 'items: {type}', { type: it })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </div>

          {field.type === 'object' && depth < 2 ? (
            <div className="ml-4 border-l border-border pl-3 pt-1">
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {t('agent_orchestrator.authoring.outcome.nestedFields', 'Nested fields')}
              </p>
              <VisualFieldBuilder
                fields={field.children ?? []}
                onChange={(children) => updateRow(field.id, { children })}
                depth={depth + 1}
                disabled={disabled}
              />
            </div>
          ) : null}
        </div>
      ))}

      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={addField} data-testid="visual-field-add">
        <Plus className="mr-1.5 size-4" />
        {t('agent_orchestrator.authoring.outcome.addField', 'Add field')}
      </Button>
    </div>
  )
}
