"use client"

import * as React from 'react'
import type { InjectionSpotId, WidgetBeforeSaveResult, WidgetInjectionEventHandlers } from '@open-mercato/shared/modules/widgets/injection'
import { loadConfiguredMutationWidgetsForSpot } from '@open-mercato/shared/modules/widgets/injection-loader'
import { useInjectionSpotEvents } from './InjectionSpot'
import { GLOBAL_MUTATION_INJECTION_SPOT_ID, dispatchBackendMutationError, type BackendMutationErrorEventDetail } from './mutationEvents'
import { getWidgetSharedState } from './WidgetSharedState'
import { hasGrantedWidgetFeatures } from './widgetFeatureAccess'
import { apiCall, withScopedApiRequestHeaders } from '../utils/apiCall'
import { surfaceRecordConflict } from '../conflicts'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui').child({ component: 'useGuardedMutation' })
const noMutationWidgets: [] = []

type GuardedMutationContext = Record<string, unknown>

type GuardedMutationRunInput<TResult, TContext extends GuardedMutationContext> = {
  operation: (requestHeaders?: Readonly<Record<string, string>>) => Promise<TResult>
  headerMode?: 'request-local'
  context: TContext
  mutationPayload?: Record<string, unknown>
  isCurrent?: () => boolean
  onSuccess?: () => void | Promise<void>
}

type UseGuardedMutationOptions = {
  contextId: string
  blockedMessage?: string
  spotId?: string
  enabled?: boolean
}

type GuardedMutationExecutor<TContext extends GuardedMutationContext> = <TResult>(
  input: GuardedMutationRunInput<TResult, TContext>,
  retryFormId?: string,
) => Promise<TResult>

export function useGuardedMutation<TContext extends GuardedMutationContext>({
  contextId,
  blockedMessage = 'Save blocked by validation',
  spotId = GLOBAL_MUTATION_INJECTION_SPOT_ID,
  enabled = true,
}: UseGuardedMutationOptions) {
  const t = useT()
  const { triggerEvent } = useInjectionSpotEvents<TContext, Record<string, unknown>>(spotId, enabled ? undefined : noMutationWidgets)
  const lastMutationRef = React.useRef<BackendMutationErrorEventDetail['retryMutation']>(undefined)
  const executeMutationRef = React.useRef<GuardedMutationExecutor<TContext> | null>(null)
  const latestExecuteMutationRef = React.useRef<GuardedMutationExecutor<TContext> | null>(null)

  const emitMutationSaveError = React.useCallback((
    error: unknown,
    retryMutation: NonNullable<BackendMutationErrorEventDetail['retryMutation']>,
    formId: string,
  ) => {
    dispatchBackendMutationError({
      contextId,
      formId,
      error,
      retryMutation,
    })
    // Default UX for OSS optimistic-lock conflicts (spec
    // .ai/specs/implemented/2026-05-25-oss-optimistic-locking.md §3.6): when the
    // server returns 409 with `code: 'optimistic_lock_conflict'`,
    // surface the conflict on the unified, persistent, error-styled
    // RecordConflictBanner (rendered in AppShell) instead of a transient
    // toast. Callers that have their own handler still see the dispatched
    // event above and can suppress/override by catching the error first.
    try {
      surfaceRecordConflict(error, t)
    } catch {
      // ignore conflict-bar dispatch failures
    }
  }, [contextId, t])

  const executeMutation = React.useCallback(async <TResult,>({
    operation,
    context,
    mutationPayload,
    headerMode,
    onSuccess,
    isCurrent,
  }: GuardedMutationRunInput<TResult, TContext>, retryFormId?: string): Promise<TResult> => {
    const assertCurrent = () => {
      if (isCurrent?.() === false) {
        throw new DOMException('[internal] The mutation context changed.', 'AbortError')
      }
    }
    assertCurrent()
    const payload = mutationPayload ?? {}
    const retryMutation = async (formId?: string): Promise<boolean> => {
      const execute = executeMutationRef.current
      if (!execute) return false
      try {
        await execute({ operation, context, mutationPayload: payload, headerMode, onSuccess, isCurrent }, formId)
        return true
      } catch {
        return false
      }
    }
    lastMutationRef.current = retryMutation
    const mutationContext = retryFormId ? { ...context, formId: retryFormId } : context
    const formId = retryFormId ?? contextId

    const beforeSave = await triggerEvent('onBeforeSave', payload, mutationContext)
    assertCurrent()
    if (!beforeSave.ok) {
      emitMutationSaveError(beforeSave.details ?? beforeSave, retryMutation, formId)
      throw new Error(beforeSave.message || blockedMessage)
    }

    let result: TResult
    try {
      result = headerMode === 'request-local'
        ? await operation(beforeSave.requestHeaders)
        : beforeSave.requestHeaders && Object.keys(beforeSave.requestHeaders).length > 0
          ? await withScopedApiRequestHeaders(beforeSave.requestHeaders, operation)
          : await operation()

      if (isCurrent?.() === false) return result
      try {
        await triggerEvent('onAfterSave', payload, mutationContext)
      } catch (error) {
        logger.error('Error in onAfterSave injection event', { err: error })
      }
    } catch (error) {
      if (isCurrent?.() !== false) emitMutationSaveError(error, retryMutation, formId)
      throw error
    }
    await onSuccess?.()
    return result
  }, [blockedMessage, contextId, emitMutationSaveError, triggerEvent])

  latestExecuteMutationRef.current = executeMutation

  React.useEffect(() => {
    executeMutationRef.current = executeMutation
    return () => { executeMutationRef.current = null }
  }, [executeMutation])

  const runMutation = React.useCallback(
    <TResult,>(input: GuardedMutationRunInput<TResult, TContext>): Promise<TResult> =>
      latestExecuteMutationRef.current!(input),
    [],
  )

  const retryLastMutation = React.useCallback(async (): Promise<boolean> => {
    return (await lastMutationRef.current?.()) ?? false
  }, [])

  return {
    runMutation,
    retryLastMutation,
  }
}

type DirectTranslator =
  | TranslateFn
  | ((key: string, fallback?: string, params?: Record<string, string | number>) => string)

export type DirectGuardedMutationInput<TResult, TContext extends GuardedMutationContext = GuardedMutationContext> = {
  contextId: string
  operation: (requestHeaders?: Readonly<Record<string, string>>) => Promise<TResult>
  context: TContext
  mutationPayload?: Record<string, unknown>
  headerMode?: 'request-local'
  blockedMessage?: string
  spotId?: InjectionSpotId
  translator?: DirectTranslator
  onSuccess?: () => void | Promise<void>
}

function normalizeDirectBeforeSave(
  result: WidgetBeforeSaveResult,
): { ok: boolean; message?: string; fieldErrors?: Record<string, string>; requestHeaders?: Record<string, string>; details?: unknown } {
  if (result === false) return { ok: false }
  if (result === true || typeof result === 'undefined') return { ok: true }
  if (result && typeof result === 'object') {
    const ok = typeof result.ok === 'boolean' ? result.ok : true
    const message = typeof result.message === 'string' ? result.message : undefined
    const fieldErrors =
      result.fieldErrors && typeof result.fieldErrors === 'object'
        ? Object.fromEntries(Object.entries(result.fieldErrors).map(([key, value]) => [key, String(value)]))
        : undefined
    const requestHeaders =
      result.requestHeaders && typeof result.requestHeaders === 'object'
        ? Object.fromEntries(Object.entries(result.requestHeaders).map(([key, value]) => [key, String(value)]))
        : undefined
    return { ok, message, fieldErrors, requestHeaders, details: result.details }
  }
  return { ok: true }
}

function withDirectSharedState<TContext extends GuardedMutationContext>(context: TContext, moduleId: string): TContext {
  return {
    ...context,
    sharedState: getWidgetSharedState(moduleId),
  }
}

const fallbackDirectTranslator: TranslateFn = (key, fallbackOrParams) =>
  typeof fallbackOrParams === 'string' ? fallbackOrParams : key

function toTranslateFn(translator?: DirectTranslator): TranslateFn {
  if (!translator) return fallbackDirectTranslator
  return (key, fallbackOrParams, params) => {
    if (typeof fallbackOrParams === 'string') {
      return (translator as (key: string, fallback?: string, params?: Record<string, string | number>) => string)(
        key,
        fallbackOrParams,
        params,
      )
    }
    return (translator as TranslateFn)(key, fallbackOrParams, params)
  }
}

/**
 * Non-hook guarded mutation executor used by compatibility bridges when a legacy
 * caller invokes a plain adapter factory without supplying `runMutation`.
 * Runs the same global mutation injection `onBeforeSave` / `onAfterSave`,
 * scoped request header propagation, mutation error dispatch, and 409 conflict
 * surfacing as `useGuardedMutation` so legacy call sites cannot bypass guards.
 */
export async function runGuardedMutationDirect<
  TResult,
  TContext extends GuardedMutationContext = GuardedMutationContext,
>({
  contextId,
  operation,
  context,
  mutationPayload,
  headerMode,
  blockedMessage,
  spotId = GLOBAL_MUTATION_INJECTION_SPOT_ID,
  translator = fallbackDirectTranslator,
  onSuccess,
}: DirectGuardedMutationInput<TResult, TContext>): Promise<TResult> {
  const translate = toTranslateFn(translator)
  const getBlockedMessage = () => blockedMessage ?? translate('ui.forms.flash.saveBlocked', 'Save blocked by validation')
  const payload = mutationPayload ?? {}
  const retryMutation: NonNullable<BackendMutationErrorEventDetail['retryMutation']> = async (formId?: string) => {
    try {
      await runGuardedMutationDirect({
        contextId: formId ?? contextId,
        operation,
        context: formId ? { ...context, formId } : context,
        mutationPayload: payload,
        headerMode,
        blockedMessage,
        spotId,
        translator,
        onSuccess,
      })
      return true
    } catch {
      return false
    }
  }
  const emitMutationSaveError = (error: unknown) => {
    dispatchBackendMutationError({
      contextId,
      formId: contextId,
      error,
      retryMutation,
    })
    try {
      surfaceRecordConflict(error, translate)
    } catch (dispatchError) {
      reportTelemetryError(dispatchError, { module: 'ui', code: 'ui.mutation_conflict_dispatch_failed' })
    }
  }

  let loadedWidgets: Awaited<ReturnType<typeof loadConfiguredMutationWidgetsForSpot>>
  try {
    const enabled = await loadConfiguredMutationWidgetsForSpot(spotId)
    const features = [...new Set(enabled.flatMap(({ metadata }) => metadata.features ?? []))]
    if (features.length === 0) {
      loadedWidgets = enabled
    } else {
      const response = await apiCall<{ granted?: unknown }>('/api/auth/feature-check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features }),
      })
      const granted = response.result?.granted
      if (!response.ok || !Array.isArray(granted) || !granted.every((feature) => typeof feature === 'string')) {
        throw new Error(getBlockedMessage())
      }
      loadedWidgets = enabled.filter(({ metadata }) => hasGrantedWidgetFeatures(metadata, granted, true))
    }
  } catch (error) {
    emitMutationSaveError(error)
    throw error
  }

  const mergedRequestHeaders: Record<string, string> = {}
  let hasRequestHeaders = false
  const currentOperation = typeof context.operation === 'string' ? context.operation : undefined

  for (const widget of loadedWidgets) {
    const eventHandlers = widget.eventHandlers as
      | WidgetInjectionEventHandlers<TContext, Record<string, unknown>>
      | undefined
    const operationFilter = eventHandlers?.filter?.operations
    if (operationFilter && currentOperation && !operationFilter.includes(currentOperation as 'create' | 'update' | 'delete')) {
      continue
    }
    const onBeforeSave = eventHandlers?.onBeforeSave
    if (!onBeforeSave) continue
    const widgetContext = withDirectSharedState(context, widget.moduleId)
    let normalized: ReturnType<typeof normalizeDirectBeforeSave>
    try {
      normalized = normalizeDirectBeforeSave(await onBeforeSave(payload, widgetContext))
    } catch (error) {
      reportTelemetryError(error, { module: 'ui', code: 'ui.mutation_before_save_failed' })
      emitMutationSaveError(error)
      throw error
    }
    if (normalized.requestHeaders) {
      Object.assign(mergedRequestHeaders, normalized.requestHeaders)
      hasRequestHeaders = true
    }
    if (!normalized.ok) {
      emitMutationSaveError(normalized.details ?? normalized)
      throw new Error(normalized.message || getBlockedMessage())
    }
  }

  const requestHeaders = hasRequestHeaders ? mergedRequestHeaders : undefined
  let result: TResult
  try {
    result = headerMode === 'request-local'
      ? await operation(requestHeaders)
      : requestHeaders
        ? await withScopedApiRequestHeaders(requestHeaders, () => operation(requestHeaders))
        : await operation()

    for (const widget of loadedWidgets) {
      const eventHandlers = widget.eventHandlers as
        | WidgetInjectionEventHandlers<TContext, Record<string, unknown>>
        | undefined
      const operationFilter = eventHandlers?.filter?.operations
      if (operationFilter && currentOperation && !operationFilter.includes(currentOperation as 'create' | 'update' | 'delete')) {
        continue
      }
      const onAfterSave = eventHandlers?.onAfterSave
      if (!onAfterSave) continue
      try {
        await onAfterSave(payload, withDirectSharedState(context, widget.moduleId))
      } catch (error) {
        reportTelemetryError(error, { module: 'ui', code: 'ui.mutation_after_save_failed' })
        logger.error('Error in onAfterSave injection event', { widgetId: widget.metadata.id, err: error })
      }
    }
  } catch (error) {
    emitMutationSaveError(error)
    throw error
  }

  await onSuccess?.()
  return result
}

const warnedFallbackContexts = new Set<string>()

export type FallbackGuardedMutationOptions = {
  contextId: string
  resourceKind: string
  deprecationMessage: string
  translator?: DirectTranslator
}

/**
 * Creates a guard-backed compatibility runner for legacy adapter factories called
 * without an explicit `runMutation`. Logs a single deprecation warning per factory
 * context and routes every write through `runGuardedMutationDirect`.
 */
export function createFallbackGuardedMutationRunner({
  contextId,
  resourceKind,
  deprecationMessage,
  translator,
}: FallbackGuardedMutationOptions): <T>(runner: () => Promise<T>, payload?: Record<string, unknown>) => Promise<T> {
  if (!warnedFallbackContexts.has(contextId)) {
    warnedFallbackContexts.add(contextId)
    logger.warn(deprecationMessage, { contextId, resourceKind })
  }
  return async <T,>(runner: () => Promise<T>, payload?: Record<string, unknown>): Promise<T> => {
    const resourceId = typeof payload?.id === 'string'
      ? payload.id
      : typeof payload?.entityId === 'string'
        ? payload.entityId
        : undefined
    return runGuardedMutationDirect({
      contextId,
      operation: () => runner(),
      context: {
        formId: contextId,
        resourceKind,
        ...(resourceId ? { resourceId } : {}),
      },
      mutationPayload: payload,
      translator,
    })
  }
}
