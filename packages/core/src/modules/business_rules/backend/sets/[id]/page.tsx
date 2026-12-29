"use client"

import * as React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Button } from '@open-mercato/ui/primitives/button'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { createRuleSetFormSchema, type RuleSetFormValues } from '../../../components/formConfig'
import { RuleSetMembers } from '../../../components/RuleSetMembers'

const MembersContext = React.createContext<React.ComponentProps<typeof RuleSetMembers> | null>(null)

function MembersSection() {
  const membersProps = React.useContext(MembersContext)
  return membersProps ? <RuleSetMembers {...membersProps} /> : null
}

type RuleSetDetail = {
  id: string
  setId: string
  setName: string
  description: string | null
  enabled: boolean
  tenantId: string
  organizationId: string
  createdBy: string | null
  updatedBy: string | null
  createdAt: string
  updatedAt: string
  members: Array<{
    id: string
    ruleId: string
    ruleName: string
    ruleType: string
    sequence: number
    enabled: boolean
  }>
}

export default function EditRuleSetPage({ params }: { params?: { id?: string } }) {
  const pathname = usePathname()
  const setId = params?.id

  const t = useT()
  const orgScopeVersion = useOrganizationScopeVersion()
  const ruleSetFormSchema = React.useMemo(() => createRuleSetFormSchema(t), [t])
  const queryKey = React.useMemo(() => ['business-rules', 'sets', 'detail', setId, orgScopeVersion], [setId, orgScopeVersion])
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'business_rules.ruleSetMember' })
  const queryClient = useQueryClient()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const { data: ruleSet, isLoading, error } = useQuery({
    queryKey,
    queryFn: ({ signal }) => readApiResultOrThrow<RuleSetDetail>(
      '/api/business_rules/sets/' + encodeURIComponent(setId ?? ''),
      { signal },
      { errorMessage: t('business_rules.sets.errors.fetchFailed') },
    ),
    enabled: !!setId,
  })

  const handleSubmit = async (values: RuleSetFormValues) => {
    await apiCallOrThrow('/api/business_rules/sets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...buildOptimisticLockHeader(ruleSet?.updatedAt) },
      body: JSON.stringify({ id: setId, ...values }),
    }, { errorMessage: t('business_rules.sets.errors.updateFailed') })
    flash(t('business_rules.sets.messages.updated'), 'success')
    await queryClient.invalidateQueries({ queryKey: ['business-rules', 'sets'] })
  }

  const saveMembers = React.useCallback(async (
    method: 'POST' | 'PUT' | 'DELETE',
    changes: Array<Record<string, unknown>>,
  ) => {
    const isCurrent = () => getCurrentOrganizationScopeVersion() === orgScopeVersion
    if (!setId || !changes.length || !isCurrent()) return false
    const url = '/api/business_rules/sets/' + encodeURIComponent(setId) + '/members'
    const refresh = () => queryClient.invalidateQueries({ queryKey })
    try {
      await runMutation({
        context: { recordId: setId, entityId: 'business_rules:rule_set', retryLastMutation },
        headerMode: 'request-local',
        mutationPayload: { setId, method, changes },
        isCurrent,
        operation: async (headers) => {
          for (const change of changes) {
            if (!isCurrent()) return
            const target = method === 'DELETE' ? url + '?memberId=' + encodeURIComponent(String(change.memberId)) : url
            await apiCallOrThrow(target, {
              method,
              headers: { 'Content-Type': 'application/json', ...headers },
              body: method === 'DELETE' ? undefined : JSON.stringify(change),
            })
          }
        },
        onSuccess: async () => {
          await refresh()
          if (!isCurrent()) return
          const messages = {
            POST: t('business_rules.sets.members.messages.added'),
            PUT: t('business_rules.sets.members.messages.updated'),
            DELETE: t('business_rules.sets.members.messages.removed'),
          }
          flash(messages[method], 'success')
        },
      })
      return isCurrent()
    } catch (error) {
      if (!isCurrent()) return false
      // Guarded mutations already display the persistent record conflict banner.
      if (!extractOptimisticLockConflict(error) && !extractRecordLockConflict(error)) {
        const duplicate = (error as { status?: number } | null)?.status === 409
        const messages = {
          POST: duplicate ? t('business_rules.sets.members.messages.alreadyExists') : t('business_rules.sets.members.messages.addFailed'),
          PUT: t('business_rules.sets.members.messages.updateFailed'),
          DELETE: t('business_rules.sets.members.messages.removeFailed'),
        }
        flash(messages[method], 'error')
      }
      // A reorder can span multiple requests. Recover the persisted order after a partial save.
      if (changes.length > 1) await refresh()
      return false
    }
  }, [setId, orgScopeVersion, queryClient, queryKey, retryLastMutation, runMutation, t])

  const membersProps = React.useMemo<React.ComponentProps<typeof RuleSetMembers>>(() => ({
    members: ruleSet?.members ?? [],
    onAdd: (ruleId, sequence) => saveMembers('POST', [{ ruleId, sequence, enabled: true }]),
    onUpdate: async (memberId, updates) => { await saveMembers('PUT', [{ memberId, ...updates }]) },
    onReorder: async (changes) => { await saveMembers('PUT', changes) },
    onRemove: async (memberId, ruleName) => {
      const confirmed = await confirm({
        title: t('business_rules.sets.members.confirm.remove', { name: ruleName }),
        variant: 'destructive',
      })
      if (confirmed) await saveMembers('DELETE', [{ memberId }])
    },
  }), [ruleSet?.members, saveMembers, confirm, t])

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

  const initialValues: Partial<RuleSetFormValues> = React.useMemo(() => {
    if (!ruleSet) return {}
    return {
      setId: ruleSet.setId,
      setName: ruleSet.setName,
      description: ruleSet.description,
      enabled: ruleSet.enabled,
    }
  }, [ruleSet])

  const formGroups = React.useMemo(() => {
    return [
      {
        id: 'details',
        title: t('business_rules.sets.edit.detailsSection'),
        column: 1 as const,
        fields: ['setId', 'setName', 'description', 'enabled'],
      },
      {
        id: 'members',
        title: t('business_rules.sets.edit.membersSection'),
        column: 1 as const,
        component: MembersSection,
      },
    ]
  }, [t])

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves the rule set + id
  // explicitly. The resourceKind mirrors the route's `enforceCommandOptimisticLock`
  // call (`business_rules.ruleSet`) so the held lock matches the save-time conflict
  // surface for the same rule set.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'business_rules.ruleSet',
      resourceId: setId ?? null,
      updatedAt: ruleSet?.updatedAt ?? null,
      data: (ruleSet ?? null) as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
            <Spinner className="h-6 w-6" />
            <span>{t('business_rules.sets.edit.loading')}</span>
          </div>
        </PageBody>
        {ConfirmDialogElement}
      </Page>
    )
  }

  if (error || !ruleSet) {
    return (
      <Page>
        <PageBody>
            <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
            <p>{t('business_rules.sets.messages.loadFailed')}</p>
            <Button asChild variant="outline">
              <Link href="/backend/sets">{t('business_rules.sets.backToList')}</Link>
            </Button>
          </div>
        </PageBody>
        {ConfirmDialogElement}
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <MembersContext.Provider value={membersProps}>
          <CrudForm
            key={String(orgScopeVersion) + "/" + setId}
            title={t('business_rules.sets.edit.title')}
            titleHeadingLevel={1}
            backHref="/backend/sets"
            schema={ruleSetFormSchema}
            fields={fields}
            initialValues={initialValues}
            optimisticLockUpdatedAt={ruleSet.updatedAt}
            onSubmit={handleSubmit}
            cancelHref="/backend/sets"
            submitLabel={t('business_rules.sets.form.update')}
            groups={formGroups}
          />
        </MembersContext.Provider>
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
