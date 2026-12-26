'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { SectionAction, TabEmptyStateConfig } from '@open-mercato/ui/backend/detail'
import { useDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import type { ActivityKind } from './ActivitiesAddNewMenu'
import { ActivitiesSection } from './ActivitiesSection'
import { InlineActivityComposer } from './InlineActivityComposer'
import { PlannedActivitiesSection } from './PlannedActivitiesSection'
import { useCanManageInteractions } from './hooks/useCanManageInteractions'
import { useDetailGuardedMutation } from './hooks/useDetailGuardedMutation'
import type { InteractionSummary } from './types'

type GuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

export type ActivityLogTabEntityType = 'person' | 'company'

type ActivityLogTabProps = {
  /** Record kind that owns the activities; drives the composer payload and the default labels. */
  entityType?: ActivityLogTabEntityType
  entityId: string
  entityName?: string | null
  plannedActivities: InteractionSummary[]
  plannedLoadFailed?: boolean
  onRetryPlannedLoad?: () => void
  onActivityCreated?: () => void
  onScheduleRequested: (selectedDate?: Date) => void
  /** @deprecated The per-type "Add new" menu was replaced by the shared composer and its Schedule action (#7494); the prop is ignored. Remove after one minor cycle. */
  onAddActivity?: (kind: ActivityKind) => void
  onMarkDone?: (id: string) => void | Promise<void>
  onEditActivity: (activity: InteractionSummary) => void
  onCancelActivity?: (id: string) => void | Promise<void>
  /**
   * Guarded-mutation runner from the parent page. Routes composer saves and
   * per-row mutations through `useGuardedMutation` so the global injection
   * contract and retry-last-mutation context apply.
   *
   * @deprecated Omitting `runGuardedMutation` is deprecated (earliest-removal=0.14.0);
   * when omitted, writes still execute through an internal `useGuardedMutation` bridge.
   */
  runGuardedMutation?: GuardedMutationRunner
  refreshKey?: number
  useCanonicalInteractions?: boolean
  canManage?: boolean
  canViewInteractions?: boolean
  canViewLegacyActivities?: boolean
  /** @deprecated Planned rows no longer render a company subtitle (#7494); the prop is ignored. Remove after one minor cycle. */
  entityCompanyName?: string | null
  addActionLabel?: string
  emptyState?: TabEmptyStateConfig
  onActionChange?: (action: SectionAction | null) => void
}

/**
 * Shared Activities tab for person and company detail pages. It mirrors the
 * deal detail layout: inline composer, planned activities, then the filterable
 * history timeline, all scoped to the owning record. A user who cannot manage
 * interactions gets the same lists without the composer and the write actions.
 */
export function ActivityLogTab({
  entityType = 'company',
  entityId,
  entityName,
  plannedActivities,
  plannedLoadFailed,
  onRetryPlannedLoad,
  onActivityCreated,
  onScheduleRequested,
  onMarkDone,
  onEditActivity,
  onCancelActivity,
  runGuardedMutation,
  refreshKey,
  useCanonicalInteractions = false,
  canManage: canManageProp,
  canViewInteractions,
  canViewLegacyActivities,
  addActionLabel,
  emptyState,
  onActionChange,
}: ActivityLogTabProps) {
  const t = useT()
  const inheritedReadOnly = useDetailReadOnly()
  const fetchedCanManage = useCanManageInteractions({ enabled: canManageProp === undefined && !inheritedReadOnly })
  const canManage = !inheritedReadOnly && (canManageProp !== undefined ? canManageProp : fetchedCanManage)
  const effectiveRunGuardedMutation = useDetailGuardedMutation({
    runGuardedMutation,
    componentName: 'ActivityLogTab',
    contextId: `customers.activity-log-tab:${entityType}:${entityId}`,
    resourceKind: entityType === 'person' ? 'customers.person' : 'customers.company',
    resourceId: entityId,
  })
  const [selectedDay, setSelectedDay] = React.useState<Date | null>(null)
  const defaultAddActionLabel = entityType === 'person'
    ? t('customers.people.detail.activities.add', 'Log activity')
    : t('customers.companies.detail.activities.add', 'Log activity')
  const defaultEmptyState = React.useMemo<TabEmptyStateConfig>(() => entityType === 'person'
    ? {
      title: t('customers.people.detail.emptyState.activities.title', 'No activities logged yet'),
      actionLabel: t('customers.people.detail.emptyState.activities.action', 'Log activity'),
    }
    : {
      title: t('customers.companies.detail.emptyState.activities.title', 'No activities logged yet'),
      actionLabel: t('customers.companies.detail.emptyState.activities.action', 'Log activity'),
    }, [entityType, t])

  return (
    <div className="space-y-4">
      {canManage ? (
        <InlineActivityComposer
          entityType={entityType}
          entityId={entityId}
          onActivityCreated={onActivityCreated}
          runGuardedMutation={effectiveRunGuardedMutation}
          useCanonicalInteractions={useCanonicalInteractions || canViewLegacyActivities === false}
          refreshKey={refreshKey}
          onSelectedDayChange={setSelectedDay}
        />
      ) : null}
      <PlannedActivitiesSection
        activities={plannedActivities}
        loadFailed={plannedLoadFailed}
        onRetryLoad={onRetryPlannedLoad}
        onComplete={canManage && onMarkDone ? (interactionId) => { void onMarkDone(interactionId) } : undefined}
        onSchedule={canManage ? () => onScheduleRequested(selectedDay ?? undefined) : undefined}
        onEdit={canManage ? onEditActivity : undefined}
        onCancel={canManage && onCancelActivity ? (interactionId) => { void onCancelActivity(interactionId) } : undefined}
      />
      <ActivitiesSection
        entityId={entityId}
        entityName={entityName}
        useCanonicalInteractions={useCanonicalInteractions}
        canViewInteractions={canViewInteractions}
        canViewLegacyActivities={canViewLegacyActivities}
        runGuardedMutation={effectiveRunGuardedMutation}
        onDataRefresh={onActivityCreated}
        refreshKey={refreshKey}
        addActionLabel={addActionLabel ?? defaultAddActionLabel}
        emptyState={emptyState ?? defaultEmptyState}
        onActionChange={onActionChange}
        onEditActivity={canManage ? onEditActivity : undefined}
        readOnly={!canManage}
        serverHistoryControls
        includeLinked={entityType === 'person'}
      />
    </div>
  )
}

export default ActivityLogTab
