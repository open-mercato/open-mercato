'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { loadLedgerAccountGroupOptions } from '../../../lib/optionLoaders'
import { DataLoader } from '@open-mercato/ui/primitives/DataLoader'
import { useSelectedOrganizationId } from '../../../lib/selectedOrganization'
import { OrganizationRequiredNotice } from '../../../lib/OrganizationRequiredNotice'
import { TypeNumberField } from '../../../lib/prefixedNumberFields'

export default function CreateLedgerAccountTypePage() {
  const t = useT()
  const router = useRouter()
  const { tenantId } = useOrganizationScopeDetail()
  const organizationId = useSelectedOrganizationId()

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'basic',
        column: 1,
        title: t('ledger.account_types.form.group.details', 'Details'),
        fields: [
          {
            id: 'accountGroupId',
            type: 'select',
            label: t('ledger.account_types.form.field.accountGroup', 'Account group'),
            placeholder: t('ledger.account_types.form.field.accountGroupPlaceholder', 'None'),
            helpText: t(
              'ledger.account_types.form.field.accountGroupHelp',
              'Optional. The Polish "zespoły" classification group — system-seeded reference data, not editable from this form.',
            ),
            loadOptions: (query?: string) => loadLedgerAccountGroupOptions(query, { organizationId }),
          },
          {
            id: 'number',
            type: 'custom',
            label: t('ledger.account_types.form.field.number', 'Number'),
            required: true,
            helpText: t(
              'ledger.account_types.form.field.numberHelp',
              'Unique within this organization. In a Polish group: three digits, the first one is the group code.',
            ),
            component: (props) => <TypeNumberField {...props} />,
          },
          {
            id: 'name',
            type: 'text',
            label: t('ledger.account_types.form.field.name', 'Name'),
            required: true,
            maxLength: 200,
          },
          {
            id: 'normalBalance',
            type: 'select',
            label: t('ledger.account_types.form.field.normalBalance', 'Normal balance'),
            required: true,
            defaultValue: 'DEBIT',
            options: [
              { value: 'DEBIT', label: t('ledger.common.debit', 'Debit') },
              { value: 'CREDIT', label: t('ledger.common.credit', 'Credit') },
            ],
          },
        ],
      },
    ],
    [t, organizationId],
  )

  if (organizationId === undefined) {
    return (
      <Page>
        <PageBody>
          <DataLoader isLoading loadingMessage={t('ledger.account_types.form.loading', 'Loading account type…')}>
            <></>
          </DataLoader>
        </PageBody>
      </Page>
    )
  }

  if (organizationId === null) {
    return (
      <Page>
        <PageBody>
          <OrganizationRequiredNotice
            testId="ledger-account-type-create-organization-required"
            title={t('ledger.common.organizationRequired.title', 'Choose one organization')}
            description={t(
              'ledger.account_types.create.organizationRequired',
              'A new account type belongs to one organization. Choose it in the organization switcher.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <CrudForm
          title={t('ledger.account_types.create.title', 'Create Account Type')}
          titleHeadingLevel={1}
          backHref="/backend/ledger/account-types"
          fields={[]}
          groups={groups}
          submitLabel={t('ledger.account_types.form.action.create', 'Create')}
          cancelHref="/backend/ledger/account-types"
          onSubmit={async (values) => {
            const payload = {
              organizationId: organizationId ?? undefined,
              tenantId: tenantId ?? undefined,
              number: String(values.number || '').trim(),
              name: String(values.name || '').trim(),
              normalBalance: values.normalBalance === 'CREDIT' ? 'CREDIT' : 'DEBIT',
              accountGroupId: values.accountGroupId ? String(values.accountGroupId).trim() : null,
            }

            await createCrud('ledger/account-types', payload)

            flash(t('ledger.account_types.flash.created', 'Account type created'), 'success')
            router.push('/backend/ledger/account-types')
          }}
        />
      </PageBody>
    </Page>
  )
}
