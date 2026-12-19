"use client"

import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import type { ActivitiesDataAdapter, ActivitySummary } from '@open-mercato/ui/backend/detail'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type StaffActivitiesGuardedMutation = <T>(
  runner: () => Promise<T>,
  payload?: Record<string, unknown>,
) => Promise<T>

export type CreateStaffActivitiesAdapterOptions = {
  runMutation: StaffActivitiesGuardedMutation
}

export function createStaffActivitiesAdapter(
  translator: Translator,
  options: CreateStaffActivitiesAdapterOptions,
): ActivitiesDataAdapter {
  const runWrite = async <T,>(
    runner: () => Promise<T>,
    payload: Record<string, unknown>,
  ): Promise<T> => options.runMutation(runner, payload)

  return {
    list: async ({ entityId }) => {
      const params = new URLSearchParams({
        pageSize: '50',
        sortField: 'occurredAt',
        sortDir: 'desc',
      })
      if (entityId) params.set('entityId', entityId)
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/staff/activities?${params.toString()}`,
        undefined,
        { errorMessage: translator('staff.teamMembers.detail.activities.loadError', 'Failed to load activities.') },
      )
      return Array.isArray(payload?.items) ? (payload.items as ActivitySummary[]) : []
    },
    create: async ({ entityId, activityType, subject, body, occurredAt, customFields }) => {
      await runWrite(
        () => createCrud('staff/activities', {
          entityId,
          activityType,
          subject: subject ?? undefined,
          body: body ?? undefined,
          occurredAt: occurredAt ?? undefined,
          ...(customFields ? { customFields } : {}),
        }, {
          errorMessage: translator('staff.teamMembers.detail.activities.error', 'Failed to save activity'),
        }),
        { operation: 'createActivity', entityId, activityType },
      )
    },
    update: async ({ id, patch }) => {
      await runWrite(
        () => updateCrud('staff/activities', {
          id,
          entityId: patch.entityId,
          activityType: patch.activityType,
          subject: patch.subject ?? undefined,
          body: patch.body ?? undefined,
          occurredAt: patch.occurredAt ?? undefined,
          ...(patch.customFields ? { customFields: patch.customFields } : {}),
        }, {
          errorMessage: translator('staff.teamMembers.detail.activities.error', 'Failed to save activity'),
        }),
        { operation: 'updateActivity', id },
      )
    },
    delete: async ({ id }) => {
      await runWrite(
        () => deleteCrud('staff/activities', {
          id,
          errorMessage: translator('staff.teamMembers.detail.activities.deleteError', 'Failed to delete activity.'),
        }),
        { operation: 'deleteActivity', id },
      )
    },
  }
}
