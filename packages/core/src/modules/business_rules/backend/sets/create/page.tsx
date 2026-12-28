"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createRuleSetFormSchema, type RuleSetFormValues } from '../../../components/formConfig'

export default function CreateRuleSetPage() {
  const router = useRouter()
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const ruleSetFormSchema = React.useMemo(() => createRuleSetFormSchema(t), [t])

  const handleSubmit = async (values: RuleSetFormValues) => {
    // Note: tenantId and organizationId are injected by the API from auth token
    const payload = {
      setId: values.setId,
      setName: values.setName,
      description: values.description || null,
      enabled: values.enabled ?? true,
    }

    const { result } = await apiCallOrThrow<{ id?: string }>('/api/business_rules/sets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, { errorMessage: t('business_rules.sets.errors.createFailed') })
    router.push(result?.id ? '/backend/sets/' + encodeURIComponent(result.id) : '/backend/sets')
    router.refresh()
  }

  const fields: CrudField[] = React.useMemo(() => [
    {
      id: 'setId',
      label: t('business_rules.sets.form.setId'),
      type: 'text',
      required: true,
      placeholder: t('business_rules.sets.form.placeholders.setId'),
      description: t('business_rules.sets.form.descriptions.setId'),
    },
    {
      id: 'setName',
      label: t('business_rules.sets.form.setName'),
      type: 'text',
      required: true,
      placeholder: t('business_rules.sets.form.placeholders.setName'),
    },
    {
      id: 'description',
      label: t('business_rules.sets.form.description'),
      type: 'textarea',
      placeholder: t('business_rules.sets.form.placeholders.description'),
    },
    {
      id: 'enabled',
      label: t('business_rules.sets.form.enabled'),
      type: 'checkbox',
      description: t('business_rules.sets.form.descriptions.enabled'),
    },
  ], [t])

  const initialValues: Partial<RuleSetFormValues> = {
    enabled: true,
  }

  const formGroups = React.useMemo(() => [
    {
      id: 'details',
      column: 1 as const,
      fields: ['setId', 'setName', 'description', 'enabled'],
    },
  ], [])

  return (
    <Page>
      <PageBody>
        <CrudForm
          key={scopeVersion}
          title={t('business_rules.sets.create.title')}
          titleHeadingLevel={1}
          backHref="/backend/sets"
          schema={ruleSetFormSchema}
          fields={fields}
          initialValues={initialValues}
          onSubmit={handleSubmit}
          cancelHref="/backend/sets"
          submitLabel={t('business_rules.sets.form.create')}
          groups={formGroups}
        />
      </PageBody>
    </Page>
  )
}
