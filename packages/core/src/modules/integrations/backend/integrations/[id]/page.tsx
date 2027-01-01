"use client"
import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/integrations/extension-points'
import { useRouter, useSearchParams } from 'next/navigation'
import { z } from 'zod'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { WebhookSetupGuide } from '@open-mercato/ui/backend/WebhookSetupGuide'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { Card, CardHeader, CardTitle, CardContent } from '@open-mercato/ui/primitives/card'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Input } from '@open-mercato/ui/primitives/input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Tabs, TabsContent, TabsContext, TabsList, TabsTrigger, useTabsContext } from '@open-mercato/ui/primitives/tabs'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  type CredentialFieldType,
  type IntegrationCredentialField,
  type IntegrationDetailBuiltInTab,
} from '@open-mercato/shared/modules/integrations/types'
import { LoadingMessage, ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { LogList, type LogListEntry } from '@open-mercato/ui/backend/LogList'
import { Activity, AlertTriangle, Bell, Calendar, CheckCircle2, CreditCard, FileText, FileX, HardDrive, Key, MessageSquare, RefreshCw, Settings, Truck, Webhook, XCircle, Zap } from 'lucide-react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { IntegrationScheduleTab } from '../../../../data_sync/components/IntegrationScheduleTab'
import {
  buildIntegrationDetailInjectedTabs,
  filterIntegrationDetailWidgetsByKind,
  type IntegrationDetailInjectedTab,
  resolveIntegrationDetailWidgetSpotId,
  resolveRequestedIntegrationDetailTab,
} from '../detail-page-widgets'
import {
  refreshIntegrationDetailPanels,
  refreshIntegrationRunActivityPanels,
} from '../detail-page-refresh'
import {
  buildCredentialEditValues,
  buildIntegrationCredentialSavePayload,
  resolveS3AuthMode,
  type SecretFieldsConfigured,
} from '../credential-secret-fields'
import {
  CredentialsReadStateBanner,
  resolveCredentialsReadState,
  type CredentialsReadState,
} from '../../../components/CredentialsReadStateBanner'
import { translateCredentialFields } from '../credential-translations'
import { localizeIntegrationHealthMessage, resolveIntegrationHealthDiagnostic } from '../detail-page-health'
import { isValidCredentialUrl } from '../../../lib/credentials-field-validation'
import { useIntegrationCredentialsFeatureAccess } from '../useIntegrationCredentialsFeatureAccess'
import { OAuthGrantReauthBanner, resolveOAuthGrantReconnectHref } from '../../../components/OAuthGrantReauthBanner'

type CredentialField = IntegrationCredentialField
type BuiltInIntegrationDetailTab = 'credentials' | 'version' | 'health' | 'logs' | 'data-sync-schedule'
type IntegrationDetailTab = BuiltInIntegrationDetailTab | string

const UNSUPPORTED_CREDENTIAL_FIELD_TYPES = new Set<CredentialFieldType>(['oauth', 'ssh_keypair'])

// `/api/integrations/{id}/credentials` requires `integrations.credentials.manage`, so a viewer
// without the grant gets an expected 403 that the permission notice already explains. Opting out
// of the global forbidden handling keeps it from raising an "Access denied" flash and throwing.
const credentialsRequestHeaders = { 'x-om-forbidden-redirect': '0' } as const

function isEditableCredentialField(field: CredentialField): boolean {
  return !UNSUPPORTED_CREDENTIAL_FIELD_TYPES.has(field.type)
}

type ApiVersion = {
  id: string
  label?: string
  status: 'stable' | 'deprecated' | 'experimental'
  sunsetAt?: string
  migrationGuide?: string
}

type IntegrationLogAnalytics = {
  lastActivityAt: string | null
  totalCount: number
  errorCount: number
  errorRate: number
  dailyCounts: number[]
}

type IntegrationDetail = {
  integration: {
    id: string
    title: string
    description?: string
    category?: string
    hub?: string
    providerKey?: string | null
    bundleId?: string
    docsUrl?: string
    apiVersions?: ApiVersion[]
    detailPage?: {
      widgetSpotId?: string
      hiddenTabs?: IntegrationDetailBuiltInTab[]
      connectTabId?: string
    }
    credentials?: { fields: CredentialField[] }
  }
  bundle?: { id: string; title: string; credentials?: { fields: CredentialField[] } }
  state: {
    isEnabled: boolean
    apiVersion: string | null
    reauthRequired: boolean
    lastHealthStatus: string | null
    lastHealthCheckedAt: string | null
    lastHealthLatencyMs: number | null
    enabledAt: string | null
    updatedAt: string | null
  }
  hasCredentials: boolean
  credentialsUpdatedAt?: string | null
  healthStatus: 'healthy' | 'degraded' | 'unhealthy' | 'unconfigured'
  analytics: IntegrationLogAnalytics
  oauthGrant?: { status: 'active' | 'invalidated' | 'unavailable' } | null
}

type LogEntry = {
  id: string
  runId?: string | null
  scopeEntityType?: string | null
  scopeEntityId?: string | null
  level: 'info' | 'warn' | 'error'
  message: string
  createdAt: string
  code?: string | null
  payload?: Record<string, unknown> | null
}

type IntegrationDetailPageProps = {
  params?: {
    id?: string
  }
}

type HealthCheckResponse = {
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unconfigured'
  message: string | null
  details: Record<string, unknown> | null
  checkedAt: string
  latencyMs: number | null
}

type DataSyncRunDetail = {
  id: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  progressJobId?: string | null
  createdCount?: number
  updatedCount?: number
  skippedCount?: number
  failedCount?: number
  progressJob?: {
    progressPercent?: number | null
    processedCount?: number | null
    totalCount?: number | null
  } | null
}

const LOG_LEVEL_STYLES: Record<string, string> = {
  info: 'bg-status-info-bg text-status-info-text',
  warn: 'bg-status-warning-bg text-status-warning-text',
  error: 'bg-status-error-bg text-status-error-text',
}

const HEALTH_STATUS_STYLES: Record<string, string> = {
  healthy: 'bg-status-success-bg text-status-success-text',
  degraded: 'bg-status-warning-bg text-status-warning-text',
  unhealthy: 'bg-status-error-bg text-status-error-text',
  unconfigured: 'bg-status-neutral-bg text-status-neutral-text',
}

const HEALTH_STATUS_ICONS: Record<string, React.ElementType> = {
  healthy: CheckCircle2,
  degraded: AlertTriangle,
  unhealthy: XCircle,
  unconfigured: AlertTriangle,
}

function formatRunStatusLabel(status: DataSyncRunDetail['status'], t: ReturnType<typeof useT>): string {
  switch (status) {
    case 'pending':
      return t('integrations.detail.runActivity.status.pending', 'Pending')
    case 'running':
      return t('integrations.detail.runActivity.status.running', 'Running')
    case 'completed':
      return t('integrations.detail.runActivity.status.completed', 'Completed')
    case 'failed':
      return t('integrations.detail.runActivity.status.failed', 'Failed')
    case 'cancelled':
      return t('integrations.detail.runActivity.status.cancelled', 'Cancelled')
    default:
      return status
  }
}

function RunActivityStrip({
  run,
  refreshedAt,
  isRefreshing,
  onRefresh,
  t,
}: {
  run: DataSyncRunDetail | null
  refreshedAt: string | null
  isRefreshing: boolean
  onRefresh: () => void
  t: ReturnType<typeof useT>
}) {
  if (!run) return null

  const progress = typeof run.progressJob?.progressPercent === 'number' ? run.progressJob.progressPercent : 0
  const processed = typeof run.progressJob?.processedCount === 'number' ? run.progressJob.processedCount : 0
  const total = typeof run.progressJob?.totalCount === 'number' ? run.progressJob.totalCount : null
  const statusClass = run.status === 'completed'
    ? 'border-status-success-border bg-status-success-bg text-status-success-text'
    : run.status === 'failed'
      ? 'border-status-error-border bg-status-error-bg text-status-error-text'
      : run.status === 'cancelled'
        ? 'border-status-neutral-border bg-status-neutral-bg text-status-neutral-text'
        : 'border-status-info-border bg-status-info-bg text-status-info-text'

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/20 px-4 py-3 text-sm">
      <Badge variant="outline" className={cn('gap-1.5', statusClass)}>
        <RefreshCw className={cn('h-3.5 w-3.5', run.status === 'running' ? 'animate-spin' : '')} />
        {formatRunStatusLabel(run.status, t)}
      </Badge>
      <span className="text-muted-foreground">
        {t('integrations.detail.runActivity.processed', 'Processed')}: <span className="font-medium text-foreground">{processed}{total !== null ? ` / ${total}` : ''}</span>
      </span>
      <span className="text-muted-foreground">
        {t('integrations.detail.runActivity.progress', 'Progress')}: <span className="font-medium text-foreground">{progress}%</span>
      </span>
      {refreshedAt ? (
        <span className="text-muted-foreground">
          {t('integrations.detail.runActivity.lastRefreshed', 'Last refreshed')}: {new Date(refreshedAt).toLocaleTimeString()}
        </span>
      ) : null}
      <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={onRefresh} disabled={isRefreshing}>
        {isRefreshing ? <Spinner className="mr-2 h-4 w-4" /> : <RefreshCw className="mr-2 h-4 w-4" />}
        {t('integrations.detail.runActivity.refresh', 'Refresh')}
      </Button>
    </div>
  )
}

function DetailLogSparkline({ counts, className }: { counts: number[]; className?: string }) {
  const max = Math.max(1, ...counts)
  const w = 120
  const h = 36
  const step = counts.length > 1 ? w / (counts.length - 1) : w
  const points = counts.map((count, index) => {
    const x = index * step
    const y = h - (count / max) * (h - 4) - 2
    return `${x},${y}`
  }).join(' ')
  return (
    <svg width={w} height={h} className={className} aria-hidden>
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points}
        className="text-muted-foreground/80"
      />
    </svg>
  )
}

const CATEGORY_ICONS: Record<string, React.ElementType> = {
  payment: CreditCard,
  shipping: Truck,
  data_sync: RefreshCw,
  communication: MessageSquare,
  notification: Bell,
  storage: HardDrive,
  webhook: Webhook,
}

function buildCredentialFields(
  credFields: CredentialField[],
  secretFieldsConfigured: SecretFieldsConfigured,
  t: ReturnType<typeof useT>,
): CrudField[] {
  return credFields.map((field) => {
    const helpText = field.helpText
    const baseDescription = field.helpDetails ? (
      <div className="space-y-1">
        {helpText ? <div>{helpText}</div> : null}
        <WebhookSetupGuide guide={field.helpDetails} />
      </div>
    ) : helpText
    const description = field.type === 'secret' && secretFieldsConfigured[field.key] ? (
      <div className="space-y-1">
        {baseDescription ? <div>{baseDescription}</div> : null}
        <p className="text-xs text-muted-foreground">
          {t('integrations.detail.credentials.secretConfigured')}
        </p>
      </div>
    ) : baseDescription
    const shared = {
      id: field.key,
      label: field.label,
      description,
      placeholder: field.placeholder,
      required: field.required && !(field.type === 'secret' && secretFieldsConfigured[field.key]),
      visibleWhen: field.visibleWhen,
    }

    if (field.type === 'secret') {
      return {
        ...shared,
        type: 'custom' as const,
        component: ({ id, value, setValue, disabled }) => (
          <PasswordInput
            id={id}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
            disabled={disabled}
            autoComplete="new-password"
          />
        ),
      }
    }

    if (field.type === 'select' && field.options) {
      return {
        ...shared,
        type: 'select' as const,
        options: field.options,
      }
    }

    if (field.type === 'boolean') {
      return {
        ...shared,
        type: 'checkbox' as const,
      }
    }

    return {
      ...shared,
      type: 'text' as const,
    }
  })
}

function CredentialsPanel({ children }: { children: React.ReactNode }) {
  const tabs = useTabsContext()
  return (
    <TabsContext.Provider value={{ ...tabs, value: 'credentials' }}>
      <TabsContent value="credentials" hidden={tabs.value !== 'credentials'} className="mt-0">
        {children}
      </TabsContent>
    </TabsContext.Provider>
  )
}

function isHealthLog(log: LogEntry): boolean {
  return log.message === 'Health check passed' || log.message.startsWith('Health check:')
}

function extractHealthDetails(payload: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!payload) return {}
  return Object.fromEntries(
    Object.entries(payload).filter(([key, value]) => key !== 'status' && key !== 'message' && value !== undefined && value !== null),
  )
}

function formatHealthValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (value instanceof Date) return value.toLocaleString()
  return JSON.stringify(value)
}

function formatTypeLabel(value: string): string {
  return value.split('_').filter(Boolean).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ')
}

function isPrimitiveLogValue(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function formatLogDetailLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(' ')
}

function formatLogPrimitiveValue(value: string | number | boolean | null): string {
  if (value === null) return 'None'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return String(value)
}

function isAkeneoSettingsTab(tab: IntegrationDetailInjectedTab): boolean {
  return tab.id.includes('sync_akeneo') || tab.label.toLowerCase().includes('akeneo')
}

function splitLogPayload(payload: Record<string, unknown> | null | undefined) {
  if (!payload) {
    return {
      inlineEntries: [] as Array<[string, string | number | boolean | null]>,
      nestedEntries: [] as Array<[string, unknown]>,
    }
  }

  const inlineEntries: Array<[string, string | number | boolean | null]> = []
  const nestedEntries: Array<[string, unknown]> = []

  Object.entries(payload).forEach(([key, value]) => {
    if (isPrimitiveLogValue(value)) {
      inlineEntries.push([key, value])
      return
    }
    nestedEntries.push([key, value])
  })

  return { inlineEntries, nestedEntries }
}

export default function IntegrationDetailPage({ params }: IntegrationDetailPageProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const integrationId = params?.id
  const dataSyncEnabled = useModuleEnabled('data_sync') !== false
  const t = useT()

  const [detail, setDetail] = React.useState<IntegrationDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)

  const [credValues, setCredValues] = React.useState<Record<string, unknown>>({})
  const [secretFieldsConfigured, setSecretFieldsConfigured] = React.useState<SecretFieldsConfigured>({})
  const [credentialsUpdatedAt, setCredentialsUpdatedAt] = React.useState<string | null>(null)
  const [credentialsFormKey, setCredentialsFormKey] = React.useState(0)
  const [credentialsReadState, setCredentialsReadState] = React.useState<CredentialsReadState | null>(null)
  const [loadedCredentialsId, setLoadedCredentialsId] = React.useState<string | null>(null)
  const [isSavingCredentials, setIsSavingCredentials] = React.useState(false)

  const [logs, setLogs] = React.useState<LogEntry[]>([])
  const [logLevel, setLogLevel] = React.useState<string>('')
  const [isLoadingLogs, setIsLoadingLogs] = React.useState(false)

  const [isCheckingHealth, setIsCheckingHealth] = React.useState(false)
  const [isUpdatingState, setIsUpdatingState] = React.useState(false)
  const [stateRefresh, setStateRefresh] = React.useState<'ready' | 'pending' | 'failed'>('ready')
  const detailRequest = React.useRef(0)
  const [latestHealthResult, setLatestHealthResult] = React.useState<HealthCheckResponse | null>(null)
  const [activeRunDetail, setActiveRunDetail] = React.useState<DataSyncRunDetail | null>(null)
  const [activeRunRefreshedAt, setActiveRunRefreshedAt] = React.useState<string | null>(null)
  const [isRefreshingRunActivity, setIsRefreshingRunActivity] = React.useState(false)
  const [activeTab, setActiveTab] = React.useState<IntegrationDetailTab>('credentials')

  const credentialsFormId = React.useId()
  const {
    isLoading: isLoadingCredentialsAccess,
    canManageCredentials,
    canManageIntegration,
  } = useIntegrationCredentialsFeatureAccess()

  const canEditState = canManageIntegration && !isCheckingHealth && !isUpdatingState && stateRefresh === 'ready'

  const loadDetail = React.useCallback(async (options?: { showLoading?: boolean }) => {
    const requestId = ++detailRequest.current
    const showLoading = options?.showLoading ?? true
    if (!integrationId) {
      setIsLoading(false)
      if (showLoading) setError(t('integrations.detail.loadError', 'Failed to load integration'))
      return
    }
    if (showLoading) setError(null)
    if (showLoading) setIsNotFound(false)
    if (showLoading) setIsLoading(true)
    try {
      const call = await apiCall<IntegrationDetail>(
        `/api/integrations/${encodeURIComponent(integrationId)}`,
        undefined,
        { fallback: null },
      )
      if (requestId !== detailRequest.current) return
      if (!call.ok || !call.result) {
        if (!showLoading) setStateRefresh('failed')
        if (call.status === 404) {
          if (showLoading) setIsNotFound(true)
        } else {
          if (showLoading) setError(t('integrations.detail.loadError', 'Failed to load integration'))
        }
        setIsLoading(false)
        return
      }
      setDetail(call.result)
      setStateRefresh('ready')
      setError(null)
      setIsLoading(false)
    } catch {
      if (requestId !== detailRequest.current) return
      if (!showLoading) setStateRefresh('failed')
      if (showLoading) setError(t('integrations.detail.loadError', 'Failed to load integration'))
      setIsLoading(false)
    }
  }, [integrationId, t])

  const loadCredentials = React.useCallback(async () => {
    if (!integrationId) return
    const call = await apiCall<{
      credentials: Record<string, unknown>
      secretFieldsConfigured?: SecretFieldsConfigured
      updatedAt?: string | null
      storedCredentialsUnreadable?: boolean
      storedCredentialsUnreadableReason?: 'undecryptable' | 'sealed-while-disabled'
    }>(
      `/api/integrations/${encodeURIComponent(integrationId)}/credentials`,
      { headers: credentialsRequestHeaders },
      { fallback: null },
    )
    if (call.ok || call.status === 503) setCredentialsReadState(resolveCredentialsReadState(call))
    if (call.ok) setLoadedCredentialsId(integrationId)
    if (call.ok && call.result) {
      setCredentialsUpdatedAt(call.result.updatedAt ?? null)
      setSecretFieldsConfigured(call.result.secretFieldsConfigured ?? {})
    }
    if (call.ok && call.result?.credentials) {
      const next = { ...call.result.credentials }
      if (integrationId === 'storage_s3') {
        next.authMode = resolveS3AuthMode(next, Boolean(call.result.storedCredentialsUnreadable))
      }
      setCredValues(next)
      setCredentialsFormKey((current) => current + 1)
    }
  }, [integrationId])

  const loadLogs = React.useCallback(async () => {
    if (!integrationId || isLoadingCredentialsAccess || !canManageIntegration) return
    setIsLoadingLogs(true)
    const params = new URLSearchParams({ integrationId, pageSize: '50' })
    if (logLevel) params.set('level', logLevel)
    const call = await apiCall<{ items: LogEntry[] }>(
      `/api/integrations/logs?${params.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
    if (call.ok && call.result) {
      setLogs(call.result.items)
    }
    setIsLoadingLogs(false)
  }, [logLevel, integrationId, isLoadingCredentialsAccess, canManageIntegration])

  const detailWidgetSpotId = React.useMemo(
    () => resolveIntegrationDetailWidgetSpotId(detail?.integration ?? null, extensionPoints.hosts.legacyDetailTabs.spotId),
    [detail?.integration],
  )
  const mutationContextId = React.useMemo(
    () => `integrations.detail:${integrationId ?? 'unknown'}`,
    [integrationId],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: mutationContextId,
    spotId: detailWidgetSpotId,
  })
  const refreshDetail = React.useCallback(async () => {
    await refreshIntegrationDetailPanels({ loadDetail, loadCredentials })
  }, [loadCredentials, loadDetail])
  const refreshLogs = React.useCallback(async () => {
    await loadLogs()
  }, [loadLogs])
  const refreshHealthSnapshot = React.useCallback(async () => {
    setStateRefresh('pending')
    await loadDetail({ showLoading: false })
  }, [loadDetail])
  const runIdFromUrl = searchParams?.get('runId') ?? null
  const refreshRunActivity = React.useCallback(async (options?: { showLoading?: boolean }) => {
    if (!dataSyncEnabled || !runIdFromUrl) {
      setActiveRunDetail(null)
      setActiveRunRefreshedAt(null)
      return null
    }
    if (options?.showLoading) setIsRefreshingRunActivity(true)
    try {
      const [call] = await Promise.all([
        apiCall<DataSyncRunDetail>(
          `/api/data_sync/runs/${encodeURIComponent(runIdFromUrl)}`,
          undefined,
          { fallback: null },
        ),
        refreshIntegrationRunActivityPanels({ loadLogs, loadDetail }),
      ])
      if (call.ok && call.result) {
        setActiveRunDetail(call.result)
        setActiveRunRefreshedAt(new Date().toISOString())
        return call.result
      }
      return null
    } finally {
      if (options?.showLoading) setIsRefreshingRunActivity(false)
    }
  }, [dataSyncEnabled, loadDetail, loadLogs, runIdFromUrl])
  const injectionContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      integrationDetailWidgetSpotId: detailWidgetSpotId,
      resourceKind: 'integrations.integration',
      resourceId: integrationId ?? detail?.integration.id,
      integrationId: integrationId ?? detail?.integration.id,
      integration: detail?.integration ?? null,
      detail,
      state: detail?.state ?? null,
      credentialValues: credValues,
      latestHealthResult,
      activeTab,
      setActiveTab,
      refreshDetail,
      refreshLogs,
      refreshHealthSnapshot,
      retryLastMutation,
    }),
    [
      activeTab,
      credValues,
      detail,
      detailWidgetSpotId,
      integrationId,
      latestHealthResult,
      mutationContextId,
      refreshDetail,
      refreshHealthSnapshot,
      refreshLogs,
      retryLastMutation,
    ],
  )
  const { widgets: detailWidgets } = useInjectionWidgets(detailWidgetSpotId, {
    context: injectionContext,
    triggerOnLoad: true,
  })
  const stackedDetailWidgets = React.useMemo(
    () => filterIntegrationDetailWidgetsByKind(detailWidgets, 'stack'),
    [detailWidgets],
  )
  const groupedDetailWidgets = React.useMemo(
    () => filterIntegrationDetailWidgetsByKind(detailWidgets, 'group'),
    [detailWidgets],
  )
  const injectedTabs = React.useMemo(
    () => buildIntegrationDetailInjectedTabs(
      detailWidgets,
      (widget) => (
        widget.placement?.groupLabel
          ? t(widget.placement.groupLabel, widget.module.metadata.title ?? widget.widgetId)
          : (widget.module.metadata.title ?? widget.widgetId)
      ),
    ),
    [detailWidgets, t],
  )
  const hasDataSyncScheduleTab = dataSyncEnabled && Boolean(
    detail?.integration.hub === 'data_sync'
      && detail?.integration.providerKey
      && detail.integration.providerKey.trim().length > 0,
  )
  const runMutationWithContext = React.useCallback(
    async <T,>({
      operation,
      mutationPayload,
      actionId,
      tabId,
      operationType = 'update',
    }: {
      operation: () => Promise<T>
      mutationPayload?: Record<string, unknown>
      actionId: string
      tabId?: string
      operationType?: 'create' | 'update' | 'delete'
    }): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        context: {
          ...injectionContext,
          operation: operationType,
          actionId,
          activeTab: tabId ?? activeTab,
        },
      })
    },
    [activeTab, injectionContext, runMutation],
  )

  React.useEffect(() => { void loadDetail() }, [loadDetail])
  React.useEffect(() => { void loadCredentials() }, [loadCredentials])
  React.useEffect(() => { void loadLogs() }, [loadLogs])

  const handleToggleState = React.useCallback(async (enabled: boolean) => {
    if (!integrationId) return
    setIsUpdatingState(true)
    try {
      const call = await runMutationWithContext({
        actionId: 'toggle-state',
        mutationPayload: { integrationId, isEnabled: enabled },
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(detail?.state.updatedAt),
          () => apiCall(`/api/integrations/${encodeURIComponent(integrationId)}/state`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isEnabled: enabled }),
          }, { fallback: null }),
        ),
      })
      if (call.ok) {
        setDetail((prev) => prev ? {
          ...prev,
          state: {
            ...prev.state,
            isEnabled: enabled,
            enabledAt: enabled ? new Date().toISOString() : prev.state.enabledAt,
          },
        } : prev)
        flash(t('integrations.detail.stateUpdated'), 'success')
        await refreshHealthSnapshot()
      } else {
        flash(t('integrations.detail.stateError'), 'error')
      }
    } catch {
      flash(t('integrations.detail.stateError'), 'error')
    } finally {
      setIsUpdatingState(false)
    }
  }, [detail?.state.updatedAt, refreshHealthSnapshot, integrationId, runMutationWithContext, t])

  const handleSaveCredentials = React.useCallback(async (values: Record<string, unknown>) => {
    if (!integrationId) return
    setIsSavingCredentials(true)
    try {
      const credentialFields = (
        detail?.integration.credentials?.fields
        ?? detail?.bundle?.credentials?.fields
        ?? []
      )
      const savePayload = buildIntegrationCredentialSavePayload(
        integrationId,
        values,
        credentialFields,
        secretFieldsConfigured,
      )
      const call = await runMutationWithContext({
        actionId: 'save-credentials',
        tabId: 'credentials',
        mutationPayload: { integrationId, ...savePayload },
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(credentialsUpdatedAt),
          () => apiCall(`/api/integrations/${encodeURIComponent(integrationId)}/credentials`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(savePayload),
          }, { fallback: null }),
        ),
      })

      if (call.ok) {
        await loadCredentials()
        flash(t('integrations.detail.credentials.saved'), 'success')
        return
      }

      // Re-raise with status + response body (not a bare message) so the host CrudForm
      // recognizes optimistic-lock 409s and surfaces them on the unified conflict bar
      // with a localized message instead of toasting the raw `record_modified` code.
      // apiCall reads the body via response.clone(), so call.response is still readable.
      await raiseCrudError(
        call.response,
        t('integrations.detail.credentials.saveError', 'Failed to save credentials'),
      )
    } finally {
      setIsSavingCredentials(false)
    }
  }, [credentialsUpdatedAt, detail, loadCredentials, integrationId, runMutationWithContext, secretFieldsConfigured, t])

  const handleVersionChange = React.useCallback(async (version: string) => {
    if (!integrationId) return
    setIsUpdatingState(true)
    try {
      const call = await runMutationWithContext({
        actionId: 'change-version',
        tabId: 'version',
        mutationPayload: { integrationId, apiVersion: version },
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(detail?.state.updatedAt),
          () => apiCall(`/api/integrations/${encodeURIComponent(integrationId)}/version`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiVersion: version }),
          }, { fallback: null }),
        ),
      })
      if (call.ok) {
        setDetail((prev) => prev ? { ...prev, state: { ...prev.state, apiVersion: version } } : prev)
        flash(t('integrations.detail.version.saved'), 'success')
        await refreshHealthSnapshot()
      } else {
        flash(t('integrations.detail.version.saveError'), 'error')
      }
    } catch {
      flash(t('integrations.detail.version.saveError'), 'error')
    } finally {
      setIsUpdatingState(false)
    }
  }, [detail?.state.updatedAt, refreshHealthSnapshot, integrationId, runMutationWithContext, t])

  const handleHealthCheck = React.useCallback(async () => {
    if (!integrationId) return
    setIsCheckingHealth(true)
    try {
      const call = await runMutationWithContext({
        actionId: 'run-health-check',
        tabId: 'health',
        mutationPayload: { integrationId },
        operation: () => apiCall<HealthCheckResponse>(
          `/api/integrations/${encodeURIComponent(integrationId)}/health`,
          { method: 'POST' },
          { fallback: null },
        ),
      })
      const result = call.result
      if (call.ok && result) {
        setLatestHealthResult(result)
        setDetail((prev) => prev ? {
          ...prev,
          healthStatus: result.status,
          state: {
            ...prev.state,
            lastHealthStatus: result.status === 'unconfigured' ? prev.state.lastHealthStatus : result.status,
            lastHealthCheckedAt: result.status === 'unconfigured' ? prev.state.lastHealthCheckedAt : result.checkedAt,
            lastHealthLatencyMs: result.latencyMs ?? prev.state.lastHealthLatencyMs,
          },
        } : prev)
        await refreshIntegrationRunActivityPanels({ loadLogs, loadDetail: refreshHealthSnapshot })
      } else {
        flash(t('integrations.detail.health.checkError'), 'error')
      }
    } catch {
      flash(t('integrations.detail.health.checkError'), 'error')
    } finally {
      setIsCheckingHealth(false)
    }
  }, [loadLogs, refreshHealthSnapshot, integrationId, runMutationWithContext, t])

  const hasVersions = Boolean(detail?.integration.apiVersions?.length)
  const integration = detail?.integration ?? null
  const state = detail?.state ?? null
  const editableCredentialFields = React.useMemo(
    () => translateCredentialFields(
      (detail?.integration.credentials?.fields ?? detail?.bundle?.credentials?.fields ?? []).filter(isEditableCredentialField),
      detail?.integration.credentials?.fields ? detail.integration.id : detail?.bundle?.id ?? '',
      t,
    ),
    [detail?.bundle, detail?.integration.credentials?.fields, detail?.integration.id, t],
  )
  const credentialFormFields = React.useMemo(
    () => buildCredentialFields(editableCredentialFields, secretFieldsConfigured, t),
    [editableCredentialFields, secretFieldsConfigured, t],
  )
  const credentialFormValues = React.useMemo(
    () => buildCredentialEditValues(credValues, secretFieldsConfigured),
    [credValues, secretFieldsConfigured],
  )
  const credentialSchema = React.useMemo(() => (
    z.object({}).passthrough().superRefine((rawValues, ctx) => {
      const values = rawValues as Record<string, unknown>

      editableCredentialFields.forEach((field) => {
        if (field.visibleWhen) {
          const targetValue = values[field.visibleWhen.field]
          if (targetValue !== field.visibleWhen.equals) return
        }
        const value = values[field.key]
        const fieldLabel = field.label

        if (field.type === 'boolean') {
          if (value !== undefined && value !== null && typeof value !== 'boolean') {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [field.key],
              message: t('integrations.detail.credentials.validation.boolean', 'Select a valid value.'),
            })
          }
          if (field.required && typeof value !== 'boolean') {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [field.key],
              message: t('integrations.detail.credentials.validation.required', '{field} is required.', { field: fieldLabel }),
            })
          }
          return
        }

        if (value !== undefined && value !== null && typeof value !== 'string') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: t('integrations.detail.credentials.validation.text', 'Enter a valid value.'),
          })
          return
        }

        const normalizedValue = typeof value === 'string' ? value : ''

        if (
          field.required
          && normalizedValue.trim().length === 0
          && !(field.type === 'secret' && secretFieldsConfigured[field.key])
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: t('integrations.detail.credentials.validation.required', '{field} is required.', { field: fieldLabel }),
          })
        }

        if (normalizedValue.length > 20_000) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: t('integrations.detail.credentials.validation.tooLong', 'Value is too long.'),
          })
        }

        if (
          field.type === 'url'
          && normalizedValue.trim().length > 0
          && !isValidCredentialUrl(normalizedValue.trim())
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: t('integrations.detail.credentials.validation.url', '{field} must be a valid http(s) URL.', { field: fieldLabel }),
          })
        }

        if (
          field.type === 'select'
          && normalizedValue
          && field.options
          && !field.options.some((option) => option.value === normalizedValue)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field.key],
            message: t('integrations.detail.credentials.validation.option', 'Select one of the available options.'),
          })
        }
      })
    })
  ) as z.ZodType<Record<string, unknown>>, [editableCredentialFields, secretFieldsConfigured, t])
  const latestHealthLog = React.useMemo(() => logs.find(isHealthLog) ?? null, [logs])
  const latestOperationalLog = React.useMemo(
    () => logs.find((log) => (
      typeof log.payload?.operationalStatus === 'string'
      || typeof log.payload?.summary === 'string'
    )) ?? null,
    [logs],
  )
  const storedHealthPayload = latestHealthLog?.payload
  const storedOperationalPayload = latestOperationalLog?.payload
  const storedHealthMessage = typeof storedHealthPayload?.message === 'string'
    ? storedHealthPayload.message
    : typeof storedHealthPayload?.summary === 'string'
      ? storedHealthPayload.summary
      : null
  const storedOperationalMessage = typeof storedOperationalPayload?.message === 'string'
    ? storedOperationalPayload.message
    : typeof storedOperationalPayload?.summary === 'string'
      ? storedOperationalPayload.summary
      : null
  const healthDiagnostic = resolveIntegrationHealthDiagnostic(latestHealthResult, {
    message: storedHealthMessage,
    details: {
      ...extractHealthDetails(storedHealthPayload),
      ...(latestHealthLog?.code ? { code: latestHealthLog.code } : {}),
    },
  }, latestOperationalLog ? {
    message: storedOperationalMessage,
    details: {
      ...extractHealthDetails(storedOperationalPayload),
      ...(latestOperationalLog?.code ? { code: latestOperationalLog.code } : {}),
    },
  } : undefined)
  const healthDetails = healthDiagnostic.details
  const healthMessage = localizeIntegrationHealthMessage(healthDiagnostic.message, healthDiagnostic.details, t)
  const healthDetailEntries = Object.entries(healthDetails)
  const resolvedIntegration = detail?.integration ?? null
  const resolvedState = detail?.state ?? null
  const displayHealthStatus =
    latestHealthResult?.status ?? detail?.healthStatus ?? resolvedState?.lastHealthStatus ?? 'unconfigured'

  const healthStatusTranslation = displayHealthStatus === 'unhealthy' && integration?.id !== 'gateway_stripe'
    ? 'genericUnhealthy'
    : displayHealthStatus
  const healthStatusDescription = displayHealthStatus && displayHealthStatus !== 'unconfigured'
    ? t(
      `integrations.detail.health.meaning.${healthStatusTranslation}`,
      displayHealthStatus === 'healthy'
        ? 'The provider responded successfully using the current credentials.'
        : displayHealthStatus === 'degraded'
          ? 'The provider responded, but reported warnings or limited functionality.'
          : integration?.id === 'gateway_stripe'
            ? 'Stripe rejected the last check. This usually means the secret key is invalid, missing required permissions, revoked, or Stripe was temporarily unavailable.'
            : 'The last check failed. This usually means invalid credentials, missing permissions, or a provider outage.',
    )
    : displayHealthStatus === 'unconfigured'
      ? t(
        'integrations.detail.health.meaning.unconfigured',
        'Credentials or a health check are not configured, or the integration has not been probed yet.',
      )
      : null

  const CategoryIcon = resolvedIntegration?.category ? CATEGORY_ICONS[resolvedIntegration.category] : null
  const HealthStatusIcon = HEALTH_STATUS_ICONS[displayHealthStatus] ?? null
  const prioritizedInjectedTabs = resolvedIntegration?.id === 'sync_akeneo'
    ? [...injectedTabs].sort((left, right) => {
      const leftPriority = isAkeneoSettingsTab(left) ? 1 : 0
      const rightPriority = isAkeneoSettingsTab(right) ? 1 : 0
      if (leftPriority !== rightPriority) return rightPriority - leftPriority
      return 0
    })
    : injectedTabs
  const leadingInjectedTab = resolvedIntegration?.id === 'sync_akeneo'
    ? prioritizedInjectedTabs.find(isAkeneoSettingsTab) ?? null
    : null
  const trailingInjectedTabs = leadingInjectedTab
    ? prioritizedInjectedTabs.filter((tab) => tab.id !== leadingInjectedTab.id)
    : prioritizedInjectedTabs
  const hiddenBuiltInTabs = new Set(resolvedIntegration?.detailPage?.hiddenTabs ?? [])
  const showCredentialsTab = !hiddenBuiltInTabs.has('credentials')
  const showVersionTab = hasVersions && !hiddenBuiltInTabs.has('version')
  const showDataSyncScheduleTab = hasDataSyncScheduleTab && !hiddenBuiltInTabs.has('data-sync-schedule')
  const showHealthTab = !hiddenBuiltInTabs.has('health')
  const showLogsTab = !hiddenBuiltInTabs.has('logs')
  const visibleTabIds = [
    ...(showCredentialsTab ? ['credentials'] : []),
    ...(leadingInjectedTab ? [leadingInjectedTab.id] : []),
    ...(showVersionTab ? ['version'] : []),
    ...(showDataSyncScheduleTab ? ['data-sync-schedule'] : []),
    ...(showHealthTab ? ['health'] : []),
    ...(showLogsTab ? ['logs'] : []),
    ...trailingInjectedTabs.map((tab) => tab.id),
  ] satisfies IntegrationDetailTab[]
  const StateIcon = resolvedState?.isEnabled ? CheckCircle2 : XCircle
  const stateBadgeClass = resolvedState?.isEnabled
    ? 'border-status-success-border bg-status-success-bg text-status-success-text'
    : 'border-status-neutral-border bg-status-neutral-bg text-status-neutral-text'

  const oauthGrantReconnectHref = resolvedIntegration
    ? resolveOAuthGrantReconnectHref({
      integrationId: resolvedIntegration.id,
      connectTabId: resolvedIntegration.detailPage?.connectTabId,
      visibleTabIds,
      canManageCredentials,
    })
    : null

  const showCredentialActions = showCredentialsTab
    && activeTab === 'credentials'
    && credentialFormFields.length > 0
    && canManageCredentials
    && credentialsReadState !== 'unavailable'

  React.useEffect(() => {
    setActiveTab(resolveRequestedIntegrationDetailTab(searchParams?.get('tab'), visibleTabIds))
  }, [searchParams, visibleTabIds])

  const handleTabChange = React.useCallback((nextValue: string) => {
    const nextTab = resolveRequestedIntegrationDetailTab(nextValue, visibleTabIds)
    setActiveTab(nextTab)
    if (!integrationId) return
    const basePath = `/backend/integrations/${encodeURIComponent(integrationId)}`
    const params = new URLSearchParams(searchParams?.toString() ?? '')
    if (nextTab === 'credentials') params.delete('tab')
    else params.set('tab', nextTab)
    const query = params.toString()
    router.replace(query ? `${basePath}?${query}` : basePath)
  }, [integrationId, router, searchParams, visibleTabIds])

  React.useEffect(() => {
    if (!runIdFromUrl) {
      setActiveRunDetail(null)
      setActiveRunRefreshedAt(null)
      return
    }
    if (activeTab !== 'logs' && activeTab !== 'health') return

    let cancelled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const poll = async () => {
      const detail = await refreshRunActivity()
      if (cancelled) return

      const status = detail?.status ?? null
      if (status === 'pending' || status === 'running') {
        timeoutId = setTimeout(() => {
          void poll()
        }, 4_000)
      }
    }

    void poll()

    return () => {
      cancelled = true
      if (timeoutId) clearTimeout(timeoutId)
    }
  }, [activeTab, refreshRunActivity, runIdFromUrl])

  if (isLoading) return <Page><PageBody><LoadingMessage label={t('integrations.detail.title')} /></PageBody></Page>
  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('integrations.detail.notFound', 'Integration not found.')}
            backHref="/backend/integrations"
            backLabel={t('integrations.detail.backToList', 'Back to integrations')}
          />
        </PageBody>
      </Page>
    )
  }
  if (error || !detail || !resolvedIntegration || !resolvedState) {
    return <Page><PageBody><ErrorMessage label={error ?? t('integrations.detail.loadError')} /></PageBody></Page>
  }

  return (
    <Page>
      <PageBody className="space-y-6">
        <FormHeader
          backHref="/backend/integrations"
        title={resolvedIntegration.title}
        titleHeadingLevel={1}
          actions={{
            cancelHref: showCredentialActions ? '/backend/integrations' : undefined,
            submit: showCredentialActions
              ? {
                formId: credentialsFormId,
                pending: isSavingCredentials,
                label: t('integrations.detail.credentials.save', 'Save credentials'),
                pendingLabel: t('ui.forms.status.saving', 'Saving...'),
              }
              : undefined,
          }}
        />

        <OAuthGrantReauthBanner
          status={detail.oauthGrant?.status}
          integrationTitle={resolvedIntegration.title}
          reconnectHref={oauthGrantReconnectHref}
          canManageCredentials={canManageCredentials}
          isAccessLoading={isLoadingCredentialsAccess}
        />

        <div className="space-y-2">
          {resolvedIntegration.description ? (
            <p className="text-sm text-muted-foreground">{t(`${resolvedIntegration.id}.description`, resolvedIntegration.description)}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-4 text-sm text-muted-foreground">
            {resolvedIntegration.category ? (
              <div className="flex items-center gap-2">
                {CategoryIcon ? <CategoryIcon className="h-4 w-4" /> : null}
                <span>{t(`integrations.marketplace.categories.${resolvedIntegration.category}`, formatTypeLabel(resolvedIntegration.category))}</span>
              </div>
            ) : null}
            {resolvedIntegration.hub ? (
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground/80">
                  {t('integrations.detail.hub.label', 'Hub')}
                </span>
                <span>{t(`integrations.hubs.${resolvedIntegration.hub}`, formatTypeLabel(resolvedIntegration.hub))}</span>
              </div>
            ) : null}
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('integrations.detail.analytics.title')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>
                {t('integrations.detail.analytics.totalEvents', { count: detail.analytics.totalCount })}
              </p>
              <p>
                {t('integrations.detail.analytics.errorRate', {
                  rate: `${Math.round(detail.analytics.errorRate * 1000) / 10}%`,
                })}
              </p>
              <p>
                {detail.analytics.lastActivityAt
                  ? `${t('integrations.detail.analytics.lastActivity')}: ${new Date(detail.analytics.lastActivityAt).toLocaleString()}`
                  : t('integrations.detail.analytics.never')}
              </p>
            </div>
            <DetailLogSparkline counts={detail.analytics.dailyCounts} />
          </CardContent>
        </Card>

        <section className="rounded-lg border bg-card p-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-2">
              <p className="text-overline uppercase tracking-wide text-muted-foreground">
                {t('integrations.detail.state.label', 'State')}
              </p>
              <Badge variant="outline" className={cn('gap-1.5 rounded-full px-3 py-1 text-xs font-medium', stateBadgeClass)}>
                <StateIcon className="h-3.5 w-3.5" />
                {resolvedState.isEnabled
                  ? t('integrations.detail.state.enabled', 'Enabled')
                  : t('integrations.detail.state.disabled', 'Disabled')}
              </Badge>
            </div>
            <Switch
              checked={resolvedState.isEnabled}
              disabled={!canEditState}
              onCheckedChange={(checked) => void handleToggleState(checked)}
            />
          </div>
        </section>

        {stateRefresh === 'failed' ? (
          <section className="flex items-center gap-2">
            <ErrorMessage label={t('integrations.detail.loadError')} />
            <Button type="button" variant="outline" size="sm" onClick={() => void refreshHealthSnapshot()}>
              {t('integrations.detail.runActivity.refresh')}
            </Button>
          </section>
        ) : null}

        {stackedDetailWidgets.length > 0 ? (
          <section className="space-y-4">
            <InjectionSpot
              spotId={detailWidgetSpotId}
              context={injectionContext}
              data={detail}
              onDataChange={(next) => setDetail(next as IntegrationDetail)}
              widgetsOverride={stackedDetailWidgets}
            />
          </section>
        ) : null}

        {groupedDetailWidgets.length > 0 ? (
          <section className="grid gap-4 lg:grid-cols-2">
            {groupedDetailWidgets.map((widget) => (
              <Card
                key={widget.widgetId}
                className={widget.placement?.column === 2 ? 'lg:col-start-2' : undefined}
              >
                <CardHeader>
                  <CardTitle>
                    {widget.placement?.groupLabel
                      ? t(widget.placement.groupLabel, widget.module.metadata.title)
                      : widget.module.metadata.title}
                  </CardTitle>
                  {widget.placement?.groupDescription ? (
                    <p className="text-sm text-muted-foreground">
                      {widget.placement.groupDescription}
                    </p>
                  ) : null}
                </CardHeader>
                <CardContent>
                  <widget.module.Widget
                    context={injectionContext}
                    data={detail}
                    onDataChange={(next) => setDetail(next as IntegrationDetail)}
                  />
                </CardContent>
              </Card>
            ))}
          </section>
        ) : null}

        <Tabs value={activeTab} onValueChange={handleTabChange} variant="underline" className="space-y-5">
          <TabsList className="w-full overflow-x-auto">
            {showCredentialsTab ? (
              <TabsTrigger value="credentials" leading={<Key className="h-4 w-4" />}>
                {t('integrations.detail.tabs.credentials')}
              </TabsTrigger>
            ) : null}
            {leadingInjectedTab ? (
              <TabsTrigger value={leadingInjectedTab.id} leading={<Settings className="h-4 w-4" />}>
                {leadingInjectedTab.label}
              </TabsTrigger>
            ) : null}
            {showVersionTab ? (
              <TabsTrigger value="version" leading={<RefreshCw className="h-4 w-4" />}>
                {t('integrations.detail.tabs.version')}
              </TabsTrigger>
            ) : null}
            {showDataSyncScheduleTab ? (
              <TabsTrigger value="data-sync-schedule" leading={<Calendar className="h-4 w-4" />}>
                {t('data_sync.integrationTab.title', 'Sync schedules')}
              </TabsTrigger>
            ) : null}
            {showHealthTab ? (
              <TabsTrigger value="health" leading={<Activity className="h-4 w-4" />}>
                {t('integrations.detail.tabs.health')}
              </TabsTrigger>
            ) : null}
            {showLogsTab ? (
              <TabsTrigger value="logs" leading={<FileText className="h-4 w-4" />}>
                {t('integrations.detail.tabs.logs')}
              </TabsTrigger>
            ) : null}
            {trailingInjectedTabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} leading={<Settings className="h-4 w-4" />}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          {showCredentialsTab ? (
            <CredentialsPanel>
              <section className="space-y-4 rounded-lg border bg-card p-6">
                {detail.bundle ? (
                  <div className="rounded-lg border border-status-info-border bg-status-info-bg p-3 text-sm text-status-info-text">
                    {t('integrations.detail.credentials.bundleShared', { bundle: detail.bundle.title })}
                  </div>
                ) : null}
                {credentialFormFields.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t('integrations.detail.credentials.notConfigured')}
                  </p>
                ) : isLoadingCredentialsAccess ? (
                  <div className="flex justify-center py-8"><Spinner /></div>
                ) : !canManageCredentials ? (
                  <EmptyState
                    size="sm"
                    icon={<Key className="h-8 w-8" aria-hidden="true" />}
                    title={t('integrations.detail.credentials.noPermission', 'You do not have permission to manage credentials for this integration.')}
                  />
                ) : credentialsReadState === 'unavailable' && loadedCredentialsId !== integrationId ? (
                  <CredentialsReadStateBanner state={credentialsReadState} />
                ) : (
                  <>
                    <CredentialsReadStateBanner state={credentialsReadState} />
                    <CrudForm<Record<string, unknown>>
                      key={`${resolvedIntegration.id}:${credentialsFormKey}`}
                      formId={credentialsFormId}
                      entityId="integrations.integration"
                      schema={credentialSchema}
                      fields={credentialFormFields}
                      initialValues={credentialFormValues}
                      onSubmit={handleSaveCredentials}
                      readOnly={isSavingCredentials}
                      readOnlyDisplay="fields"
                      embedded
                      hideFooterActions
                    />
                  </>
                )}
              </section>
            </CredentialsPanel>
          ) : null}

          {showVersionTab ? (
            <TabsContent value="version" className="mt-0 space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>{t('integrations.detail.version.select')}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {resolvedIntegration.apiVersions?.map((version) => {
                    const stableVersion = resolvedIntegration.apiVersions?.find((item) => item.status === 'stable')?.id
                    const isSelected = (resolvedState.apiVersion ?? stableVersion) === version.id
                    return (
                      <div
                        key={version.id}
                        className={`flex items-center justify-between rounded-lg border p-3 transition-colors ${canEditState ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'} ${isSelected ? 'border-primary bg-primary/5' : canEditState ? 'hover:bg-muted/50' : ''}`}
                        onClick={() => {
                          if (canEditState) void handleVersionChange(version.id)
                        }}
                        aria-disabled={!canEditState}
                      >
                        <div>
                          <span className="text-sm font-medium">{version.label ?? version.id}</span>
                          <Badge
                            variant={version.status === 'stable' ? 'default' : version.status === 'deprecated' ? 'destructive' : 'secondary'}
                            className="ml-2"
                          >
                            {t(`integrations.detail.version.${version.status}`)}
                          </Badge>
                          {version.status === 'deprecated' && version.sunsetAt ? (
                            <span className="ml-2 text-xs text-muted-foreground">
                              {t('integrations.detail.version.sunsetAt', { date: new Date(version.sunsetAt).toLocaleDateString() })}
                            </span>
                          ) : null}
                        </div>
                        {isSelected ? <Badge variant="outline">{t('integrations.detail.version.current')}</Badge> : null}
                      </div>
                    )
                  })}
                </CardContent>
              </Card>
            </TabsContent>
          ) : null}

          {showDataSyncScheduleTab ? (
            <TabsContent value="data-sync-schedule" className="mt-0">
              <IntegrationScheduleTab
                integrationId={resolvedIntegration.id}
                hasCredentials={detail.hasCredentials}
                isEnabled={resolvedState.isEnabled}
              />
            </TabsContent>
          ) : null}

          {showHealthTab ? (
            <TabsContent value="health" className="mt-0 space-y-4">
              <RunActivityStrip
                run={activeRunDetail}
                refreshedAt={activeRunRefreshedAt}
                isRefreshing={isRefreshingRunActivity}
                onRefresh={() => void refreshRunActivity({ showLoading: true })}
                t={t}
              />
              <Card className="gap-4 py-4">
                <CardHeader className="px-5">
                  <div className="flex items-center justify-between">
                    <CardTitle>{t('integrations.detail.health.title')}</CardTitle>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void refreshRunActivity({ showLoading: true })}
                        disabled={isRefreshingRunActivity || !runIdFromUrl}
                      >
                        {isRefreshingRunActivity ? <Spinner className="mr-2 h-4 w-4" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                        {t('integrations.detail.runActivity.refresh', 'Refresh')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleHealthCheck()}
                        disabled={isCheckingHealth || isUpdatingState || !canManageIntegration}
                      >
                        {isCheckingHealth ? <Spinner className="mr-2 h-4 w-4" /> : <Zap className="mr-2 h-4 w-4" />}
                        {isCheckingHealth ? t('integrations.detail.health.checking') : t('integrations.detail.health.check')}
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 px-5">
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/20 px-4 py-3">
                    {displayHealthStatus ? (
                      <Badge className={`gap-1.5 ${HEALTH_STATUS_STYLES[displayHealthStatus] ?? ''}`}>
                        {HealthStatusIcon ? <HealthStatusIcon className="h-3.5 w-3.5" /> : null}
                        {t(`integrations.detail.health.${displayHealthStatus}`)}
                      </Badge>
                    ) : (
                      <div className="flex items-center gap-2 text-sm text-muted-foreground">
                        <AlertTriangle className="h-4 w-4" />
                        <span>{t('integrations.detail.health.unknown')}</span>
                      </div>
                    )}
                    {healthStatusDescription ? (
                      <p className="min-w-0 flex-1 text-sm text-muted-foreground">{healthStatusDescription}</p>
                    ) : null}
                    <p className="text-xs text-muted-foreground md:ml-auto">
                      {resolvedState.lastHealthCheckedAt
                        ? t('integrations.detail.health.lastChecked', { date: new Date(resolvedState.lastHealthCheckedAt).toLocaleString() })
                        : t('integrations.detail.health.neverChecked')
                      }
                    </p>
                  </div>
                  {healthMessage || healthDetailEntries.length > 0 ? (
                    <div className={`grid gap-3 ${healthMessage && healthDetailEntries.length > 0 ? 'xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]' : ''}`}>
                      {healthMessage ? (
                        <div className="rounded-lg border px-4 py-3">
                          <p className="text-overline font-medium uppercase tracking-widest text-muted-foreground">
                            {t('integrations.detail.health.lastResult', 'Last result')}
                          </p>
                          <p className="mt-1.5 text-sm">{healthMessage}</p>
                        </div>
                      ) : null}
                      {healthDetailEntries.length > 0 ? (
                        <div className="rounded-lg border px-4 py-3">
                          <p className="text-overline font-medium uppercase tracking-widest text-muted-foreground">
                            {t('integrations.detail.health.details', 'Details')}
                          </p>
                          <dl className="mt-2 grid gap-x-6 gap-y-2 sm:grid-cols-2">
                            {healthDetailEntries.map(([key, value]) => (
                              <div key={key}>
                                <dt className="text-xs font-medium text-muted-foreground">
                                  {t(`integrations.detail.health.detailLabels.${key}`, formatLogDetailLabel(key))}
                                </dt>
                                <dd className="mt-0.5 text-sm">{formatHealthValue(value)}</dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            </TabsContent>
          ) : null}

          {showLogsTab ? (
            <TabsContent value="logs" className="mt-0 space-y-4">
            {!isLoadingCredentialsAccess && !canManageIntegration ? (
              <EmptyState
                size="sm"
                icon={<FileText className="h-8 w-8" aria-hidden="true" />}
                title={t('integrations.detail.logs.noPermission', 'You do not have permission to view the logs of this integration.')}
              />
            ) : (
            <>
            <RunActivityStrip
              run={activeRunDetail}
              refreshedAt={activeRunRefreshedAt}
              isRefreshing={isRefreshingRunActivity}
              onRefresh={() => void refreshRunActivity({ showLoading: true })}
              t={t}
            />
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex">
                <Select
                  value={logLevel || undefined}
                  onValueChange={(value) => setLogLevel(value ?? '')}
                >
                  <SelectTrigger size="lg" className="min-w-40">
                    <SelectValue placeholder={t('integrations.detail.logs.level.all')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="info">{t('integrations.detail.logs.level.info')}</SelectItem>
                    <SelectItem value="warn">{t('integrations.detail.logs.level.warn')}</SelectItem>
                    <SelectItem value="error">{t('integrations.detail.logs.level.error')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void refreshRunActivity({ showLoading: true })}
                disabled={isRefreshingRunActivity || !runIdFromUrl}
              >
                {isRefreshingRunActivity ? <Spinner className="mr-2 h-4 w-4" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                {t('integrations.detail.runActivity.refresh', 'Refresh')}
              </Button>
            </div>
            {isLoadingLogs ? (
              <div className="flex justify-center py-8"><Spinner /></div>
            ) : (
              <LogList
                entries={logs.map<LogListEntry>((log) => {
                  const metadataEntries = [
                    ['Time', new Date(log.createdAt).toLocaleString()],
                    ['Level', log.level],
                    ['Code', log.code ?? null],
                    ['Run ID', log.runId ?? null],
                    ['Entity Type', log.scopeEntityType ?? null],
                    ['Entity ID', log.scopeEntityId ?? null],
                  ].filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0)
                  const { inlineEntries, nestedEntries } = splitLogPayload(log.payload)

                  return {
                    id: log.id,
                    time: new Date(log.createdAt).toLocaleString(),
                    level: log.level,
                    message: log.message,
                    body: (
                      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
                        <div className="space-y-4">
                          <section className="space-y-3">
                            <div>
                              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('integrations.detail.logs.details.summary', 'Summary')}
                              </p>
                              <p className="mt-1 text-sm font-medium">{log.message}</p>
                            </div>
                            {metadataEntries.length > 0 ? (
                              <dl className="grid gap-3 sm:grid-cols-2">
                                {metadataEntries.map(([label, value]) => (
                                  <div key={label} className="rounded-md border bg-muted/30 px-3 py-2">
                                    <dt className="text-overline font-medium uppercase tracking-wide text-muted-foreground">
                                      {label}
                                    </dt>
                                    <dd className="mt-1 break-all text-sm">{value}</dd>
                                  </div>
                                ))}
                              </dl>
                            ) : null}
                          </section>

                          {inlineEntries.length > 0 ? (
                            <section className="space-y-3">
                              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('integrations.detail.logs.details.fields', 'Fields')}
                              </p>
                              <dl className="grid gap-3 sm:grid-cols-2">
                                {inlineEntries.map(([key, value]) => (
                                  <div key={key} className="rounded-md border bg-muted/30 px-3 py-2">
                                    <dt className="text-overline font-medium uppercase tracking-wide text-muted-foreground">
                                      {formatLogDetailLabel(key)}
                                    </dt>
                                    <dd className="mt-1 break-words text-sm">
                                      {formatLogPrimitiveValue(value)}
                                    </dd>
                                  </div>
                                ))}
                              </dl>
                            </section>
                          ) : null}
                        </div>

                        <div className="space-y-3">
                          {nestedEntries.map(([key, value]) => (
                            <JsonDisplay
                              key={key}
                              data={value}
                              title={formatLogDetailLabel(key)}
                              defaultExpanded
                              maxInitialDepth={1}
                              theme="dark"
                              maxHeight="16rem"
                              className="p-4"
                            />
                          ))}
                          {log.payload && nestedEntries.length === 0 ? (
                            <JsonDisplay
                              data={log.payload}
                              title={t('integrations.detail.logs.details.payload', 'Payload')}
                              defaultExpanded
                              maxInitialDepth={1}
                              theme="dark"
                              maxHeight="16rem"
                              className="p-4"
                            />
                          ) : null}
                          {!log.payload ? (
                            <EmptyState
                              size="sm"
                              icon={<FileX className="h-8 w-8" aria-hidden="true" />}
                              title={t('integrations.detail.logs.details.noPayload', 'No structured payload was stored for this log entry.')}
                            />
                          ) : null}
                        </div>
                      </div>
                    ),
                  }
                })}
                emptyMessage={t('integrations.detail.logs.empty')}
              />
            )}
            </>
            )}
            </TabsContent>
          ) : null}

          {injectedTabs.map((tab) => (
            <TabsContent key={tab.id} value={tab.id} className="mt-0 space-y-4">
              <InjectionSpot
                spotId={detailWidgetSpotId}
                context={injectionContext}
                data={detail}
                onDataChange={(next) => setDetail(next as IntegrationDetail)}
                widgetsOverride={tab.widgets}
              />
            </TabsContent>
          ))}
        </Tabs>
      </PageBody>
    </Page>
  )
}
