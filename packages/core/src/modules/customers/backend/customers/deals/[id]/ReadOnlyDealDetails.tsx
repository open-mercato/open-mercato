import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { E } from '#generated/entities.ids.generated'
import { CustomFieldValuesList } from '../../../../components/detail/CustomFieldValuesList'
import { useCustomFieldDisplay } from '../../../../components/detail/hooks/useCustomFieldDisplay'
import { useRecordAccess } from '@open-mercato/ui/backend/access/useRecordAccess'
import { useCustomerDictionary } from '../../../../components/detail/hooks/useCustomerDictionary'
import { DEAL_TYPE_ROUTE_KIND } from '../../../../lib/dealTypeConstants'
import type { DealDetailPayload } from './hooks/types'

export function ReadOnlyDealDetails({
  deal,
  customFields,
  canViewDictionaries,
}: Pick<DealDetailPayload, 'deal' | 'customFields'> & { canViewDictionaries: boolean }) {
  const t = useT()
  const locale = useLocale()
  const recordAccess = useRecordAccess(deal)
  const visibleCustomFields = React.useMemo(() => {
    if (!recordAccess.hasAccessMeta) return customFields
    return Object.fromEntries(
      Object.entries(customFields).filter(([key]) => !recordAccess.isHidden(`cf_${key}`) && !recordAccess.isHidden(key)),
    )
  }, [customFields, recordAccess])
  const scopeVersion = useOrganizationScopeVersion()
  const dealTypes = useCustomerDictionary(DEAL_TYPE_ROUTE_KIND, scopeVersion, deal.organizationId)
  const dealTypeLabel = dealTypes.isSuccess
    ? dealTypes.data.entries.find((entry) => entry.value === deal.dealType)?.label
    : undefined
  const hasCustomFields = Object.keys(visibleCustomFields).length > 0
  const customFieldResources = useCustomFieldDisplay(hasCustomFields ? E.customers.customer_deal : null, {
    includeDictionaryEntries: canViewDictionaries,
  })

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-5">
      <section className="space-y-3">
        <h2 className="text-base font-semibold">
          {t('customers.people.detail.deals.form.details', 'Deal details')}
        </h2>
        <dl className="space-y-3 text-sm">
          {recordAccess.isHidden('dealType') ? null : (
            <div>
              <dt className="font-medium">{t('customers.deals.fields.dealType')}</dt>
              <dd className="text-muted-foreground">{dealTypeLabel ?? deal.dealType ?? t('customers.deals.detail.noValue')}</dd>
            </div>
          )}
          {recordAccess.isHidden('probability') ? null : (
            <div>
              <dt className="font-medium">{t('customers.people.detail.deals.fields.probability', 'Probability (%)')}</dt>
              <dd className="text-muted-foreground">{deal.probability?.toLocaleString(locale) ?? '—'}</dd>
            </div>
          )}
          {recordAccess.isHidden('description') ? null : (
            <div>
              <dt className="font-medium">{t('customers.people.detail.deals.fields.description', 'Description')}</dt>
              <dd className="whitespace-pre-wrap break-words text-muted-foreground">{deal.description || '—'}</dd>
            </div>
          )}
        </dl>
      </section>
      {hasCustomFields ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">
            {t('customers.people.detail.deals.form.customFields', 'Custom fields')}
          </h2>
          <CustomFieldValuesList values={visibleCustomFields} resources={customFieldResources} />
        </section>
      ) : null}
    </div>
  )
}
