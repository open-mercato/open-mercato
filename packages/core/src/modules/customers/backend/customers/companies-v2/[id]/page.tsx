"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Building2, Hash, Users, BarChart3, StickyNote } from 'lucide-react'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { AttachmentsSection, ErrorMessage, LoadingMessage, RecordNotFoundState, type SectionAction } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useCustomerInjectedTabs } from '../../../../components/detail/useCustomerInjectedTabs'
import { CustomerDetailSidebar } from '../../../../components/detail/CustomerDetailSidebar'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { CollapsibleZoneLayout, type ZoneSectionDescriptor } from '@open-mercato/ui/backend/crud/CollapsibleZoneLayout'
import { useGroupCollapse } from '@open-mercato/ui/backend/crud/useGroupCollapse'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { contactPointGuardContext, resolveContactPointProfileUpdate, type ContactPointParentChange } from '../../../../components/detail/contactPointsFlow'
import { AddressesSection } from '../../../../components/detail/AddressesSection'
import { DealsSection } from '../../../../components/detail/DealsSection'
import { ActivityLogTab } from '../../../../components/detail/ActivityLogTab'
import { lazyCompanySection } from '../../../../components/detail/lazyCompanySection'
import { CompanyPeopleSection, type CompanyPersonSummary } from '../../../../components/detail/CompanyPeopleSection'
import type { TagSummary } from '../../../../components/detail/types'
import type { TagsSectionController } from '@open-mercato/ui/backend/detail'
import { coerceDisplayName } from '../../../../lib/displayName'
import { isDetailNotFoundStatus } from '@open-mercato/core/modules/customers/lib/detailHelpers'
import { CompanyDetailHeader } from '../../../../components/detail/CompanyDetailHeader'
import { CompanyDetailTabs, COMPANY_DETAIL_TAB_IDS, resolveLegacyTab, type CompanyTabId } from '../../../../components/detail/CompanyDetailTabs'
import { useDealsAccess } from '../../../../components/detail/useDealsAccess'
import { usePeopleAccess } from '../../../../components/detail/usePeopleAccess'
import { CompanyKpiBar } from '../../../../components/detail/CompanyKpiBar'
import { ScheduleActivityDialog, type ScheduleActivityEditData } from '../../../../components/detail/ScheduleActivityDialog'
import { resolveActivityStartOnDay } from '../../../../components/detail/schedule/useScheduleFormState'
import { ChangelogTab } from '../../../../components/detail/ChangelogTab'
import { usePlannedActivities } from '../../../../components/detail/hooks/usePlannedActivities'
import { useInteractionUndoRefresh } from '../../../../components/detail/hooks/useInteractionUndoRefresh'
import {
  buildCompanyEditPayload,
  createCompanyEditFields,
  createCompanyDaneFiremyGroups,
  createCompanyEditSchema,
  mapCompanyOverviewToFormValues,
  type CompanyEditFormValues,
  type CompanyOverview,
} from '../../../../components/formConfig'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'
import { readRecordAccessMeta, useRecordAccess } from '@open-mercato/ui/backend/access/useRecordAccess'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')
const ContactPointsSection = React.lazy(async () => ({
  default: (await import('../../../../components/detail/ContactPointsSection')).ContactPointsSection,
}))

type CompanyDetailOverview = CompanyOverview & {
  company: CompanyOverview['company'] & {
    createdByUserId?: string | null
    createdByName?: string | null
    updatedAt?: string | null
    updated_at?: string | null
  }
}

const CompanyHierarchySection = lazyCompanySection(async () => (await import('../../../../components/detail/CompanyHierarchySection')).CompanyHierarchySection)
const CompanyIdentifiersSection = lazyCompanySection(async () => (await import('../../../../components/identifiers/CompanyIdentifiersSection')).default)

export default function CompanyDetailV2Page({ params }: { params?: { id?: string } }) {
  const id = params?.id
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])

  const [data, setData] = React.useState<CompanyDetailOverview | null>(null)
  const recordAccess = useRecordAccess(data?.company)
  const profileAccess = useRecordAccess(data?.profile)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [refreshStatus, setRefreshStatus] = React.useState<'idle' | 'failed' | 'retrying'>('idle')
  const [isNotFound, setIsNotFound] = React.useState(false)

  // Tab state
  const initialTab = React.useMemo(() => {
    return resolveLegacyTab(searchParams?.get('tab'))
  }, [searchParams])
  const [activeTab, setActiveTab] = React.useState<CompanyTabId>(initialTab)

  const handleTabChange = React.useCallback(
    (tab: CompanyTabId) => {
      setActiveTab(tab)
      if (!pathname) return
      const nextParams = new URLSearchParams(searchParams?.toString() ?? '')
      nextParams.set('tab', tab)
      router.replace(`${pathname}?${nextParams.toString()}`, { scroll: false })
    },
    [pathname, router, searchParams],
  )
  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const { canViewDeals: hasDealsView, isReady: isDealsAccessReady = true } = useDealsAccess()
  const { canViewPeople: hasPeopleView, isReady: isPeopleAccessReady = true } = usePeopleAccess()
  const { payload: chrome, isReady: isChromeReady = true } = useBackendChrome()
  const grantedFeatures = chrome?.grantedFeatures
  const isAccessReady = isChromeReady && isDealsAccessReady && isPeopleAccessReady
  const canViewDeals = isAccessReady && hasDealsView
  const canViewPeople = isAccessReady && hasPeopleView
  const canManageCompany = isChromeReady && hasFeature(grantedFeatures, 'customers.companies.manage')
  const canManageDeals = isChromeReady && hasFeature(grantedFeatures, 'customers.deals.manage')
  const canViewInteractions = isChromeReady && hasFeature(grantedFeatures, 'customers.interactions.view')
  const canManageInteractions = isChromeReady && hasFeature(grantedFeatures, 'customers.interactions.manage')
  const canViewActivities = isChromeReady && hasFeature(grantedFeatures, 'customers.activities.view')
  const canManageActivities = isChromeReady && hasFeature(grantedFeatures, 'customers.activities.manage')
  const canViewFiles = isChromeReady && hasFeature(grantedFeatures, 'attachments.view')
  const canManageFiles = isChromeReady && hasFeature(grantedFeatures, 'attachments.manage')
  const canViewHistory = isChromeReady && hasFeature(grantedFeatures, 'audit_logs.view_self')
  const canSendMessage = isChromeReady && hasFeature(grantedFeatures, 'messages.compose')
  const canManageSettings = isChromeReady && hasFeature(grantedFeatures, 'customers.settings.manage')
  const canEditCompany = canManageCompany && recordAccess.canEdit
  const canManageContactPoints = canEditCompany && hasFeature(grantedFeatures, 'customers.companies.view')
  const useCanonicalInteractions = data?.interactionMode === 'canonical'
  const canViewActivityLogTab = canViewInteractions || (!useCanonicalInteractions && canViewActivities)
  const canSetParent = canEditCompany && Boolean(data?.company?.organizationId)
    && [recordAccess, profileAccess].every((access) => access.canEdit
      && access.levelOf('parentCompanyId') === 'editable' && access.levelOf('parent_company_id') === 'editable')
  const vatAccess = [recordAccess, profileAccess].flatMap((access) => [access.levelOf('taxId'), access.levelOf('tax_id')])
  const vatLevel = vatAccess.includes('hidden') ? 'hidden' : vatAccess.includes('masked') ? 'masked'
    : !profileAccess.canEdit || vatAccess.includes('read_only') ? 'read_only' : 'editable'
  const showIdentifiers = vatLevel !== 'hidden' && vatLevel !== 'masked'
  const manageIdentifiers = canEditCompany && vatLevel === 'editable'
  const canManageTags = canEditCompany && canViewActivities && canManageActivities
  const canManageCustomFields = canEditCompany && isChromeReady && hasFeature(grantedFeatures, 'entities.definitions.manage')

  // Form state
  const [isDirty, setIsDirty] = React.useState(false)
  const record = data?.company
  const [reconciledVersion, setReconciledVersion] = React.useState<{ record: CompanyDetailOverview['company']; token: string } | null>(null)
  const formVersion = reconciledVersion && reconciledVersion.record === record
    ? reconciledVersion.token
    : record?.updatedAt ?? record?.updated_at
  const formState = React.useRef({ id, record, version: formVersion, dirty: isDirty })
  React.useLayoutEffect(() => {
    formState.current = { id, record, version: formVersion, dirty: isDirty }
  }, [id, record, formVersion, isDirty])
  const [projectionNoticeFor, setProjectionNoticeFor] = React.useState<string | null>(null)
  const handleDirtyChange = React.useCallback((dirty: boolean) => {
    formState.current.dirty = dirty
    setIsDirty(dirty)
    if (!dirty) setProjectionNoticeFor(null)
  }, [])
  const [contactPointsAction, setContactPointsAction] = React.useState<SectionAction | null>(null)
  const [companyRefreshKey, setCompanyRefreshKey] = React.useState(0)
  const [isSaving, setIsSaving] = React.useState(false)
  const formWrapperRef = React.useRef<HTMLDivElement>(null)
  const detailRef = React.useRef<HTMLDivElement>(null)
  const { setExpanded: setBusinessProfileExpanded } = useGroupCollapse('company-v2', 'businessProfile')
  const { organizationId } = useOrganizationScopeDetail()
  const scopeVersion = useOrganizationScopeVersion()
  const relationshipTypesLoaded = Array.isArray(data?.company?.relationshipType)
  const companyFormOptions = React.useMemo(
    () => ({
      includeParentCompany: true,
      includeRelationshipTypes: relationshipTypesLoaded,
      readOnlyRelationshipTypes: !canEditCompany,
      canManageDictionaries: canEditCompany && canManageSettings,
    }),
    [relationshipTypesLoaded, canEditCompany, canManageSettings],
  )
  const formSchema = React.useMemo(() => createCompanyEditSchema(companyFormOptions), [companyFormOptions])
  const formFields = React.useMemo(() => createCompanyEditFields(t, companyFormOptions), [t, companyFormOptions])
  const formGroups = React.useMemo(() => createCompanyDaneFiremyGroups(t, companyFormOptions), [t, companyFormOptions])
  const initialValues = React.useMemo(() => {
    if (!data) return undefined
    const values = mapCompanyOverviewToFormValues(data, locale)
    const access = readRecordAccessMeta(data.company)
    if (!access && vatLevel === 'editable') return values
    return { ...values, [RECORD_ACCESS_META_KEY]: { ...access, fields: { ...access?.fields, taxId: vatLevel } } }
  }, [data, locale, vatLevel])
  const zoneSections = React.useMemo<ZoneSectionDescriptor[]>(() => [
    { id: 'identity', icon: Building2, label: t('customers.companies.form.sections.identity', 'Identity') },
    { id: 'contact', icon: Hash, label: t('customers.companies.form.sections.contact', 'Contact') },
    { id: 'classification', icon: Users, label: t('customers.companies.form.sections.classification', 'Classification') },
    { id: 'businessProfile', icon: BarChart3, label: t('customers.companies.form.sections.businessProfile', 'Business profile') },
    { id: 'notes', icon: StickyNote, label: t('customers.companies.form.groups.notes', 'Notes') },
    { id: 'customFields', icon: Hash, label: t('customers.companies.form.groups.customAttributes', 'Custom attributes') },
  ], [t])
  const [scheduleDialogOpen, setScheduleDialogOpen] = React.useState(false)
  const [scheduleEditData, setScheduleEditData] = React.useState<ScheduleActivityEditData | null>(null)
  const [dealCount, setDealCount] = React.useState(0)

  const currentCompanyId = data?.company?.id ?? null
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

  const companyDisplayName = coerceDisplayName(data?.company?.displayName)
  const companyName = companyDisplayName.trim().length
    ? companyDisplayName
    : t('customers.companies.list.deleteFallbackName', 'this company')

  const loadRequestRef = React.useRef(0)
  const loadedCompanyIdRef = React.useRef<string | null>(null)
  const activeCompanyIdRef = React.useRef(id)
  activeCompanyIdRef.current = id
  const loadData = React.useCallback(async (lockTokenOverride?: string | null, shouldRefresh?: () => boolean) => {
    if (activeCompanyIdRef.current !== id) return
    const requestId = ++loadRequestRef.current
    if (!id) {
      loadedCompanyIdRef.current = null
      setData(null)
      setRefreshStatus('idle')
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    const isCurrentRequest = () => requestId === loadRequestRef.current && id === activeCompanyIdRef.current
    const isInitialLoad = loadedCompanyIdRef.current !== id
    if (isInitialLoad) {
      setIsLoading(true)
      setError(null)
      setRefreshStatus('idle')
      setIsNotFound(false)
    } else {
      setRefreshStatus((current) => current === 'failed' ? 'retrying' : current)
    }
    try {
      const payload = await readApiResultOrThrow<CompanyDetailOverview>(
        `/api/customers/companies/${encodeURIComponent(id)}`,
        undefined,
        { errorMessage: t('customers.companies.detail.error.load', 'Failed to load company.') },
      )
      if (!isCurrentRequest()) return
      if (shouldRefresh && !shouldRefresh()) {
        setRefreshStatus('idle')
        return
      }
      loadedCompanyIdRef.current = id
      setData(lockTokenOverride && payload?.company
        ? { ...payload, company: { ...payload.company, updatedAt: lockTokenOverride, updated_at: lockTokenOverride } }
        : payload)
      setRefreshStatus('idle')
    } catch (err) {
      if (!isCurrentRequest()) return
      if (isDetailNotFoundStatus((err as { status?: number } | null)?.status)) {
        loadedCompanyIdRef.current = null
        setData(null)
        setRefreshStatus('idle')
        setIsNotFound(true)
      } else if (isInitialLoad) {
        const message = err instanceof Error ? err.message : t('customers.companies.detail.error.load', 'Failed to load company.')
        loadedCompanyIdRef.current = null
        setData(null)
        setError(message)
      } else {
        shouldRefresh?.()
        setRefreshStatus('failed')
        reportTelemetryError(err, {
          module: 'customers',
          code: 'customers.company_overview_refresh_failed',
          attributes: { companyId: id },
        })
      }
    } finally {
      if (isCurrentRequest()) setIsLoading(false)
    }
  }, [id, t])

  const handleContactPointParentChange = React.useCallback(async (change: ContactPointParentChange) => {
    const shouldReload = () => {
      const update = resolveContactPointProfileUpdate(change, id, formState.current)
      if (update.action === 'notice') setProjectionNoticeFor(update.entityId)
      if (update.action === 'advance') {
        formState.current = update.form
        setReconciledVersion(update.reconciledVersion)
      }
      return update.action === 'reload'
    }
    if (shouldReload()) await loadData(change.entityUpdatedAt, shouldReload)
  }, [id, loadData])

  React.useEffect(() => {
    loadData().catch((err) => logger.warn('loadData failed', { component: 'companies-v2', err }))
    return () => { loadRequestRef.current += 1 }
  }, [loadData])

  React.useEffect(() => {
    setDealCount(data?.counts?.deals ?? 0)
  }, [data?.counts?.deals])

  const refreshCompany = React.useCallback(() => {
    loadData().catch((err) => logger.warn('Company overview refresh failed', { component: 'companies-v2', err }))
  }, [loadData])

  // Injection context for UMES
  const injectionContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      companyId: currentCompanyId,
      resourceKind: 'customers.company',
      resourceId: currentCompanyId ?? (id ?? undefined),
      data,
      isDirty,
      isSaving,
      retryLastMutation,
    }),
    [currentCompanyId, data, isDirty, isSaving, id, mutationContextId, retryLastMutation],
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
        context: { ...injectionContext, ...contactPointGuardContext(mutationPayload) },
      })
    },
    [injectionContext, runMutation],
  )

  const {
    plannedActivities,
    plannedLoadFailed,
    activityRefreshKey,
    loadPlannedActivities,
    handleActivityCreated,
    handleMarkDone,
    handleCancelActivity,
  } = usePlannedActivities({
    scope: { entityId: canViewInteractions ? (currentCompanyId ?? id ?? '') : '' },
    includeTasks: true,
    runMutationWithContext,
    logContext: 'customers.companies-v2',
    onAfterChange: refreshCompany,
  })

  const isActivityTabActive = activeTab === 'activity-log' && isChromeReady && canViewInteractions
  React.useEffect(() => {
    if (!isActivityTabActive) return
    void loadPlannedActivities({ cache: true })
  }, [isActivityTabActive, loadPlannedActivities])
  useInteractionUndoRefresh(isActivityTabActive ? undefined : refreshCompany, 'customers.companies-v2')

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `customers.company` + id
  // explicitly (the hardcoded path allowlist misses the `companies-v2` route).
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'customers.company',
      resourceId: currentCompanyId,
      updatedAt: formVersion ?? null,
      data: data as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  const handleEditActivity = React.useCallback((activity: { id: string; interactionType?: string; title?: string | null; body?: string | null; scheduledAt?: string | null; occurredAt?: string | null; [key: string]: unknown }) => {
    const raw = activity as Record<string, unknown>
    const durationValue = typeof raw.duration === 'number'
      ? raw.duration
      : typeof raw.durationMinutes === 'number'
        ? raw.durationMinutes as number
        : null
    // Forward `customValues` so per-type chip state (callPhoneNumber, callDirection,
    // taskPriority, …) round-trips on edit (#1808 phone persistence).
    // Forward `occurredAt` so historical activity edits prefill from the original
    // moment instead of "today" (#1807 prefill).
    const editPayload = {
      id: activity.id,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt as string : typeof raw.updated_at === 'string' ? raw.updated_at as string : null,
      interactionType: typeof activity.interactionType === 'string' ? activity.interactionType : undefined,
      title: typeof activity.title === 'string' ? activity.title : null,
      body: typeof activity.body === 'string' ? activity.body : null,
      bodyFormat: raw.bodyFormat === 'text' || raw.bodyFormat === 'markdown' ? raw.bodyFormat : null,
      scheduledAt: typeof activity.scheduledAt === 'string' ? activity.scheduledAt : null,
      occurredAt: typeof activity.occurredAt === 'string' ? activity.occurredAt : null,
      durationMinutes: durationValue,
      priority: typeof raw.priority === 'number' ? raw.priority as number : null,
      location: typeof raw.location === 'string' ? raw.location as string : null,
      allDay: typeof raw.allDay === 'boolean' ? raw.allDay as boolean : null,
      recurrenceRule: typeof raw.recurrenceRule === 'string' ? raw.recurrenceRule as string : null,
      recurrenceEnd: typeof raw.recurrenceEnd === 'string' ? raw.recurrenceEnd as string : null,
      participants: Array.isArray(raw.participants) ? raw.participants as ScheduleActivityEditData['participants'] : null,
      reminderMinutes: typeof raw.reminderMinutes === 'number' ? raw.reminderMinutes as number : null,
      visibility: typeof raw.visibility === 'string' ? raw.visibility as string : null,
      linkedEntities: Array.isArray(raw.linkedEntities) ? raw.linkedEntities as ScheduleActivityEditData['linkedEntities'] : null,
      guestPermissions: raw.guestPermissions && typeof raw.guestPermissions === 'object'
        ? raw.guestPermissions as ScheduleActivityEditData['guestPermissions']
        : null,
      customValues: raw.customValues && typeof raw.customValues === 'object'
        ? raw.customValues as Record<string, unknown>
        : null,
      phoneNumber: typeof raw.phoneNumber === 'string' ? raw.phoneNumber as string : null,
    } as ScheduleActivityEditData & { customValues?: Record<string, unknown> | null; phoneNumber?: string | null }
    setScheduleEditData(editPayload)
    setScheduleDialogOpen(true)
  }, [])

  const openNewScheduleDialog = React.useCallback((selectedDate?: unknown) => {
    setScheduleEditData(selectedDate instanceof Date ? {
      id: '',
      scheduledAt: resolveActivityStartOnDay('meeting', selectedDate).toISOString(),
    } : null)
    setScheduleDialogOpen(true)
  }, [])

  const { injectedTabs, injectedTabMap, loading: injectedTabsLoading } = useCustomerInjectedTabs({
    spotId: extensionPoints.hosts.companyTabs.spotId,
    context: injectionContext,
    data,
    onDataChange: setData,
    nativeTabIds: COMPANY_DETAIL_TAB_IDS,
  })

  const injectedTabIds = React.useMemo(() => injectedTabs.map((tab) => tab.id), [injectedTabs])
  const resolvedUrlTab = React.useMemo<CompanyTabId>(
    () => resolveLegacyTab(searchParams?.get('tab'), injectedTabIds),
    [searchParams, injectedTabIds],
  )
  React.useEffect(() => {
    setActiveTab(resolvedUrlTab)
  }, [resolvedUrlTab])

  // Tags
  const handleTagsChange = React.useCallback((nextTags: TagSummary[]) => {
    setData((prev) => (prev ? { ...prev, tags: nextTags } : prev))
  }, [])
  const tagsSectionControllerRef = React.useRef<TagsSectionController | null>(null)

  // Section action (for tabs that expose add/create buttons)
  const handleSectionActionChange = React.useCallback((action: SectionAction | null) => {
    setSectionAction(action)
  }, [])

  const handleSectionAction = React.useCallback(() => {
    if (!sectionAction || sectionAction.disabled) return
    sectionAction.onClick()
  }, [sectionAction])

  React.useEffect(() => {
    setSectionAction(null)
  }, [activeTab])

  const hiddenTabIds = React.useMemo(() => {
    if (!isAccessReady) return showIdentifiers ? undefined : ['identifiers']
    return [
      ...(!canViewPeople ? ['people'] : []),
      ...(!canViewDeals ? ['deals'] : []),
      ...(!canViewActivityLogTab ? ['activity-log'] : []),
      ...(!canViewHistory ? ['changelog'] : []),
      ...(!canViewFiles ? ['files'] : []),
      ...(!canViewActivities ? ['addresses'] : []),
      ...(!showIdentifiers ? ['identifiers'] : []),
    ]
  }, [
    isAccessReady,
    showIdentifiers,
    canViewPeople,
    canViewDeals,
    canViewActivityLogTab,
    canViewHistory,
    canViewFiles,
    canViewActivities,
  ])

  // Deals scope
  const dealsScope = React.useMemo(
    () => (currentCompanyId ? ({ kind: 'company', entityId: currentCompanyId } as const) : null),
    [currentCompanyId],
  )

  // Delete handler (shared between header and form)
  const handleDelete = React.useCallback(async () => {
    const companyId = data?.company?.id ?? ''
    if (!companyId || !canEditCompany) return
    const approved = await confirm({
      title: t('customers.companies.detail.deleteConfirmTitle', 'Delete company?'),
      description: t('customers.companies.detail.deleteConfirmDescription', 'This action cannot be undone.'),
      confirmText: t('customers.companies.detail.actions.delete', 'Delete company'),
      cancelText: t('customers.companies.detail.actions.cancel', 'Cancel'),
      variant: 'destructive',
    })
    if (!approved) return
    try {
      await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(formState.current.version),
          () => deleteCrud('customers/companies', { id: companyId }),
        ),
        { id: companyId, operation: 'deleteCompany' },
      )
    } catch (err) {
      // The guarded mutation already routes a 409 to the unified conflict bar;
      // surface any other server error (e.g. "Cannot delete company: linked
      // deals…") as a flash instead of letting it crash the page.
      if (!surfaceRecordConflict(err, t)) {
        flash(
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : t('customers.companies.detail.deleteError', 'Failed to delete company.'),
          'error',
        )
      }
      return
    }
    flash(t('customers.companies.list.deleteSuccess', 'Company deleted.'), 'success')
    router.push('/backend/customers/companies')
  }, [canEditCompany, confirm, data?.company, router, runMutationWithContext, t])

  // Form submit handler (lifted from CompanyDataTab)
  const handleFormSubmit = React.useCallback(
    async (values: CompanyEditFormValues) => {
      if (!canEditCompany) return
      setIsSaving(true)
      try {
        let payload: Record<string, unknown>
        try {
          payload = buildCompanyEditPayload(values, organizationId, locale, {
            initialParentCompanyId: initialValues?.parentCompanyId,
            ...(companyFormOptions.includeRelationshipTypes && {
              includeRelationshipTypes: true,
              initialRelationshipType: initialValues?.relationshipType ?? [],
            }),
          })
        } catch (err) {
          if (err instanceof Error) {
            if (err.message === 'DISPLAY_NAME_REQUIRED') {
              const message = t('customers.companies.form.displayName.error')
              throw createCrudFormError(message, { displayName: message })
            }
            if (err.message === 'ANNUAL_REVENUE_INVALID') {
              const message = t('customers.companies.form.annualRevenue.error')
              throw createCrudFormError(message, { annualRevenue: message })
            }
          }
          throw err
        }
        if (!manageIdentifiers || (values.taxId ?? '').trim() === (initialValues?.taxId ?? '').trim()) delete payload.taxId
        await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(formState.current.version),
          () => updateCrud('customers/companies', payload),
        )
        setCompanyRefreshKey((current) => current + 1)
        flash(t('customers.companies.form.updateSuccess', 'Company updated.'), 'success')
        await loadData()
      } finally {
        setIsSaving(false)
      }
    },
    [canEditCompany, companyFormOptions, initialValues, loadData, locale, manageIdentifiers, organizationId, t],
  )

  const openParentCompanyPicker = React.useCallback(() => {
    detailRef.current?.querySelector<HTMLButtonElement>('[data-zone-expand]')?.click()
    setBusinessProfileExpanded(true)
    requestAnimationFrame(() => {
      const trigger = formWrapperRef.current?.querySelector<HTMLButtonElement>('[data-crud-field-id="parentCompanyId"] button[aria-haspopup]')
      if (!trigger || trigger.disabled) return
      trigger.scrollIntoView({ block: 'center' })
      trigger.focus({ preventScroll: true })
      trigger.click()
    })
  }, [setBusinessProfileExpanded])

  // Save handler (triggers form submit via ref)
  const handleHeaderSave = React.useCallback(() => {
    if (!canEditCompany) return
    const form = formWrapperRef.current?.querySelector('form')
    if (form) form.requestSubmit()
  }, [canEditCompany])

  // Loading / error states
  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('customers.companies.detail.loading', 'Loading company…')} />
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
            label={error ?? t('customers.companies.detail.error.load', 'Failed to load company.')}
            action={(
              <Button asChild variant="outline">
                <Link href="/backend/customers/companies">
                  {t('customers.companies.detail.actions.backToList', 'Back to companies')}
                </Link>
              </Button>
            )}
          />
        </PageBody>
      </Page>
    )
  }

  const companyId = data.company.id

  return (
    <Page>
      <PageBody>
        <div ref={detailRef} className="space-y-4">
          {/* UMES header injection */}
          <InjectionSpot spotId={extensionPoints.hosts.companyHeader.spotId} context={injectionContext} data={data} />
          <InjectionSpot spotId={extensionPoints.hosts.companyStatusBadges.spotId} context={injectionContext} data={data} />

          {/* Persistent company header */}
          <CompanyDetailHeader
            actions={<InjectionSpot spotId={extensionPoints.hosts.companyHeaderActions.spotId} context={injectionContext} data={data} disabled={isSaving} />}
            data={data}
            createdByUserId={data.company.createdByUserId}
            createdByName={data.company.createdByName}
            onTagsChange={handleTagsChange}
            tagsSectionControllerRef={tagsSectionControllerRef}
            onSave={handleHeaderSave}
            onDelete={handleDelete}
            canManageCompany={canManageCompany}
            canManageTags={canManageTags}
            canManageSettings={canManageSettings}
            canSendMessage={canSendMessage}
            canViewHistory={canViewHistory}
            isDirty={isDirty}
            isSaving={isSaving}
            canEdit={canEditCompany}
            onDataReload={refreshCompany}
          />

          {isDirty && projectionNoticeFor === companyId && (
            <Alert status="warning" size="sm">
              <AlertDescription>{t('customers.contactPoints.projectionChanged')}</AlertDescription>
            </Alert>
          )}

          {refreshStatus !== 'idle' ? (
            <ErrorMessage
              label={t('customers.companies.detail.error.refresh', 'Could not refresh company details. The displayed information may be out of date.')}
              action={(
                <Button type="button" variant="outline" size="sm" onClick={refreshCompany} disabled={refreshStatus === 'retrying'}>
                  {t('customers.companies.detail.error.retry', 'Retry')}
                </Button>
              )}
            />
          ) : null}

          {/* KPI bar — always visible above zones */}
          <CompanyKpiBar
            data={data}
            canViewDeals={canViewDeals && (data.kpis === undefined || typeof data.kpis.activeDealsCount === 'number')}
          />

          {/* Two-zone layout: zone1 = form, zone2 = tabs */}
          <CustomerDetailSidebar spotId={extensionPoints.hosts.companySidebar.spotId} context={injectionContext} data={data} onDataChange={setData} disabled={isSaving}>
          <CollapsibleZoneLayout
            pageType="company-v2"
            entityName={companyName}
            isDirty={isDirty}
            sections={zoneSections}
            zone1={
              <div ref={formWrapperRef}>
                <CrudForm<CompanyEditFormValues>
                  embedded
                  trackDirtyWhenEmbedded
                  injectionSpotId={extensionPoints.hosts.companyForm.spotId}
                  entityId="customers.company"
                  resourceKind="customers.company"
                  resourceId={companyId}
                  injectionGroupAliases={{ details: 'identity', profile: 'businessProfile' }}
                  entityIds={[E.customers.customer_entity, E.customers.customer_company_profile]}
                  schema={formSchema}
                  fields={formFields}
                  groups={formGroups}
                  initialValues={initialValues}
                  onSubmit={handleFormSubmit}
                  onDelete={handleDelete}
                  readOnly={!canEditCompany}
                  readOnlyDisplay="fields"
                  customFieldsManageMode={canManageCustomFields ? undefined : 'hidden'}
                  optimisticLockUpdatedAt={formVersion}
                  hideFooterActions
                  collapsibleGroups={{ pageType: 'company-v2', chevronPosition: 'right' }}
                  sortableGroups={{ pageType: 'company-v2' }}
                  onDirtyChange={handleDirtyChange}
                />
              </div>
            }
            zone2={
              <CompanyDetailTabs
                showContactPoints
                activeTab={activeTab}
                onTabChange={handleTabChange}
                isLoadingInjectedTabs={injectedTabsLoading}
                isAccessReady={isAccessReady}
                hiddenTabIds={hiddenTabIds}
                injectedTabs={injectedTabs.map((tab) => ({ id: tab.id, label: tab.label, icon: tab.icon, priority: tab.priority }))}
                peopleCount={data.counts?.people ?? 0}
                dealsCount={dealCount}
                activitiesCount={data.counts?.activities ?? 0}
                sectionAction={activeTab === 'contact-points' ? (canManageContactPoints ? contactPointsAction : null) : sectionAction}
              >
                {activeTab === 'people' && canViewPeople && (
                  <CompanyPeopleSection
                    companyId={companyId}
                    companyName={companyDisplayName}
                    initialPeople={[]}
                    activePeopleCount={data.counts?.people}
                    addActionLabel={t('customers.companies.detail.people.add', 'Add person')}
                    emptyLabel={t('customers.companies.detail.people.empty', 'No people linked to this company yet.')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.people.title', 'Build the account team'),
                      actionLabel: t('customers.companies.detail.emptyState.people.action', 'Create person'),
                    }}
                    onActionChange={handleSectionActionChange}
                    onDataRefresh={loadData}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                  />
                )}

                {activeTab === 'hierarchy' && (
                  <CompanyHierarchySection
                    key={companyId}
                    companyId={companyId}
                    refreshKey={companyRefreshKey}
                    onSetParent={canSetParent ? openParentCompanyPicker : undefined}
                    isSaving={isSaving}
                  />
                )}

                {activeTab === 'identifiers' && showIdentifiers && (
                  <CompanyIdentifiersSection
                    key={`${scopeVersion}:${companyId}`}
                    companyId={companyId}
                    canManage={manageIdentifiers}
                    companyBusy={isDirty || isSaving}
                    refreshKey={companyRefreshKey}
                    onChange={loadData}
                    runGuardedMutation={runMutationWithContext}
                  />
                )}

                {activeTab === 'deals' && canViewDeals && (
                  <DealsSection
                    scope={dealsScope}
                    canManage={canManageDeals}
                    emptyLabel={t('customers.companies.detail.empty.deals', 'No deals linked to this company.')}
                    addActionLabel={t('customers.companies.detail.actions.addDeal', 'Add deal')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.deals.title', 'No deals yet'),
                      actionLabel: t('customers.companies.detail.emptyState.deals.action', 'Create a deal'),
                    }}
                    onActionChange={handleSectionActionChange}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                    onCountDelta={(delta) => setDealCount((current) => Math.max(0, current + delta))}
                  />
                )}

                {activeTab === 'activity-log' && canViewActivityLogTab && (
                  <ActivityLogTab
                    entityType="company"
                    entityId={companyId}
                    entityName={companyName}
                    plannedActivities={plannedActivities}
                    plannedLoadFailed={plannedLoadFailed}
                    onRetryPlannedLoad={() => { void loadPlannedActivities() }}
                    onActivityCreated={() => { void handleActivityCreated() }}
                    onScheduleRequested={openNewScheduleDialog}
                    onMarkDone={handleMarkDone}
                    onEditActivity={handleEditActivity}
                    onCancelActivity={handleCancelActivity}
                    runGuardedMutation={runMutationWithContext}
                    refreshKey={activityRefreshKey}
                    useCanonicalInteractions={useCanonicalInteractions}
                    canManage={canManageInteractions}
                    canViewInteractions={canViewInteractions}
                    canViewLegacyActivities={canViewActivities}
                  />
                )}

                {activeTab === 'changelog' && canViewHistory && companyId && (
                  <ChangelogTab entityId={companyId} entityType="company" />
                )}

                {activeTab === 'files' && canViewFiles && (
                  <AttachmentsSection
                    entityId={E.customers.customer_entity}
                    recordId={companyId}
                    readOnly={!canManageFiles}
                    title={t('customers.companies.detail.tabs.files', 'Files')}
                  />
                )}

                {activeTab === 'contact-points' && (
                  <React.Suspense fallback={<LoadingMessage label={t('customers.companies.detail.sectionLoading')} />}>
                    <ContactPointsSection
                      key={companyId}
                      entityId={companyId}
                      parentKind="company"
                      canManage={canManageContactPoints}
                      parentVersion={formVersion ?? null}
                      runGuardedMutation={runMutationWithContext}
                      onParentVersionChanged={handleContactPointParentChange}
                      t={detailTranslator}
                      onActionChange={setContactPointsAction}
                    />
                  </React.Suspense>
                )}

                {activeTab === 'addresses' && canViewActivities && (
                  <AddressesSection
                    entityId={companyId}
                    readOnly={!canManageActivities}
                    canManageSettings={canManageSettings}
                    emptyLabel={t('customers.companies.detail.empty.addresses', 'No addresses recorded.')}
                    addActionLabel={t('customers.companies.detail.addresses.add', 'Add address')}
                    emptyState={{
                      title: t('customers.companies.detail.emptyState.addresses.title', 'No addresses yet'),
                      actionLabel: t('customers.companies.detail.emptyState.addresses.action', 'Add address'),
                    }}
                    onActionChange={setSectionAction}
                    translator={detailTranslator}
                    runGuardedMutation={runMutationWithContext}
                  />
                )}

                {/* Injected tabs from UMES */}
                {injectedTabMap.has(activeTab) && injectedTabMap.get(activeTab)!()}
              </CompanyDetailTabs>
            }
          />

          </CustomerDetailSidebar>

          {/* UMES footer injection */}

          <InjectionSpot spotId={extensionPoints.hosts.companyFooter.spotId} context={injectionContext} data={data} />

          {/* Schedule Activity Dialog */}
          {canManageInteractions ? (
            <ScheduleActivityDialog
              open={scheduleDialogOpen}
              onClose={() => { setScheduleDialogOpen(false); setScheduleEditData(null) }}
              entityId={companyId}
              organizationId={data.company.organizationId ?? null}
              entityName={companyName}
              entityType="company"
              onActivityCreated={() => { void handleActivityCreated() }}
              editData={scheduleEditData}
            />
          ) : null}
          {ConfirmDialogElement}
        </div>
      </PageBody>
    </Page>
  )
}
