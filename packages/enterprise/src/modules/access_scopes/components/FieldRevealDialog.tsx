"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Radio, RadioGroup } from '@open-mercato/ui/primitives/radio'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { AccessScopeFieldRevealResponse } from '../data/validators'
import { compareCodeUnits } from '../lib/resolution'

export const FIELD_REVEAL_API = '/api/access_scopes/fields/reveal'

export type ProtectedField = { key: string; level: 'masked' | 'hidden' }

function snakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`)
}

/** Masked or hidden fields of a record from its `_access.fields`, one entry per field (camelCase and column keys merged). */
export function readProtectedFields(record: unknown): ProtectedField[] {
  if (!record || typeof record !== 'object') return []
  const meta = (record as Record<string, unknown>)[RECORD_ACCESS_META_KEY]
  if (!meta || typeof meta !== 'object') return []
  const fields = (meta as { fields?: unknown }).fields
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return []
  const byField = new Map<string, ProtectedField>()
  for (const [key, level] of Object.entries(fields as Record<string, unknown>)) {
    if (level !== 'masked' && level !== 'hidden') continue
    const normalized = key.startsWith('cf') ? key.replace(/^cf[:_]/, 'cf_') : snakeCase(key)
    const existing = byField.get(normalized)
    if (!existing || (existing.level === 'masked' && level === 'hidden')) byField.set(normalized, { key: normalized, level })
  }
  return [...byField.values()].sort((left, right) => compareCodeUnits(left.key, right.key))
}

type RevealMutationContext = {
  retryLastMutation: () => Promise<boolean>
  entityId: string
  recordId: string
}

type RevealState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'revealed'; value: unknown }
  | { status: 'error'; message: string }

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export type FieldRevealDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  entityId: string
  recordId: string
  fields: ProtectedField[]
  fieldLabel?: (key: string) => string
}

export function FieldRevealDialog({ open, onOpenChange, entityId, recordId, fields, fieldLabel }: FieldRevealDialogProps) {
  const t = useT()
  const [selected, setSelected] = React.useState<string | null>(fields[0]?.key ?? null)
  const [states, setStates] = React.useState<Record<string, RevealState>>({})
  const resetEpochRef = React.useRef(0)
  const fieldSeqRef = React.useRef<Record<string, number>>({})
  const { runMutation, retryLastMutation } = useGuardedMutation<RevealMutationContext>({
    contextId: `access_scopes.field-reveal:${recordId}`,
  })
  const fieldsSignature = fields.map((field) => `${field.key}:${field.level}`).join('|')

  React.useEffect(() => {
    resetEpochRef.current += 1
    fieldSeqRef.current = {}
    setStates({})
    setSelected((current) => (current && fields.some((field) => field.key === current) ? current : (fields[0]?.key ?? null)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityId, recordId, fieldsSignature])

  React.useEffect(() => {
    if (!open) {
      resetEpochRef.current += 1
      fieldSeqRef.current = {}
      setStates({})
    }
  }, [open])

  const reveal = React.useCallback(async (field: string | null) => {
    if (!field || !open) return
    const epoch = resetEpochRef.current
    const fieldSeq = (fieldSeqRef.current[field] ?? 0) + 1
    fieldSeqRef.current[field] = fieldSeq
    setStates((current) => ({ ...current, [field]: { status: 'loading' } }))
    const fallback = t('access_scopes.fieldReveal.errors.reveal', 'Could not reveal the value.')
    let response: Awaited<ReturnType<typeof apiCall<AccessScopeFieldRevealResponse & { error?: string }>>>
    try {
      response = await runMutation({
        context: { retryLastMutation, entityId, recordId },
        mutationPayload: { entityId, recordId, field },
        operation: () => apiCall<AccessScopeFieldRevealResponse & { error?: string }>(FIELD_REVEAL_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entityId, recordId, field }),
        }),
      })
    } catch (error) {
      if (resetEpochRef.current !== epoch || fieldSeqRef.current[field] !== fieldSeq) return
      const message = error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')
        ? error.message
        : fallback
      setStates((current) => ({ ...current, [field]: { status: 'error', message } }))
      return
    }
    if (resetEpochRef.current !== epoch || fieldSeqRef.current[field] !== fieldSeq) return
    if (response.ok && response.result) {
      setStates((current) => ({ ...current, [field]: { status: 'revealed', value: response.result?.value } }))
      return
    }
    const message = typeof response.result?.error === 'string' && response.result.error.length > 0
      ? response.result.error
      : fallback
    setStates((current) => ({ ...current, [field]: { status: 'error', message } }))
  }, [entityId, open, recordId, retryLastMutation, runMutation, t])

  const labelOf = (key: string) => fieldLabel?.(key) ?? key
  const selectedState = selected ? states[selected] : undefined

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void reveal(selected)
          }
        }}
        data-testid="access-scopes-field-reveal-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('access_scopes.fieldReveal.title', 'Protected fields')}</DialogTitle>
          <DialogDescription>
            {t('access_scopes.fieldReveal.description', 'Revealing a value is recorded in the audit log with your name, the record and the field.')}
          </DialogDescription>
        </DialogHeader>
        {fields.length === 0 ? (
          <EmptyState size="sm" title={t('access_scopes.fieldReveal.empty', 'No field of this record is masked or hidden for you.')} />
        ) : (
          <RadioGroup
            value={selected ?? ''}
            onValueChange={setSelected}
            aria-label={t('access_scopes.fieldReveal.title', 'Protected fields')}
          >
            {fields.map((field) => {
              const state = states[field.key] ?? { status: 'idle' }
              const isSelected = selected === field.key
              const optionId = `field-reveal-option-${field.key}`
              return (
                <label
                  key={field.key}
                  htmlFor={optionId}
                  className={`flex w-full cursor-pointer items-start gap-3 rounded-md border p-3 ${isSelected ? 'border-primary' : 'border-border'}`}
                >
                  <Radio value={field.key} id={optionId} data-testid={optionId} />
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{labelOf(field.key)}</span>
                      <StatusBadge variant={field.level === 'hidden' ? 'error' : 'warning'}>
                        {field.level === 'hidden'
                          ? t('access_scopes.fieldPolicies.level.hidden', 'Hidden')
                          : t('access_scopes.fieldPolicies.level.masked', 'Masked')}
                      </StatusBadge>
                    </span>
                    {state.status === 'revealed' ? (
                      <span className="font-mono text-sm" data-testid={`field-reveal-value-${field.key}`}>{formatValue(state.value)}</span>
                    ) : state.status === 'loading' ? (
                      <span className="text-sm text-muted-foreground">{t('access_scopes.fieldReveal.loading', 'Revealing…')}</span>
                    ) : null}
                  </span>
                </label>
              )
            })}
          </RadioGroup>
        )}
        {selectedState?.status === 'error' ? (
          <Alert status="error" data-testid="field-reveal-error">
            <AlertDescription>{selectedState.message}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} data-testid="field-reveal-close">
            {t('access_scopes.fieldReveal.close', 'Close')}
          </Button>
          {fields.length > 0 ? (
            <Button
              type="button"
              onClick={() => void reveal(selected)}
              disabled={!selected || selectedState?.status === 'loading'}
              data-testid="field-reveal-submit"
            >
              {t('access_scopes.fieldReveal.reveal', 'Reveal')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default FieldRevealDialog
