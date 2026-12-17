'use client'

import * as React from 'react'
import { Building2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { CrudForm, type CrudField, type CrudFormSubmitResult } from '@open-mercato/ui/backend/CrudForm'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { E } from '#generated/entities.ids.generated'
import { extensionPoints } from '../../extension-points'
import {
  buildPersonPayload,
  createPersonFormFields,
  createPersonFormGroups,
  createPersonFormSchema,
  type PersonFormValues,
} from '../formConfig'

type GuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

export type CreatedPersonSummary = {
  id: string
  displayName: string
  /**
   * Always emitted, but nullable now that the dialog also serves the company-less case.
   *
   * This IS a lost guarantee, not a free widening: on a result type, `string | null` breaks a
   * consumer that previously wrote `const owner: string = created.companyId`. It is safe here
   * only because no in-repo consumer reads either field — the two `onPersonCreated` callers in
   * `CompanyPeopleSection` ignore the argument entirely, and `DealPeopleSection` reads only
   * `id` and `displayName`. Widening a result is not generally safe; do not read this as
   * precedent.
   */
  companyId: string | null
  companyName: string | null
}

interface CreatePersonDialogProps {
  open: boolean
  onClose: () => void
  /**
   * When set, the company field is locked to it and the create command links the person on
   * the same request. Omit it for the ordinary editable company picker — the deal side does,
   * and links the new person to the deal itself afterwards.
   */
  companyId?: string
  companyName?: string
  initialEmail?: string
  initialDisplayName?: string
  runGuardedMutation?: GuardedMutationRunner
  onPersonCreated?: (created?: CreatedPersonSummary) => void
}

export function CreatePersonDialog({
  open,
  onClose,
  companyId,
  companyName,
  initialEmail,
  initialDisplayName,
  runGuardedMutation,
  onPersonCreated,
}: CreatePersonDialogProps) {
  const t = useT()
  const { organizationId } = useOrganizationScopeDetail()
  const [formInstanceKey, setFormInstanceKey] = React.useState(0)

  React.useEffect(() => {
    if (open) {
      setFormInstanceKey((current) => current + 1)
    }
  }, [open])

  const formSchema = React.useMemo(() => createPersonFormSchema(), [])

  const fields = React.useMemo<CrudField[]>(() => {
    return createPersonFormFields(t)
      .filter((field) => field.id !== 'addresses')
      .map((field) => {
        if (field.id !== 'companyEntityId' || !companyId) {
          return field
        }
        return {
          id: field.id,
          label: field.label,
          type: 'custom',
          layout: field.layout,
          required: field.required,
          description: field.description,
          disabled: field.disabled,
          readOnly: true,
          component: () => (
            <div className="space-y-2">
              <div className="flex min-h-9 items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
                <Building2 className="size-4 text-muted-foreground" />
                <span className="font-medium text-foreground">{companyName}</span>
                <Badge variant="secondary" className="ml-auto rounded-full px-2 py-0 text-xs font-semibold">
                  {t('customers.people.createDialog.auto', 'auto')}
                </Badge>
              </div>
            </div>
          ),
        } satisfies CrudField
      })
  }, [companyId, companyName, t])

  const groups = React.useMemo(
    () => createPersonFormGroups(t).filter((group) => group.id !== 'addresses'),
    [t],
  )

  const initialValues = React.useMemo<Partial<PersonFormValues>>(
    () => ({
      ...(companyId ? { companyEntityId: companyId } : {}),
      ...(initialEmail ? { primaryEmail: initialEmail } : {}),
      ...(initialDisplayName ? { displayName: initialDisplayName } : {}),
    }),
    [companyId, initialEmail, initialDisplayName],
  )

  const handleSubmit = React.useCallback(async (values: PersonFormValues) => {
    let payload: Record<string, unknown>
    try {
      payload = buildPersonPayload(values, organizationId)
    } catch (err) {
      if (err instanceof Error && err.message === 'DISPLAY_NAME_REQUIRED') {
        const message = t('customers.people.form.displayName.error')
        throw createCrudFormError(message, { displayName: message })
      }
      throw err
    }

    const operation = () => createCrud<{ id?: string; entityId?: string }>('customers/people', payload)
    const response = runGuardedMutation
      ? await runGuardedMutation(operation, payload)
      : await operation()

    const newId = response?.result?.id ?? response?.result?.entityId ?? ''
    flash(
      companyId
        ? t('customers.people.createDialog.success', 'Person created and linked to company')
        : t('customers.people.createDialog.successPlain', 'Person created'),
      'success',
    )
    return newId ? { resourceId: newId } : undefined
  }, [companyId, organizationId, runGuardedMutation, t])

  const handleSubmitSuccess = React.useCallback(async (values: PersonFormValues, result: CrudFormSubmitResult | void) => {
    const payload = buildPersonPayload(values, organizationId)
    const displayNameFromPayload = typeof payload.displayName === 'string' ? payload.displayName : ''
    onPersonCreated?.({
      id: result?.resourceId ?? '',
      displayName: displayNameFromPayload,
      companyId: companyId ?? null,
      companyName: companyName ?? null,
    })
    onClose()
  }, [companyId, companyName, onClose, onPersonCreated, organizationId])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      const form = event.currentTarget.querySelector('form')
      if (form) {
        event.preventDefault()
        form.requestSubmit()
      }
    }
  }, [])

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[1028px]" onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('customers.people.createDialog.title', 'Add new person')}</DialogTitle>
          {companyId ? (
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              <Building2 className="size-3.5" />
              <span>{companyName}</span>
              <span>{t('customers.people.createDialog.autoLink', 'auto-linked to company')}</span>
            </div>
          ) : null}
        </DialogHeader>

        <CrudForm<PersonFormValues>
          key={`${companyId ?? 'no-company'}:${formInstanceKey}`}
          embedded
          injectionSpotId={extensionPoints.hosts.personForm.spotId}
          legacyInjectionSpotId="crud-form:customers.customer_entity"
          entityId="customers.person"
          resourceKind="customers.person"
          entityIds={[E.customers.customer_entity, E.customers.customer_person_profile]}
          fields={fields}
          groups={groups}
          initialValues={initialValues}
          submitLabel={t('customers.people.createDialog.submit', 'Create person')}
          schema={formSchema}
          onSubmit={handleSubmit}
          onSubmitSuccess={handleSubmitSuccess}
          extraActions={(
            <Button type="button" variant="outline" onClick={onClose}>
              {t('customers.people.createDialog.cancel', 'Cancel')}
            </Button>
          )}
        />
      </DialogContent>
    </Dialog>
  )
}
