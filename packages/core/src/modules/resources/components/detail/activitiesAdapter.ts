"use client"

import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { createFallbackGuardedMutationRunner } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import type { ActivitiesDataAdapter, ActivitySummary } from '@open-mercato/ui/backend/detail'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type ResourceActivitiesGuardedMutation = <T>(
  runner: () => Promise<T>,
  payload?: Record<string, unknown>,
) => Promise<T>

export type CreateResourceActivitiesAdapterOptions = {
  /**
   * @deprecated Omitting `runMutation` is deprecated (earliest-removal=0.14.0).
   * Pass `{ runMutation }` or use `createGuardedResourceActivitiesAdapter`.
   */
  runMutation?: ResourceActivitiesGuardedMutation
}

export type CreateGuardedResourceActivitiesAdapterOptions = {
  runMutation: ResourceActivitiesGuardedMutation
}

export function createGuardedResourceActivitiesAdapter(
  translator: Translator,
  options: CreateGuardedResourceActivitiesAdapterOptions,
): ActivitiesDataAdapter {
  return createResourceActivitiesAdapter(translator, options)
}

/**
 * @deprecated Calling `createResourceActivitiesAdapter` without `{ runMutation }` is
 * deprecated (earliest-removal=0.14.0); omitted runners fall back to the shared
 * guard-backed compatibility bridge (`runGuardedMutationDirect`). Pass
 * `{ runMutation }` or migrate to `createGuardedResourceActivitiesAdapter`.
 */
export function createResourceActivitiesAdapter(
  translator: Translator,
  options?: CreateResourceActivitiesAdapterOptions,
): ActivitiesDataAdapter {
  const effectiveRunMutation: ResourceActivitiesGuardedMutation =
    options?.runMutation ??
    createFallbackGuardedMutationRunner({
      contextId: 'resources.activities.adapter.compat',
      resourceKind: 'resources.activity',
      deprecationMessage:
        'createResourceActivitiesAdapter called without options.runMutation; using guard-backed compatibility bridge. Pass { runMutation } or migrate to createGuardedResourceActivitiesAdapter (earliest-removal=0.14.0).',
      translator,
    })
  const runWrite = async <T,>(
    runner: () => Promise<T>,
    payload: Record<string, unknown>,
  ): Promise<T> => effectiveRunMutation(runner, payload)

  return {
    list: async ({ entityId }) => {
      const params = new URLSearchParams({
        pageSize: '50',
        sortField: 'occurredAt',
        sortDir: 'desc',
      })
      if (entityId) params.set('entityId', entityId)
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/resources/activities?${params.toString()}`,
        undefined,
        { errorMessage: translator('resources.resources.detail.activities.loadError', 'Failed to load activities.') },
      )
      return Array.isArray(payload?.items) ? (payload.items as ActivitySummary[]) : []
    },
    create: async ({ entityId, activityType, subject, body, occurredAt, customFields }) => {
      const payload = {
        entityId,
        activityType,
        subject: subject ?? undefined,
        body: body ?? undefined,
        occurredAt: occurredAt ?? undefined,
        ...(customFields ? { customFields } : {}),
      }
      await runWrite(
        () => createCrud('resources/activities', payload, {
          errorMessage: translator('resources.resources.detail.activities.error', 'Failed to save activity'),
        }),
        { operation: 'createActivity', entityId, activityType },
      )
    },
    update: async ({ id, patch }) => {
      const payload = {
        id,
        entityId: patch.entityId,
        activityType: patch.activityType,
        subject: patch.subject ?? undefined,
        body: patch.body ?? undefined,
        occurredAt: patch.occurredAt ?? undefined,
        ...(patch.customFields ? { customFields: patch.customFields } : {}),
      }
      await runWrite(
        () => updateCrud('resources/activities', payload, {
          errorMessage: translator('resources.resources.detail.activities.error', 'Failed to save activity'),
        }),
        { operation: 'updateActivity', id },
      )
    },
    delete: async ({ id }) => {
      await runWrite(
        () => deleteCrud('resources/activities', {
          id,
          errorMessage: translator('resources.resources.detail.activities.deleteError', 'Failed to delete activity.'),
        }),
        { operation: 'deleteActivity', id },
      )
    },
  }
}
