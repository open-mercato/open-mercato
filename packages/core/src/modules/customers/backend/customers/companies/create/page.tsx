"use client"

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { crudFormExtensionSpotId } from '@open-mercato/shared/modules/widgets/extension-points'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import {
  buildCompanyPayload,
  createCompanyFormFields,
  createCompanyFormGroups,
  createCompanyHierarchyGroup,
  createCompanyParentField,
  createCompanyFormSchema,
  type CompanyFormValues,
} from '../../../../components/formConfig'
import { resolveReturnTo } from '../../../../lib/returnTo'

const LIST_HREF = '/backend/customers/companies'
const COMPANY_CREATE_LEGACY_INJECTION_SPOT_ID = crudFormExtensionSpotId('customers.customer_entity')

export default function CreateCompanyPage() {
  const t = useT()
  const locale = useLocale()
  const searchParams = useSearchParams()
  const { organizationId } = useOrganizationScopeDetail()

  const formSchema = React.useMemo(() => createCompanyFormSchema(), [])
  const fields = React.useMemo(() => [...createCompanyFormFields(t), createCompanyParentField(t)], [t])
  const groups = React.useMemo(() => {
    const baseGroups = createCompanyFormGroups(t)
    const profileIndex = baseGroups.findIndex((group) => group.id === 'profile')
    const hierarchyGroup = createCompanyHierarchyGroup(t)
    return profileIndex >= 0
      ? [...baseGroups.slice(0, profileIndex + 1), hierarchyGroup, ...baseGroups.slice(profileIndex + 1)]
      : [...baseGroups, hierarchyGroup]
  }, [t])
  const requestedReturnTo = searchParams.get('returnTo')
  const returnTo = requestedReturnTo === null ? null : resolveReturnTo(requestedReturnTo) ?? LIST_HREF

  return (
    <Page>
      <PageBody>
        <CrudForm<CompanyFormValues>
          title={t('customers.companies.create.title')}
          titleHeadingLevel={1}
          backHref={returnTo ?? LIST_HREF}
          fields={fields}
          groups={groups}
          initialValues={{ addresses: [] as CompanyFormValues['addresses'] }}
          injectionSpotId={extensionPoints.hosts.companyForm.spotId}
          legacyInjectionSpotId={COMPANY_CREATE_LEGACY_INJECTION_SPOT_ID}
          entityId="customers.company"
          resourceKind="customers.company"
          entityIds={[E.customers.customer_entity, E.customers.customer_company_profile]}
          submitLabel={t('customers.companies.form.submit')}
          cancelHref={returnTo ?? LIST_HREF}
          schema={formSchema}
          onSubmit={async (values) => {
            const addresses = Array.isArray(values.addresses) ? values.addresses : []
            let payload: Record<string, unknown>
            try {
              payload = buildCompanyPayload(values, organizationId, locale)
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

            const { result: created } = await createCrud<{ id?: string; entityId?: string }>(
              'customers/companies',
              payload,
            )
            const newId =
              created && typeof created.id === 'string'
                ? created.id
                : (typeof created?.entityId === 'string' ? created.entityId : null)

            if (newId && addresses.length) {
              const normalize = (value?: string | null) => {
                if (typeof value !== 'string') return undefined
                const trimmed = value.trim()
                return trimmed.length ? trimmed : undefined
              }
              for (const entry of addresses) {
                const normalizedLine1 = normalize(entry.addressLine1)
                if (!normalizedLine1) continue
                const body: Record<string, unknown> = {
                  entityId: newId,
                  ...(organizationId ? { organizationId } : {}),
                  addressLine1: normalizedLine1,
                  isPrimary: entry.isPrimary ?? false,
                }
                const name = normalize(entry.name)
                if (name !== undefined) body.name = name
                const companyName = normalize(entry.companyName)
                if (companyName !== undefined) body.companyName = companyName
                const purpose = normalize(entry.purpose)
                if (purpose !== undefined) body.purpose = purpose
                const line2 = normalize(entry.addressLine2)
                if (line2 !== undefined) body.addressLine2 = line2
                const buildingNumber = normalize(entry.buildingNumber)
                if (buildingNumber !== undefined) body.buildingNumber = buildingNumber
                const flatNumber = normalize(entry.flatNumber)
                if (flatNumber !== undefined) body.flatNumber = flatNumber
                const city = normalize(entry.city)
                if (city !== undefined) body.city = city
                const region = normalize(entry.region)
                if (region !== undefined) body.region = region
                const postalCode = normalize(entry.postalCode)
                if (postalCode !== undefined) body.postalCode = postalCode
                const country = normalize(entry.country)
                if (country !== undefined) body.country = country.toUpperCase()
                if (typeof entry.latitude === 'number') body.latitude = entry.latitude
                if (typeof entry.longitude === 'number') body.longitude = entry.longitude
                try {
                  await createCrud('customers/addresses', body)
                } catch (addressErr) {
                  const message =
                    addressErr instanceof Error && addressErr.message
                      ? addressErr.message
                      : t('customers.companies.detail.addresses.error')
                  flash(message, 'error')
                }
              }
            }

            flash(t('customers.companies.form.success'), 'success')
            return newId ? { resourceId: newId } : undefined
          }}
          successRedirect={(_values, result) => {
            const newId = result?.resourceId
            return returnTo ?? (newId ? `/backend/customers/companies-v2/${newId}` : LIST_HREF)
          }}
        />
      </PageBody>
    </Page>
  )
}
