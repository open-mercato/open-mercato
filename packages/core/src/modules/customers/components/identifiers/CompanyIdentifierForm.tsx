import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import { createIdentifierField, emptyIdentifier, readIdentifier, rethrowIdentifierError } from './CompanyIdentifierEditor'
import { useIdentifierPreviews } from './useIdentifierPreviews'
import { identifierResource, type EditableIdentifier } from './identifierRows'

const identifierFormHandle = 'crud-form:customers.customer_company_identifier'

export default function CompanyIdentifierForm({ companyId, row, active, saving, setSaving, dismiss, saved }: {
  companyId: string
  row: EditableIdentifier | null
  active: React.RefObject<boolean>
  saving: boolean
  setSaving: (value: boolean) => void
  dismiss: () => void
  saved: () => void
}) {
  const t = useT()
  const options = React.useMemo(() => ({
    legacy: row?.type === 'generic_tax' && row.country === null, isPrimary: row?.isPrimary,
  }), [row])
  const { previews, assertCurrent } = useIdentifierPreviews()
  const fields = React.useMemo(() => [{ ...createIdentifierField(companyId, options, previews), disabled: saving }], [companyId, options, previews, saving])
  const initialValues = React.useMemo(() => row ? {
    id: row.id,
    updatedAt: row.updatedAt,
    identifier: { category: row.category, type: row.type, country: row.country ?? '', value: row.rawValue },
  } : { identifier: emptyIdentifier() }, [row])

  async function submit(values: Record<string, unknown>) {
    if (!active.current) {
      const canceled = t('customers.identifiers.errors.canceled')
      throw createCrudFormError(canceled, { identifier: canceled })
    }
    assertCurrent(t)
    const draft = readIdentifier(values.identifier, t, options)
    setSaving(true)
    try {
      const init = { errorMessage: t('customers.identifiers.saveError') }
      if (row) {
        await updateCrud(identifierResource, { id: row.id, ...draft }, init)
        return
      }
      const { result } = await createCrud<{ id: string }>(identifierResource, { companyEntityId: companyId, ...draft }, init)
      return { resourceId: result?.id }
    } catch (error) {
      setSaving(false)
      rethrowIdentifierError(error, 'identifier')
    }
  }

  return (
    <div onSubmitCapture={previews.onSubmitCapture}>
      <CrudForm<Record<string, unknown>>
        embedded
        injectionSpotId={identifierFormHandle}
        replacementHandle={identifierFormHandle}
        resourceKind="customers.company.identifier"
        customFieldsManageMode="hidden"
        fields={fields}
        initialValues={initialValues}
        submitLabel={t('customers.companies.detail.actions.save')}
        onSubmit={submit}
        onSubmitSuccess={() => { if (active.current) saved() }}
        extraActions={(
          <Button type="button" variant="outline" disabled={saving} onClick={dismiss}>
            {t('customers.companies.detail.actions.cancel')}
          </Button>
        )}
      />
    </div>
  )
}
