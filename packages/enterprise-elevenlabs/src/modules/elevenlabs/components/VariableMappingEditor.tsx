'use client'

import * as React from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { VariableMappingEntry } from './types'

type Row = { name: string; kind: VariableMappingEntry['kind']; source: string }

const VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/

function toRows(mapping: Record<string, VariableMappingEntry>): Row[] {
  return Object.entries(mapping).map(([name, entry]) => ({
    name,
    kind: entry.kind,
    source: entry.kind === 'subject' ? entry.field : entry.kind === 'input' ? entry.path : String(entry.value),
  }))
}

export function rowsToMapping(rows: Row[]): Record<string, VariableMappingEntry> {
  const mapping: Record<string, VariableMappingEntry> = {}
  for (const row of rows) {
    const name = row.name.trim()
    const source = row.source.trim()
    if (!name || !source) continue
    if (row.kind === 'subject') mapping[name] = { kind: 'subject', field: source }
    else if (row.kind === 'input') mapping[name] = { kind: 'input', path: source }
    else mapping[name] = { kind: 'literal', value: source }
  }
  return mapping
}

type Props = {
  value: Record<string, VariableMappingEntry>
  onChange: (next: Record<string, VariableMappingEntry>) => void
  disabled?: boolean
}

/**
 * Maps ElevenLabs dynamic variables to OM data: a field of the conversation subject, a path in the
 * conversation input, or a literal. Secrets never belong here; the server rejects secret-like literals.
 */
export function VariableMappingEditor({ value, onChange, disabled }: Props) {
  const t = useT()
  const [rows, setRows] = React.useState<Row[]>(() => toRows(value))

  const update = (next: Row[]) => {
    setRows(next)
    onChange(rowsToMapping(next))
  }

  const setRow = (index: number, patch: Partial<Row>) => {
    update(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {t('elevenlabs.variables.help', 'Each dynamic variable used in the ElevenLabs prompt can be filled from the conversation subject, the start input, or a fixed value.')}
      </p>
      {rows.map((row, index) => {
        const invalidName = row.name.trim().length > 0 && (!VARIABLE_NAME_PATTERN.test(row.name.trim()) || row.name.trim().startsWith('system__'))
        return (
          <div key={index} className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[1fr_10rem_1fr_auto]">
            <div className="space-y-1">
              <Input
                aria-label={t('elevenlabs.variables.name', 'Variable name')}
                placeholder={t('elevenlabs.variables.namePlaceholder', 'customer_name')}
                value={row.name}
                disabled={disabled}
                aria-invalid={invalidName || undefined}
                onChange={(event) => setRow(index, { name: event.target.value })}
              />
              {invalidName ? (
                <p className="text-xs text-status-error-text">
                  {t('elevenlabs.errors.variableNameInvalid', 'Invalid dynamic variable name.')}
                </p>
              ) : null}
            </div>
            <Select value={row.kind} disabled={disabled} onValueChange={(kind) => setRow(index, { kind: kind as Row['kind'] })}>
              <SelectTrigger aria-label={t('elevenlabs.variables.kind', 'Source')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="subject">{t('elevenlabs.variables.kinds.subject', 'Subject field')}</SelectItem>
                <SelectItem value="input">{t('elevenlabs.variables.kinds.input', 'Start input')}</SelectItem>
                <SelectItem value="literal">{t('elevenlabs.variables.kinds.literal', 'Fixed value')}</SelectItem>
              </SelectContent>
            </Select>
            <Input
              aria-label={t('elevenlabs.variables.source', 'Field, path or value')}
              placeholder={
                row.kind === 'literal'
                  ? t('elevenlabs.variables.literalPlaceholder', 'Value')
                  : t('elevenlabs.variables.pathPlaceholder', 'display_name')
              }
              value={row.source}
              disabled={disabled}
              onChange={(event) => setRow(index, { source: event.target.value })}
            />
            <IconButton
              type="button"
              variant="ghost"
              aria-label={t('elevenlabs.variables.remove', 'Remove variable')}
              disabled={disabled}
              onClick={() => update(rows.filter((_row, rowIndex) => rowIndex !== index))}
            >
              <Trash2 className="size-4" />
            </IconButton>
          </div>
        )
      })}
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={() => update([...rows, { name: '', kind: 'subject', source: '' }])}
      >
        <Plus className="size-4" />
        {t('elevenlabs.variables.add', 'Add variable')}
      </Button>
    </div>
  )
}

export default VariableMappingEditor
