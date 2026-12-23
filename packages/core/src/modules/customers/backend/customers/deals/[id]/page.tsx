"use client"

import * as React from 'react'
import { useDealStatusVocabulary } from '../../../../components/hooks/useDealStatusVocabulary'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { Building2, FileText, Hash, UserSearch } from 'lucide-react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasAllFeatures, hasFeature } from '@open-mercato/shared/security/features'
import { Button } from '@open-mercato/ui/primitives/button'
import { AttachmentsSection, ErrorMessage, LoadingMessage, NotesSection, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { CustomerDetailSidebar } from '../../../../components/detail/CustomerDetailSidebar'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { CollapsibleZoneLayout, type ZoneSectionDescriptor } from '@open-mercato/ui/backend/crud/CollapsibleZoneLayout'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { E } from '#generated/entities.ids.generated'

import { ActivitiesSection } from '../../../../components/detail/ActivitiesSection'
import { useInteractionUndoRefresh } from '../../../../components/detail/hooks/useInteractionUndoRefresh'
import { ChangelogTab } from '../../../../components/detail/ChangelogTab'
import { DealClosureActionBar } from '../../../../components/detail/DealClosureActionBar'
import { DealDetailHeader } from '../../../../components/detail/DealDetailHeader'
import { DealDetailTabs, resolveLegacyTab, type DealTabId } from '../../../../components/detail/DealDetailTabs'
import { DealForm, useDealAssociationLookups } from '../../../../components/detail/DealForm'
import { DealLinkedEntitiesTab } from '../../../../components/detail/DealLinkedEntitiesTab'
import { DealPeopleSection } from '../../../../components/detail/DealPeopleSection'
import { ConfirmDealLostDialog } from '../../../../components/detail/ConfirmDealLostDialog'
import { DealLostSummaryDialog } from '../../../../components/detail/DealLostSummaryDialog'
import { DealWonPopup } from '../../../../components/detail/DealWonPopup'
import { lazyCompanySection } from '../../../../components/detail/lazyCompanySection'
import { InlineActivityComposer } from '../../../../components/detail/InlineActivityComposer'
import { PipelineStepper } from '../../../../components/detail/PipelineStepper'
import { ReopenDealAction } from '../../../../components/detail/ReopenDealAction'
import { PlannedActivitiesSection } from '../../../../components/detail/PlannedActivitiesSection'
import { ScheduleActivityDialog, type ScheduleActivityEditData } from '../../../../components/detail/ScheduleActivityDialog'
import { createCustomerNotesAdapter } from '../../../../components/detail/notesAdapter'
import type { InteractionSummary } from '../../../../components/detail/types'
import { readMarkdownPreferenceCookie, writeMarkdownPreferenceCookie } from '../../../../lib/markdownPreference'
import { ICON_SUGGESTIONS } from '../../../../lib/dictionaries'
import { metadata as pipelineMetadata } from '../pipeline/page.meta'
import { isDealClosedForReopen } from '../../../../lib/dealReopen'
import { renderDictionaryColor, renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'

import { ReadOnlyDealDetails } from './ReadOnlyDealDetails'
import { useRecordAccess } from '@open-mercato/ui/backend/access/useRecordAccess'
import { formatCurrency, startOfNextQuarter } from './hooks/formatters'
import type { DealDetailPayload } from './hooks/types'
import { useDealActivities } from './hooks/useDealActivities'
import { useDealAssociations } from './hooks/useDealAssociations'
import { useDealClosure } from './hooks/useDealClosure'
import { useDealData } from './hooks/useDealData'
import { useDealFormHandlers } from './hooks/useDealFormHandlers'
import { useDealInjectedTabs } from './hooks/useDealInjectedTabs'
import { useDealMutationContext } from './hooks/useDealMutationContext'
import { useDealPipeline } from './hooks/useDealPipeline'
import { useScheduleDialog } from './hooks/useScheduleDialog'

const DealLineItemsSection = lazyCompanySection(async () => (await import('../../../../components/dealLines/DealLineItemsSection')).default)

export default function DealDetailPage({ params }: { params?: { id?: string } }) {
  const id = params?.id ?? ''
  const t = useT()
  const { vocabulary } = useDealStatusVocabulary()
  const { payload, isReady: isChromeReady = true } = useBackendChrome()
  const canViewActivities = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.interactions.view')
  const canManageActivities = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.interactions.manage')
  const canViewNotes = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.activities.view')
  const canManageNotes = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.activities.manage')
  const canViewFiles = isChromeReady && hasFeature(payload?.grantedFeatures, 'attachments.view')
  const canManageFiles = isChromeReady && hasFeature(payload?.grantedFeatures, 'attachments.manage')
  const canViewChangelog = isChromeReady && hasFeature(payload?.grantedFeatures, 'audit_logs.view_self')
  const canSendMessage = isChromeReady && hasFeature(payload?.grantedFeatures, 'messages.compose')
  const canViewCompanies = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.companies.view')
  const canViewPeople = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.people.view')
  const canCreatePerson = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.people.manage')
  const hiddenTabIds = isChromeReady ? [
    ...(!canViewActivities ? ['activities'] : []),
    ...(!canViewPeople ? ['people'] : []),
    ...(!canViewCompanies ? ['companies'] : []),
    ...(!canViewNotes ? ['notes'] : []),
    ...(!canViewFiles ? ['files'] : []),
    ...(!canViewChangelog ? ['changelog'] : []),
  ] : undefined
  const canManageDeal = isChromeReady && hasFeature(payload?.grantedFeatures, 'customers.deals.manage')
  const canViewPipeline = isChromeReady && hasAllFeatures(payload?.grantedFeatures, pipelineMetadata.requireFeatures)
  const router = useRouter()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])
  const zoneSections = React.useMemo<ZoneSectionDescriptor[]>(() => [
    { id: 'details', icon: FileText, label: t('customers.people.detail.deals.form.details', 'Deal details') },
    { id: 'custom', icon: Hash, label: t('customers.people.detail.deals.form.customFields', 'Custom fields') },
  ], [t])

  const {
    data, setData, isLoading, error, isNotFound, loadData, refreshLastContactedAt, lastContactedUnavailable,
  } = useDealData(id)
  const recordAccess = useRecordAccess(data?.deal)
  const canEditDeal = canManageDeal && recordAccess.canEdit
  const canViewLines = !recordAccess.isHidden('valueAmount') && !recordAccess.isMasked('valueAmount')
  const [isDirty, setIsDirty] = React.useState(false)
  const {
    scheduleDialogOpen,
    scheduleEditData,
    openSchedule,
    openEdit: openScheduleEdit,
    closeSchedule,
  } = useScheduleDialog()
  const formWrapperRef = React.useRef<HTMLDivElement>(null)

  const currentDealId = data?.deal.id ?? id
  const { mutationContextId, injectionContext, runMutationWithContext } = useDealMutationContext({
    currentDealId,
    fallbackId: id,
    data,
  })

  // Publish page-load record context with explicit `updatedAt`/`data` to the
  // AppShell-owned `backend:record:current` mount. The deal path is already in the
  // widget's allowlist (presence works) but supplied no version/record payload —
  // this gives the merge dialog its action-log base and field-diff source.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'customers.deal',
      resourceId: data?.deal.id ?? null,
      updatedAt: data?.deal.updatedAt ?? null,
      data: data as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  const notesAdapter = React.useMemo(
    () => createCustomerNotesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )

  const { injectedTabs, injectedTabMap, loading: injectedTabsLoading } = useDealInjectedTabs({
    injectionContext,
    data,
    setData,
  })

  const injectedTabIds = React.useMemo(() => injectedTabs.map((tab) => tab.id), [injectedTabs])
  const initialTab = React.useMemo(
    () => resolveLegacyTab(searchParams?.get('tab'), injectedTabIds),
    [injectedTabIds, searchParams],
  )
  const [activeTab, setActiveTab] = React.useState<DealTabId>(initialTab)

  React.useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])

  const { searchCompaniesPage, fetchCompaniesByIds } = useDealAssociationLookups({
    excludeLinkedDealId: data?.deal.id ?? null,
  })

  const {
    plannedActivities,
    plannedLoadFailed,
    activityRefreshKey,
    loadPlannedActivities,
    handleActivityCreated,
    handleMarkDone,
    handleCancelActivity,
  } = useDealActivities({ dealId: id, runMutationWithContext, onMutationSuccess: refreshLastContactedAt })

  React.useEffect(() => {
    void loadData({ cache: true })
  }, [loadData])

  React.useEffect(() => {
    if (canViewActivities) void loadPlannedActivities({ cache: true })
  }, [canViewActivities, loadPlannedActivities])

  const activityEntities = React.useMemo(
    () => (data
      ? [...data.people, ...data.companies].map((entry) => ({
          id: entry.id,
          label: entry.subtitle ? `${entry.label}, ${entry.subtitle}` : entry.label,
          kind: entry.kind,
          isPrimary: entry.isPrimary === true,
        }))
      : []),
    [data],
  )
  const [selectedActivityEntityId, setSelectedActivityEntityId] = React.useState<string | null>(null)
  const [selectedActivityDay, setSelectedActivityDay] = React.useState<Date | null>(null)

  React.useEffect(() => {
    setSelectedActivityEntityId((current) => {
      if (activityEntities.length === 1) return activityEntities[0].id
      if (current && activityEntities.some((entry) => entry.id === current)) return current
      const primary = activityEntities.find((entry) => entry.isPrimary)
      return (primary ?? activityEntities[0])?.id ?? null
    })
  }, [activityEntities])

  const selectedActivityEntity = React.useMemo(
    () => activityEntities.find((entry) => entry.id === selectedActivityEntityId) ?? null,
    [activityEntities, selectedActivityEntityId],
  )
  const isActivityHistoryMounted = activeTab === 'activities' && canViewActivities && selectedActivityEntity !== null
  useInteractionUndoRefresh(isActivityHistoryMounted ? undefined : handleActivityCreated, 'customers.deals.detail')

  const dealOptions = React.useMemo(
    () => data ? [{ id: data.deal.id, label: data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal') }] : [],
    [data, t],
  )

  const entityOptions = React.useMemo(
    () => activityEntities.map(({ id, label }) => ({ id, label })),
    [activityEntities],
  )

  const confirmDiscardIfDirty = React.useCallback(async () => {
    if (!isDirty) return true
    return confirm({
      title: t('customers.deals.detail.unsavedTitle', 'Discard unsaved changes?'),
      description: t(
        'customers.deals.detail.unsavedDescription',
        'You have unsaved edits in this deal. Save them first or continue to discard them.',
      ),
      confirmText: t('customers.deals.detail.unsavedConfirm', 'Discard changes'),
      cancelText: t('customers.deals.detail.unsavedCancel', 'Keep editing'),
      variant: 'destructive',
    })
  }, [confirm, isDirty, t])

  const {
    peopleEditorIds,
    companiesEditorIds,
    peopleSaving,
    companiesSaving,
    handlePeopleAssociationsChange,
    handleCompaniesAssociationsChange,
    loadLinkedCompaniesPage,
  } = useDealAssociations({
    currentDealId,
    data,
    setData,
    runMutationWithContext,
    onRefresh: () => loadData(),
  })

  const { isStageSaving, handleStageChange } = useDealPipeline({
    currentDealId,
    data,
    runMutationWithContext,
    confirmDiscardIfDirty,
    onStageChanged: loadData,
  })

  const {
    lostDialogOpen,
    wonPopupOpen,
    lostPopupOpen,
    wonStats,
    lostStats,
    openLostDialog,
    closeLostDialog,
    closeWonPopup,
    closeLostPopup,
    handleWon,
    handleLostConfirm,
  } = useDealClosure({
    vocabulary,
    currentDealId,
    dealUpdatedAt: data?.deal.updatedAt ?? null,
    runMutationWithContext,
    confirmDiscardIfDirty,
    onClosed: loadData,
  })

  const handleTabChange = React.useCallback(async (tab: DealTabId) => {
    if (!(await confirmDiscardIfDirty())) return
    setActiveTab(tab)
    const nextParams = new URLSearchParams(searchParams?.toString() ?? '')
    nextParams.set('tab', tab)
    router.replace(`/backend/customers/deals/${encodeURIComponent(id)}?${nextParams.toString()}`, { scroll: false })
  }, [confirmDiscardIfDirty, id, router, searchParams])

  const { isSaving, handleFormSubmit, handleDelete, handleHeaderSave } = useDealFormHandlers({
    data,
    currentDealId,
    loadData,
    runMutationWithContext,
    formWrapperRef,
    confirm,
  })

  const handleEditActivity = React.useCallback((activity: InteractionSummary) => {
    if (activity.entityId && activityEntities.some((entry) => entry.id === activity.entityId)) {
      setSelectedActivityEntityId(activity.entityId)
    }
    // Forward `customValues` so per-type chip state (callPhoneNumber,
    // callDirection, taskPriority) round-trips on edit (#1808 phone persistence).
    // Forward `occurredAt` so historical activity edits prefill from the
    // original moment instead of "today" (#1807 prefill).
    const rawActivity = activity as unknown as Record<string, unknown>
    openScheduleEdit({
      id: activity.id,
      updatedAt: typeof rawActivity.updatedAt === 'string' ? rawActivity.updatedAt as string : typeof rawActivity.updated_at === 'string' ? rawActivity.updated_at as string : null,
      // Pin the edit payload to the activity's own entity — the deal page can
      // show activities from more than one linked entity, and the dialog has
      // no entity picker, so it must never silently re-link on save (#6050).
      entityId: activity.entityId ?? selectedActivityEntityId ?? null,
      interactionType: activity.interactionType,
      title: activity.title ?? null,
      body: activity.body ?? null,
      bodyFormat: activity.bodyFormat,
      scheduledAt: activity.scheduledAt ?? null,
      occurredAt: activity.occurredAt ?? null,
      durationMinutes: activity.duration ?? null,
      priority: activity.priority ?? null,
      location: activity.location ?? null,
      allDay: activity.allDay ?? null,
      recurrenceRule: activity.recurrenceRule ?? null,
      recurrenceEnd: activity.recurrenceEnd ?? null,
      participants: activity.participants ?? null,
      reminderMinutes: activity.reminderMinutes ?? null,
      visibility: activity.visibility ?? null,
      linkedEntities: activity.linkedEntities ?? null,
      guestPermissions: activity.guestPermissions ?? null,
      ...(rawActivity.customValues && typeof rawActivity.customValues === 'object'
        ? { customValues: rawActivity.customValues as Record<string, unknown> }
        : {}),
      ...(typeof rawActivity.phoneNumber === 'string'
        ? { phoneNumber: rawActivity.phoneNumber as string }
        : {}),
    } as ScheduleActivityEditData & { customValues?: Record<string, unknown> | null; phoneNumber?: string | null })
  }, [activityEntities, openScheduleEdit, selectedActivityEntityId])

  const handleViewDashboard = React.useCallback(() => {
    closeWonPopup()
    router.push('/backend')
  }, [closeWonPopup, router])

  const handleBackToDeals = React.useCallback(() => {
    closeWonPopup()
    closeLostPopup()
    router.push(canViewPipeline ? '/backend/customers/deals/pipeline' : '/backend/customers/deals')
  }, [canViewPipeline, closeLostPopup, closeWonPopup, router])
  const backActionLabel = canViewPipeline
    ? undefined
    : t('customers.deals.detail.actions.backToList', 'Back to deals')

  const handleScheduleLostFollowUp = React.useCallback(() => {
    if (!data || !selectedActivityEntity) return
    const nextQuarterDate = startOfNextQuarter(new Date())
    closeLostPopup()
    openScheduleEdit({
      id: '',
      interactionType: 'task',
      title: data.deal.title
        ? t('customers.deals.detail.lost.followUpTitle', 'Revisit {{title}}', { title: data.deal.title })
        : t('customers.deals.detail.lost.followUpFallbackTitle', 'Revisit closed deal'),
      body: data.deal.lossNotes ?? null,
      scheduledAt: nextQuarterDate.toISOString(),
      durationMinutes: 30,
      location: null,
      allDay: false,
      recurrenceRule: null,
      recurrenceEnd: null,
      participants: null,
      reminderMinutes: 1440,
      visibility: 'team',
      linkedEntities: [
        {
          id: data.deal.id,
          type: 'deal',
          label: data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal'),
        },
      ],
    })
  }, [closeLostPopup, data, openScheduleEdit, selectedActivityEntity, t])

  const currentPipelineName = data
    ? data.pipelineName ?? wonStats?.pipelineName ?? lostStats?.pipelineName ?? null
    : wonStats?.pipelineName ?? lostStats?.pipelineName ?? null
  const formPipelineOptions = React.useMemo(
    () => data?.deal.pipelineId
      ? [{
          id: data.deal.pipelineId,
          name: currentPipelineName ?? t('customers.deals.detail.pipeline.defaultName', 'Current pipeline'),
          isDefault: false,
          stageProbabilitiesEnabled: data.pipelineStageProbabilitiesEnabled === true,
        }]
      : [],
    [currentPipelineName, data?.deal.pipelineId, data?.pipelineStageProbabilitiesEnabled, t],
  )

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('customers.deals.detail.loading', 'Loading deal…')} />
        </PageBody>
      </Page>
    )
  }

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('customers.deals.detail.error.notFound', 'Deal not found.')}
            backHref="/backend/customers/deals"
            backLabel={t('customers.deals.detail.actions.backToList', 'Back to deals')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error || !data) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={error ?? t('customers.deals.detail.error.load', 'Failed to load deal.')}
            action={
              <Button asChild variant="outline" size="sm">
                <Link href="/backend/customers/deals">
                  {t('customers.deals.detail.actions.backToList', 'Back to deals')}
                </Link>
              </Button>
            }
          />
        </PageBody>
      </Page>
    )
  }

  const amountLabel = formatCurrency(data.deal.valueAmount, data.deal.valueCurrency)
  const dealName = data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal')
  const { lastContactedAt: _lastContactedAt, ...dealFormValues } = data.deal

  const zone1Content = (
    <div ref={formWrapperRef}>
      <DealForm
        mode="edit"
        embedded
        trackDirtyWhenEmbedded
        hideFooterActions
        singleColumnGroups
        showAssociationsGroup={false}
        showVersionHistory={false}
        showCancelAction={false}
        injectionSpotId={extensionPoints.hosts.dealForm.spotId}
        formId={mutationContextId}
        optimisticLockUpdatedAt={data.deal.updatedAt}
        onDirtyChange={setIsDirty}
        initialPipelineOptions={formPipelineOptions}
        initialPipelineStageOptions={data.pipelineStages}
        initialOwnerOption={data.owner ? { id: data.owner.id, name: data.owner.name, email: data.owner.email } : null}
        collapsibleGroups={{ pageType: 'deal-detail-v3', chevronPosition: 'right' }}
        sortableGroups={{ pageType: 'deal-detail-v3' }}
        initialValues={{
          ...dealFormValues,
          valueAmount:
            typeof data.deal.valueAmount === 'string' && data.deal.valueAmount.trim().length
              ? Number(data.deal.valueAmount)
              : null,
          valueAmountExact:
            typeof data.deal.valueAmount === 'string' && data.deal.valueAmount.trim().length
              ? data.deal.valueAmount.trim()
              : null,
          personIds: data.linkedPersonIds,
          companyIds: data.linkedCompanyIds,
          customFields: data.customFields,
          ...Object.fromEntries(Object.entries(data.customFields ?? {}).map(([key, value]) => [`cf_${key}`, value])),
        }}
        onSubmit={handleFormSubmit}
        onCancel={() => { void loadData() }}
        onDelete={handleDelete}
      />
    </div>
  )

  const injectedTabContent = injectedTabMap.get(activeTab)
  const zone2Content = injectedTabContent ? (
    <div>{injectedTabContent()}</div>
  ) : (
    <div className="rounded-[10px] border border-border bg-card px-5 py-5">
      {(() => {

        if (activeTab === 'activities' && canViewActivities) {
          const activityEntitySelection = activityEntities.length > 1 ? (
            <div className="rounded-[10px] border border-border bg-muted/20 px-5 py-5">
              <label htmlFor="deal-activity-entity" className="text-sm font-semibold text-foreground">
                {t('customers.deals.detail.activities.selectEntityLabel', 'Choose customer record')}
              </label>
              {canManageActivities ? (
                <div className="mt-1 text-sm text-muted-foreground">
                  {t(
                    'customers.deals.detail.activities.selectEntityDescription',
                    'Pick the person or company that should own new deal activities and follow-ups.',
                  )}
                </div>
              ) : null}
              <select
                id="deal-activity-entity"
                aria-label={t('customers.deals.detail.activities.selectEntityLabel', 'Choose customer record')}
                className="mt-4 h-9 w-full rounded border border-muted-foreground/40 bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                value={selectedActivityEntityId ?? ''}
                onChange={(event) => setSelectedActivityEntityId(event.target.value || null)}
              >
                <option value="">
                  {t('customers.deals.detail.activities.selectEntityPlaceholder', 'Select a person or company')}
                </option>
                {activityEntities.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null

          return (
            <div className="space-y-4">
              {activityEntities.length > 1 ? activityEntitySelection : null}
              {canManageActivities && (activityEntities.length === 0 ? (
                <div className="rounded-[10px] border border-border bg-muted/20 px-5 py-5">
                  <div className="text-sm font-semibold text-foreground">
                    {t('customers.deals.detail.activities.linkEntityTitle', 'Link a person or company first')}
                  </div>
                  <div className="mt-1 text-sm text-muted-foreground">
                    {t('customers.deals.detail.activities.linkEntityDescription', 'Activities on a deal still need a customer record for timeline ownership.')}
                  </div>
                  {(canViewPeople || canViewCompanies) ? (
                    <div className="mt-4 flex gap-2">
                      {canViewPeople ? (
                        <Button type="button" variant="outline" size="sm" onClick={() => handleTabChange('people')}>
                          {t('customers.deals.detail.tabs.people', 'People')}
                        </Button>
                      ) : null}
                      {canViewCompanies ? (
                        <Button type="button" variant="outline" size="sm" onClick={() => handleTabChange('companies')}>
                          {t('customers.deals.detail.tabs.companies', 'Companies')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : selectedActivityEntity ? (
                <InlineActivityComposer
                  entityType={selectedActivityEntity.kind}
                  entityId={selectedActivityEntity.id}
                  dealId={data.deal.id}
                  useCanonicalInteractions={!canViewNotes}
                  onActivityCreated={handleActivityCreated}
                  runGuardedMutation={runMutationWithContext}
                  refreshKey={activityRefreshKey}
                  onSelectedDayChange={setSelectedActivityDay}
                />
              ) : (
                <EmptyState
                  size="sm"
                  icon={<UserSearch className="h-8 w-8" aria-hidden="true" />}
                  title={t('customers.deals.detail.activities.selectEntityRequiredTitle', 'Choose a person or company to continue')}
                  description={t(
                    'customers.deals.detail.activities.selectEntityRequiredDescription',
                    'Select the customer record that should receive new deal activities before logging or scheduling anything.',
                  )}
                />
              ))}
              <PlannedActivitiesSection
                activities={plannedActivities}
                loadFailed={plannedLoadFailed}
                onRetryLoad={() => { void loadPlannedActivities() }}
                onComplete={canManageActivities ? (interactionId) => { void handleMarkDone(interactionId) } : undefined}
                onSchedule={canManageActivities && selectedActivityEntity ? () => (selectedActivityDay ? openSchedule(selectedActivityDay) : openSchedule()) : undefined}
                onEdit={canManageActivities ? handleEditActivity : undefined}
                onCancel={canManageActivities ? (interactionId) => { void handleCancelActivity(interactionId) } : undefined}
              />
              {selectedActivityEntity ? (
                <ActivitiesSection
                  entityId={selectedActivityEntity.id}
                  entityName={selectedActivityEntity.label}
                  dealId={data.deal.id}
                  dealOptions={dealOptions}
                  entityOptions={entityOptions}
                  defaultEntityId={selectedActivityEntity.id}
                  addActionLabel={t('customers.deals.detail.activitiesAdd', 'Log activity')}
                  emptyState={{
                    title: t('customers.deals.detail.activitiesEmptyTitle', 'No activities yet'),
                    actionLabel: t('customers.deals.detail.activitiesEmptyAction', 'Log activity'),
                  }}
                  runGuardedMutation={runMutationWithContext}
                  onDataRefresh={handleActivityCreated}
                  refreshKey={activityRefreshKey}
                  onEditActivity={canManageActivities ? handleEditActivity : undefined}
                  canViewLegacyActivities={canViewNotes}
                  readOnly={!canManageActivities}
                />
              ) : null}
            </div>
          )
        }

        if (activeTab === 'people' && canViewPeople) {
          return (
            <DealPeopleSection
              dealId={data.deal.id}
              dealName={dealName}
              selectedIds={peopleEditorIds}
              onSaveSelection={(next) => handlePeopleAssociationsChange(next)}
              addActionLabel={t('customers.deals.detail.peopleAdd', 'Add person')}
              disabled={peopleSaving || isSaving}
              readOnly={!canEditDeal || !canViewPeople}
              canCreatePerson={canCreatePerson}
              emptyLabel={t('customers.deals.detail.peopleEmpty', 'No people linked to this deal yet.')}
              emptyState={{
                title: t('customers.deals.detail.peopleEmptyTitle', 'Link the people involved'),
                actionLabel: t('customers.deals.detail.peopleEmptyAction', 'Add person'),
              }}
              translator={detailTranslator}
              runGuardedMutation={runMutationWithContext}
            />
          )
        }

        if (activeTab === 'companies' && canViewCompanies) {
          return (
            <DealLinkedEntitiesTab
              entityKind="company"
              entityLabel={t('customers.deals.detail.tabs.companySingular', 'Company')}
              entityLabelPlural={t('customers.deals.detail.tabs.companies', 'Companies')}
              manageLabel={t('customers.deals.detail.companiesEditorTitle', 'Manage linked companies')}
              searchPlaceholder={t('customers.deals.detail.companiesSearch', 'Search linked companies…')}
              linkedItems={data.companies}
              linkedCount={data.counts.companies}
              selectedIds={companiesEditorIds}
              disabled={!canEditDeal || companiesSaving || isSaving}
              readOnly={!canEditDeal || !canViewCompanies}
              canViewItems={canViewCompanies}
              savePending={companiesSaving}
              hrefBuilder={(companyId) => `/backend/customers/companies-v2/${encodeURIComponent(companyId)}`}
              onSaveSelection={(next) => handleCompaniesAssociationsChange(next)}
              loadLinkedPage={loadLinkedCompaniesPage}
              searchEntities={searchCompaniesPage}
              fetchEntitiesByIds={fetchCompaniesByIds}
              icon={<Building2 className="size-4" />}
            />
          )
        }

        if (activeTab === 'lines' && canViewLines) {
          return (
            <DealLineItemsSection
              deal={data.deal}
              canManage={canEditDeal}
              dealBusy={isDirty || isSaving || isStageSaving}
              onDealChanged={loadData}
              runGuardedMutation={runMutationWithContext}
            />
          )
        }

        if (activeTab === 'notes' && canViewNotes) {
          return (
            <NotesSection
              entityId={null}
              dealId={data.deal.id}
              dealOptions={dealOptions}
              entityOptions={entityOptions}
              emptyLabel={t('customers.deals.detail.notesEmpty', 'No notes yet.')}
              viewerUserId={data.viewer?.userId ?? null}
              viewerName={data.viewer?.name ?? null}
              viewerEmail={data.viewer?.email ?? null}
              addActionLabel={t('customers.deals.detail.notesAdd', 'Add note')}
              emptyState={{
                title: t('customers.deals.detail.notesEmptyTitle', 'Keep everyone in the loop'),
                actionLabel: t('customers.deals.detail.notesEmptyAction', 'Add a note'),
              }}
              translator={detailTranslator}
              readOnly={!canManageNotes}
              dataAdapter={notesAdapter}
              renderIcon={renderDictionaryIcon}
              renderColor={renderDictionaryColor}
              iconSuggestions={ICON_SUGGESTIONS}
              readMarkdownPreference={readMarkdownPreferenceCookie}
              writeMarkdownPreference={writeMarkdownPreferenceCookie}
            />
          )
        }

        if (activeTab === 'files' && canViewFiles) {
          return (
            <AttachmentsSection
              entityId={E.customers.customer_deal}
              recordId={data.deal.id}
              readOnly={!canManageFiles}
              title={t('customers.deals.detail.tabs.files', 'Files')}
            />
          )
        }

        if (activeTab === 'changelog' && canViewChangelog) {
          return <ChangelogTab entityId={data.deal.id} entityType="deal" />
        }

        return null
      })()}
      {injectedTabMap.get(activeTab)?.()}
    </div>
  )

  return (
    <Page>
      <PageBody>
        <div className="space-y-6">
          <section className="space-y-6 rounded-lg border border-border bg-card p-6">
            <DealDetailHeader
              vocabulary={vocabulary}
              deal={data.deal}
              owner={data.owner}
              createdByUserId={data.deal.createdByUserId}
              createdByName={data.deal.createdByName}
              lastContactedUnavailable={lastContactedUnavailable}
              onRetry={refreshLastContactedAt}
              people={data.people}
              companies={data.companies}
              pipelineName={currentPipelineName}
              extraActions={<InjectionSpot spotId={extensionPoints.hosts.dealHeader.spotId} context={injectionContext} data={data} />}
              actions={canEditDeal ? <InjectionSpot spotId={extensionPoints.hosts.dealHeaderActions.spotId} context={{ ...injectionContext, isDirty, isSaving }} data={data} disabled={isSaving} /> : undefined}
              secondaryActions={canEditDeal ? (
                isDealClosedForReopen(data.deal, vocabulary) ? (
                  data.viewer?.canReopenDeal && (
                    <ReopenDealAction
                      key={data.deal.id}
                      deal={data.deal}
                      stages={data.pipelineStages}
                      vocabulary={vocabulary}
                      disabled={isSaving || isStageSaving}
                      runMutation={runMutationWithContext}
                      confirmDiscardIfDirty={confirmDiscardIfDirty}
                      onReopened={loadData}
                    />
                  )
                ) : (
                  <DealClosureActionBar
                    closureOutcome={data.deal.closureOutcome}
                    onWon={() => { void handleWon() }}
                    onLost={openLostDialog}
                  />
                )
              ) : undefined}
              canManage={canEditDeal}
              canSendMessage={canSendMessage}
              canViewHistory={canViewChangelog}
              canViewCompanies={canViewCompanies}
              onSave={handleHeaderSave}
              onDelete={handleDelete}
              isDirty={isDirty}
              isSaving={isSaving}
            />

            <InjectionSpot spotId={extensionPoints.hosts.dealStatusBadges.spotId} context={injectionContext} data={data} onDataChange={setData} />

            <PipelineStepper
              vocabulary={vocabulary}
              stages={data.pipelineStages}
              transitions={data.stageTransitions}
              currentStageId={data.deal.pipelineStageId}
              pipelineName={currentPipelineName}
              closureOutcome={data.deal.closureOutcome}
              onStageChange={canEditDeal ? handleStageChange : undefined}
              stageChangeDisabled={isDirty || isSaving || isStageSaving}
            />
          </section>

          {!canEditDeal ? (
            <ReadOnlyDealDetails
              deal={data.deal}
              customFields={data.customFields}
              canViewDictionaries={isChromeReady && hasFeature(payload?.grantedFeatures, 'dictionaries.view')}
            />
          ) : null}

          <CustomerDetailSidebar spotId={extensionPoints.hosts.dealSidebar.spotId} context={injectionContext} data={data} onDataChange={setData} disabled={isSaving}>
          <DealDetailTabs
            isLoadingInjectedTabs={injectedTabsLoading}
            isAccessReady={isChromeReady}
            activeTab={activeTab}
            hiddenTabIds={canViewLines ? hiddenTabIds : [...(hiddenTabIds ?? []), 'lines']}
            onTabChange={handleTabChange}
            injectedTabs={injectedTabs.map((tab) => ({ id: tab.id, label: tab.label, icon: tab.icon, priority: tab.priority }))}
            peopleCount={data.counts.people}
            companiesCount={data.counts.companies}
          >
            {canEditDeal ? (
              <CollapsibleZoneLayout
                pageType="deal-detail-v3"
                entityName={dealName}
                isDirty={isDirty}
                sections={zoneSections}
                zone1DefaultWidth="540px"
                zone1={zone1Content}
                zone2={zone2Content}
              />
            ) : zone2Content}
          </DealDetailTabs>
          </CustomerDetailSidebar>

          <InjectionSpot spotId={extensionPoints.hosts.dealFooter.spotId} context={injectionContext} data={data} />
        </div>

        {ConfirmDialogElement}

        {canManageActivities && selectedActivityEntity ? (
          <ScheduleActivityDialog
            open={scheduleDialogOpen}
            onClose={closeSchedule}
            entityId={selectedActivityEntity.id}
            dealId={data.deal.id}
            organizationId={data.deal.organizationId ?? null}
            entityType={selectedActivityEntity.kind}
            entityName={selectedActivityEntity.label}
            companyName={selectedActivityEntity.kind === 'company' ? selectedActivityEntity.label : data.companies[0]?.label ?? null}
            onActivityCreated={handleActivityCreated}
            editData={scheduleEditData}
          />
        ) : null}

        <ConfirmDealLostDialog
          open={lostDialogOpen}
          onClose={closeLostDialog}
          dealTitle={data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal')}
          dealValue={amountLabel}
          companyName={data.companies[0]?.label ?? null}
          onConfirm={handleLostConfirm}
        />

        <DealWonPopup
          open={wonPopupOpen}
          onClose={closeWonPopup}
          dealTitle={data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal')}
          stats={wonStats}
          onViewDashboard={handleViewDashboard}
          onBackToPipeline={handleBackToDeals}
          backActionLabel={backActionLabel}
        />

        <DealLostSummaryDialog
          open={lostPopupOpen}
          onClose={closeLostPopup}
          dealTitle={data.deal.title || t('customers.deals.detail.untitled', 'Untitled deal')}
          lossNotes={data.deal.lossNotes}
          stats={lostStats}
          onBackToPipeline={handleBackToDeals}
          backActionLabel={backActionLabel}
          onScheduleFollowUp={canManageActivities && selectedActivityEntity ? handleScheduleLostFollowUp : undefined}
        />
      </PageBody>
    </Page>
  )
}
