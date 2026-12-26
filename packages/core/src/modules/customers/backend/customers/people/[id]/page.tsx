"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { DetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { useCustomerDetailAccess } from '../../../../components/detail/useCustomerDetailAccess'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { mapCrudServerErrorToFormErrors } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import {
  ActivitiesSection,
} from '../../../../components/detail/ActivitiesSection'
import { useInteractionUndoRefresh } from '../../../../components/detail/hooks/useInteractionUndoRefresh'
import {
  NotesSection,
  type CommentSummary,
  type SectionAction,
  RecordNotFoundState,
  ErrorMessage,
} from '@open-mercato/ui/backend/detail'
import {
  TagsSection,
  type TagOption,
} from '../../../../components/detail/TagsSection'
import { DealsSection } from '../../../../components/detail/DealsSection'
import { AddressesSection } from '../../../../components/detail/AddressesSection'
import { TasksSection } from '../../../../components/detail/TasksSection'
import { PersonHighlights } from '../../../../components/detail/PersonHighlights'
import {
  renderLinkedInDisplay,
  renderTwitterDisplay,
  renderMultilineMarkdownDisplay,
  InlineDictionaryEditor,
} from '../../../../components/detail/InlineEditors'
import { DetailFieldsSection, type DetailFieldConfig } from '@open-mercato/ui/backend/detail'
import { isValidSocialUrl, isDetailNotFoundStatus } from '@open-mercato/core/modules/customers/lib/detailHelpers'
import type { ActivitySummary, DealSummary, TagSummary, TodoLinkSummary } from '../../../../components/detail/types'
import { RELATIONSHIP_HEALTH_ROUTE_KIND } from '../../../../lib/relationshipHealthConstants'
import { CustomDataSection } from '../../../../components/detail/CustomDataSection'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { normalizeCustomFieldSubmitValue } from '../../../../components/detail/customFieldUtils'
import { renderDictionaryColor, renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { ICON_SUGGESTIONS } from '../../../../lib/dictionaries'
import { createCustomerNotesAdapter } from '../../../../components/detail/notesAdapter'
import { readMarkdownPreferenceCookie, writeMarkdownPreferenceCookie } from '../../../../lib/markdownPreference'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { DetailTabsLayout } from '../../../../components/detail/DetailTabsLayout'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'

type PersonOverview = {
  interactionMode?: 'legacy' | 'canonical'
  person: {
    id: string
    displayName: string
    description?: string | null
    createdByUserId?: string | null
    createdByName?: string | null
    primaryEmail?: string | null
    primaryPhone?: string | null
    status?: string | null
    lifecycleStage?: string | null
    relationshipHealth?: string | null
    source?: string | null
    lastContactedAt?: string | null
    nextInteractionAt?: string | null
    nextInteractionName?: string | null
    nextInteractionRefId?: string | null
    nextInteractionIcon?: string | null
    nextInteractionColor?: string | null
    organizationId?: string | null
    updatedAt?: string | null
  }
  profile: {
    id: string
    firstName?: string | null
    lastName?: string | null
    preferredName?: string | null
    jobTitle?: string | null
    department?: string | null
    seniority?: string | null
    timezone?: string | null
    linkedInUrl?: string | null
    twitterUrl?: string | null
    companyEntityId?: string | null
  } | null
  customFields: Record<string, unknown>
  tags: TagSummary[]
  comments: CommentSummary[]
  activities: ActivitySummary[]
  deals: DealSummary[]
  todos: TodoLinkSummary[]
  viewer?: {
    userId: string | null
    name?: string | null
    email?: string | null
  } | null
}

type SectionKey = 'notes' | 'activities' | 'deals' | 'addresses' | 'tasks' | string

type ProfileEditableField = 'firstName' | 'lastName' | 'jobTitle' | 'department' | 'linkedInUrl' | 'twitterUrl'


export default function CustomerPersonDetailPage({ params }: { params?: { id?: string } }) {
  const id = params?.id
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])
  const router = useRouter()
  const searchParams = useSearchParams()
  const initialTab = React.useMemo(() => {
    const raw = searchParams?.get('tab')
    if (raw === 'notes' || raw === 'activities' || raw === 'deals' || raw === 'addresses' || raw === 'tasks') {
      return raw
    }
    return 'notes'
  }, [searchParams])
  const [data, setData] = React.useState<PersonOverview | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const access = useCustomerDetailAccess('people', data?.person, data?.interactionMode)
  const [activeTab, setActiveTab] = React.useState<SectionKey>(initialTab)
  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const [isDeleting, setIsDeleting] = React.useState(false)

  const handleSectionActionChange = React.useCallback((action: SectionAction | null) => {
    setSectionAction(action)
  }, [])

  const handleSectionAction = React.useCallback(() => {
    if (!sectionAction || sectionAction.disabled) return
    sectionAction.onClick()
  }, [sectionAction])

  const handleTabChange = React.useCallback((tab: SectionKey) => {
    if (tab === activeTab) return
    setSectionAction(null)
    setActiveTab(tab)
  }, [activeTab])
  const validators = React.useMemo(() => ({
    email: (value: string) => {
      if (!value) return null
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
      return emailRegex.test(value) ? null : t('customers.people.detail.inline.emailInvalid')
    },
    phone: (value: string) => {
      if (!value) return null
      return value.length >= 3 ? null : t('customers.people.detail.inline.phoneInvalid')
    },
    displayName: (value: string) => {
      const trimmed = value.trim()
      return trimmed.length ? null : t('customers.people.form.displayName.error')
    },
    linkedInUrl: (value: string) => {
      if (!value) return null
      const candidate = value.trim()
      return isValidSocialUrl(candidate, { hosts: ['linkedin.com'], pathRequired: true })
        ? null
        : t('customers.people.detail.inline.linkedInInvalid')
    },
    twitterUrl: (value: string) => {
      if (!value) return null
      const candidate = value.trim()
      return isValidSocialUrl(candidate, { hosts: ['twitter.com', 'x.com'], pathRequired: true })
        ? null
        : t('customers.people.detail.inline.twitterInvalid')
    },
  }), [t])

  const personId = data?.person?.id ?? null
  const mutationContextId = React.useMemo(
    () => (personId ? `customer-person:${personId}` : `customer-person:${id ?? 'pending'}`),
    [id, personId],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    personId?: string | null
    resourceKind: string
    resourceId?: string
    data: PersonOverview | null
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const injectionContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      personId,
      resourceKind: 'customers.person',
      resourceId: personId ?? (id ?? undefined),
      data,
      retryLastMutation,
    }),
    [data, id, mutationContextId, personId, retryLastMutation],
  )
  const runMutationWithContext = React.useCallback(
    async <T,>(
      operation: () => Promise<T>,
      mutationPayload?: Record<string, unknown>,
      onSuccess?: () => void | Promise<void>,
    ): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        onSuccess,
        context: injectionContext,
      })
    },
    [injectionContext, runMutation],
  )
  const notesAdapter = React.useMemo(
    () => createCustomerNotesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )
  const { widgets: injectedTabWidgets } = useInjectionWidgets('customers.person.detail:tabs', {
    context: injectionContext,
    triggerOnLoad: true,
  })
  const injectedTabs = React.useMemo(
    () =>
      (injectedTabWidgets ?? [])
        .filter((widget) => (widget.placement?.kind ?? 'tab') === 'tab')
        .map((widget) => {
          const id = widget.placement?.groupId ?? widget.widgetId
          const label = widget.placement?.groupLabel ?? widget.module.metadata.title
          const priority = typeof widget.placement?.priority === 'number' ? widget.placement.priority : 0
          const render = () => (
            <widget.module.Widget
              context={injectionContext}
              data={data}
              onDataChange={(next) => setData(next as PersonOverview)}
            />
          )
          return { id, label, priority, render }
        })
        .sort((a, b) => b.priority - a.priority),
    [data, injectedTabWidgets, injectionContext],
  )
  const injectedTabMap = React.useMemo(() => new Map(injectedTabs.map((tab) => [tab.id, tab.render])), [injectedTabs])

  const tabs = React.useMemo(
    () => [
      ...(access.canViewActivities ? [{ id: 'notes' as const, label: t('customers.people.detail.tabs.notes') }] : []),
      ...(access.canViewActivities ? [{ id: 'activities' as const, label: t('customers.people.detail.tabs.activities') }] : []),
      ...(access.canViewDeals ? [{ id: 'deals' as const, label: t('customers.people.detail.tabs.deals') }] : []),
      ...(access.canViewActivities ? [{ id: 'addresses' as const, label: t('customers.people.detail.tabs.addresses') }] : []),
      ...(access.canViewTasks ? [{ id: 'tasks' as const, label: t('customers.people.detail.tabs.tasks') }] : []),
      ...injectedTabs.map((tab) => ({ id: tab.id as SectionKey, label: tab.label })),
    ],
    [access.canViewActivities, access.canViewDeals, access.canViewTasks, injectedTabs, t]
  )
  const visibleTab = tabs.some((tab) => tab.id === activeTab) ? activeTab : tabs[0]?.id

  React.useEffect(() => {
    if (access.isReady && data && visibleTab && activeTab !== visibleTab) setActiveTab(visibleTab)
  }, [access.isReady, activeTab, data, visibleTab])

  const personName = React.useMemo(
    () => (data?.person?.displayName ? data.person.displayName : t('customers.people.list.deleteFallbackName')),
    [data?.person?.displayName, t]
  )

  const dealsScope = React.useMemo(
    () => (personId ? ({ kind: 'person', entityId: personId } as const) : null),
    [personId],
  )
  const dealSelectOptions = React.useMemo(
    () =>
      Array.isArray(data?.deals)
        ? data.deals
            .map((deal) => {
              if (!deal || typeof deal !== 'object') return null
              const record = deal as Record<string, unknown>
              const id = typeof record.id === 'string' ? record.id : ''
              if (!id) return null
              const rawTitle = typeof record.title === 'string' ? record.title.trim() : ''
              const label = rawTitle.length ? rawTitle : id
              return { id, label }
            })
            .filter((option): option is { id: string; label: string } => option !== null)
        : [],
    [data?.deals],
  )
  const handleNotesLoadingChange = React.useCallback(() => {}, [])

  const handleActivitiesLoadingChange = React.useCallback(() => {}, [])

  const handleDealsLoadingChange = React.useCallback(() => {}, [])

  const handleAddressesLoadingChange = React.useCallback(() => {}, [])

  const handleTasksLoadingChange = React.useCallback(() => {}, [])

  const initialLoadDoneRef = React.useRef(false)
  const loadData = React.useCallback(async () => {
    if (!id) {
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    if (!initialLoadDoneRef.current) {
      setIsLoading(true)
    }
    setError(null)
    setIsNotFound(false)
    try {
      const payload = await readApiResultOrThrow<PersonOverview>(
        `/api/customers/people/${encodeURIComponent(id)}?include=todos`,
        undefined,
        { errorMessage: t('customers.people.detail.error.load') },
      )
      setData(payload as PersonOverview)
    } catch (err) {
      if (isDetailNotFoundStatus((err as { status?: number }).status)) {
        setIsNotFound(true)
      } else {
        const message = err instanceof Error ? err.message : t('customers.people.detail.error.load')
        setError(message)
      }
      if (!initialLoadDoneRef.current) setData(null)
    } finally {
      setIsLoading(false)
      initialLoadDoneRef.current = true
    }
  }, [id, t])

  React.useEffect(() => {
    loadData().catch(() => {})
  }, [loadData])
  useInteractionUndoRefresh(activeTab === 'activities' ? undefined : loadData, 'customers.people.detail')

  const savePerson = React.useCallback(
    async (patch: Record<string, unknown>, apply: (prev: PersonOverview) => PersonOverview) => {
      if (!data) return
      const payload = { ...patch, id: data.person.id, organizationId: data.person.organizationId }
      const result = await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader((data?.person as { updatedAt?: string } | undefined)?.updatedAt),
          () => apiCallOrThrow<{ ok?: boolean; updatedAt?: string | null }>(
            '/api/customers/people',
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            },
            { errorMessage: t('customers.people.detail.inline.error') },
          ),
        ),
        payload,
      )
      // Refresh the optimistic-lock token so the next sequential inline edit does not
      // send a stale updatedAt and falsely 409 (#2055, default-ON locking).
      const nextUpdatedAt = result?.result?.updatedAt ?? null
      setData((prev) => {
        if (!prev) return prev
        const applied = apply(prev)
        return nextUpdatedAt
          ? { ...applied, person: { ...applied.person, updatedAt: nextUpdatedAt } }
          : applied
      })
    },
    [data, runMutationWithContext, t]
  )

  const updateDisplayName = React.useCallback(
    async (next: string | null) => {
      const send = typeof next === 'string' ? next : ''
      await savePerson(
        { displayName: send },
        (prev) => ({
          ...prev,
          person: {
            ...prev.person,
            displayName: next && next.length ? next : prev.person.displayName,
          },
        })
      )
    },
    [savePerson]
  )

  const updateProfileField = React.useCallback(
    async (field: ProfileEditableField, next: string | null) => {
      const send = typeof next === 'string' ? next : ''
      await savePerson(
        { [field]: send },
        (prev) => {
          if (!prev.profile) return prev
          const nextValue = next && next.length ? next : null
          return {
            ...prev,
            profile: {
              ...prev.profile,
              [field]: nextValue,
            },
          }
        }
      )
    },
    [savePerson]
  )

  const handleDelete = React.useCallback(async () => {
    if (!personId) return
    const confirmed = await confirm({
      title: t('customers.people.list.deleteConfirm', undefined, { name: personName }),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsDeleting(true)
    try {
      await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader((data?.person as { updatedAt?: string } | undefined)?.updatedAt),
          () => apiCallOrThrow(
            `/api/customers/people?id=${encodeURIComponent(personId)}`,
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            },
            { errorMessage: t('customers.people.list.deleteError') },
          ),
        ),
        { id: personId },
      )
      flash(t('customers.people.list.deleteSuccess'), 'success')
      router.push('/backend/customers/people')
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customers.people.list.deleteError')
      flash(message, 'error')
    } finally {
      setIsDeleting(false)
    }
  }, [confirm, personId, personName, router, runMutationWithContext, t])

  const handleTagsChange = React.useCallback((nextTags: TagOption[]) => {
    setData((prev) => (prev ? { ...prev, tags: nextTags } : prev))
  }, [])
  
  const handleCustomFieldsSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      if (!data) {
        throw new Error(t('customers.people.detail.inline.error'))
      }
      const customPayload = collectCustomFieldValues(values, {
        transform: (value) => normalizeCustomFieldSubmitValue(value),
      })
      const prefixed: Record<string, unknown> = {}
      for (const [fieldId, value] of Object.entries(customPayload)) {
        prefixed[`cf_${fieldId}`] = value
      }
      if (!Object.keys(customPayload).length) {
        flash(t('ui.forms.flash.saveSuccess'), 'success')
        return
      }
      let nextUpdatedAt: string | null = null
      try {
        const payload = {
          id: data.person.id,
          organizationId: data.person.organizationId,
          customFields: customPayload,
        }
        const result = await runMutationWithContext(
          () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader((data?.person as { updatedAt?: string } | undefined)?.updatedAt),
            () => apiCallOrThrow<{ ok?: boolean; updatedAt?: string | null }>(
              '/api/customers/people',
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
              },
              { errorMessage: t('customers.people.detail.inline.error') },
            ),
          ),
          payload,
        )
        nextUpdatedAt = result?.result?.updatedAt ?? null
      } catch (err) {
        if (extractOptimisticLockConflict(err) || extractRecordLockConflict(err)) throw err
        const { message: helperMessage, fieldErrors } = mapCrudServerErrorToFormErrors(err)
        const mappedErrors = fieldErrors
          ? Object.entries(fieldErrors).reduce<Record<string, string>>((acc, [key, value]) => {
              const formKey = key.startsWith('cf_') ? key : `cf_${key}`
              acc[formKey] = value
              return acc
            }, {})
          : undefined
        const error = new Error(helperMessage ?? t('customers.people.detail.inline.error')) as Error & {
          fieldErrors?: Record<string, string>
        }
        if (mappedErrors && Object.keys(mappedErrors).length) error.fieldErrors = mappedErrors
        throw error
      }
      setData((prev) => {
        if (!prev) return prev
        const nextCustomFields = { ...prefixed }
        return { ...prev, customFields: nextCustomFields, person: nextUpdatedAt ? { ...prev.person, updatedAt: nextUpdatedAt } : prev.person }
      })
        flash(t('ui.forms.flash.saveSuccess'), 'success')
      },
      [data, runMutationWithContext, t]
    )
  
    if (isLoading) {
      return (
        <Page>
          <PageBody>
            <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
              <Spinner className="h-6 w-6" />
              <span>{t('customers.people.detail.loading')}</span>
            </div>
          </PageBody>
        </Page>
      )
    }
  
    if (isNotFound) {
      return (
        <Page>
          <PageBody>
            <RecordNotFoundState
              label={t('customers.people.detail.error.notFound', 'Person not found.')}
              backHref="/backend/customers/people"
              backLabel={t('customers.people.detail.actions.backToList', 'Back to people')}
            />
          </PageBody>
        </Page>
      )
    }

    if (error || !data || !personId) {
      return (
        <Page>
          <PageBody>
            <ErrorMessage
              label={error ?? t('customers.people.detail.error.notFound', 'Person not found.')}
              action={
                <Button asChild variant="outline" size="sm">
                  <Link href="/backend/customers/people">
                    {t('customers.people.detail.actions.backToList', 'Back to people')}
                  </Link>
                </Button>
              }
            />
          </PageBody>
        </Page>
      )
    }
  
    const { person, profile } = data
  
    const detailFields: DetailFieldConfig[] = [
      {
        key: 'displayName',
        kind: 'text',
        label: t('customers.people.detail.fields.displayName'),
        value: person.displayName,
        placeholder: t('customers.people.form.displayName.placeholder'),
        emptyLabel: t('customers.people.detail.noValue'),
        validator: validators.displayName,
        onSave: updateDisplayName,
      },
      {
        key: 'firstName',
        kind: 'text',
        label: t('customers.people.form.firstName'),
        value: profile?.firstName ?? null,
        placeholder: t('customers.people.form.firstName'),
        emptyLabel: t('customers.people.detail.noValue'),
        onSave: (next) => updateProfileField('firstName', next),
      },
      {
        key: 'lastName',
        kind: 'text',
        label: t('customers.people.form.lastName'),
        value: profile?.lastName ?? null,
        placeholder: t('customers.people.form.lastName'),
        emptyLabel: t('customers.people.detail.noValue'),
        onSave: (next) => updateProfileField('lastName', next),
      },
      {
        key: 'jobTitle',
        kind: 'custom',
        label: t('customers.people.form.jobTitle'),
        emptyLabel: t('customers.people.detail.noValue'),
        render: () => (
          <InlineDictionaryEditor
            label={t('customers.people.form.jobTitle')}
            value={profile?.jobTitle ?? null}
            emptyLabel={t('customers.people.detail.noValue')}
            kind="job-titles"
            onSave={async (next) => updateProfileField('jobTitle', next)}
            selectClassName="h-9 w-full rounded border px-3 text-sm"
            variant="muted"
            activateOnClick
          />
        ),
      },
      {
        key: 'lifecycleStage',
        kind: 'custom',
        label: t('customers.people.detail.fields.lifecycleStage'),
        emptyLabel: t('customers.people.detail.noValue'),
        render: () => (
          <InlineDictionaryEditor
            label={t('customers.people.detail.fields.lifecycleStage')}
            value={person.lifecycleStage ?? null}
            emptyLabel={t('customers.people.detail.noValue')}
            kind="lifecycle-stages"
            onSave={async (next) => {
              const send = typeof next === 'string' ? next : ''
              await savePerson(
                { lifecycleStage: send },
                (prev) => ({
                  ...prev,
                  person: { ...prev.person, lifecycleStage: next && next.length ? next : null },
                })
              )
            }}
            selectClassName="h-9 w-full rounded border px-3 text-sm"
            variant="muted"
            activateOnClick
          />
        ),
      },
      {
        key: 'relationshipHealth',
        kind: 'custom',
        label: t('customers.relationshipHealth.label'),
        emptyLabel: t('customers.people.detail.noValue'),
        render: () => (
          <InlineDictionaryEditor
            label={t('customers.relationshipHealth.label')}
            value={person.relationshipHealth ?? null}
            emptyLabel={t('customers.people.detail.noValue')}
            kind={RELATIONSHIP_HEALTH_ROUTE_KIND}
            onSave={async (next) => {
              const relationshipHealth = next && next.trim().length ? next : null
              await savePerson({ relationshipHealth }, (previous) => ({
                ...previous,
                person: { ...previous.person, relationshipHealth },
              }))
            }}
            selectClassName="h-9 w-full rounded border px-3 text-sm"
            variant="muted"
            activateOnClick
          />
        ),
      },
      {
        key: 'source',
        kind: 'custom',
        label: t('customers.people.form.source'),
        emptyLabel: t('customers.people.detail.noValue'),
        render: () => (
          <InlineDictionaryEditor
            label={t('customers.people.form.source')}
            value={person.source ?? null}
            emptyLabel={t('customers.people.detail.noValue')}
            kind="sources"
            onSave={async (next) => {
              const send = typeof next === 'string' ? next : ''
              await savePerson(
                { source: send },
                (prev) => ({
                  ...prev,
                  person: { ...prev.person, source: next && next.length ? next : null },
                })
              )
            }}
            selectClassName="h-9 w-full rounded border px-3 text-sm"
            variant="muted"
            activateOnClick
          />
        ),
      },
      {
        key: 'description',
        kind: 'multiline',
        label: t('customers.people.form.description'),
        value: person.description ?? null,
        placeholder: t('customers.people.form.description'),
        emptyLabel: t('customers.people.detail.noValue'),
        gridClassName: 'sm:col-span-2 xl:col-span-3',
        renderDisplay: renderMultilineMarkdownDisplay,
        onSave: async (next) => {
          const send = typeof next === 'string' ? next : ''
          await savePerson(
            { description: send },
            (prev) => ({
              ...prev,
              person: { ...prev.person, description: next && next.length ? next : null },
            })
          )
        },
      },
      {
        key: 'department',
        kind: 'text',
        label: t('customers.people.detail.fields.department'),
        value: profile?.department ?? null,
        placeholder: t('customers.people.detail.fields.department'),
        emptyLabel: t('customers.people.detail.noValue'),
        onSave: (next) => updateProfileField('department', next),
      },
      {
        key: 'linkedInUrl',
        kind: 'text',
        label: t('customers.people.detail.fields.linkedIn'),
        value: profile?.linkedInUrl ?? null,
        placeholder: t('customers.people.detail.fields.linkedIn'),
        emptyLabel: t('customers.people.detail.noValue'),
        onSave: (next) => updateProfileField('linkedInUrl', next),
        inputType: 'url',
        validator: validators.linkedInUrl,
        renderDisplay: renderLinkedInDisplay,
      },
      {
        key: 'twitterUrl',
        kind: 'text',
        label: t('customers.people.detail.fields.twitter'),
        value: profile?.twitterUrl ?? null,
        placeholder: t('customers.people.detail.fields.twitter'),
        emptyLabel: t('customers.people.detail.noValue'),
        onSave: (next) => updateProfileField('twitterUrl', next),
        inputType: 'url',
        validator: validators.twitterUrl,
        renderDisplay: renderTwitterDisplay,
      },
    ]
  
    return (
      <Page>
        <PageBody className="space-y-8">
          <DetailReadOnly readOnly={!access.canEdit}>
            <PersonHighlights
              person={person}
              profile={profile}
              createdByUserId={person.createdByUserId}
              createdByName={person.createdByName}
              validators={{
                email: validators.email,
                phone: validators.phone,
                displayName: validators.displayName,
              }}
              utilityActions={access.canCompose ? (
                <SendObjectMessageDialog
                  object={{
                    entityModule: 'customers',
                    entityType: 'person',
                    entityId: personId,
                    previewData: {
                      title: person.displayName,
                      subtitle: person.primaryEmail ?? undefined,
                      metadata: {
                        [t('customers.people.detail.highlights.primaryPhone')]: person.primaryPhone ?? '-',
                        [t('customers.people.detail.fields.jobTitle')]: profile?.jobTitle ?? '-',
                      },
                    },
                  }}
                  viewHref={`/backend/customers/people/${personId}`}
                />
              ) : null}
              onDisplayNameSave={updateDisplayName}
              onPrimaryEmailSave={async (next) => {
                const send = typeof next === 'string' ? next : ''
                await savePerson(
                  { primaryEmail: send },
                  (prev) => ({
                    ...prev,
                    person: {
                      ...prev.person,
                      primaryEmail: next && next.length ? next.toLowerCase() : null,
                    },
                  })
                )
              }}
              onPrimaryPhoneSave={async (next) => {
                const send = typeof next === 'string' ? next : ''
                await savePerson(
                  { primaryPhone: send },
                  (prev) => ({
                    ...prev,
                    person: {
                      ...prev.person,
                      primaryPhone: next && next.length ? next : null,
                    },
                  })
                )
              }}
              onStatusSave={async (next) => {
                const send = typeof next === 'string' ? next : ''
                await savePerson(
                  { status: send },
                  (prev) => ({
                    ...prev,
                    person: {
                      ...prev.person,
                      status: next && next.length ? next : null,
                    },
                  })
                )
              }}
              onNextInteractionSave={async (next) => {
                await savePerson(
                  {
                    nextInteraction: next
                      ? {
                          at: next.at,
                          name: next.name,
                          refId: next.refId ?? undefined,
                          icon: next.icon ?? undefined,
                          color: next.color ?? undefined,
                        }
                      : null,
                  },
                  (prev) => ({
                    ...prev,
                    person: {
                      ...prev.person,
                      nextInteractionAt: next ? next.at : null,
                      nextInteractionName: next ? next.name || null : null,
                      nextInteractionRefId: next ? next.refId || null : null,
                      nextInteractionIcon: next ? next.icon || null : null,
                      nextInteractionColor: next ? next.color || null : null,
                    },
                  })
                )
              }}
              onDelete={handleDelete}
              isDeleting={isDeleting}
              onCompanySave={async (next) => {
                const normalized = typeof next === 'string' && next.trim().length ? next.trim() : null
                await savePerson(
                  { companyEntityId: normalized },
                  (prev) => {
                    if (!prev.profile) return prev
                    return {
                      ...prev,
                      profile: {
                        ...prev.profile,
                        companyEntityId: normalized,
                      },
                    }
                  }
                )
              }}
            />
          </DetailReadOnly>
  
          {visibleTab ? <DetailTabsLayout
            tabs={tabs}
            activeTab={visibleTab}
            onTabChange={handleTabChange}
            sectionAction={visibleTab === activeTab ? sectionAction : null}
            onSectionAction={handleSectionAction}
            navAriaLabel={t('customers.people.detail.tabs.label', 'Person detail sections')}
            headerClassName="mb-1"
          >
            {(() => {
              const injected = injectedTabMap.get(visibleTab)
              if (injected) return injected()
              if (visibleTab === 'notes') {
                return (
                  <NotesSection
                    readOnly={!access.canManageActivities}
                    entityId={personId}
                    dealOptions={dealSelectOptions}
                    emptyLabel={t('customers.people.detail.empty.comments')}
                    viewerUserId={data.viewer?.userId ?? null}
                    viewerName={data.viewer?.name ?? null}
                    viewerEmail={data.viewer?.email ?? null}
                    addActionLabel={t('customers.people.detail.notes.addLabel')}
                    emptyState={{
                      title: t('customers.people.detail.emptyState.notes.title'),
                      actionLabel: t('customers.people.detail.emptyState.notes.action'),
                    }}
                    onActionChange={handleSectionActionChange}
                    translator={detailTranslator}
                    onLoadingChange={handleNotesLoadingChange}
                    dataAdapter={notesAdapter}
                    renderIcon={renderDictionaryIcon}
                    renderColor={renderDictionaryColor}
                    iconSuggestions={ICON_SUGGESTIONS}
                    readMarkdownPreference={readMarkdownPreferenceCookie}
                    writeMarkdownPreference={writeMarkdownPreferenceCookie}
                  />
                )
              }
              if (visibleTab === 'activities') {
                return (
                  <ActivitiesSection
                    canViewInteractions={access.canViewInteractions}
                    canMarkDone={access.canManageInteractions}
                    readOnly={!access.canManageActivities && !access.canManageInteractions}
                    entityId={personId}
                    includeLinked
                    dealOptions={dealSelectOptions}
                    defaultEntityId={personId ?? undefined}
                    runGuardedMutation={runMutationWithContext}
                    onDataRefresh={loadData}
                    addActionLabel={t('customers.people.detail.activities.add')}
                    emptyState={{
                      title: t('customers.people.detail.emptyState.activities.title'),
                      actionLabel: t('customers.people.detail.emptyState.activities.action'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleActivitiesLoadingChange}
                  />
                )
              }
              if (visibleTab === 'deals') {
                return (
                  <DealsSection
                    canManage={access.canManageDeals}
                    scope={dealsScope}
                    emptyLabel={t('customers.people.detail.empty.deals')}
                    addActionLabel={t('customers.people.detail.actions.addDeal')}
                    emptyState={{
                      title: t('customers.people.detail.emptyState.deals.title'),
                      actionLabel: t('customers.people.detail.emptyState.deals.action'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleDealsLoadingChange}
                    onDataRefresh={loadData}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                  />
                )
              }
              if (visibleTab === 'addresses') {
                return (
                  <AddressesSection
                    readOnly={!access.canManageActivities}
                    entityId={personId}
                    emptyLabel={t('customers.people.detail.empty.addresses')}
                    addActionLabel={t('customers.people.detail.addresses.add')}
                    emptyState={{
                      title: t('customers.people.detail.emptyState.addresses.title'),
                      actionLabel: t('customers.people.detail.emptyState.addresses.action'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleAddressesLoadingChange}
                    translator={detailTranslator}
                  />
                )
              }
              if (visibleTab === 'tasks') {
                return (
                  <TasksSection
                    useLegacyReadEndpoint={access.useLegacyTaskRead}
                    readOnly={!access.canManageInteractions}
                    entityId={personId}
                    initialTasks={data.todos}
                    runGuardedMutation={runMutationWithContext}
                    emptyLabel={t('customers.people.detail.empty.todos')}
                    addActionLabel={t('customers.people.detail.tasks.add')}
                    emptyState={{
                      title: t('customers.people.detail.emptyState.tasks.title'),
                      actionLabel: t('customers.people.detail.emptyState.tasks.action'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleTasksLoadingChange}
                    translator={detailTranslator}
                    entityName={personName}
                    dialogContextKey="customers.people.detail.tasks.dialog.context"
                    dialogContextFallback="This task will be linked to {{name}}"
                  />
                )
              }
              return null
            })()}
          </DetailTabsLayout> : null}
  
          <div className="space-y-6">
            <div className="space-y-3">
              <h2 className="text-sm font-semibold">{t('customers.people.detail.sections.details')}</h2>
              <DetailReadOnly readOnly={!access.canEdit}>
                <DetailFieldsSection fields={detailFields} />
              </DetailReadOnly>
              <InjectionSpot
                spotId={extensionPoints.hosts.personLegacyDetails.spotId}
                context={injectionContext}
                data={data}
                onDataChange={(next) => setData(next as PersonOverview)}
              />
            </div>

            <DetailReadOnly readOnly={!access.canEdit}>
              <CustomDataSection
                entityIds={[E.customers.customer_entity, E.customers.customer_person_profile]}
                values={data.customFields ?? {}}
                onSubmit={handleCustomFieldsSubmit}
                title={t('customers.people.detail.sections.customFields')}
              />
            </DetailReadOnly>
  
            <TagsSection
              entityId={data.person.id}
              tags={data.tags}
              onChange={handleTagsChange}
              isSubmitting={false}
            />
          </div>

        </PageBody>
        {ConfirmDialogElement}
      </Page>
    )
  }
  
