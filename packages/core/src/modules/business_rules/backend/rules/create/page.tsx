"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
<<<<<<< HEAD
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
=======
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  createBusinessRuleFormSchema,
  createFormGroups,
  createFieldDefinitions,
  defaultFormValues,
  type BusinessRuleFormValues,
} from '../../../components/formConfig'
import { ConditionBuilder } from '../../../components/ConditionBuilder'
import { ActionBuilder } from '../../../components/ActionBuilder'

export default function CreateBusinessRulePage() {
  const router = useRouter()
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()

  const handleSubmit = async (values: BusinessRuleFormValues) => {
    // Note: tenantId and organizationId are injected by the API from auth token
    // We only send the rule-specific data
    const payload = {
      ruleId: values.ruleId,
      ruleName: values.ruleName,
      description: values.description || null,
      ruleType: values.ruleType,
      ruleCategory: values.ruleCategory || null,
      entityType: values.entityType,
      eventType: values.eventType || null,
      conditionExpression: values.conditionExpression,
      successActions: values.successActions || null,
      failureActions: values.failureActions || null,
      enabled: values.enabled,
      priority: values.priority,
      version: values.version,
      effectiveFrom: values.effectiveFrom || null,
      effectiveTo: values.effectiveTo || null,
    }

    const { result } = await apiCallOrThrow<{ id?: string }>('/api/business_rules/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
<<<<<<< HEAD
    })

    if (!response.ok) {
      const error = await response.json()
      throw new Error(error.error || error.message || t('business_rules.errors.createFailed'))
    }

    const result = await response.json()
    router.push(`/backend/rules/${result.id}`)
=======
    }, { errorMessage: t('business_rules.errors.createFailed') })
    router.push(result?.id ? '/backend/rules/' + encodeURIComponent(result.id) : '/backend/rules')
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    router.refresh()
  }

  const formSchema = React.useMemo(() => createBusinessRuleFormSchema(t), [t])
  const fields = React.useMemo(() => createFieldDefinitions(t), [t])

  const formGroups = React.useMemo(
    () => createFormGroups(t, ConditionBuilder, ActionBuilder),
    [t]
  )

  return (
    <Page>
      <PageBody>
        <CrudForm
          key={scopeVersion}
          title={t('business_rules.rules.create.title')}
          titleHeadingLevel={1}
          backHref="/backend/rules"
          schema={formSchema}
          fields={fields}
          initialValues={defaultFormValues}
          onSubmit={handleSubmit}
          cancelHref="/backend/rules"
          groups={formGroups}
          submitLabel={t('business_rules.rules.form.create')}
        />
      </PageBody>
    </Page>
  )
}
