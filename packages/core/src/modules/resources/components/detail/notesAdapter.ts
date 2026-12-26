"use client"

import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createFallbackGuardedMutationRunner } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { mapCommentSummary, type NotesDataAdapter } from '@open-mercato/ui/backend/detail/NotesSection'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type ResourceNotesGuardedMutation = <T>(
  runner: () => Promise<T>,
  payload?: Record<string, unknown>,
) => Promise<T>

export type CreateResourceNotesAdapterOptions = {
  /**
   * @deprecated Omitting `runMutation` is deprecated (earliest-removal=0.14.0).
   * Pass `{ runMutation }` or use `createGuardedResourceNotesAdapter`.
   */
  runMutation?: ResourceNotesGuardedMutation
}

export type CreateGuardedResourceNotesAdapterOptions = {
  runMutation: ResourceNotesGuardedMutation
}

export function createGuardedResourceNotesAdapter(
  translator: Translator,
  options: CreateGuardedResourceNotesAdapterOptions,
): NotesDataAdapter {
  return createResourceNotesAdapter(translator, options)
}

/**
 * @deprecated Calling `createResourceNotesAdapter` without `{ runMutation }` is
 * deprecated (earliest-removal=0.14.0); omitted runners fall back to the shared
 * guard-backed compatibility bridge (`runGuardedMutationDirect`). Pass
 * `{ runMutation }` or migrate to `createGuardedResourceNotesAdapter`.
 */
export function createResourceNotesAdapter(
  translator: Translator,
  options?: CreateResourceNotesAdapterOptions,
): NotesDataAdapter {
  const effectiveRunMutation: ResourceNotesGuardedMutation =
    options?.runMutation ??
    createFallbackGuardedMutationRunner({
      contextId: 'resources.notes.adapter.compat',
      resourceKind: 'resources.note',
      deprecationMessage:
        'createResourceNotesAdapter called without options.runMutation; using guard-backed compatibility bridge. Pass { runMutation } or migrate to createGuardedResourceNotesAdapter (earliest-removal=0.14.0).',
      translator,
    })
  const runWrite = async <T,>(
    runner: () => Promise<T>,
    payload: Record<string, unknown>,
  ): Promise<T> => effectiveRunMutation(runner, payload)

  return {
    list: async ({ entityId }) => {
      const params = new URLSearchParams()
      if (entityId) params.set('entityId', entityId)
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/resources/comments?${params.toString()}`,
        undefined,
        { errorMessage: translator('resources.resources.detail.notes.loadError', 'Failed to load notes.') },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      return items.map(mapCommentSummary)
    },
    create: async ({ entityId, body, appearanceIcon, appearanceColor }) => {
      const requestBody = {
        entityId,
        body,
        appearanceIcon: appearanceIcon ?? undefined,
        appearanceColor: appearanceColor ?? undefined,
      }
      const response = await runWrite(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/resources/comments',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(requestBody),
          },
          { errorMessage: translator('resources.resources.detail.notes.error', 'Failed to save note.') },
        ),
        { operation: 'createNote', entityId },
      )
      return response.result ?? {}
    },
    update: async ({ id, patch, updatedAt }) => {
      const payload: Record<string, unknown> = { id }
      if (patch.body !== undefined) payload.body = patch.body
      if (patch.appearanceIcon !== undefined) payload.appearanceIcon = patch.appearanceIcon
      if (patch.appearanceColor !== undefined) payload.appearanceColor = patch.appearanceColor
      // Run through the guarded-mutation runner AND send the optimistic-lock header
      // (note's loaded updatedAt) so a stale edit fails with a 409; the shared
      // NotesSection host surfaces it through surfaceRecordConflict instead of
      // silently overwriting.
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            '/api/resources/comments',
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            },
            { errorMessage: translator('resources.resources.detail.notes.updateError', 'Failed to update note.') },
          ),
        ),
        { operation: 'updateNote', id },
      )
    },
    delete: async ({ id, updatedAt }) => {
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            `/api/resources/comments?id=${encodeURIComponent(id)}`,
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            },
            { errorMessage: translator('resources.resources.detail.notes.deleteError', 'Failed to delete note') },
          ),
        ),
        { operation: 'deleteNote', id },
      )
    },
  }
}
