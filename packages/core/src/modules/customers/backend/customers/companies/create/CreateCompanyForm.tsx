import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { crudFormExtensionSpotId } from '@open-mercato/shared/modules/widgets/extension-points'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import {
  buildCompanyPayload,
  createCompanyFormFields,
  createCompanyFormGroups,
  createCompanyFormSchema,
  type CompanyFormValues,
} from '../../../../components/formConfig'
import { useCustomerAddressCustomFields } from '../../../../components/detail/hooks/useCustomerAddressCustomFields'
import { useCustomerAddressDraftSubmission } from '../../../../components/detail/hooks/useCustomerAddressDraftSubmission'
import { CustomerAddressDraftRecovery } from '../../../../components/CustomerAddressDraftRecovery'
import { createIdentifierDraftsField, readIdentifierDrafts } from '../../../../components/identifiers/CompanyIdentifierDrafts'
import { useIdentifierPreviews } from '../../../../components/identifiers/useIdentifierPreviews'
import { rethrowIdentifierError } from '../../../../components/identifiers/identifierInputs'
import { resolveReturnTo } from '../../../../lib/returnTo'

const LIST_HREF = '/backend/customers/companies'
const companyFormOptions = { includeParentCompany: true, includeRelationshipTypes: true }
const COMPANY_CREATE_LEGACY_INJECTION_SPOT_ID = crudFormExtensionSpotId('customers.customer_entity')
const NON_ADDRESS_GROUPS = ['details', 'profile', 'identifiers', 'notes', 'customFields']

export default function CreateCompanyForm() {
  const t = useT()
  const locale = useLocale()
  const searchParams = useSearchParams()
  const scope = useOrganizationScopeDetail()
  const { features } = useBackendChromePolicy()
  const [creating, setCreating] = React.useState(false)
  const [mounted, setMounted] = React.useState(false)
  React.useEffect(() => { setMounted(true) }, [])
  const { previews, assertCurrent } = useIdentifierPreviews(hasAllFeatures(features, ['customers.companies.view', 'customers.companies.manage']))
  const customFields = useCustomerAddressCustomFields(t)
  const { addressDrafts, recovery, confirmAddressOutcome, submit } = useCustomerAddressDraftSubmission(t, customFields, scope)

  const formSchema = React.useMemo(() => createCompanyFormSchema(companyFormOptions), [])
  const fields = React.useMemo(() => [
    ...createCompanyFormFields(t, { ...companyFormOptions, addressDrafts }),
    { ...createIdentifierDraftsField(previews), disabled: creating },
  ], [addressDrafts, creating, previews, t])
  const groups = React.useMemo(() => {
    const identifiers: CrudFormGroup = {
      id: 'identifiers',
      title: t('customers.identifiers.drafts.title'),
      description: t('customers.identifiers.drafts.help'),
      column: 1,
      fields: ['identifiers'],
    }
    return createCompanyFormGroups(t, companyFormOptions).flatMap((group) => group.id === 'profile' ? [group, identifiers] : [group])
  }, [t])
  const requestedReturnTo = searchParams.get('returnTo')
  const returnTo = requestedReturnTo === null ? null : resolveReturnTo(requestedReturnTo) ?? LIST_HREF
  const initialValues = React.useMemo<Partial<CompanyFormValues>>(() => ({ addresses: [], identifiers: [] }), [])

  if (!mounted) return <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />

  return (
    <PageBody onInputCapture={previews.onInputCapture} onSubmitCapture={previews.onSubmitCapture}>
      <CrudForm<CompanyFormValues>
        title={t('customers.companies.create.title')}
        titleHeadingLevel={1}
        backHref={returnTo ?? LIST_HREF}
        fields={fields}
        groups={groups}
        hiddenGroupIds={recovery ? NON_ADDRESS_GROUPS : undefined}
        readOnly={Boolean(recovery?.unconfirmedAddressId)}
        contentHeader={recovery ? (
          <CustomerAddressDraftRecovery
            kind="companies"
            customerId={recovery.id}
            unconfirmed={Boolean(recovery.unconfirmedAddressId)}
            onConfirm={confirmAddressOutcome}
          />
        ) : undefined}
        initialValues={initialValues}
        onDirtyChange={previews.onDirtyChange}
        injectionSpotId={extensionPoints.hosts.companyForm.spotId}
        legacyInjectionSpotId={COMPANY_CREATE_LEGACY_INJECTION_SPOT_ID}
        entityId="customers.company"
        resourceKind="customers.company"
        entityIds={[E.customers.customer_entity, E.customers.customer_company_profile]}
        submitLabel={t(recovery ? 'customers.people.detail.addresses.retrySave' : 'customers.companies.form.submit')}
        cancelHref={returnTo ?? LIST_HREF}
        schema={formSchema}
        onSubmit={async (values) => {
          const newId = await submit(values.addresses, async (organizationId) => {
            let payload: Record<string, unknown>
            try {
              payload = buildCompanyPayload(values, organizationId, locale, companyFormOptions)
            } catch (err) {
              if (err instanceof Error) {
                if (err.message === 'DISPLAY_NAME_REQUIRED') {
                  const message = t('customers.companies.form.displayName.error')
                  throw createCrudFormError(message, { displayName: message })
                }
                if (err.message === 'ANNUAL_REVENUE_INVALID') {
                  const message = t('customers.companies.form.annualRevenue.error')
                  throw createCrudFormError(message, { annualRevenue: message })
                }
              }
              throw err
            }
            assertCurrent(t)
            const identifiers = readIdentifierDrafts(values.identifiers, t)
            if (identifiers.length) payload.identifiers = identifiers
            setCreating(true)
            try {
              const { result } = await createCrud<{ id?: string; entityId?: string }>('customers/companies', payload)
              return result
            } catch (error) {
              setCreating(false)
              rethrowIdentifierError(error, 'identifiers')
            }
          })
          flash(t('customers.companies.form.success'), 'success')
          return newId ? { resourceId: newId } : undefined
        }}
        successRedirect={(_values, result) => {
          const newId = result?.resourceId
          return returnTo ?? (newId ? `/backend/customers/companies-v2/${newId}` : LIST_HREF)
        }}
      />
    </PageBody>
  )
}
