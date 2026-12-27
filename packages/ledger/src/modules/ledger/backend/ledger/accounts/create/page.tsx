'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useCurrentUserId } from '@open-mercato/ui/backend/utils/useCurrentUserId'
import { workspaceStorageKey } from '@open-mercato/ui/backend/utils/workspaceStorage'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { loadLedgerAccountTypeOptions } from '../../../lib/optionLoaders'
import { DataLoader } from '@open-mercato/ui/primitives/DataLoader'
import { useSelectedOrganizationId } from '../../../lib/selectedOrganization'
import { OrganizationRequiredNotice } from '../../../lib/OrganizationRequiredNotice'
import { AccountNumberField } from '../../../lib/prefixedNumberFields'
import { accountIntentKey, reconcileExpiredAccount, submitAccountIntent } from '../../../lib/accountWriteIntent'

export default function CreateLedgerAccountPage() {
  const t = useT()
  const router = useRouter()
  const { tenantId } = useOrganizationScopeDetail()
  const organizationId = useSelectedOrganizationId()
  const userId = useCurrentUserId()

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'basic',
        column: 1,
        title: t('ledger.accounts.form.group.details', 'Details'),
        fields: [
          {
            id: 'accountTypeId',
            type: 'select',
            label: t('ledger.accounts.form.field.accountType', 'Account type'),
            required: true,
            loadOptions: (query?: string) => loadLedgerAccountTypeOptions(query, { organizationId }),
          },
          {
            id: 'number',
            type: 'custom',
            label: t('ledger.accounts.form.field.number', 'Number'),
            required: true,
            helpText: t(
              'ledger.accounts.form.field.numberHelp',
              'Unique within this organization. In a Polish group it starts with the type number.',
            ),
            component: (props) => <AccountNumberField {...props} />,
          },
          {
            id: 'description',
            type: 'textarea',
            label: t('ledger.accounts.form.field.description', 'Description'),
            maxLength: 1000,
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
          <DataLoader isLoading loadingMessage={t('ledger.accounts.form.loading', 'Loading account…')}>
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
            testId="ledger-account-create-organization-required"
            title={t('ledger.common.organizationRequired.title', 'Choose one organization')}
            description={t(
              'ledger.accounts.create.organizationRequired',
              'A new account belongs to one organization. Choose it in the organization switcher.',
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
          title={t('ledger.accounts.create.title', 'Create Account')}
          titleHeadingLevel={1}
          backHref="/backend/ledger/accounts"
          fields={[]}
          groups={groups}
          submitLabel={t('ledger.accounts.form.action.create', 'Create')}
          cancelHref="/backend/ledger/accounts"
          onSubmit={async (values) => {
            const payload = {
              organizationId: organizationId ?? undefined,
              tenantId: tenantId ?? undefined,
              number: String(values.number || '').trim(),
              accountTypeId: String(values.accountTypeId || ''),
              description: values.description ? String(values.description).trim() : null,
            }

            const namespace = workspaceStorageKey('ledger.accounts.create', userId, { organizationId, tenantId })
            const slot = await accountIntentKey(namespace, payload)
            await submitAccountIntent(
              slot,
              t('ledger.idempotency.errors.storageUnavailable', 'Could not save this request for retry. Check your connection and browser storage.'),
              async (headers) => {
                const outcomeUnknown = t(
                  'ledger.idempotency.errors.outcomeUnknown',
                  'The outcome of the original request is not known yet. Retry later with the same Idempotency-Key.',
                )
                try {
                  const { result } = await createCrud<{ id: string }>('ledger/accounts', payload, { headers })
                  if (!result?.id) throw createCrudFormError(outcomeUnknown)
                } catch (error) {
                  if (error instanceof TypeError) throw createCrudFormError(outcomeUnknown)
                  await reconcileExpiredAccount(error, organizationId, tenantId)
                }
              },
            )

            flash(t('ledger.accounts.flash.created', 'Account created'), 'success')
            router.push('/backend/ledger/accounts')
          }}
        />
      </PageBody>
    </Page>
  )
}
