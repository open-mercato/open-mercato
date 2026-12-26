"use client"

import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createFallbackGuardedMutationRunner } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { mapCommentSummary, type NotesDataAdapter } from '@open-mercato/ui/backend/detail/NotesSection'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type CustomerNotesGuardedMutation = <T>(
  runner: () => Promise<T>,
  payload?: Record<string, unknown>,
) => Promise<T>

export type CreateCustomerNotesAdapterOptions = {
  /**
   * Threads writes through a guarded mutation runner (typically
   * `useGuardedMutation(...).runMutation` wrapped with retry context).
   *
   * @deprecated Omitting `runMutation` is deprecated (earliest-removal=0.14.0).
   * Pass `{ runMutation }` or use `createGuardedCustomerNotesAdapter`.
   */
  runMutation?: CustomerNotesGuardedMutation
}

export type CreateGuardedCustomerNotesAdapterOptions = {
  runMutation: CustomerNotesGuardedMutation
}

/**
 * Strict additive factory requiring an explicit guarded mutation runner.
 */
export function createGuardedCustomerNotesAdapter(
  translator: Translator,
  options: CreateGuardedCustomerNotesAdapterOptions,
): NotesDataAdapter {
  return createCustomerNotesAdapter(translator, options)
}

/**
 * Creates a notes adapter for Customers detail pages.
 *
 * @deprecated Calling `createCustomerNotesAdapter` without `{ runMutation }` is
 * deprecated (earliest-removal=0.14.0); omitted runners fall back to the shared
 * guard-backed compatibility bridge (`runGuardedMutationDirect`). Pass
 * `{ runMutation }` or migrate to `createGuardedCustomerNotesAdapter`.
 */
export function createCustomerNotesAdapter(
  translator: Translator,
  options?: CreateCustomerNotesAdapterOptions,
): NotesDataAdapter {
  const effectiveRunMutation: CustomerNotesGuardedMutation =
    options?.runMutation ??
    createFallbackGuardedMutationRunner({
      contextId: 'customers.notes.adapter.compat',
      resourceKind: 'customers.note',
      deprecationMessage:
        'createCustomerNotesAdapter called without options.runMutation; using guard-backed compatibility bridge. Pass { runMutation } or migrate to createGuardedCustomerNotesAdapter (earliest-removal=0.14.0).',
      translator,
    })
  const runWrite = async <T>(
    runner: () => Promise<T>,
    payload: Record<string, unknown>,
  ): Promise<T> => effectiveRunMutation(runner, payload)
  return {
    list: async ({ entityId, dealId }) => {
      const params = new URLSearchParams()
      if (entityId) params.set('entityId', entityId)
      if (dealId) params.set('dealId', dealId)
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/customers/comments?${params.toString()}`,
        undefined,
        { errorMessage: translator('customers.people.detail.notes.loadError', 'Failed to load notes.') },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      return items.map(mapCommentSummary)
    },
    listPage: async ({ entityId, dealId, page, pageSize }) => {
      const params = new URLSearchParams()
      if (entityId) params.set('entityId', entityId)
      if (dealId) params.set('dealId', dealId)
      params.set('page', String(page))
      params.set('pageSize', String(pageSize))
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/customers/comments?${params.toString()}`,
        undefined,
        { errorMessage: translator('customers.people.detail.notes.loadError', 'Failed to load notes.') },
      )
      const items = Array.isArray(payload?.items) ? payload.items.map(mapCommentSummary) : []
      const total = typeof payload?.total === 'number' ? payload.total : items.length
      const totalPages = typeof payload?.totalPages === 'number' ? payload.totalPages : Math.max(1, Math.ceil(total / pageSize))
      const resolvedPage = typeof payload?.page === 'number' ? payload.page : page
      const resolvedPageSize = typeof payload?.pageSize === 'number' ? payload.pageSize : pageSize
      return {
        items,
        total,
        page: resolvedPage,
        pageSize: resolvedPageSize,
        totalPages,
      }
    },
    create: async ({ entityId, body, appearanceIcon, appearanceColor, dealId }) => {
      const requestBody = {
        entityId,
        body,
        appearanceIcon: appearanceIcon ?? undefined,
        appearanceColor: appearanceColor ?? undefined,
        dealId: dealId ?? undefined,
      }
      const response = await runWrite(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/customers/comments',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(requestBody),
          },
          { errorMessage: translator('customers.people.detail.notes.error') },
        ),
        { operation: 'createNote', entityId, dealId: dealId ?? null },
      )
      return response.result ?? {}
    },
    update: async ({ id, patch, updatedAt, onSavedVersion }) => {
      const payload: Record<string, unknown> = { id }
      if (patch.body !== undefined) payload.body = patch.body
      if (patch.appearanceIcon !== undefined) payload.appearanceIcon = patch.appearanceIcon
      if (patch.appearanceColor !== undefined) payload.appearanceColor = patch.appearanceColor
      // Send the optimistic-lock header (note's loaded updatedAt) so a stale edit —
      // or an edit after the note was deleted in another tab — surfaces the unified
      // conflict bar (409) instead of silently overwriting. The guarded runner
      // (useGuardedMutation) routes the 409 through surfaceRecordConflict.
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          async () => {
            const response = await apiCallOrThrow<{ updatedAt?: string }>(
              '/api/customers/comments',
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
              },
              { errorMessage: translator('customers.people.detail.notes.updateError') },
            )
            const savedVersion = response.result?.updatedAt
            if (typeof savedVersion === 'string') onSavedVersion?.(savedVersion)
            return response
          },
        ),
        { operation: 'updateNote', id },
      )
    },
    delete: async ({ id, updatedAt }) => {
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            `/api/customers/comments?id=${encodeURIComponent(id)}`,
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            },
            { errorMessage: translator('customers.people.detail.notes.deleteError', 'Failed to delete note') },
          ),
        ),
        { operation: 'deleteNote', id },
      )
    },
  }
}
