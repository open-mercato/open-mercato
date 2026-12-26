"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter, usePathname } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import {
  createBusinessRuleFormSchema,
  createFormGroups,
  createFieldDefinitions,
  type BusinessRuleFormValues,
} from '../../../components/formConfig'
import { ConditionBuilder } from '../../../components/ConditionBuilder'
import { ActionBuilder } from '../../../components/ActionBuilder'
import { buildRulePayload, parseRuleToFormValues } from '../../../components/utils/formHelpers'

type RuleRecord = Record<string, unknown> & {
  tenantId?: string
  organizationId?: string
  updatedAt?: string | null
  updated_at?: string | null
}

export default function EditBusinessRulePage({ params }: { params?: { id?: string } }) {
  const router = useRouter()
  const pathname = usePathname()
  const ruleId = params?.id

  const t = useT()
  const { organizationId, tenantId } = useOrganizationScopeDetail()
  const orgScopeVersion = useOrganizationScopeVersion()

  const { data: rule, isLoading, error } = useQuery({
    queryKey: ['business-rules', 'detail', ruleId, orgScopeVersion],
    queryFn: ({ signal }) => readApiResultOrThrow<RuleRecord>(
      '/api/business_rules/rules/' + encodeURIComponent(ruleId ?? ''), { signal },
      { errorMessage: t('business_rules.errors.fetchFailed') },
    ),
    enabled: !!ruleId,
  })

  const initialValues = React.useMemo(() => {
    if (rule) {
      return parseRuleToFormValues(rule)
    }
    return null
  }, [rule])

  const handleSubmit = async (values: BusinessRuleFormValues) => {
    // Use tenant/org from the loaded rule if available, otherwise from context
    const effectiveTenantId = rule?.tenantId || tenantId
    const effectiveOrgId = rule?.organizationId || organizationId

    if (!effectiveTenantId || !effectiveOrgId) {
      throw new Error(t('business_rules.errors.missingTenantOrOrg'))
    }

    const payload = buildRulePayload(values, effectiveTenantId, effectiveOrgId, undefined)

    await apiCallOrThrow('/api/business_rules/rules', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...buildOptimisticLockHeader(rule?.updatedAt ?? rule?.updated_at) },
      body: JSON.stringify({ ...payload, id: ruleId }),
    }, { errorMessage: t('business_rules.errors.updateFailed') })

    router.push('/backend/rules')
    router.refresh()
  }

  const formSchema = React.useMemo(() => createBusinessRuleFormSchema(t), [t])
  const fields = React.useMemo(() => createFieldDefinitions(t), [t])

  const formGroups = React.useMemo(
    () => createFormGroups(t, ConditionBuilder, ActionBuilder),
    [t]
  )

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `business_rules.rule` + id
  // explicitly. The resourceKind mirrors the route's `enforceCommandOptimisticLock`
  // call so the held lock matches the save-time conflict surface for the same rule.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'business_rules.rule',
      resourceId: ruleId ?? null,
      updatedAt: rule?.updatedAt ?? rule?.updated_at ?? null,
      data: (rule ?? null) as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
            <Spinner className="h-6 w-6" />
            <span>{t('business_rules.rules.edit.loading')}</span>
          </div>
        </PageBody>
      </Page>
    )
  }

  if (error || !rule) {
    return (
      <Page>
        <PageBody>
            <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
            <p>{t('business_rules.errors.loadFailed')}</p>
            <Button asChild variant="outline">
              <Link href="/backend/rules">{t('business_rules.rules.backToList')}</Link>
            </Button>
          </div>
        </PageBody>
      </Page>
    )
  }

  if (!initialValues) {
    return null
  }

  return (
    <Page>
      <PageBody>
        <CrudForm
          key={String(orgScopeVersion) + '/' + ruleId}
          title={t('business_rules.rules.edit.title')}
          titleHeadingLevel={1}
          backHref="/backend/rules"
          schema={formSchema}
          fields={fields}
          initialValues={initialValues}
          optimisticLockUpdatedAt={rule?.updatedAt ?? rule?.updated_at ?? null}
          onSubmit={handleSubmit}
          cancelHref="/backend/rules"
          groups={formGroups}
          submitLabel={t('business_rules.rules.form.update')}
        />
      </PageBody>
    </Page>
  )
}
