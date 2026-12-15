'use client'

import * as React from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { z } from 'zod'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { CrudCustomFieldRenderProps, CrudField } from '@open-mercato/ui/backend/CrudForm'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import type { CompanyIdentifierDraft } from '../../data/validators'
import type { IdentifierPreviews } from './useIdentifierPreviews'
import { checkIdentifier, editorInputSchema, emptyIdentifier } from './identifierInputs'

const CompanyIdentifierEditor = React.lazy(async () => ({
  default: (await import('./CompanyIdentifierEditor')).CompanyIdentifierEditor,
}))

const MAX_DRAFTS = 32
const draftsSchema = z.array(editorInputSchema.extend({ draftId: z.string().optional() })).max(MAX_DRAFTS)

export function readIdentifierDrafts(value: unknown, t: TranslateFn): CompanyIdentifierDraft[] {
  if (value === undefined) return []
  const parsed = draftsSchema.safeParse(value)
  if (!parsed.success) {
    const message = t('customers.identifiers.drafts.invalid', { limit: MAX_DRAFTS })
    throw createCrudFormError(message, { identifiers: message })
  }
  const identities = new Set<string>()
  return parsed.data.map(({ draftId: _draftId, ...draft }, index) => {
    const checked = checkIdentifier(draft)
    const fail = (reason: string) => {
      const message = t('customers.identifiers.drafts.rowError', { number: index + 1, reason })
      return createCrudFormError(message, { identifiers: message })
    }
    if ('error' in checked) throw fail(t(checked.key))
    const { category, type, country } = checked.draft
    const key = JSON.stringify([category, type, country, checked.normalized])
    if (identities.has(key)) throw fail(t('customers.identifiers.errors.duplicate'))
    identities.add(key)
    return checked.draft
  })
}

function CompanyIdentifierDrafts({ value, values, setValue: commitDrafts, disabled, error, previews }: CrudCustomFieldRenderProps & {
  previews: IdentifierPreviews
}) {
  const t = useT()
  const id = React.useId()
  const sequence = React.useRef(0)
  const drafts = draftsSchema.safeParse(value).data ?? []
  React.useLayoutEffect(() => { previews.cancelSubmission() }, [previews, values])

  function setValue(next: typeof drafts) {
    previews.recordEdit()
    commitDrafts(next)
  }

  function addDraft() {
    const draftId = `${id}-${++sequence.current}`
    setValue([...drafts, { ...emptyIdentifier(), draftId }])
  }

  return (
    <div className="space-y-field-stack">
      {drafts.map(({ draftId, ...draft }, index) => (
        <fieldset key={draftId ?? index} className="min-w-0 space-y-field-stack">
          <legend className="w-full">
            <span className="flex items-center justify-between gap-2 text-sm font-medium">
              {t('customers.identifiers.drafts.number', { number: index + 1 })}
              <IconButton
                type="button" variant="ghost" size="sm" disabled={disabled}
                aria-label={t('customers.identifiers.drafts.remove', { number: index + 1 })}
                onClick={() => setValue(drafts.filter((_, position) => position !== index))}
              >
                <Trash2 className="size-4 text-destructive" aria-hidden />
              </IconButton>
            </span>
          </legend>
          <React.Suspense fallback={(
            <div data-identifier-loading tabIndex={-1}>
              <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />
            </div>
          )}>
            <CompanyIdentifierEditor
              draft={draft} previews={previews} disabled={disabled} showErrors={Boolean(error)} autoFocus={Boolean(draftId)}
              onChange={(next) => setValue(drafts.map((existing, position) => position === index ? { ...next, draftId } : existing))}
            />
          </React.Suspense>
        </fieldset>
      ))}
      <Button type="button" variant="outline" disabled={disabled || drafts.length >= MAX_DRAFTS} onClick={addDraft}>
        <Plus className="size-4" aria-hidden />{t('customers.identifiers.drafts.add')}
      </Button>
    </div>
  )
}

export function createIdentifierDraftsField(previews: IdentifierPreviews): CrudField {
  return {
    id: 'identifiers',
    label: '',
    type: 'custom',
    layout: 'full',
    component: (props) => <CompanyIdentifierDrafts {...props} previews={previews} />,
  }
}
