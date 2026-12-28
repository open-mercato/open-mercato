"use client"

import * as React from 'react'
import { Eye } from 'lucide-react'
import type { FieldAccessLevel } from '@open-mercato/shared/lib/access/types'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { FieldRevealDialog, type ProtectedField } from './FieldRevealDialog'

export type RecordAccessRendererProps = {
  entityId?: string
  recordId?: string
  field?: string
  level?: FieldAccessLevel
  value?: unknown
}

export type RevealTarget = { entityId: string; recordId: string; field: ProtectedField }

const ENTITY_ID_PATTERN = /^[a-z0-9_]+:[a-z0-9_]+$/
const RECORD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FIELD_PATTERN = /^(?:cf[:_][a-z0-9_]+|[A-Za-z][A-Za-z0-9_]*)$/

/** The reveal target of a masked or hidden value when the host passed everything the reveal endpoint needs; `null` otherwise. */
export function resolveRevealTarget(props: RecordAccessRendererProps): RevealTarget | null {
  const { entityId, recordId, field, level } = props
  if (level !== 'masked' && level !== 'hidden') return null
  if (typeof entityId !== 'string' || !ENTITY_ID_PATTERN.test(entityId)) return null
  if (typeof recordId !== 'string' || !RECORD_ID_PATTERN.test(recordId)) return null
  if (typeof field !== 'string' || field.length > 100 || !FIELD_PATTERN.test(field)) return null
  return { entityId, recordId, field: { key: field, level } }
}

function stopPropagation(event: React.SyntheticEvent) {
  event.stopPropagation()
}

export function MaskedValueRevealAction({ target }: { target: RevealTarget }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const label = t('access_scopes.fieldReveal.revealValue', 'Reveal value')
  return (
    <span className="inline-flex" onClick={stopPropagation} onKeyDown={stopPropagation} onDoubleClick={stopPropagation}>
      <IconButton
        type="button"
        variant="ghost"
        size="xs"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        data-testid="access-scopes-masked-value-reveal"
        data-reveal-field={target.field.key}
      >
        <Eye className="size-3.5" aria-hidden />
      </IconButton>
      {open ? (
        <FieldRevealDialog
          key={`${target.entityId}:${target.recordId}:${target.field.key}`}
          open={open}
          onOpenChange={setOpen}
          entityId={target.entityId}
          recordId={target.recordId}
          fields={[target.field]}
        />
      ) : null}
    </span>
  )
}

/** Wraps a record-access renderer (masked value or field lock) with a reveal action for masked and hidden values. */
export function withMaskedValueReveal<P extends RecordAccessRendererProps>(Original: React.ComponentType<P>): React.ComponentType<P> {
  function MaskedValueWithReveal(props: P) {
    const target = resolveRevealTarget(props)
    if (!target) return <Original {...props} />
    return (
      <span className="inline-flex items-center gap-1" data-access-scopes-reveal="">
        <Original {...props} />
        <MaskedValueRevealAction target={target} />
      </span>
    )
  }
  MaskedValueWithReveal.displayName = 'MaskedValueWithReveal'
  return MaskedValueWithReveal
}
