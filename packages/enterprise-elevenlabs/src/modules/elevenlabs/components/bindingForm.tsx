'use client'

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { CrudField, CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { ToolSelector } from './ToolSelector'
import { VariableMappingEditor } from './VariableMappingEditor'
import type { VariableMappingEntry } from './types'

export type BindingFormValues = {
  id?: string
  updatedAt?: string
  name: string
  key: string
  maxDurationSeconds: number | string
  ringTimeoutSeconds: number | string
  writeSubjectNote: boolean
  allowedTools: string[]
  variableMapping: Record<string, VariableMappingEntry>
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function asMapping(value: unknown): Record<string, VariableMappingEntry> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, VariableMappingEntry>) : {}
}

export function toPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

type Options = { keyEditable: boolean; maxDurationHint?: number | null }

export function buildBindingFields(t: TranslateFn, options: Options): CrudField[] {
  return [
    { id: 'name', type: 'text', label: t('elevenlabs.binding.fields.name', 'Name'), required: true },
    {
      id: 'key',
      type: 'text',
      label: t('elevenlabs.binding.fields.key', 'Key'),
      description: t('elevenlabs.binding.fields.keyHelp', 'Lowercase letters, digits, "-" and "_". Cannot be changed later.'),
      required: options.keyEditable,
      readOnly: !options.keyEditable,
      disabled: !options.keyEditable,
    },
    {
      id: 'maxDurationSeconds',
      type: 'number',
      label: t('elevenlabs.binding.fields.maxDuration', 'Max call duration (seconds)'),
      description: options.maxDurationHint
        ? t('elevenlabs.binding.fields.maxDurationHint', 'The ElevenLabs agent allows up to {count} seconds.', { count: options.maxDurationHint })
        : undefined,
      layout: 'half',
    },
    {
      id: 'ringTimeoutSeconds',
      type: 'number',
      label: t('elevenlabs.binding.fields.ringTimeout', 'Ring timeout (seconds)'),
      description: t('elevenlabs.binding.fields.ringTimeoutHelp', 'How long the invitee has to answer before the call is missed.'),
      layout: 'half',
    },
    {
      id: 'writeSubjectNote',
      type: 'checkbox',
      label: t('elevenlabs.binding.fields.writeSubjectNote', 'Add a call summary note to the customer'),
      description: t(
        'elevenlabs.binding.fields.writeSubjectNoteHelp',
        'When the call ends, post its outcome, summary and collected data as a note on the customer person or company the call is about.',
      ),
    },
    {
      id: 'allowedTools',
      type: 'custom',
      label: t('elevenlabs.binding.fields.tools', 'Allowed tools'),
      component: ({ value, setValue, disabled }) => (
        <ToolSelector value={asStringArray(value)} onChange={(next) => setValue(next)} disabled={disabled} />
      ),
    },
    {
      id: 'variableMapping',
      type: 'custom',
      label: t('elevenlabs.binding.fields.variables', 'Dynamic variables'),
      component: ({ value, setValue, disabled }) => (
        <VariableMappingEditor value={asMapping(value)} onChange={(next) => setValue(next)} disabled={disabled} />
      ),
    },
  ]
}

export function buildBindingGroups(t: TranslateFn): CrudFormGroup[] {
  return [
    {
      id: 'settings',
      title: t('elevenlabs.binding.groups.settings', 'Settings'),
      fields: ['name', 'key', 'maxDurationSeconds', 'ringTimeoutSeconds', 'writeSubjectNote'],
    },
    { id: 'tools', title: t('elevenlabs.binding.groups.tools', 'Tools'), fields: ['allowedTools'] },
    { id: 'variables', title: t('elevenlabs.binding.groups.variables', 'Dynamic variables'), fields: ['variableMapping'] },
  ]
}

export function toBindingPayload(values: BindingFormValues) {
  return {
    name: String(values.name ?? '').trim(),
    maxDurationSeconds: toPositiveInt(values.maxDurationSeconds),
    ringTimeoutSeconds: toPositiveInt(values.ringTimeoutSeconds),
    writeSubjectNote: values.writeSubjectNote !== false,
    allowedTools: asStringArray(values.allowedTools),
    variableMapping: asMapping(values.variableMapping),
  }
}

export function slugifyBindingKey(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug.length >= 2 ? slug : ''
}
