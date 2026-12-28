"use client"

import * as React from 'react'
import {
  CustomDataSection as SharedCustomDataSection,
  type CustomDataLabels,
  type CustomDataSectionProps as SharedCustomDataSectionProps,
} from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'
import { readRecordAccessMeta } from '@open-mercato/ui/backend/access/useRecordAccess'
import { fetchCustomFieldFormFieldsWithDefinitions } from '@open-mercato/ui/backend/utils/customFieldForms'
import { RELATIONSHIP_HEALTH_LEGACY_CF_KEY } from '../../lib/relationshipHealthConstants'
import { withoutLegacyRelationshipHealth } from './relationshipHealthDisplay'

type CustomDataSectionProps = Omit<SharedCustomDataSectionProps, 'labels' | 'scopeVersion' | 'loadFields' | 'loadFieldsKey'> & {
  definitionHref?: string
  hideLegacyRelationshipHealth?: boolean
}

const legacyHealthFieldId = `cf_${RELATIONSHIP_HEALTH_LEGACY_CF_KEY}`
const withoutLegacyHealthFieldsKey = 'customers:without-legacy-relationship-health'

async function loadCompanyFields(entityIds: string[]) {
  const { fields, definitions } = await fetchCustomFieldFormFieldsWithDefinitions(entityIds)
  return {
    fields: fields.filter((field) => field.id !== legacyHealthFieldId),
    definitions: definitions.filter((definition) => definition.key !== RELATIONSHIP_HEALTH_LEGACY_CF_KEY),
  }
}

export function CustomDataSection({ hideLegacyRelationshipHealth, values, ...props }: CustomDataSectionProps) {
  const t = useT()
  const visibleValues = React.useMemo(() => {
    if (!hideLegacyRelationshipHealth) return values
    const access = readRecordAccessMeta(values)
    return {
      ...withoutLegacyRelationshipHealth(values),
      [RECORD_ACCESS_META_KEY]: { ...access, fields: { ...access?.fields, [legacyHealthFieldId]: 'hidden' } },
    }
  }, [hideLegacyRelationshipHealth, values])
  const labels = React.useMemo<CustomDataLabels>(
    () => ({
      loading: t('customers.people.detail.loading'),
      emptyValue: t('customers.people.detail.noValue'),
      noFields: t('entities.customFields.empty'),
      defineFields: t('customers.people.detail.customFields.defineFirst'),
      saveShortcut: t('customers.people.detail.inline.saveShortcut'),
      edit: t('ui.forms.actions.edit'),
      cancel: t('ui.forms.actions.cancel'),
    }),
    [t],
  )

  return (
    <SharedCustomDataSection
      {...props}
      values={visibleValues}
      loadFields={hideLegacyRelationshipHealth ? loadCompanyFields : undefined}
      loadFieldsKey={hideLegacyRelationshipHealth ? withoutLegacyHealthFieldsKey : undefined}
      labels={labels}
    />
  )
}

export default CustomDataSection
