"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { DetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { useCustomerDetailAccess } from '../../../../components/detail/useCustomerDetailAccess'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Separator } from '@open-mercato/ui/primitives/separator'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { mapCrudServerErrorToFormErrors } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { parseLocaleNumber } from '@open-mercato/shared/lib/number'
import { RecordNotFoundState, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { DetailFieldsSection, type DetailFieldConfig } from '@open-mercato/ui/backend/detail'
import {
  ActivitiesSection,
} from '../../../../components/detail/ActivitiesSection'
import { useInteractionUndoRefresh } from '../../../../components/detail/hooks/useInteractionUndoRefresh'
import {
  NotesSection,
  type CommentSummary,
  type SectionAction,
} from '@open-mercato/ui/backend/detail'
import {
  TagsSection,
  type TagOption,
} from '../../../../components/detail/TagsSection'
import { DealsSection } from '../../../../components/detail/DealsSection'
import { AddressesSection } from '../../../../components/detail/AddressesSection'
import { TasksSection } from '../../../../components/detail/TasksSection'
import { readLegacyRelationshipHealthState, withoutLegacyRelationshipHealth } from '../../../../components/detail/relationshipHealthDisplay'
import { RelationshipHealthLegacyAlert } from '../../../../components/detail/RelationshipHealthLegacyAlert'
import { RELATIONSHIP_HEALTH_ROUTE_KIND } from '../../../../lib/relationshipHealthConstants'
import { CustomDataSection } from '../../../../components/detail/CustomDataSection'
import { CompanyHighlights } from '../../../../components/detail/CompanyHighlights'
import { normalizeCustomFieldSubmitValue } from '../../../../components/detail/customFieldUtils'
import { InlineDictionaryEditor, renderMultilineMarkdownDisplay } from '../../../../components/detail/InlineEditors'
import { formatTemplate } from '../../../../components/detail/utils'
import { coerceDisplayName } from '../../../../lib/displayName'
import { isDetailNotFoundStatus } from '@open-mercato/core/modules/customers/lib/detailHelpers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import {
  CompanyPeopleSection,
  type CompanyPersonSummary,
} from '../../../../components/detail/CompanyPeopleSection'
import { AnnualRevenueField } from '../../../../components/detail/AnnualRevenueField'
import type { ActivitySummary, DealSummary, TagSummary, TodoLinkSummary } from '../../../../components/detail/types'
import { renderDictionaryColor, renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { ICON_SUGGESTIONS } from '../../../../lib/dictionaries'
import { createCustomerNotesAdapter } from '../../../../components/detail/notesAdapter'
import { readMarkdownPreferenceCookie, writeMarkdownPreferenceCookie } from '../../../../lib/markdownPreference'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { DetailTabsLayout } from '../../../../components/detail/DetailTabsLayout'
import { usePeopleAccess } from '../../../../components/detail/usePeopleAccess'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'

type CompanyOverview = {
  interactionMode?: 'legacy' | 'canonical'
  company: {
    id: string
    displayName: string
    description?: string | null
    ownerUserId?: string | null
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
    legalName?: string | null
    brandName?: string | null
    domain?: string | null
    websiteUrl?: string | null
    industry?: string | null
    sizeBucket?: string | null
    annualRevenue?: string | null
  } | null
  customFields: Record<string, unknown>
  tags: TagSummary[]
  comments: CommentSummary[]
  activities: ActivitySummary[]
  deals: DealSummary[]
  todos: TodoLinkSummary[]
  people: CompanyPersonSummary[]
  counts?: { people?: number }
  viewer?: {
    userId: string | null
    name?: string | null
    email?: string | null
  } | null
}

type SectionKey = 'notes' | 'activities' | 'deals' | 'people' | 'addresses' | 'tasks' | string

export default function CustomerCompanyDetailPage({ params }: { params?: { id?: string } }) {
  const id = params?.id
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])
  const router = useRouter()
  const searchParams = useSearchParams()
  const initialTab = React.useMemo(() => {
    const raw = searchParams?.get('tab')
    if (raw === 'notes' || raw === 'activities' || raw === 'deals' || raw === 'people' || raw === 'addresses' || raw === 'tasks') {
      return raw
    }
    return 'notes'
  }, [searchParams])
  const [data, setData] = React.useState<CompanyOverview | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const access = useCustomerDetailAccess('companies', data?.company, data?.interactionMode)
  const [activeTab, setActiveTab] = React.useState<SectionKey>(initialTab)
  const { canViewPeople } = usePeopleAccess()
  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const [isDeleting, setIsDeleting] = React.useState(false)
  const currentCompanyId = data?.company?.id ?? null
  const companyDisplayName = coerceDisplayName(data?.company?.displayName)
  const companyName = companyDisplayName.trim().length
    ? companyDisplayName
    : t('customers.companies.list.deleteFallbackName', 'this company')
  const translateCompanyDetail = React.useCallback(
    (key: string, fallback?: string, params?: Record<string, string | number>) => {
      const mappedKey = key.startsWith('customers.people.detail.')
        ? key.replace('customers.people.detail.', 'customers.companies.detail.')
        : key
      const adjustedFallback =
        key.startsWith('customers.people.detail.') && fallback
          ? fallback
              .replace(/\bPerson\b/g, 'Company')
              .replace(/\bperson\b/g, 'company')
              .replace(/\bPeople\b/g, 'Companies')
              .replace(/\bpeople\b/g, 'companies')
          : fallback
      const translated = t(mappedKey, params)
      if (translated !== mappedKey || mappedKey === key) return translated
      const fallbackValue = t(key, params)
      if (fallbackValue !== key) return fallbackValue
      if (!adjustedFallback) return mappedKey
      return formatTemplate(adjustedFallback, params)
    },
    [t],
  )
  const sectionLoaderLabel =
    activeTab === 'activities'
      ? t('customers.companies.detail.activities.loading', 'Loading activities…')
      : activeTab === 'deals'
        ? t('customers.companies.detail.deals.loading', 'Loading deals…')
        : activeTab === 'people'
          ? t('customers.companies.detail.people.loading', 'Loading people…')
        : t('customers.companies.detail.sectionLoading', 'Loading…')
  const mutationContextId = React.useMemo(
    () => (currentCompanyId ? `customer-company:${currentCompanyId}` : `customer-company:${id ?? 'pending'}`),
    [currentCompanyId, id],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    companyId?: string | null
    resourceKind: string
    resourceId?: string
    data: CompanyOverview | null
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const injectionContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      companyId: currentCompanyId,
      resourceKind: 'customers.company',
      resourceId: currentCompanyId ?? (id ?? undefined),
      data,
      retryLastMutation,
    }),
    [currentCompanyId, data, id, mutationContextId, retryLastMutation],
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
      return emailRegex.test(value) ? null : t('customers.companies.detail.inline.emailInvalid', 'Enter a valid email address.')
    },
    phone: (value: string) => {
      if (!value) return null
      return value.length >= 3 ? null : t('customers.companies.detail.inline.phoneInvalid', 'Phone number is too short.')
    },
    displayName: (value: string) => {
      const trimmed = value.trim()
      return trimmed.length ? null : t('customers.companies.form.displayName.error', 'Company name is required.')
    },
    website: (value: string) => {
      if (!value) return null
      try {
        const url = new URL(value.trim())
        return url.protocol === 'http:' || url.protocol === 'https:'
          ? null
          : t('customers.companies.detail.inline.websiteInvalid', 'Use a valid http(s) address.')
      } catch {
        return t('customers.companies.detail.inline.websiteInvalid', 'Use a valid http(s) address.')
      }
    },
    annualRevenue: (value: string) => {
      if (!value) return null
      const amount = parseLocaleNumber(value, locale)
      if (amount === null || amount < 0) {
        return t('customers.companies.detail.inline.annualRevenueInvalid', 'Enter a non-negative number.')
      }
      return null
    },
  }), [locale, t])

  const { widgets: injectedTabWidgets } = useInjectionWidgets('customers.company.detail:tabs', {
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
              onDataChange={(next) => setData(next as CompanyOverview)}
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
      ...(access.canViewActivities ? [{ id: 'notes' as const, label: t('customers.companies.detail.tabs.notes', 'Notes') }] : []),
      ...(access.canViewActivities ? [{ id: 'activities' as const, label: t('customers.companies.detail.tabs.activities', 'Activities') }] : []),
      ...(access.canViewDeals ? [{ id: 'deals' as const, label: t('customers.companies.detail.tabs.deals', 'Deals') }] : []),
      ...(canViewPeople ? [{ id: 'people' as const, label: t('customers.companies.detail.tabs.people', 'People') }] : []),
      ...(access.canViewActivities ? [{ id: 'addresses' as const, label: t('customers.companies.detail.tabs.addresses', 'Addresses') }] : []),
      ...(access.canViewTasks ? [{ id: 'tasks' as const, label: t('customers.companies.detail.tabs.tasks', 'Tasks') }] : []),
      ...injectedTabs.map((tab) => ({ id: tab.id as SectionKey, label: tab.label })),
    ],
    [access.canViewActivities, access.canViewDeals, access.canViewTasks, canViewPeople, injectedTabs, t],
  )
  const visibleTab = tabs.some((tab) => tab.id === activeTab) ? activeTab : tabs[0]?.id

  React.useEffect(() => {
    if (access.isReady && data && visibleTab && activeTab !== visibleTab) setActiveTab(visibleTab)
  }, [access.isReady, activeTab, data, visibleTab])

  // Bumped per request and on effect cleanup so only the latest response lands.
  const loadRequestRef = React.useRef(0)
  // The company whose overview is on screen; null while an error or not-found state replaces it.
  const loadedCompanyIdRef = React.useRef<string | null>(null)
  // The company the page currently targets. A child may still hold a previous
  // company's loadData (e.g. a Mark done that resolves after navigation); such
  // a call must not start a request that would replace this company's overview.
  const activeCompanyIdRef = React.useRef(id)
  activeCompanyIdRef.current = id
  const loadData = React.useCallback(async () => {
    if (!id) {
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    const companyId = id
    if (activeCompanyIdRef.current !== companyId) return
    const requestId = ++loadRequestRef.current
    // A refresh of the company already on screen keeps the page (and any
    // unsaved inline drafts) mounted instead of flipping back to the spinner.
    const isInitialLoad = loadedCompanyIdRef.current !== companyId
    if (isInitialLoad) {
      setIsLoading(true)
      setError(null)
      setIsNotFound(false)
    }
    try {
      const search = new URLSearchParams()
      search.append('include', 'todos')
      search.append('include', 'people')
      const payload = await readApiResultOrThrow<CompanyOverview>(
        `/api/customers/companies/${encodeURIComponent(companyId)}?${search.toString()}`,
        undefined,
        { errorMessage: t('customers.companies.detail.error.load', 'Failed to load company.') },
      )
      if (requestId !== loadRequestRef.current) return
      loadedCompanyIdRef.current = companyId
      setData(payload as CompanyOverview)
    } catch (err) {
      if (requestId !== loadRequestRef.current) return
      if (isDetailNotFoundStatus((err as { status?: number }).status)) {
        loadedCompanyIdRef.current = null
        setIsNotFound(true)
        setData(null)
      } else if (isInitialLoad) {
        const message = err instanceof Error ? err.message : t('customers.companies.detail.error.load', 'Failed to load company.')
        loadedCompanyIdRef.current = null
        setError(message)
        setData(null)
      } else {
        // Background refresh: keep the overview on screen, but report the failure.
        reportTelemetryError(err, {
          module: 'customers',
          code: 'customers.company_overview_refresh_failed',
          attributes: { companyId },
        })
      }
    } finally {
      if (requestId === loadRequestRef.current) setIsLoading(false)
    }
  }, [id, t])
  useInteractionUndoRefresh(activeTab === 'activities' ? undefined : loadData, 'customers.companies.detail')

  React.useEffect(() => {
    loadData().catch(() => {})
    return () => {
      loadRequestRef.current += 1
    }
  }, [loadData])

  const saveCompany = React.useCallback(
    async (patch: Record<string, unknown>, apply: (prev: CompanyOverview) => CompanyOverview) => {
      if (!data) return
      const payload = { id: data.company.id, ...patch }
      const result = await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader((data?.company as { updatedAt?: string } | undefined)?.updatedAt),
          () => apiCallOrThrow<{ ok?: boolean; updatedAt?: string | null }>(
            '/api/customers/companies',
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            },
            { errorMessage: t('customers.companies.detail.inline.error', 'Unable to update company.') },
          ),
        ),
        payload,
      )
      // Refresh the optimistic-lock token so the next sequential inline edit does
      // not send a stale updatedAt and falsely 409 (#2055, default-ON locking).
      const nextUpdatedAt = result?.result?.updatedAt ?? null
      setData((prev) => {
        if (!prev) return prev
        const applied = apply(prev)
        return nextUpdatedAt
          ? { ...applied, company: { ...applied.company, updatedAt: nextUpdatedAt } }
          : applied
      })
    },
    [data, runMutationWithContext, t],
  )

  const updateDisplayName = React.useCallback(
    async (next: string | null) => {
      const send = typeof next === 'string' ? next : ''
      await saveCompany(
        { displayName: send },
        (prev) => ({
          ...prev,
          company: {
            ...prev.company,
            displayName: next && next.length ? next : prev.company.displayName,
          },
        })
      )
    },
    [saveCompany],
  )

  const updateCompanyField = React.useCallback(
    async (field: 'primaryEmail' | 'primaryPhone' | 'status' | 'lifecycleStage' | 'source', next: string | null) => {
      const send = typeof next === 'string' ? next : ''
      await saveCompany(
        { [field]: send },
        (prev) => ({
          ...prev,
          company: {
            ...prev.company,
            [field]: next && next.length ? next : null,
          },
        })
      )
    },
    [saveCompany],
  )

  const saveRelationshipHealth = React.useCallback(
    async (next: string | null) => {
      const relationshipHealth = next && next.trim().length ? next : null
      await saveCompany(
        { relationshipHealth },
        (previous) => ({
          ...previous,
          company: { ...previous.company, relationshipHealth },
          customFields: relationshipHealth === null
            ? withoutLegacyRelationshipHealth(previous.customFields)
            : previous.customFields,
        }),
      )
    },
    [saveCompany],
  )

  const applyLegacyRelationshipHealth = React.useCallback(
    async (next: string | null) => {
      try {
        await saveRelationshipHealth(next)
      } catch (err) {
        if (surfaceRecordConflict(err, t)) return
        reportTelemetryError(err, { module: 'customers', code: 'customers.company_legacy_health_update_failed' })
        flash(err instanceof Error ? err.message : t('customers.companies.detail.inline.error', 'Unable to update company.'), 'error')
      }
    },
    [saveRelationshipHealth, t],
  )

  const updateProfileField = React.useCallback(
    async (
      field: 'brandName' | 'legalName' | 'websiteUrl' | 'industry' | 'domain' | 'sizeBucket',
      next: string | null,
    ) => {
      const send = typeof next === 'string' ? next : ''
      await saveCompany(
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
    [saveCompany],
  )

  const submitCustomFields = React.useCallback(
    async (prefixedValues: Record<string, unknown>, { showFlash = true } = {}) => {
      if (!data) throw new Error(t('customers.companies.detail.inline.error', 'Unable to update company.'))
      const customPayload = withoutLegacyRelationshipHealth(collectCustomFieldValues(prefixedValues, {
        transform: (value) => normalizeCustomFieldSubmitValue(value),
      }))
      const normalized: Record<string, unknown> = {}
      for (const [fieldId, value] of Object.entries(customPayload)) {
        normalized[`cf_${fieldId}`] = value
      }
      if (!Object.keys(customPayload).length) {
        if (showFlash) flash(t('ui.forms.flash.saveSuccess', 'Saved successfully.'), 'success')
        return
      }
      const payload = {
        id: data.company.id,
        customFields: customPayload,
      }
      let customFieldsUpdatedAt: string | null = null
      try {
        const result = await runMutationWithContext(
          () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader((data?.company as { updatedAt?: string } | undefined)?.updatedAt),
            () => apiCallOrThrow<{ ok?: boolean; updatedAt?: string | null }>(
              '/api/customers/companies',
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
              },
              { errorMessage: t('customers.companies.detail.inline.error', 'Unable to update company.') },
            ),
          ),
          payload,
        )
        customFieldsUpdatedAt = result?.result?.updatedAt ?? null
      } catch (err) {
        const { message: helperMessage, fieldErrors } = mapCrudServerErrorToFormErrors(err)
        const message = helperMessage ?? t('customers.companies.detail.inline.error', 'Unable to update company.')
        const mappedErrors: Record<string, string> | undefined = fieldErrors
          ? Object.entries(fieldErrors).reduce<Record<string, string>>((acc, [key, value]) => {
              const formKey = key.startsWith('cf_') ? key : `cf_${key}`
              acc[formKey] = value
              return acc
            }, {})
          : undefined
        const error = new Error(message) as Error & { fieldErrors?: Record<string, string> }
        if (mappedErrors && Object.keys(mappedErrors).length) error.fieldErrors = mappedErrors
        throw error
      }
      setData((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          company: customFieldsUpdatedAt
            ? { ...prev.company, updatedAt: customFieldsUpdatedAt }
            : prev.company,
          customFields: {
            ...prev.customFields,
            ...normalized,
          },
        }
      })
      if (showFlash) flash(t('ui.forms.flash.saveSuccess', 'Saved successfully.'), 'success')
    },
    [data, runMutationWithContext, t],
  )

  const handleAnnualRevenueChange = React.useCallback(
    async ({
      amount,
      amountExact,
      currency,
    }: {
      amount: number | null
      amountExact?: string | null
      currency: string | null
    }) => {
      const exactRevenue = amountExact ?? (amount === null ? null : String(amount))
      await saveCompany(
        {
          annualRevenue: exactRevenue,
          customFields: { annual_revenue_currency: currency ?? null },
        },
        (prev) => ({
          ...prev,
          profile: prev.profile ? { ...prev.profile, annualRevenue: exactRevenue } : prev.profile,
          customFields: { ...prev.customFields, annual_revenue_currency: currency ?? null },
        }),
      )
      flash(t('ui.forms.flash.saveSuccess', 'Saved successfully.'), 'success')
    },
    [saveCompany, t],
  )

  const handleDelete = React.useCallback(async () => {
    if (!currentCompanyId) return
    const confirmed = await confirm({
      title: t('customers.companies.list.deleteConfirm', undefined, { name: companyName }),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsDeleting(true)
    try {
      await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader((data?.company as { updatedAt?: string } | undefined)?.updatedAt),
          () => apiCallOrThrow(
            `/api/customers/companies?id=${encodeURIComponent(currentCompanyId)}`,
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            },
            { errorMessage: t('customers.companies.list.deleteError', 'Failed to delete company.') },
          ),
        ),
        { id: currentCompanyId },
      )
      flash(t('customers.companies.list.deleteSuccess', 'Company deleted.'), 'success')
      router.push('/backend/customers/companies')
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customers.companies.list.deleteError', 'Failed to delete company.')
      flash(message, 'error')
    } finally {
      setIsDeleting(false)
    }
  }, [companyName, confirm, currentCompanyId, router, runMutationWithContext, t])

  const handleTagsChange = React.useCallback((nextTags: TagOption[]) => {
    setData((prev) => (prev ? { ...prev, tags: nextTags } : prev))
  }, [])

  const handleCustomFieldsSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      await submitCustomFields(values)
    },
    [submitCustomFields],
  )

  const handleNotesLoadingChange = React.useCallback(() => {}, [])

  const handleActivitiesLoadingChange = React.useCallback(() => {}, [])

  const handleDealsLoadingChange = React.useCallback(() => {}, [])

  const handlePeopleLoadingChange = React.useCallback(() => {}, [])

  const handleAddressesLoadingChange = React.useCallback(() => {}, [])

  const handleTasksLoadingChange = React.useCallback(() => {}, [])

  const dealsScope = React.useMemo(
    () => (currentCompanyId ? ({ kind: 'company', entityId: currentCompanyId } as const) : null),
    [currentCompanyId],
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
            <Spinner className="h-6 w-6" />
            <span>{t('customers.companies.detail.loading', 'Loading company…')}</span>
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
            label={t('customers.companies.detail.error.notFound', 'Company not found.')}
            backHref="/backend/customers/companies"
            backLabel={t('customers.companies.detail.actions.backToList', 'Back to companies')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error || !data?.company?.id) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={error ?? t('customers.companies.detail.error.notFound', 'Company not found.')}
            action={
              <Button asChild variant="outline" size="sm">
                <Link href="/backend/customers/companies">
                  {t('customers.companies.detail.actions.backToList', 'Back to companies')}
                </Link>
              </Button>
            }
          />
        </PageBody>
      </Page>
    )
  }

  const { company, profile } = data
  const legacyRelationshipHealth = readLegacyRelationshipHealthState(data.customFields)
  const companyId = company.id

  const annualRevenueCurrency =
    typeof data.customFields?.annual_revenue_currency === 'string'
      ? (data.customFields.annual_revenue_currency as string)
      : null

  const detailFields: DetailFieldConfig[] = [
    {
      key: 'displayName',
      kind: 'text',
      label: t('customers.companies.detail.fields.displayName', 'Display name'),
      value: company.displayName,
      placeholder: t('customers.companies.form.displayName.placeholder', 'Enter company name'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      validator: validators.displayName,
      onSave: updateDisplayName,
    },
    {
      key: 'legalName',
      kind: 'text',
      label: t('customers.companies.detail.fields.legalName', 'Legal name'),
      value: profile?.legalName ?? null,
      placeholder: t('customers.companies.detail.fields.legalNamePlaceholder', 'Add legal name'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      onSave: (value) => updateProfileField('legalName', value),
    },
    {
      key: 'brandName',
      kind: 'text',
      label: t('customers.companies.detail.fields.brandName', 'Brand name'),
      value: profile?.brandName ?? null,
      placeholder: t('customers.companies.detail.fields.brandNamePlaceholder', 'Add brand name'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      onSave: (value) => updateProfileField('brandName', value),
    },
    {
      key: 'description',
      kind: 'multiline',
      label: t('customers.companies.detail.fields.description', 'Description'),
      value: company.description ?? null,
      placeholder: t('customers.companies.detail.fields.descriptionPlaceholder', 'Describe the company'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      gridClassName: 'sm:col-span-2 xl:col-span-3',
      renderDisplay: renderMultilineMarkdownDisplay,
      onSave: async (next) => {
        const send = typeof next === 'string' ? next : ''
        await saveCompany(
          { description: send },
          (prev) => ({
            ...prev,
            company: { ...prev.company, description: next && next.length ? next : null },
          })
        )
      },
    },
    {
      key: 'lifecycleStage',
      kind: 'custom',
      label: t('customers.companies.detail.fields.lifecycleStage', 'Lifecycle stage'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      render: () => (
        <InlineDictionaryEditor
          label={t('customers.companies.detail.fields.lifecycleStage', 'Lifecycle stage')}
          value={company.lifecycleStage ?? null}
          emptyLabel={t('customers.companies.detail.noValue', 'Not provided')}
          kind="lifecycle-stages"
          onSave={(next) => updateCompanyField('lifecycleStage', next)}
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
      emptyLabel: t('customers.companies.detail.noValue'),
      render: () => (
        <div className="space-y-2">
          <InlineDictionaryEditor
            label={t('customers.relationshipHealth.label')}
            value={company.relationshipHealth ?? null}
            emptyLabel={t('customers.companies.detail.noValue', 'Not provided')}
            kind={RELATIONSHIP_HEALTH_ROUTE_KIND}
            onSave={saveRelationshipHealth}
            selectClassName="h-9 w-full rounded border px-3 text-sm"
            variant="muted"
            activateOnClick
          />
          <RelationshipHealthLegacyAlert
            native={company.relationshipHealth}
            legacy={legacyRelationshipHealth?.value ?? null}
            promotable={legacyRelationshipHealth?.promotable}
            organizationId={company.organizationId}
            onChange={(next) => void applyLegacyRelationshipHealth(next)}
          />
        </div>
      ),
    },
    {
      key: 'source',
      kind: 'custom',
      label: t('customers.companies.detail.fields.source', 'Source'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      render: () => (
        <InlineDictionaryEditor
          label={t('customers.companies.detail.fields.source', 'Source')}
          value={company.source ?? null}
          emptyLabel={t('customers.companies.detail.noValue', 'Not provided')}
          kind="sources"
          onSave={(next) => updateCompanyField('source', next)}
          selectClassName="h-9 w-full rounded border px-3 text-sm"
          variant="muted"
          activateOnClick
        />
      ),
    },
    {
      key: 'domain',
      kind: 'text',
      label: t('customers.companies.detail.fields.domain', 'Domain'),
      value: profile?.domain ?? null,
      placeholder: t('customers.companies.detail.fields.domainPlaceholder', 'example.com'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      onSave: (value) => updateProfileField('domain', value),
    },
    {
      key: 'industry',
      kind: 'custom',
      label: t('customers.companies.detail.fields.industry', 'Industry'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      render: () => (
        <InlineDictionaryEditor
          label={t('customers.companies.detail.fields.industry', 'Industry')}
          value={profile?.industry ?? null}
          emptyLabel={t('customers.companies.detail.noValue', 'Not provided')}
          kind="industries"
          onSave={(next) => updateProfileField('industry', next)}
          selectClassName="h-9 w-full rounded border px-3 text-sm"
          variant="muted"
          activateOnClick
        />
      ),
    },
    {
      key: 'sizeBucket',
      kind: 'text',
      label: t('customers.companies.detail.fields.sizeBucket', 'Company size'),
      value: profile?.sizeBucket ?? null,
      placeholder: t('customers.companies.detail.fields.sizeBucketPlaceholder', 'Add size bucket'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      onSave: (value) => updateProfileField('sizeBucket', value),
    },
    {
      key: 'annualRevenue',
      kind: 'custom',
      label: t('customers.companies.detail.fields.annualRevenue', 'Annual revenue'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      render: () => (
        <AnnualRevenueField
          label={t('customers.companies.detail.fields.annualRevenue', 'Annual revenue')}
          amount={profile?.annualRevenue ?? null}
          currency={annualRevenueCurrency}
          emptyLabel={t('customers.companies.detail.noValue', 'Not provided')}
          validator={validators.annualRevenue}
          onSave={handleAnnualRevenueChange}
        />
      ),
    },
    {
      key: 'websiteUrl',
      kind: 'text',
      label: t('customers.companies.detail.fields.website', 'Website'),
      value: profile?.websiteUrl ?? null,
      placeholder: t('customers.companies.detail.fields.websitePlaceholder', 'https://example.com'),
      emptyLabel: t('customers.companies.detail.noValue', 'Not provided'),
      inputType: 'url',
      validator: validators.website,
      onSave: (value) => updateProfileField('websiteUrl', value),
    },
  ]

  return (
    <Page>
      <PageBody>
        <div className="space-y-8">
          <DetailReadOnly readOnly={!access.canEdit}>
            <CompanyHighlights
              company={company}
              profile={profile ?? null}
              createdByUserId={company.createdByUserId}
              createdByName={company.createdByName}
              validators={validators}
              onDisplayNameSave={updateDisplayName}
              utilityActions={access.canCompose ? (
                <SendObjectMessageDialog
                  object={{
                    entityModule: 'customers',
                    entityType: 'company',
                    entityId: companyId,
                    previewData: {
                      title: company.displayName,
                      subtitle: company.primaryEmail ?? undefined,
                      metadata: {
                        [t('customers.companies.detail.highlights.primaryPhone')]: company.primaryPhone ?? '-',
                        [t('customers.companies.detail.fields.industry')]: profile?.industry ?? '-',
                      },
                    },
                  }}
                  viewHref={`/backend/customers/companies/${companyId}`}
                />
              ) : null}
              onPrimaryEmailSave={(value) => updateCompanyField('primaryEmail', value)}
              onPrimaryPhoneSave={(value) => updateCompanyField('primaryPhone', value)}
              onStatusSave={(value) => updateCompanyField('status', value)}
              onNextInteractionSave={async (payload) => {
                await saveCompany(
                  {
                    nextInteraction: payload
                      ? {
                          at: payload.at,
                          name: payload.name ?? undefined,
                          refId: payload.refId ?? undefined,
                          icon: payload.icon ?? undefined,
                          color: payload.color ?? undefined,
                        }
                      : null,
                  },
                  (prev) => ({
                    ...prev,
                    company: {
                      ...prev.company,
                      nextInteractionAt: payload?.at ?? null,
                      nextInteractionName: payload?.name ?? null,
                      nextInteractionRefId: payload?.refId ?? null,
                      nextInteractionIcon: payload?.icon ?? null,
                      nextInteractionColor: payload?.color ?? null,
                    },
                  })
                )
              }}
              onDelete={handleDelete}
              isDeleting={isDeleting}
            />
          </DetailReadOnly>

          {visibleTab ? <DetailTabsLayout
            className="space-y-6"
            tabs={tabs}
            activeTab={visibleTab}
            onTabChange={handleTabChange}
            sectionAction={visibleTab === activeTab ? sectionAction : null}
            onSectionAction={handleSectionAction}
            navAriaLabel={t('customers.companies.detail.tabs.label', 'Company detail sections')}
            navClassName="gap-4"
          >
            {(() => {
              const injected = injectedTabMap.get(visibleTab)
              if (injected) return injected()
              if (visibleTab === 'notes') {
                return (
                  <NotesSection
                    readOnly={!access.canManageActivities}
                    entityId={companyId}
                    emptyLabel={t('customers.companies.detail.empty.comments', 'No notes yet.')}
                    viewerUserId={data.viewer?.userId ?? null}
                    viewerName={data.viewer?.name ?? null}
                    viewerEmail={data.viewer?.email ?? null}
                    addActionLabel={t('customers.companies.detail.notes.addLabel', 'Add note')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.notes.title', 'Keep everyone in the loop'),
                      actionLabel: t('customers.companies.detail.emptyState.notes.action', 'Create a note'),
                    }}
                    onActionChange={handleSectionActionChange}
                    translator={translateCompanyDetail}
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
                    entityId={companyId}
                    runGuardedMutation={runMutationWithContext}
                    addActionLabel={t('customers.companies.detail.activities.add', 'Log activity')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.activities.title', 'No activities logged yet'),
                      actionLabel: t('customers.companies.detail.emptyState.activities.action', 'Log activity'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleActivitiesLoadingChange}
                    onDataRefresh={loadData}
                  />
                )
              }
              if (visibleTab === 'deals') {
                return (
                  <DealsSection
                    canManage={access.canManageDeals}
                    scope={dealsScope}
                    emptyLabel={t('customers.companies.detail.empty.deals', 'No deals linked to this company.')}
                    addActionLabel={t('customers.companies.detail.actions.addDeal', 'Add deal')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.deals.title', 'No deals yet'),
                      actionLabel: t('customers.companies.detail.emptyState.deals.action', 'Create a deal'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleDealsLoadingChange}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                  />
                )
              }
              if (visibleTab === 'people' && canViewPeople) {
                return (
                  <CompanyPeopleSection
                    companyId={companyId}
                    initialPeople={data.people ?? []}
                    activePeopleCount={data.counts?.people}
                    addActionLabel={t('customers.companies.detail.people.add', 'Add person')}
                    emptyLabel={t('customers.companies.detail.people.empty', 'No people linked to this company yet.')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.people.title', 'Build the account team'),
                      actionLabel: t('customers.companies.detail.emptyState.people.action', 'Create person'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handlePeopleLoadingChange}
                    onDataRefresh={loadData}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                    onPeopleChange={(next) => {
                      setData((prev) => (prev ? { ...prev, people: next } : prev))
                    }}
                  />
                )
              }
              if (visibleTab === 'addresses') {
                return (
                  <AddressesSection
                    readOnly={!access.canManageActivities}
                    entityId={companyId}
                    emptyLabel={t('customers.companies.detail.empty.addresses', 'No addresses recorded.')}
                    addActionLabel={t('customers.companies.detail.addresses.add', 'Add address')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.addresses.title', 'No addresses yet'),
                      actionLabel: t('customers.companies.detail.emptyState.addresses.action', 'Add address'),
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
                    entityId={companyId}
                    initialTasks={data.todos}
                    runGuardedMutation={runMutationWithContext}
                    emptyLabel={t('customers.companies.detail.empty.todos', 'No tasks linked to this company.')}
                    addActionLabel={t('customers.companies.detail.tasks.add', 'Add task')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.tasks.title', 'Plan what happens next'),
                      actionLabel: t('customers.companies.detail.emptyState.tasks.action', 'Create task'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onLoadingChange={handleTasksLoadingChange}
                    translator={translateCompanyDetail}
                    entityName={companyName}
                    dialogContextKey="customers.companies.detail.tasks.dialog.context"
                    dialogContextFallback="This task will be linked to {{name}}"
                  />
                )
              }
              return null
            })()}
          </DetailTabsLayout> : null}

          <div className="space-y-6">
            <div className="space-y-3">
              <h2 className="text-sm font-semibold">{t('customers.companies.detail.sections.details', 'Company details')}</h2>
              <DetailReadOnly readOnly={!access.canEdit}>
                <DetailFieldsSection fields={detailFields} />
              </DetailReadOnly>
              <InjectionSpot
                spotId={extensionPoints.hosts.companyLegacyDetails.spotId}
                context={injectionContext}
                data={data}
                onDataChange={(next) => setData(next as CompanyOverview)}
              />
            </div>

            <DetailReadOnly readOnly={!access.canEdit}>
              <CustomDataSection
                hideLegacyRelationshipHealth
                entityIds={[E.customers.customer_entity, E.customers.customer_company_profile]}
                values={data.customFields ?? {}}
                onSubmit={handleCustomFieldsSubmit}
                title={t('customers.companies.detail.sections.customFields', 'Custom fields')}
              />
            </DetailReadOnly>

            <TagsSection
              entityId={companyId}
              tags={data.tags}
              onChange={handleTagsChange}
              isSubmitting={false}
            />
          </div>

          <Separator className="my-4" />
        </div>
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
