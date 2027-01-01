"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { User, Hash, Users, Building2 } from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { CollapsibleZoneLayout, type ZoneSectionDescriptor } from '@open-mercato/ui/backend/crud/CollapsibleZoneLayout'
import { useIsMobile } from '@open-mercato/ui/hooks/useIsMobile'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { E } from '#generated/entities.ids.generated'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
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

import { ActivityLogTab } from '../../../../components/detail/ActivityLogTab'
import { PersonEmailThreadsTab } from '../../../../components/detail/PersonEmailThreadsTab'
import { usePlannedActivities } from '../../../../components/detail/hooks/usePlannedActivities'
import { useInteractionUndoRefresh } from '../../../../components/detail/hooks/useInteractionUndoRefresh'
import { DealsSection } from '../../../../components/detail/DealsSection'
import { TasksSection } from '../../../../components/detail/TasksSection'
import type { TagSummary } from '../../../../components/detail/types'
import { ScheduleActivityDialog, type ScheduleActivityEditData } from '../../../../components/detail/ScheduleActivityDialog'
import { resolveActivityStartOnDay } from '../../../../components/detail/schedule/useScheduleFormState'
import { PersonDetailHeader } from '../../../../components/detail/PersonDetailHeader'
import { ChangelogTab } from '../../../../components/detail/ChangelogTab'
import { PersonDetailTabs, PERSON_DETAIL_TAB_IDS, resolveLegacyTab, type PersonTabId } from '../../../../components/detail/PersonDetailTabs'
import { contactPointGuardContext, resolveContactPointProfileUpdate, type ContactPointParentChange } from '../../../../components/detail/contactPointsFlow'
import { AddressesSection } from '../../../../components/detail/AddressesSection'
import { PersonCompaniesSection } from '../../../../components/detail/PersonCompaniesSection'
import { MobilePersonDetail } from '../../../../components/detail/MobilePersonDetail'
import type { TagsSectionController } from '@open-mercato/ui/backend/detail'
import {
  buildPersonEditPayload,
  createPersonEditFields,
  createPersonPersonalDataGroups,
  createPersonEditSchema,
  mapPersonOverviewToFormValues,
  type PersonEditFormValues,
  type PersonOverview,
} from '../../../../components/formConfig'
import { coerceDisplayName, coerceDisplayNameOrNull } from '../../../../lib/displayName'
import { isDetailNotFoundStatus } from '@open-mercato/core/modules/customers/lib/detailHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { useRecordAccess, withRecordAccessMeta } from '@open-mercato/ui/backend/access/useRecordAccess'

const logger = createLogger('customers')
const ContactPointsSection = React.lazy(async () => ({
  default: (await import('../../../../components/detail/ContactPointsSection')).ContactPointsSection,
}))

type PersonDetailOverview = PersonOverview & {
  person: PersonOverview['person'] & {
    createdByUserId?: string | null
    createdByName?: string | null
  }
}

export default function PersonDetailV2Page({ params }: { params?: { id?: string } }) {
  const id = params?.id
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const { organizationId } = useOrganizationScopeDetail()
  const { payload: chrome, isReady: isChromeReady = true } = useBackendChrome()
  const grantedFeatures = chrome?.grantedFeatures
  const canManagePerson = isChromeReady && hasFeature(grantedFeatures, 'customers.people.manage')
  const canViewInteractions = isChromeReady && hasFeature(grantedFeatures, 'customers.interactions.view')
  const canManageInteractions = isChromeReady && hasFeature(grantedFeatures, 'customers.interactions.manage')
  const canViewActivities = isChromeReady && hasFeature(grantedFeatures, 'customers.activities.view')
  const canViewRoles = isChromeReady && hasFeature(grantedFeatures, 'customers.roles.view')
  const canViewCompanies = isChromeReady && hasFeature(grantedFeatures, 'customers.companies.view')
  const canManageCompanies = isChromeReady && hasFeature(grantedFeatures, 'customers.companies.manage')
  const canViewDeals = isChromeReady && hasFeature(grantedFeatures, 'customers.deals.view')
  const canManageDeals = isChromeReady && hasFeature(grantedFeatures, 'customers.deals.manage')
  const canManageActivities = isChromeReady && hasFeature(grantedFeatures, 'customers.activities.manage')
  const canViewFiles = isChromeReady && hasFeature(grantedFeatures, 'attachments.view')
  const canManageFiles = isChromeReady && hasFeature(grantedFeatures, 'attachments.manage')
  const canViewHistory = isChromeReady && hasFeature(grantedFeatures, 'audit_logs.view_self')
  const canManageSettings = isChromeReady && hasFeature(grantedFeatures, 'customers.settings.manage')
  const canSendMessage = isChromeReady && hasFeature(grantedFeatures, 'messages.compose')
  const canComposeEmail = isChromeReady && hasFeature(grantedFeatures, 'customers.email.compose')
  const canConnectMailbox = isChromeReady && hasFeature(grantedFeatures, 'communication_channels.connect_user_channel')
  const canShareConversation = isChromeReady && hasFeature(grantedFeatures, 'customers.email.share_conversation')
  const isMobile = useIsMobile()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])

  const [data, setData] = React.useState<PersonDetailOverview | null>(null)
  const recordAccess = useRecordAccess(data?.person)
  const canEditPerson = canManagePerson && recordAccess.canEdit
  const canManageContactPoints = canEditPerson && hasFeature(grantedFeatures, 'customers.people.view')
  const canManageCustomFields = canEditPerson && isChromeReady && hasFeature(grantedFeatures, 'entities.definitions.manage')
  const formSchema = React.useMemo(() => createPersonEditSchema(), [])
  const fields = React.useMemo(() => createPersonEditFields(t, {
    canManageDictionaries: canEditPerson && canManageSettings,
    canViewCompanies,
    canManageCompanies: canEditPerson && canManageCompanies,
  }), [t, canEditPerson, canManageSettings, canViewCompanies, canManageCompanies])
  const useCanonicalInteractions = data?.interactionMode === 'canonical'
  const canViewActivityTab = canViewInteractions || (!useCanonicalInteractions && canViewActivities)
  const canViewLegacyTasks = isChromeReady && !useCanonicalInteractions && hasFeature(grantedFeatures, 'customers.view')
  const canViewTasks = canViewInteractions || canViewLegacyTasks
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)

  // Form state lifted for header Save button
  const [isDirty, setIsDirty] = React.useState(false)
  const record = data?.person
  const [reconciledVersion, setReconciledVersion] = React.useState<{ record: PersonDetailOverview['person']; token: string } | null>(null)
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
  const [isSaving, setIsSaving] = React.useState(false)
  const formWrapperRef = React.useRef<HTMLDivElement>(null)

  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const [scheduleDialogOpen, setScheduleDialogOpen] = React.useState(false)
  const [scheduleEditData, setScheduleEditData] = React.useState<ScheduleActivityEditData | null>(null)
  const [dealCount, setDealCount] = React.useState(0)

  const currentPersonId = data?.person?.id ?? null
  const mutationContextId = React.useMemo(
    () => (currentPersonId ? `customer-person:${currentPersonId}` : `customer-person:${id ?? 'pending'}`),
    [currentPersonId, id],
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
  const personDisplayName = coerceDisplayName(data?.person?.displayName)
  const personName = personDisplayName.trim().length
    ? personDisplayName
    : t('customers.people.list.deleteFallbackName', 'this person')

  const personDisplayNameForGroups = personDisplayName.trim().length
    ? personDisplayName.trim()
    : null

  const scheduleDialogCompanyName = coerceDisplayNameOrNull(
    canViewCompanies ? data?.company?.displayName ?? data?.companies?.[0]?.displayName : null,
  )

  const groups = React.useMemo(
    () => createPersonPersonalDataGroups(t, { entityName: personDisplayNameForGroups, canViewCompanies })
      .filter((group) => group.id !== 'roles' || canViewRoles),
    [t, personDisplayNameForGroups, canViewCompanies, canViewRoles],
  )

  const zoneSections = React.useMemo<ZoneSectionDescriptor[]>(() => [
    { id: 'personalData', icon: User, label: t('customers.people.form.groups.personalData', 'Personal data') },
    { id: 'companyRole', icon: Building2, label: t('customers.people.form.groups.companyRole', 'Company & role') },
    { id: 'customFields', icon: Hash, label: t('customers.people.form.groups.customAttributes', 'Custom attributes') },
    ...(canViewRoles ? [{ id: 'roles', icon: Users, label: t('customers.people.form.groups.roles', 'My roles') }] : []),
  ], [t, canViewRoles])

  // Data loading
  const initialLoadDoneRef = React.useRef(false)
  const loadData = React.useCallback(async (lockTokenOverride?: string | null, shouldRefresh?: () => boolean) => {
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
      const payload = await readApiResultOrThrow<PersonDetailOverview>(
        `/api/customers/people/${encodeURIComponent(id)}`,
        undefined,
        { errorMessage: t('customers.people.detail.error.load', 'Failed to load person.') },
      )
      // When the caller is the save handler, pin the optimistic-lock token to the
      // value the write itself returned rather than the one this GET observed — a
      // concurrent third-party bump between save and reload must stay stale so the
      // next in-page save 409s (#2055, Alina A7). Applied in the same state update
      // as the refresh to avoid a redundant second re-render.
      if (shouldRefresh && !shouldRefresh()) return
      const next = lockTokenOverride && payload?.person
        ? { ...payload, person: { ...payload.person, updatedAt: lockTokenOverride, updated_at: lockTokenOverride } }
        : payload
      setData(next)
    } catch (err) {
      if (isDetailNotFoundStatus((err as { status?: number }).status)) {
        setIsNotFound(true)
      } else {
        const message = err instanceof Error ? err.message : t('customers.people.detail.error.load', 'Failed to load person.')
        if (shouldRefresh) {
          shouldRefresh()
          flash(message, 'error')
        } else setError(message)
      }
      if (!initialLoadDoneRef.current) setData(null)
    } finally {
      setIsLoading(false)
      initialLoadDoneRef.current = true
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
    loadData().catch((err) => logger.warn('loadData failed', { component: 'people-v2', err }))
  }, [loadData])

  React.useEffect(() => {
    setDealCount(data?.counts?.deals ?? 0)
  }, [data?.counts?.deals])

  const reloadAfterActivityChange = React.useCallback(() => {
    loadData().catch((err) => logger.warn('reload after activity failed', { component: 'people-v2', err }))
  }, [loadData])

  // Injection context for UMES
  const injectionContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      personId: currentPersonId,
      resourceKind: 'customers.person',
      resourceId: currentPersonId ?? (id ?? undefined),
      data,
      isDirty,
      isSaving,
      retryLastMutation,
    }),
    [currentPersonId, data, isDirty, isSaving, id, mutationContextId, retryLastMutation],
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
    scope: { entityId: canViewInteractions ? (currentPersonId ?? id ?? '') : '' },
    runMutationWithContext,
    logContext: 'customers.people-v2',
    onAfterChange: reloadAfterActivityChange,
  })

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `customers.person` + id
  // explicitly (the hardcoded path allowlist misses the `people-v2` route).
  // Presence/acquire/heartbeat run on load; the hook clears on unmount/record switch.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'customers.person',
      resourceId: currentPersonId,
      updatedAt: formVersion ?? null,
      data: data as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  const openNewScheduleDialog = React.useCallback((selectedDate?: unknown) => {
    setScheduleEditData(selectedDate instanceof Date ? {
      id: '',
      scheduledAt: resolveActivityStartOnDay('meeting', selectedDate).toISOString(),
    } : null)
    setScheduleDialogOpen(true)
  }, [])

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

  const { injectedTabs, injectedTabMap, loading: injectedTabsLoading } = useCustomerInjectedTabs({
    spotId: extensionPoints.hosts.personTabs.spotId,
    context: injectionContext,
    data,
    onDataChange: setData,
    nativeTabIds: PERSON_DETAIL_TAB_IDS,
  })

  const injectedTabIds = React.useMemo(() => injectedTabs.map((tab) => tab.id), [injectedTabs])
  const initialTab = React.useMemo(
    () => resolveLegacyTab(searchParams?.get('tab'), injectedTabIds),
    [injectedTabIds, searchParams],
  )
  const [selectedTab, setSelectedTab] = React.useState<PersonTabId>(initialTab)
  const canViewEmailsTab = canViewInteractions || canComposeEmail
  const hiddenTabIds = React.useMemo(() => {
    if (!isChromeReady) return []
    return [
      ...(!canViewActivityTab ? ['activities'] : []),
      ...(!canViewEmailsTab ? ['emails'] : []),
      ...(!canViewTasks ? ['tasks'] : []),
      ...(!canViewCompanies ? ['companies'] : []),
      ...(!canViewDeals ? ['deals'] : []),
      ...(!canViewActivities ? ['addresses'] : []),
      ...(!canViewFiles ? ['files'] : []),
      ...(!canViewHistory ? ['changelog'] : []),
    ]
  }, [isChromeReady, canViewActivityTab, canViewEmailsTab, canViewTasks, canViewCompanies, canViewDeals, canViewActivities, canViewFiles, canViewHistory])
  const firstVisibleTab = React.useMemo(() => {
    const hidden = new Set(hiddenTabIds)
    const builtIn = PERSON_DETAIL_TAB_IDS.find((tabId) => !hidden.has(tabId))
    if (builtIn) return builtIn
    return injectedTabIds.find((tabId) => !hidden.has(tabId)) ?? ''
  }, [hiddenTabIds, injectedTabIds])
  const activeTab = isChromeReady && hiddenTabIds.includes(selectedTab)
    ? firstVisibleTab
    : selectedTab

  React.useEffect(() => {
    setSelectedTab(initialTab)
  }, [initialTab])

  const isActivityTabActive = isChromeReady && canViewActivityTab && activeTab === 'activities'
  const canLoadPlannedActivities = isChromeReady && canViewInteractions && activeTab === 'activities'
  React.useEffect(() => {
    if (!canLoadPlannedActivities) return
    void loadPlannedActivities({ cache: true })
  }, [canLoadPlannedActivities, loadPlannedActivities])
  useInteractionUndoRefresh(canLoadPlannedActivities ? undefined : reloadAfterActivityChange, 'customers.people-v2')

  const handleTabChange = React.useCallback(
    (tab: PersonTabId) => {
      if (hiddenTabIds.includes(tab)) return
      setSelectedTab(tab)
      if (!pathname) return
      const nextParams = new URLSearchParams(searchParams?.toString() ?? '')
      nextParams.set('tab', tab)
      router.replace(`${pathname}?${nextParams.toString()}`, { scroll: false })
    },
    [hiddenTabIds, pathname, router, searchParams],
  )

  // Tags
  const handleTagsChange = React.useCallback((nextTags: TagSummary[]) => {
    setData((prev) => (prev ? { ...prev, tags: nextTags } : prev))
  }, [])
  const tagsSectionControllerRef = React.useRef<TagsSectionController | null>(null)

  // Section action (for tabs that expose add/create buttons)
  const handleSectionActionChange = React.useCallback((action: SectionAction | null) => {
    setSectionAction(action)
  }, [])

  React.useEffect(() => {
    setSectionAction(null)
  }, [activeTab])

  // Deals scope
  const dealsScope = React.useMemo(
    () => (currentPersonId ? ({ kind: 'person', entityId: currentPersonId } as const) : null),
    [currentPersonId],
  )

  const initialValues = React.useMemo(
    () => (data ? withRecordAccessMeta(mapPersonOverviewToFormValues(data), data.person) : undefined),
    [data],
  )

  // Form submit/delete
  const handleFormSubmit = React.useCallback(
    async (values: PersonEditFormValues) => {
      if (!canEditPerson) return
      setIsSaving(true)
      try {
        await tagsSectionControllerRef.current?.flush()

        let payload: Record<string, unknown>
        try {
          payload = buildPersonEditPayload(values, organizationId)
          if (!canViewCompanies) delete payload.companyEntityId
        } catch (err) {
          if (err instanceof Error && err.message === 'DISPLAY_NAME_REQUIRED') {
            const message = t('customers.people.form.displayName.error')
            throw createCrudFormError(message, { displayName: message })
          }
          throw err
        }

        // Attach the current optimistic-lock token directly on this write path so
        // every header-field edit (displayName/status/…) carries `updatedAt`, not
        // just the fields the embedded CrudForm intercepts. Read the current version so
        // the token reflects the latest in-page reload rather than a stale closure
        // capture, and let the 409 propagate to CrudForm's surfaceRecordConflict so
        // the unified conflict bar renders (#2055, Alina A7).
        const lockedUpdatedAt = formState.current.version
        const updateResponse = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(lockedUpdatedAt),
          () => updateCrud<{ updatedAt?: string | null }>('customers/people', payload),
        )
        flash(t('customers.people.form.updateSuccess', 'Person updated.'), 'success')
        // Refresh the view and pin the optimistic-lock token to the write's OWN
        // authoritative `updatedAt` in a single reload (see loadData) so a
        // concurrent third-party bump stays stale on the next save (#2055, Alina A7).
        const savedUpdatedAt = typeof updateResponse.result?.updatedAt === 'string'
          ? updateResponse.result.updatedAt
          : null
        await loadData(savedUpdatedAt)
      } finally {
        setIsSaving(false)
      }
    },
    [canEditPerson, canViewCompanies, loadData, organizationId, t],
  )

  const handleFormDelete = React.useCallback(
    async () => {
      const personId = data?.person?.id ?? ''
      if (!canEditPerson || !personId) return
      const approved = await confirm({
        title: t('customers.people.detail.deleteConfirmTitle', 'Delete person?'),
        description: t('customers.people.detail.deleteConfirmDescription', 'This action cannot be undone.'),
        confirmText: t('customers.people.detail.actions.delete', 'Delete'),
        cancelText: t('customers.people.detail.actions.cancel', 'Cancel'),
        variant: 'destructive',
      })
      if (!approved) return
      try {
        await runMutationWithContext(
          () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader(formState.current.version),
            () => deleteCrud('customers/people', { id: personId }),
          ),
          { id: personId, operation: 'deletePerson' },
        )
      } catch (err) {
        // The guarded mutation routes a 409 to the unified conflict bar; surface
        // any other server error (e.g. a linked-records delete guard) as a flash
        // instead of letting it crash the page.
        if (!surfaceRecordConflict(err, t)) {
          flash(
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : t('customers.people.detail.deleteError', 'Failed to delete person.'),
            'error',
          )
        }
        return
      }
      flash(t('customers.people.list.deleteSuccess', 'Person deleted.'), 'success')
      router.push('/backend/customers/people')
    },
    [canEditPerson, confirm, data?.person?.id, router, runMutationWithContext, t],
  )

  const handleHeaderSave = React.useCallback(() => {
    const form = formWrapperRef.current?.querySelector('form')
    if (form) form.requestSubmit()
  }, [])

  // Counts for tab badges
  const interactionCount = data?.counts?.activities ?? 0
  const todoCount = data?.counts?.todos ?? 0
  const companyCount = data?.counts?.companies ?? (data?.companies?.length ?? (data?.company ? 1 : 0))

  // Loading / error states
  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('customers.people.detail.loading', 'Loading person…')} />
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

  if (error || !data?.person?.id || !initialValues) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={error ?? t('customers.people.detail.error.load', 'Failed to load person.')}
            action={(
              <Button asChild variant="outline">
                <Link href="/backend/customers/people">
                  {t('customers.people.detail.actions.backToList', 'Back to people')}
                </Link>
              </Button>
            )}
          />
        </PageBody>
      </Page>
    )
  }

  const personId = data.person.id
  return (
    <Page>
      <PageBody>
        <div className="space-y-4">
          {/* UMES header injection (third-party extensions) */}
          <InjectionSpot spotId={extensionPoints.hosts.personHeader.spotId} context={injectionContext} data={data} />
          <InjectionSpot spotId={extensionPoints.hosts.personStatusBadges.spotId} context={injectionContext} data={data} />

          {/* Persistent person header */}
          <PersonDetailHeader
            actions={<InjectionSpot spotId={extensionPoints.hosts.personHeaderActions.spotId} context={injectionContext} data={data} disabled={isSaving} />}
            data={data}
            createdByUserId={data.person.createdByUserId}
            createdByName={data.person.createdByName}
            onTagsChange={handleTagsChange}
            tagsSectionControllerRef={tagsSectionControllerRef}
            onSave={handleHeaderSave}
            onDelete={handleFormDelete}
            isDirty={isDirty}
            isSaving={isSaving}
            canManagePerson={canEditPerson}
            canManageTags={canEditPerson && canViewActivities && canManageActivities}
            canManageSettings={canManageSettings}
            canViewCompanies={canViewCompanies}
            canSendMessage={canSendMessage}
            canViewHistory={canViewHistory}
            onOpenCompaniesTab={canViewCompanies ? () => handleTabChange('companies') : undefined}
            onDataReload={() => { loadData().catch((err) => logger.warn('onDataReload failed', { component: 'people-v2', err })) }}
            onFocusField={(fieldName) => {
              const selectorMap: Record<string, string> = {
                primaryEmail: 'input[type="email"]',
                primaryPhone: 'input[type="tel"]',
              }
              const selector = selectorMap[fieldName]
              const input = selector ? formWrapperRef.current?.querySelector<HTMLInputElement>(selector) : null
              if (input) {
                input.scrollIntoView({ behavior: 'smooth', block: 'center' })
                requestAnimationFrame(() => input.focus())
              }
            }}
          />

          {isDirty && projectionNoticeFor === personId && (
            <Alert status="warning" size="sm">
              <AlertDescription>{t('customers.contactPoints.projectionChanged')}</AlertDescription>
            </Alert>
          )}

          {/* Zone content shared between desktop (CollapsibleZoneLayout) and mobile (MobilePersonDetail). */}
          <CustomerDetailSidebar spotId={extensionPoints.hosts.personSidebar.spotId} context={injectionContext} data={data} onDataChange={setData} disabled={isSaving}>
          {(() => {
            const zone1Content = (
              <div ref={formWrapperRef}>
                <CrudForm<PersonEditFormValues>
                  embedded
                  trackDirtyWhenEmbedded
                  injectionSpotId={extensionPoints.hosts.personForm.spotId}
                  entityId="customers.person"
                  resourceKind="customers.person"
                  resourceId={personId}
                  injectionGroupAliases={{ details: 'personalData' }}
                  entityIds={[E.customers.customer_entity, E.customers.customer_person_profile]}
                  schema={formSchema}
                  fields={fields}
                  groups={groups}
                  initialValues={initialValues}
                  optimisticLockUpdatedAt={formVersion ?? null}
                  onSubmit={handleFormSubmit}
                  onDelete={handleFormDelete}
                  readOnly={!canEditPerson}
                  readOnlyDisplay="fields"
                  customFieldsManageMode={canManageCustomFields ? undefined : 'hidden'}
                  hideFooterActions
                  collapsibleGroups={{ pageType: 'person-v2', chevronPosition: 'right' }}
                  sortableGroups={{ pageType: 'person-v2' }}
                  onDirtyChange={handleDirtyChange}
                />
              </div>
            )
            const zone2Content = (
              <PersonDetailTabs
                showContactPoints
                activeTab={activeTab}
                onTabChange={handleTabChange}
                isLoadingInjectedTabs={injectedTabsLoading}
                isAccessReady={isChromeReady}
                hiddenTabIds={hiddenTabIds}
                injectedTabs={injectedTabs.map((tab) => ({ id: tab.id, label: tab.label, icon: tab.icon, priority: tab.priority }))}
                activitiesCount={interactionCount}
                dealsCount={dealCount}
                companiesCount={companyCount}
                addressesCount={data?.counts?.addresses ?? 0}
                tasksCount={todoCount}
                sectionAction={activeTab === 'contact-points'
                  ? (canManageContactPoints ? contactPointsAction : null)
                  : (selectedTab === activeTab && (activeTab !== 'tasks' || canManageInteractions) ? sectionAction : null)}
              >
                <div className="min-w-0">
                {(() => {
                  // Injected tab content

                  if (isActivityTabActive) {
                    return (
                      <ActivityLogTab
                        entityType="person"
                        entityId={personId}
                        entityName={personName}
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
                        addActionLabel={t('customers.people.detail.activities.add', 'Log activity')}
                        emptyState={{
                          title: t('customers.people.detail.emptyState.activities.title', 'No activities logged yet'),
                          actionLabel: t('customers.people.detail.emptyState.activities.action', 'Log activity'),
                        }}
                        onActionChange={handleSectionActionChange}
                      />
                    )
                  }

                  if (isChromeReady && activeTab === 'emails' && canViewEmailsTab) {
                    return (
                      <PersonEmailThreadsTab
                        personId={personId}
                        defaultRecipient={data.person?.primaryEmail ?? null}
                        canViewThreads={canViewInteractions}
                        canCompose={canComposeEmail}
                        canConnectMailbox={canConnectMailbox}
                        canShareConversation={canShareConversation}
                      />
                    )
                  }

                  if (activeTab === 'deals' && canViewDeals) {
                    return (
                      <DealsSection
                        scope={dealsScope}
                        canManage={canManageDeals}
                        emptyLabel={t('customers.people.detail.empty.deals', 'No deals linked to this person.')}
                        addActionLabel={t('customers.people.detail.actions.addDeal', 'Add deal')}
                        emptyState={{
                          title: t('customers.people.detail.emptyState.deals.title', 'No deals yet'),
                          actionLabel: t('customers.people.detail.emptyState.deals.action', 'Create a deal'),
                        }}
                        onActionChange={handleSectionActionChange}
                        translator={detailTranslator}
                        runGuardedMutation={runMutationWithContext}
                        onCountDelta={(delta) => setDealCount((current) => Math.max(0, current + delta))}
                      />
                    )
                  }

                  if (activeTab === 'companies' && canViewCompanies) {
                    return (
                      <PersonCompaniesSection
                        personId={personId}
                        personName={personName}
                        canManage={canEditPerson}
                        personOrganizationId={data.person.organizationId ?? null}
                        initialLinkedCompanies={data?.companies ?? []}
                        onChanged={loadData}
                        runGuardedMutation={runMutationWithContext}
                      />
                    )
                  }

                  if (activeTab === 'contact-points') {
                    return (
                      <React.Suspense fallback={<LoadingMessage label={t('customers.people.detail.sectionLoading')} />}>
                        <ContactPointsSection
                          key={personId}
                          entityId={personId}
                          parentKind="person"
                          canManage={canManageContactPoints}
                          parentVersion={formVersion ?? null}
                          runGuardedMutation={runMutationWithContext}
                          onParentVersionChanged={handleContactPointParentChange}
                          t={detailTranslator}
                          onActionChange={setContactPointsAction}
                        />
                      </React.Suspense>
                    )
                  }

                  if (activeTab === 'addresses' && canViewActivities) {
                    return (
                      <AddressesSection
                        entityId={personId}
                        readOnly={!canManageActivities}
                        canManageSettings={canManageSettings}
                        emptyLabel={t('customers.people.detail.empty.addresses', 'No addresses linked to this person.')}
                        addActionLabel={t('customers.people.detail.addresses.add', 'Add address')}
                        emptyState={{
                          title: t('customers.people.detail.emptyState.addresses.title', 'No addresses yet'),
                          actionLabel: t('customers.people.detail.emptyState.addresses.action', 'Add address'),
                        }}
                        onActionChange={handleSectionActionChange}
                        translator={detailTranslator}
                      />
                    )
                  }

                  if (activeTab === 'tasks' && canViewTasks) {
                    return (
                      <TasksSection
                        entityId={personId}
                        useLegacyReadEndpoint={!canViewInteractions}
                        readOnly={!canManageInteractions}
                        useCanonicalInteractions={useCanonicalInteractions}
                        runGuardedMutation={runMutationWithContext}
                        onDataRefresh={loadData}
                        emptyLabel={t('customers.people.detail.empty.todos', 'No tasks linked to this person.')}
                        addActionLabel={t('customers.people.detail.tasks.add', 'Add task')}
                        emptyState={{
                          title: t('customers.people.detail.emptyState.tasks.title', 'Plan what happens next'),
                          actionLabel: t('customers.people.detail.emptyState.tasks.action', 'Create task'),
                        }}
                        onActionChange={handleSectionActionChange}
                        translator={detailTranslator}
                        entityName={personName}
                        dialogContextKey="customers.people.detail.tasks.dialog.context"
                        dialogContextFallback="This task will be linked to {{name}}"
                      />
                    )
                  }

                  if (activeTab === 'files' && canViewFiles) {
                    return (
                      <AttachmentsSection
                        entityId={E.customers.customer_entity}
                        recordId={personId}
                        readOnly={!canManageFiles}
                        title={t('customers.people.detail.tabs.files', 'Files')}
                      />
                    )
                  }

                  if (activeTab === 'changelog' && canViewHistory) {
                    return <ChangelogTab entityId={personId} entityType="person" />
                  }

                  return null
                })()}
                {injectedTabMap.get(activeTab)?.()}
                </div>
              </PersonDetailTabs>
            )
            // Render only the layout variant that matches the viewport. Mounting
            // both the mobile and desktop layouts at once would create two
            // CrudForm instances bound to one `formWrapperRef`, so header Save
            // could submit the hidden instance's stale values and silently
            // discard the edit (#2453). `useIsMobile` is SSR-safe.
            const mobileZone = (showActivity: boolean) => (
              <>
                <div hidden={showActivity}>{zone1Content}</div>
                {showActivity ? zone2Content : null}
              </>
            )
            return isMobile ? (
              <MobilePersonDetail zone1={mobileZone(false)} zone2={mobileZone(true)} />
            ) : (
              <CollapsibleZoneLayout
                pageType="person-v2"
                entityName={personName}
                isDirty={isDirty}
                sections={zoneSections}
                zone1={zone1Content}
                zone2={zone2Content}
              />
            )
          })()}
          </CustomerDetailSidebar>

          {/* UMES footer injection */}
          <InjectionSpot spotId={extensionPoints.hosts.personFooter.spotId} context={injectionContext} data={data} />

          {/* Schedule Activity Dialog — opened from PlannedActivities "+ Schedule" or other triggers */}
          {canManageInteractions ? <ScheduleActivityDialog
            open={scheduleDialogOpen}
            onClose={() => { setScheduleDialogOpen(false); setScheduleEditData(null) }}
            entityId={personId}
            organizationId={data.person.organizationId ?? null}
            entityName={personName}
            companyName={scheduleDialogCompanyName}
            entityType="person"
            onActivityCreated={() => { void handleActivityCreated() }}
            editData={scheduleEditData}
          /> : null}
          {ConfirmDialogElement}
        </div>
      </PageBody>
    </Page>
  )
}
