'use client'

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { TimeInput } from '@open-mercato/ui/backend/inputs/TimeInput'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('currencies').child({ component: 'CurrencyFetchingConfig' })

interface FetchConfig {
  id: string
  provider: string
  isEnabled: boolean
  syncTime: string | null
  lastSyncAt: string | null
  lastSyncStatus: string | null
  lastSyncMessage: string | null
  lastSyncCount: number | null
  updatedAt?: string | null
}

const STATUS_BADGE_CONFIG: Record<string, { variant: StatusBadgeVariant; labelKey: string }> = {
  success: { variant: 'success', labelKey: 'currencies.fetch.status.success' },
  error: { variant: 'error', labelKey: 'currencies.fetch.status.error' },
  partial: { variant: 'warning', labelKey: 'currencies.fetch.status.partial' },
}

type FetchConfigPatch = {
  isEnabled?: boolean
  syncTime?: string
}

function extractApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const record = err as { error?: unknown; message?: unknown }
    if (typeof record.error === 'string' && record.error.trim().length > 0) {
      return record.error
    }
    if (
      typeof record.message === 'string'
      && record.message.trim().length > 0
      && !record.message.startsWith('[internal]')
    ) {
      return record.message
    }
  }
  return fallback
}

export default function CurrencyFetchingConfig() {
  const scopeVersion = useOrganizationScopeVersion()
  const { state, features } = useBackendChromePolicy()
  const canManage = state === 'ready' && hasFeature(features, 'currencies.fetch.manage')
  return (
    <ScopedCurrencyFetchingConfig
      key={`${scopeVersion}:${canManage}`}
      scopeVersion={scopeVersion}
      canManage={canManage}
    />
  )
}

function ScopedCurrencyFetchingConfig({ canManage, scopeVersion }: { canManage: boolean; scopeVersion: number }) {
  const [requiresOrganization, setRequiresOrganization] = useState(false)
  const t = useT()
  const locale = useLocale()
  const [configs, setConfigs] = useState<FetchConfig[]>([])
  const [draftSyncTimes, setDraftSyncTimes] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [fetching, setFetching] = useState<string | null>(null)
  const [initializing, setInitializing] = useState(false)
  const mountedRef = useRef(true)
  const configPutInFlightRef = useRef<Set<string>>(new Set())
  const pendingConfigPatchRef = useRef<Map<string, FetchConfigPatch>>(new Map())
  const latestUpdatedAtRef = useRef<Map<string, string | null | undefined>>(new Map())

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isCurrent = useCallback(
    () => mountedRef.current && scopeVersion === getCurrentOrganizationScopeVersion(),
    [scopeVersion],
  )

  const reconcileConfigs = useCallback((items: FetchConfig[]) => {
    const preserve = new Set<string>()
    for (const item of items) {
      const existing = latestUpdatedAtRef.current.get(item.id)
      if (
        configPutInFlightRef.current.has(item.id) ||
        pendingConfigPatchRef.current.has(item.id) ||
        (existing && (!item.updatedAt || item.updatedAt < existing))
      ) {
        preserve.add(item.id)
        continue
      }
      latestUpdatedAtRef.current.set(item.id, item.updatedAt)
    }
    setConfigs((current) => {
      if (!preserve.size) return items
      const byId = new Map(current.map((config) => [config.id, config]))
      return items.map((item) => preserve.has(item.id) ? byId.get(item.id) ?? item : item)
    })
  }, [])

  // Available providers that should be configured
  const availableProviders = useMemo(() => ['NBP', 'nbp_average', 'Raiffeisen Bank Polska'], [])

  const mutationContextId = 'currencies-fetch-configs:mutation'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId?: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const createProviderConfig = useCallback(async (provider: string) => {
    try {
      await runMutation({
        isCurrent,
        operation: () => apiCall('/api/currencies/fetch-configs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider,
            isEnabled: false,
            syncTime: '09:00',
          }),
        }),
        context: {
          formId: mutationContextId,
          resourceKind: 'currencies.fetch_config',
          retryLastMutation,
        },
        mutationPayload: { provider, isEnabled: false, syncTime: '09:00' },
      })
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes('already configured')) {
        throw err
      }
    }
  }, [isCurrent, mutationContextId, retryLastMutation, runMutation])

  const initializeMissingProviders = useCallback(async (providers: string[]) => {
    setInitializing(true)
    try {
      for (const provider of providers) {
        if (!isCurrent()) return
        await createProviderConfig(provider)
      }
      if (!isCurrent()) return
      const { result } = await apiCall('/api/currencies/fetch-configs')
      if (isCurrent() && result?.configs) {
        const refreshed = result.configs as FetchConfig[]
        reconcileConfigs(refreshed)
      }
    } catch (err) {
      if (isCurrent()) logger.error('Failed to initialize providers', { err })
    } finally {
      setInitializing(false)
    }
  }, [createProviderConfig, isCurrent, reconcileConfigs])

  const loadConfigs = useCallback(async () => {
    try {
      const { result } = await apiCall<{ configs: FetchConfig[]; requiresOrganization?: boolean }>('/api/currencies/fetch-configs')
      if (!isCurrent()) return
      setRequiresOrganization(Boolean(result?.requiresOrganization))
      if (result?.requiresOrganization) return

      if (result?.configs) {
        const existingConfigs = result.configs
        reconcileConfigs(existingConfigs)

        // Check if we need to initialize any missing providers
        const existingProviders = existingConfigs.map((c) => c.provider)
        const missingProviders = availableProviders.filter(
          (p) => !existingProviders.includes(p)
        )

        // Auto-initialize missing providers
        if (canManage && missingProviders.length > 0) {
          await initializeMissingProviders(missingProviders)
        }
      }
    } catch (err) {
      if (isCurrent()) flash(extractApiErrorMessage(err, t('currencies.fetch.error_load_configs')), 'error')
    } finally {
      setLoading(false)
    }
  }, [availableProviders, canManage, initializeMissingProviders, isCurrent, reconcileConfigs, t])

  const applyConfigPatch = useCallback(async (
    configId: string,
    patch: FetchConfigPatch,
    fallbackUpdatedAt?: string | null,
  ) => {
    if (patch.syncTime !== undefined) {
      const nextSyncTime = patch.syncTime
      setDraftSyncTimes((prev) => (prev[configId] === nextSyncTime ? prev : { ...prev, [configId]: nextSyncTime }))
    }
    if (!latestUpdatedAtRef.current.has(configId)) {
      latestUpdatedAtRef.current.set(configId, fallbackUpdatedAt)
    }
    if (configPutInFlightRef.current.has(configId)) {
      const existingPending = pendingConfigPatchRef.current.get(configId) ?? {}
      pendingConfigPatchRef.current.set(configId, { ...existingPending, ...patch })
      return
    }
    configPutInFlightRef.current.add(configId)
    let currentPatch: FetchConfigPatch | undefined = { ...patch }
    try {
      while (currentPatch !== undefined && isCurrent()) {
        const patchToSave: FetchConfigPatch = currentPatch
        const payload: { id: string; isEnabled?: boolean; syncTime?: string | null } = { id: configId }
        if (patchToSave.isEnabled !== undefined) payload.isEnabled = patchToSave.isEnabled
        if (patchToSave.syncTime !== undefined) payload.syncTime = patchToSave.syncTime || null

        await runMutation({
          isCurrent,
          operation: async () => {
            const version = latestUpdatedAtRef.current.get(configId) ?? fallbackUpdatedAt
            const response = await withScopedApiRequestHeaders(
              buildOptimisticLockHeader(version),
              () =>
                apiCall('/api/currencies/fetch-configs', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(payload),
                }),
            )
            if (!isCurrent()) return response
            if (!response.ok) {
              throw Object.assign(new Error('[internal] currencies.fetchConfig.update failed'), {
                status: response.status,
                ...((response.result as Record<string, unknown> | null) ?? {}),
              })
            }
            const result = response.result as { config?: FetchConfig } | null
            if (result?.config) {
              latestUpdatedAtRef.current.set(configId, result.config.updatedAt)
              setConfigs((prev) =>
                prev.map((item) => (item.id === configId ? (result.config as FetchConfig) : item))
              )
              if (patchToSave.isEnabled !== undefined) {
                flash(
                  patchToSave.isEnabled
                    ? t('currencies.fetch.provider_enabled')
                    : t('currencies.fetch.provider_disabled'),
                  'success',
                )
              }
            } else if (patchToSave.syncTime !== undefined) {
              setConfigs((prev) =>
                prev.map((c) => (
                  c.id === configId ? { ...c, syncTime: patchToSave.syncTime || null } : c
                ))
              )
            }
            return response
          },
          context: {
            formId: mutationContextId,
            resourceKind: 'currencies.fetch_config',
            resourceId: configId,
            retryLastMutation,
          },
          mutationPayload: payload,
        })

        const queued: FetchConfigPatch | undefined = pendingConfigPatchRef.current.get(configId)
        pendingConfigPatchRef.current.delete(configId)
        if (queued) {
          const nextPatch: FetchConfigPatch = {}
          if (queued.isEnabled !== undefined && queued.isEnabled !== patchToSave.isEnabled) {
            nextPatch.isEnabled = queued.isEnabled
          }
          if (queued.syncTime !== undefined && queued.syncTime !== patchToSave.syncTime) {
            nextPatch.syncTime = queued.syncTime
          }
          currentPatch = Object.keys(nextPatch).length > 0 ? nextPatch : undefined
        } else {
          currentPatch = undefined
        }
      }
    } catch (err: unknown) {
      pendingConfigPatchRef.current.delete(configId)
      if (isCurrent() && !extractOptimisticLockConflict(err)) {
        const fallbackMessage = currentPatch?.isEnabled !== undefined
          ? t('currencies.fetch.error_update_config')
          : t('currencies.fetch.error_update_sync_time')
        flash(extractApiErrorMessage(err, fallbackMessage), 'error')
      }
    } finally {
      configPutInFlightRef.current.delete(configId)
      if (isCurrent() && !pendingConfigPatchRef.current.has(configId)) {
        setDraftSyncTimes((prev) => {
          if (!(configId in prev)) return prev
          const next = { ...prev }
          delete next[configId]
          return next
        })
      }
    }
  }, [isCurrent, mutationContextId, retryLastMutation, runMutation, t])

  const toggleEnabled = useCallback((configId: string, currentValue: boolean, updatedAt?: string | null) => {
    return applyConfigPatch(configId, { isEnabled: !currentValue }, updatedAt)
  }, [applyConfigPatch])

  const updateSyncTime = useCallback((configId: string, syncTime: string, updatedAt?: string | null) => {
    return applyConfigPatch(configId, { syncTime }, updatedAt)
  }, [applyConfigPatch])

  const fetchNow = useCallback(async (provider: string) => {
    setFetching(provider)

    try {
      const call = await runMutation({
        isCurrent,
        operation: () => apiCall('/api/currencies/fetch-rates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providers: [provider],
          }),
        }),
        context: {
          formId: mutationContextId,
          resourceKind: 'currencies.fetch_rates',
          retryLastMutation,
        },
        mutationPayload: { providers: [provider] },
      })

      if (!isCurrent()) return
      const result = call.result as {
        byProvider?: Record<string, { count: number; errors?: string[]; reason?: string }>
        errors?: string[]
      } | null
      const outcome = result?.byProvider?.[provider]
      if (!outcome || outcome.errors?.length || result?.errors?.length || call.ok === false) {
        flash(t('currencies.fetch.sync_error'), 'error')
      } else if (outcome.reason === 'deleted') {
        flash(t('currencies.fetch.sync_deleted'), 'warning')
      } else if (outcome.reason === 'no_pairs') {
        flash(t('currencies.fetch.sync_no_pairs'), 'warning')
      } else if (outcome.count === 0) {
        flash(t('currencies.fetch.sync_no_rates'), 'warning')
      } else {
        flash(t('currencies.fetch.sync_success', { count: outcome.count }), 'success')
      }
      await loadConfigs()
    } catch {
      if (isCurrent()) flash(t('currencies.fetch.sync_error'), 'error')
    } finally {
      setFetching(null)
    }
  }, [isCurrent, mutationContextId, retryLastMutation, runMutation, t, loadConfigs])

  useEffect(() => {
    loadConfigs()
  }, [loadConfigs])

  function formatLastSync(date: string | null): string {
    if (!date) return t('currencies.fetch.last_sync_never')
    return formatDisplayDateTime(date, locale) ?? date
  }

  function getStatusBadge(status: string | null) {
    const trimmed = status?.trim()
    if (!trimmed) return null

    const normalized = trimmed.toLowerCase()
    const badge = Object.hasOwn(STATUS_BADGE_CONFIG, normalized)
      ? STATUS_BADGE_CONFIG[normalized]
      : undefined

    return (
      <StatusBadge variant={badge?.variant ?? 'neutral'}>
        {badge ? t(badge.labelKey) : trimmed}
      </StatusBadge>
    )
  }

  function getProviderName(provider: string): string {
    if (provider === 'NBP') return t('currencies.fetch.provider_nbp')
    if (provider === 'nbp_average') return t('currencies.fetch.provider_nbp_average')
    if (provider === 'Raiffeisen Bank Polska') return t('currencies.fetch.provider_raiffeisen')
    return provider
  }

  function getProviderDescription(provider: string): string {
    if (provider === 'NBP') {
      return t('currencies.fetch.provider_nbp_description')
    }
    if (provider === 'nbp_average') {
      return t('currencies.fetch.provider_nbp_average_description')
    }
    if (provider === 'Raiffeisen Bank Polska') {
      return t('currencies.fetch.provider_raiffeisen_description')
    }
    return ''
  }

  if (requiresOrganization) {
    return <Alert status="information">{t('currencies.fetch.select_organization')}</Alert>
  }

  if (loading || initializing) {
    return (
      <section className="space-y-3 rounded-lg border bg-background p-4">
        <header className="space-y-2">
          <h2 className="text-xl font-semibold">{t('currencies.fetch.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('currencies.fetch.description')}
          </p>
        </header>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="h-4 w-4" />
          {initializing ? t('currencies.fetch.initializing_providers') : t('currencies.fetch.loading')}
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-6 rounded-lg border bg-background p-4">
      <header className="space-y-2">
        <h2 className="text-xl font-semibold">{t('currencies.fetch.title')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('currencies.fetch.description')}
        </p>
      </header>

      <div className="space-y-3">
        {configs.map((config) => {
          const syncTimeValue = draftSyncTimes[config.id] ?? (config.syncTime || '09:00')
          return (
          <div
            key={config.id}
            className="rounded-lg border bg-card p-4"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1">
                <h3 className="text-sm font-medium">
                  {getProviderName(config.provider)}
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {getProviderDescription(config.provider)}
                </p>
              </div>

              <Switch
                disabled={!canManage}
                aria-label={getProviderName(config.provider)}
                checked={config.isEnabled}
                onCheckedChange={() => toggleEnabled(config.id, config.isEnabled, config.updatedAt)}
              />
            </div>

            {config.isEnabled && (
              <>
                <div className="flex items-baseline gap-3 flex-wrap mt-3">
                  <div className="flex items-baseline gap-2">
                    <label className="text-xs text-muted-foreground whitespace-nowrap">
                      {t('currencies.fetch.sync_time')}:
                    </label>
                    <TimeInput
                      disabled={!canManage}
                      value={syncTimeValue}
                      onChange={(time) => updateSyncTime(config.id, time, config.updatedAt)}
                    />
                  </div>

                  <div className="flex items-baseline gap-2">
                    <label className="text-xs text-muted-foreground whitespace-nowrap">
                      {t('currencies.fetch.last_sync')}:
                    </label>
                    <span className="text-xs text-muted-foreground">
                      {formatLastSync(config.lastSyncAt)}
                    </span>
                    {getStatusBadge(config.lastSyncStatus)}
                  </div>

                  <Button
                    type="button"
                    onClick={() => fetchNow(config.provider)}
                    disabled={!canManage || fetching === config.provider}
                    size="default"
                    className="ml-auto min-w-32"
                  >
                    {fetching === config.provider ? (
                      <div>
                        <Spinner className="mr-1.5" size='sm' />
                        {t('currencies.fetch.fetching')}
                      </div>
                    ) : (
                      t('currencies.fetch.fetch_now')
                    )}
                  </Button>
                </div>

                {config.lastSyncCount !== null && (
                  <div className="text-xs text-muted-foreground mt-2">
                    {t('currencies.fetch.last_sync_count')}: <span className="font-medium">{config.lastSyncCount}</span>
                  </div>
                )}

                {config.lastSyncMessage && (config.lastSyncStatus === 'error' || config.lastSyncStatus === 'partial') && (
                  <Alert status={config.lastSyncStatus === 'error' ? 'error' : 'warning'} style="lighter" size="xs" className="mt-2">
                    {config.lastSyncMessage}
                  </Alert>
                )}
              </>
            )}
          </div>
          )
        })}

        {configs.length === 0 && (
          <div className="rounded border bg-background/80 p-6 text-center">
            <p className="text-sm text-muted-foreground">
              {t('currencies.fetch.no_providers')}
            </p>
            {canManage && (
              <Button
                type="button"
                onClick={() => initializeMissingProviders(availableProviders)}
              >
                {t('currencies.fetch.initialize_providers')}
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
