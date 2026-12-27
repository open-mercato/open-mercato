'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { ConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@open-mercato/ui/primitives/tabs'
import { Check, Plus } from 'lucide-react'

// Types
type EmbeddingProviderId = 'openai' | 'google' | 'mistral' | 'cohere' | 'bedrock' | 'ollama'

type EmbeddingProviderConfig = {
  providerId: EmbeddingProviderId
  model: string
  dimension: number
  outputDimensionality?: number
  baseUrl?: string
  updatedAt: string
}

type EmbeddingModelInfo = {
  id: string
  name: string
  dimension: number
  configurableDimension?: boolean
  minDimension?: number
  maxDimension?: number
}

type EmbeddingProviderInfo = {
  name: string
  envKeyRequired: string
  defaultModel: string
  models: EmbeddingModelInfo[]
}

type EmbeddingSettings = {
  openaiConfigured: boolean
  autoIndexingEnabled: boolean
  autoIndexingLocked: boolean
  lockReason: string | null
  embeddingConfig: EmbeddingProviderConfig | null
  embeddingConfigSource?: 'tenant' | 'instance' | 'env'
  configuredProviders: EmbeddingProviderId[]
  providerAvailability?: { providerId: EmbeddingProviderId; available: boolean; reason?: string; models?: number }[]
  indexedDimension: number | null
  reindexRequired: boolean
  documentCount: number | null
}

type EmbeddingSettingsResponse = {
  settings?: EmbeddingSettings
  error?: string
}

type VectorDriverId = 'pgvector' | 'qdrant' | 'chromadb'

type VectorDriverEnvVar = {
  name: string
  set: boolean
  hint: string
}

type VectorDriverStatus = {
  id: VectorDriverId
  name: string
  configured: boolean
  implemented: boolean
  available?: boolean | null
  unavailableReason?: string | null
  envVars: VectorDriverEnvVar[]
}

type VectorStoreCapabilities = {
  indexDocFilter: boolean
  accessTerms: boolean
  list: boolean
  count: boolean
  purge: boolean
  removeOrphans: boolean
  tableDimension: boolean
  deleteForPrivacy: boolean
}

type VectorStoreActiveDescriptor = {
  id: string
  label: string
  status: 'checking' | 'ready' | 'unavailable'
  reasonCode: string | null
  capabilities: VectorStoreCapabilities
}

type VectorStoreRegisteredDescriptor = {
  id: string
  label: string
  driverId: VectorDriverId
  packageName: string
  configured: boolean
  qualified: boolean
  status: 'checking' | 'ready' | 'unavailable'
  reasonCode: string | null
  capabilities: VectorStoreCapabilities
  envVars: Array<{ name: string; set: boolean; hint: string; required?: boolean }>
}

type VectorStoreConfigResponse = {
  currentDriver: VectorDriverId
  configured: boolean
  drivers: VectorDriverStatus[]
  activeStore?: VectorStoreActiveDescriptor
  registeredStores?: VectorStoreRegisteredDescriptor[]
}

type ReindexLock = {
  type: 'fulltext' | 'vector'
  action: string
  startedAt: string
  elapsedMinutes: number
}

type ActivityLog = {
  id: string
  source: string
  handler: string
  level: 'info' | 'error' | 'warn'
  entityType: string | null
  recordId: string | null
  message: string
  details: unknown
  occurredAt: string
}

const EMBEDDING_PROVIDERS: Record<EmbeddingProviderId, EmbeddingProviderInfo> = {
  openai: {
    name: 'OpenAI',
    envKeyRequired: 'OPENAI_API_KEY',
    defaultModel: 'text-embedding-3-small',
    models: [
      { id: 'text-embedding-3-small', name: 'text-embedding-3-small', dimension: 1536 },
      { id: 'text-embedding-3-large', name: 'text-embedding-3-large', dimension: 3072, configurableDimension: true, minDimension: 256, maxDimension: 3072 },
      { id: 'text-embedding-ada-002', name: 'text-embedding-ada-002', dimension: 1536 },
    ],
  },
  google: {
    name: 'Google Generative AI',
    envKeyRequired: 'GOOGLE_GENERATIVE_AI_API_KEY',
    defaultModel: 'text-embedding-004',
    models: [
      { id: 'text-embedding-004', name: 'text-embedding-004', dimension: 768, configurableDimension: true, minDimension: 1, maxDimension: 768 },
      { id: 'embedding-001', name: 'embedding-001', dimension: 768 },
    ],
  },
  mistral: {
    name: 'Mistral',
    envKeyRequired: 'MISTRAL_API_KEY',
    defaultModel: 'mistral-embed',
    models: [
      { id: 'mistral-embed', name: 'mistral-embed', dimension: 1024 },
    ],
  },
  cohere: {
    name: 'Cohere',
    envKeyRequired: 'COHERE_API_KEY',
    defaultModel: 'embed-english-v3.0',
    models: [
      { id: 'embed-english-v3.0', name: 'embed-english-v3.0', dimension: 1024 },
      { id: 'embed-multilingual-v3.0', name: 'embed-multilingual-v3.0', dimension: 1024 },
      { id: 'embed-english-light-v3.0', name: 'embed-english-light-v3.0', dimension: 384 },
      { id: 'embed-multilingual-light-v3.0', name: 'embed-multilingual-light-v3.0', dimension: 384 },
    ],
  },
  bedrock: {
    name: 'Amazon Bedrock',
    envKeyRequired: 'AWS_ACCESS_KEY_ID',
    defaultModel: 'amazon.titan-embed-text-v2:0',
    models: [
      { id: 'amazon.titan-embed-text-v2:0', name: 'Titan Embed Text v2', dimension: 1024, configurableDimension: true, minDimension: 256, maxDimension: 1024 },
      { id: 'amazon.titan-embed-text-v1', name: 'Titan Embed Text v1', dimension: 1536 },
      { id: 'cohere.embed-english-v3', name: 'Cohere Embed English v3', dimension: 1024 },
      { id: 'cohere.embed-multilingual-v3', name: 'Cohere Embed Multilingual v3', dimension: 1024 },
    ],
  },
  ollama: {
    name: 'Ollama (Local)',
    envKeyRequired: 'OLLAMA_BASE_URL',
    defaultModel: 'nomic-embed-text',
    models: [
      { id: 'nomic-embed-text', name: 'nomic-embed-text', dimension: 768 },
      { id: 'mxbai-embed-large', name: 'mxbai-embed-large', dimension: 1024 },
      { id: 'all-minilm', name: 'all-minilm', dimension: 384 },
      { id: 'snowflake-arctic-embed', name: 'snowflake-arctic-embed', dimension: 1024 },
    ],
  },
}

export type VectorSearchSectionProps = {
  embeddingSettings: EmbeddingSettings | null
  embeddingLoading: boolean
  embeddingError?: string | null
  vectorStoreConfig: VectorStoreConfigResponse | null
  vectorStoreConfigLoading: boolean
  vectorReindexLock: ReindexLock | null
  onEmbeddingSettingsUpdate: (settings: EmbeddingSettings) => void
  onRefreshEmbeddings: () => Promise<void>
}

function flashRequestError(err: unknown, fallbackMessage: string) {
  const message = err instanceof Error && err.message.trim() ? err.message : fallbackMessage
  flash(message, 'error')
}

export function VectorSearchSection({
  embeddingSettings,
  embeddingLoading,
  embeddingError,
  vectorStoreConfig,
  vectorStoreConfigLoading,
  vectorReindexLock,
  onEmbeddingSettingsUpdate,
  onRefreshEmbeddings,
}: VectorSearchSectionProps) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'search.embedding_config',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const [embeddingSaving, setEmbeddingSaving] = React.useState(false)
  const autoIndexingPreviousRef = React.useRef<boolean>(true)

  // Staged embedding selection
  const [selectedProvider, setSelectedProvider] = React.useState<EmbeddingProviderId | null>(null)
  const [selectedModel, setSelectedModel] = React.useState<string | null>(null)
  const [customModelName, setCustomModelName] = React.useState<string>('')
  const [customDimension, setCustomDimension] = React.useState<number>(768)
  const [ollamaBaseUrlDraft, setOllamaBaseUrlDraft] = React.useState<string | null>(null)
  const embeddingVersionRef = React.useRef<string | null>(null)
  const captureEmbeddingVersion = () => {
    if (embeddingVersionRef.current !== null) return
    embeddingVersionRef.current = embeddingSettings?.embeddingConfigSource === 'env'
      ? '1970-01-01T00:00:00.000Z'
      : embeddingSettings?.embeddingConfig?.updatedAt ?? '1970-01-01T00:00:00.000Z'
  }

  const [pendingEmbeddingConfig, setPendingEmbeddingConfig] = React.useState<EmbeddingProviderConfig | null>(null)
  const [showEmbeddingConfirmDialog, setShowEmbeddingConfirmDialog] = React.useState(false)
  const embeddingApplyButtonRef = React.useRef<HTMLButtonElement>(null)

  // Vector reindex state
  const [vectorReindexing, setVectorReindexing] = React.useState(false)
  const [showVectorReindexDialog, setShowVectorReindexDialog] = React.useState(false)

  // Activity logs state
  const [activityLogs, setActivityLogs] = React.useState<ActivityLog[]>([])
  const [activityLoading, setActivityLoading] = React.useState(true)

  // Fetch activity logs
  const fetchActivityLogs = React.useCallback(async () => {
    setActivityLoading(true)
    try {
      const call = await apiCall<{ logs?: ActivityLog[]; errors?: ActivityLog[] }>('/api/query_index/status', {
        headers: { 'x-om-forbidden-redirect': '0' },
      })
      const body = call.result
      if (call.ok && body) {
        const allLogs: ActivityLog[] = []
        if (body.logs) {
          allLogs.push(...body.logs)
        }
        if (body.errors) {
          allLogs.push(...body.errors.map(err => ({ ...err, level: 'error' as const })))
        }
        // Filter for vector-related logs
        const vectorLogs = allLogs.filter(log => {
          const lowerSource = log.source?.toLowerCase() ?? ''
          const lowerMessage = log.message?.toLowerCase() ?? ''
          const lowerHandler = log.handler?.toLowerCase() ?? ''
          return lowerSource.includes('vector') || lowerMessage.includes('vector') ||
            lowerMessage.includes('embedding') || lowerHandler.includes('vector')
        })
        vectorLogs.sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())
        setActivityLogs(vectorLogs.slice(0, 50))
      }
    } catch {
      // Silently fail
    } finally {
      setActivityLoading(false)
    }
  }, [])

  React.useEffect(() => {
    fetchActivityLogs()
  }, [fetchActivityLogs])

  useAppEvent('progress.job.updated', () => {
    void fetchActivityLogs()
  }, [fetchActivityLogs])

  useAppEvent('progress.job.completed', () => {
    void fetchActivityLogs()
  }, [fetchActivityLogs])

  useAppEvent(BRIDGE_RECONNECTED_EVENT_ID, () => {
    void fetchActivityLogs()
  }, [fetchActivityLogs])

  // Update auto-indexing
  const updateAutoIndexing = React.useCallback(async (nextValue: boolean) => {
    autoIndexingPreviousRef.current = embeddingSettings?.autoIndexingEnabled ?? true
    if (embeddingSettings) {
      onEmbeddingSettingsUpdate({ ...embeddingSettings, autoIndexingEnabled: nextValue })
    }
    setEmbeddingSaving(true)
    try {
      const body = await readApiResultOrThrow<EmbeddingSettingsResponse>(
        '/api/search/embeddings',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoIndexingEnabled: nextValue }),
        },
        { errorMessage: t('search.settings.errors.saveFailed', 'Failed to save settings'), allowNullResult: true },
      )
      if (body?.settings) {
        onEmbeddingSettingsUpdate(body.settings)
        autoIndexingPreviousRef.current = body.settings.autoIndexingEnabled
      }
      flash(t('search.settings.messages.saved', 'Settings saved'), 'success')
    } catch (err) {
      flashRequestError(err, t('search.settings.errors.saveFailed', 'Failed to save settings'))
      if (embeddingSettings) {
        onEmbeddingSettingsUpdate({ ...embeddingSettings, autoIndexingEnabled: autoIndexingPreviousRef.current })
      }
    } finally {
      setEmbeddingSaving(false)
    }
  }, [embeddingSettings, onEmbeddingSettingsUpdate, t])

  // Provider handlers
  const handleProviderChange = (providerId: EmbeddingProviderId) => {
    captureEmbeddingVersion()
    setSelectedProvider(providerId === embeddingSettings?.embeddingConfig?.providerId ? null : providerId)
    setSelectedModel(null)
    setCustomModelName('')
    setCustomDimension(768)
    setOllamaBaseUrlDraft(null)
  }

  const handleModelChange = (modelId: string) => {
    captureEmbeddingVersion()
    setSelectedModel(modelId)
  }

  const handleApplyEmbeddingChanges = () => {
    const newProviderId = selectedProvider ?? embeddingSettings?.embeddingConfig?.providerId ?? 'openai'
    const newProviderInfo = EMBEDDING_PROVIDERS[newProviderId]
    const newModelId = selectedModel ?? (selectedProvider ? newProviderInfo.defaultModel : embeddingSettings?.embeddingConfig?.model ?? newProviderInfo.defaultModel)

    let modelName: string
    let dimension: number

    if (newModelId === 'custom') {
      modelName = customModelName.trim()
      dimension = customDimension
      if (!modelName) {
        flash(t('search.settings.errors.modelRequired', 'Please enter a model name'), 'error')
        return
      }
      if (dimension <= 0) {
        flash(t('search.settings.errors.dimensionRequired', 'Please enter a valid dimension'), 'error')
        return
      }
    } else {
      const newModel = newProviderInfo.models.find((m) => m.id === newModelId) ?? newProviderInfo.models[0]
      const savedConfig = embeddingSettings?.embeddingConfig
      const unchangedModel = savedConfig?.providerId === newProviderId && savedConfig.model === newModelId
      modelName = unchangedModel ? savedConfig.model : newModel.id
      dimension = unchangedModel ? savedConfig.dimension : newModel.dimension
    }

    const newConfig: EmbeddingProviderConfig = {
      providerId: newProviderId,
      model: modelName,
      dimension,
      updatedAt: new Date().toISOString(),
    }
    const savedConfig = embeddingSettings?.embeddingConfig
    if (savedConfig?.providerId === newProviderId && savedConfig.model === modelName && selectedModel !== 'custom') {
      newConfig.outputDimensionality = savedConfig.outputDimensionality
    }
    const ollamaBaseUrl = (ollamaBaseUrlDraft ?? savedOllamaBaseUrl).trim()
    if (newProviderId === 'ollama' && ollamaBaseUrl) {
      newConfig.baseUrl = ollamaBaseUrl
    }

    if (embeddingSettings?.indexedDimension || embeddingSettings?.embeddingConfig) {
      setPendingEmbeddingConfig(newConfig)
      setShowEmbeddingConfirmDialog(true)
    } else {
      applyEmbeddingConfig(newConfig)
    }
  }

  const handleCancelEmbeddingSelection = () => {
    embeddingVersionRef.current = null
    setSelectedProvider(null)
    setSelectedModel(null)
    setCustomModelName('')
    setCustomDimension(768)
    setOllamaBaseUrlDraft(null)
  }

  const applyEmbeddingConfig = async (config: EmbeddingProviderConfig) => {
    setEmbeddingSaving(true)
    setShowEmbeddingConfirmDialog(false)
    setPendingEmbeddingConfig(null)

    try {
      captureEmbeddingVersion()
      const updatedAt = embeddingVersionRef.current
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(updatedAt), () =>
          readApiResultOrThrow<EmbeddingSettingsResponse>(
            '/api/search/embeddings',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ embeddingConfig: config }),
            },
            { errorMessage: t('search.settings.errors.saveFailed', 'Failed to save settings'), allowNullResult: true },
          ),
        ),
        context: { formId: 'search.embedding_config', resourceKind: 'search.embedding_config', retryLastMutation },
        mutationPayload: { embeddingConfig: config },
      })
      setSelectedProvider(null)
      setSelectedModel(null)
      setOllamaBaseUrlDraft(null)
      embeddingVersionRef.current = null
      flash(t('search.settings.messages.providerSaved', 'Embedding provider saved'), 'success')
      await onRefreshEmbeddings()
    } catch (err) {
      if (!surfaceRecordConflict(err, t, { onRefresh: () => {
        handleCancelEmbeddingSelection()
        void onRefreshEmbeddings()
      } })) {
        flashRequestError(err, t('search.settings.errors.saveFailed', 'Failed to save settings'))
      }
    } finally {
      setEmbeddingSaving(false)
    }
  }

  const handleEmbeddingConfirmChange = () => {
    if (pendingEmbeddingConfig) {
      applyEmbeddingConfig(pendingEmbeddingConfig)
    }
  }

  const handleEmbeddingCancelChange = () => {
    setShowEmbeddingConfirmDialog(false)
    setPendingEmbeddingConfig(null)
  }

  // Vector reindex handlers
  const handleVectorReindexClick = () => {
    setShowVectorReindexDialog(true)
  }

  const handleVectorReindexConfirm = async () => {
    setShowVectorReindexDialog(false)
    setVectorReindexing(true)
    try {
      await readApiResultOrThrow<{ ok: boolean }>(
        '/api/search/embeddings/reindex',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ purgeFirst: true }),
        },
        { errorMessage: t('search.settings.errors.reindexFailed', 'Reindex failed'), allowNullResult: true },
      )
      flash(t('search.settings.messages.reindexStarted', 'Reindex started'), 'success')
      await fetchActivityLogs()
    } catch (err) {
      flashRequestError(err, t('search.settings.errors.reindexFailed', 'Reindex failed'))
    } finally {
      setVectorReindexing(false)
    }
  }

  const handleEmbeddingDialogKeyDown = useDialogKeyHandler({
    onConfirm: handleEmbeddingConfirmChange,
    onCancel: handleEmbeddingCancelChange,
    disabled: embeddingSaving,
  })

  // Computed values
  const savedProvider = embeddingSettings?.embeddingConfig?.providerId ?? 'openai'
  const savedProviderInfo = EMBEDDING_PROVIDERS[savedProvider]
  const savedModel = embeddingSettings?.embeddingConfig?.model ?? savedProviderInfo.defaultModel
  const savedDimension = embeddingSettings?.embeddingConfig?.dimension ?? savedProviderInfo.models[0]?.dimension ?? 768
  const savedOllamaBaseUrl = savedProvider === 'ollama' ? embeddingSettings?.embeddingConfig?.baseUrl ?? '' : ''

  const savedModelIsPredefined = savedProviderInfo.models.some((m) => m.id === savedModel)
  const savedCustomModel = !savedModelIsPredefined && savedModel ? { id: savedModel, name: savedModel, dimension: savedDimension } : null

  const displayProvider = selectedProvider ?? savedProvider
  const displayProviderInfo = EMBEDDING_PROVIDERS[displayProvider]
  const displayModel = selectedModel ?? (selectedProvider ? displayProviderInfo.defaultModel : savedModel)
  const isCustomModel = displayModel === 'custom'

  const displayModelIsSavedCustom = !isCustomModel && displayProvider === savedProvider && savedCustomModel && displayModel === savedCustomModel.id

  const displayModelInfo = isCustomModel
    ? null
    : displayModelIsSavedCustom
      ? savedCustomModel
      : displayProviderInfo.models.find((m) => m.id === displayModel) ?? displayProviderInfo.models[0]
  const displayDimension = isCustomModel ? customDimension : (displayModelInfo?.dimension ?? 768)

  const hasUnsavedEmbeddingChanges = (selectedProvider !== null && selectedProvider !== savedProvider) ||
    (selectedModel !== null && selectedModel !== savedModel) ||
    (selectedProvider !== null && selectedModel === null && displayProviderInfo.defaultModel !== savedModel) ||
    (isCustomModel && (customModelName.trim() !== '' || customDimension !== 768)) ||
    (displayProvider === 'ollama' && ollamaBaseUrlDraft !== null && ollamaBaseUrlDraft.trim() !== savedOllamaBaseUrl)

  const isEmbeddingConfigured = embeddingSettings?.configuredProviders?.includes(savedProvider)
  const providerOptions: EmbeddingProviderId[] = ['openai', 'google', 'mistral', 'cohere', 'bedrock', 'ollama']

  const activeDriver = vectorStoreConfig?.drivers.find((driver) => driver.id === vectorStoreConfig.currentDriver)
  const activeStore = vectorStoreConfig?.activeStore ?? null
  const activeStoreLabel = activeStore?.label ?? activeDriver?.name ?? 'PostgreSQL (pgvector)'
  const activeStoreId = activeStore?.id ?? (vectorStoreConfig?.currentDriver ? `open-mercato/${vectorStoreConfig.currentDriver}` : 'open-mercato/pgvector')
  const activeStoreStatus: 'checking' | 'ready' | 'unavailable' = activeStore?.status
    ?? (activeDriver?.available === false ? 'unavailable' : vectorStoreConfig?.configured ? 'ready' : 'unavailable')
  const isStoreUnavailable = activeStoreStatus === 'unavailable' || activeDriver?.available === false
  const storeReasonCode = activeStore?.reasonCode ?? null
  const storeUnavailableReason = activeDriver?.unavailableReason ?? storeReasonCode
  const activeStoreCanPurge = activeStore ? activeStore.capabilities.purge : true

  const getUnavailableHint = (): string => {
    if (storeReasonCode === 'pgvector_extension_missing') {
      return t(
        'search.settings.vector.storeUnavailableHint',
        'Vector indexing and semantic search are skipped until the store is reachable. Install the pgvector extension on your PostgreSQL server; the status is rechecked about once a minute.',
      )
    }
    if (storeReasonCode === 'auth_failed') {
      return t(
        'search.settings.vector.storeAuthFailedHint',
        'Authentication with the configured vector store failed. Verify the deployment credentials and restart the service.',
      )
    }
    if (storeReasonCode === 'timeout') {
      return t(
        'search.settings.vector.storeTimeoutHint',
        'The configured vector store did not respond before the readiness timeout. Check network connectivity and server health.',
      )
    }
    if (storeReasonCode === 'not_configured') {
      return t(
        'search.settings.vector.storeNotConfiguredHint',
        'Required deployment environment variables for the active vector store are not set.',
      )
    }
    if (activeStore && activeStore.id !== 'open-mercato/pgvector') {
      return t(
        'search.settings.vector.externalStoreUnavailableHint',
        'Vector indexing and semantic search are unavailable until the configured vector store is reachable. Verify the store endpoint and deployment credentials.',
      )
    }
    return t(
      'search.settings.vector.storeUnavailableHint',
      'Vector indexing and semantic search are skipped until the store is reachable. Install the pgvector extension on your PostgreSQL server; the status is rechecked about once a minute.',
    )
  }

  const storeStatusBadge = activeStoreStatus === 'ready' ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-status-success-border bg-status-success-bg px-2.5 py-0.5 text-xs font-medium text-status-success-text">
      <span className="h-1.5 w-1.5 rounded-full bg-status-success-icon" aria-hidden="true" />
      {t('search.settings.vector.statusReady', 'Ready')}
    </span>
  ) : activeStoreStatus === 'checking' ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-status-info-border bg-status-info-bg px-2.5 py-0.5 text-xs font-medium text-status-info-text">
      <Spinner size="sm" className="h-3 w-3" />
      {t('search.settings.vector.statusChecking', 'Checking')}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-status-error-border bg-status-error-bg px-2.5 py-0.5 text-xs font-medium text-status-error-text">
      <span className="h-1.5 w-1.5 rounded-full bg-status-error-icon" aria-hidden="true" />
      {t('search.settings.vector.statusUnavailable', 'Unavailable')}
    </span>
  )

  const storeUnavailableBanner = isStoreUnavailable ? (
    <div role="alert" className="p-4 rounded-md bg-status-warning-bg border border-status-warning-border">
      <div className="flex items-start gap-3">
        <svg className="h-5 w-5 text-status-warning-icon flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
        <div>
          <p className="text-sm font-medium text-status-warning-text">
            {t('search.settings.vector.storeUnavailable', 'Vector store is not available')}
          </p>
          <p className="text-xs text-status-warning-text mt-1">
            {getUnavailableHint()}
          </p>
          {storeUnavailableReason ? (
            <p className="text-xs text-status-warning-text mt-1 font-mono">{storeUnavailableReason}</p>
          ) : null}
        </div>
      </div>
    </div>
  ) : null

  const autoIndexingChecked = embeddingSettings ? embeddingSettings.autoIndexingEnabled : true
  const autoIndexingDisabled = embeddingLoading || embeddingSaving || Boolean(embeddingSettings?.autoIndexingLocked)

  return (
    <div className="min-w-0 rounded-lg border border-border bg-card p-5 shadow-sm">
      <h2 className="text-lg font-semibold mb-2">
        {t('search.settings.vector.sectionTitle', 'Vector Search')}
      </h2>
      <p className="text-sm text-muted-foreground mb-4">
        {t('search.settings.vector.sectionDescription', 'AI-powered semantic search using embeddings.')}
      </p>

      <Tabs defaultValue="configuration">
        <TabsList className="mb-4 h-auto max-w-full flex-wrap">
          <TabsTrigger value="configuration">
            {t('search.settings.tabs.configuration', 'Configuration')}
          </TabsTrigger>
          <TabsTrigger value="index">
            {t('search.settings.tabs.indexManagement', 'Index Management')}
          </TabsTrigger>
          <TabsTrigger value="activity">
            {t('search.settings.tabs.activity', 'Activity')}
          </TabsTrigger>
        </TabsList>

        {/* Configuration Tab */}
        <TabsContent value="configuration">
          {(embeddingLoading || vectorStoreConfigLoading) ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" />
              <span>{t('search.settings.loadingLabel', 'Loading settings...')}</span>
            </div>
          ) : embeddingError ? (
            <ErrorMessage
              label={embeddingError}
              action={(
                <Button type="button" variant="outline" size="sm" onClick={() => void onRefreshEmbeddings()}>
                  {t('search.settings.refreshLabel', 'Refresh')}
                </Button>
              )}
            />
          ) : (
            <div className="space-y-4">
              {storeUnavailableBanner}
              {/* Vector Store Driver Status */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">{t('search.settings.vector.store', 'Vector Store')}</h3>
                    <p className="text-xs text-muted-foreground">
                      {t('search.settings.vector.deploymentManagedHint', 'Configured at deployment via src/providers/vector.ts and VECTOR_STORE_PROVIDER.')}
                    </p>
                  </div>
                  {storeStatusBadge}
                </div>

                {/* Active Vector Store Summary */}
                <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2" data-testid="active-vector-store-card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="text-sm font-medium">{activeStoreLabel}</span>
                      <code className="rounded bg-muted px-1.5 py-0.5 text-overline font-mono text-muted-foreground">
                        {activeStoreId}
                      </code>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {t('search.settings.vector.readOnlyScope', 'Deployment-scoped (read-only)')}
                    </span>
                  </div>
                  {activeStore && (
                    <div className="flex flex-wrap items-center gap-1.5 text-overline">
                      {activeStore.capabilities.list && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                          {t('search.settings.vector.capabilities.list', 'List')}
                        </span>
                      )}
                      {activeStore.capabilities.purge && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                          {t('search.settings.vector.capabilities.purge', 'Purge')}
                        </span>
                      )}
                      {activeStore.capabilities.tableDimension && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                          {t('search.settings.vector.capabilities.dimension', 'Dimension')}
                        </span>
                      )}
                      {activeStore.capabilities.deleteForPrivacy && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                          {t('search.settings.vector.capabilities.privacyDelete', 'Privacy delete')}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="grid gap-2 sm:grid-cols-3">
                  {vectorStoreConfig?.drivers.map((driver) => {
                    const isCurrent = driver.id === vectorStoreConfig.currentDriver
                    const isReady = driver.configured && driver.implemented && driver.available !== false
                    return (
                      <div
                        key={driver.id}
                        className={`flex items-start gap-3 p-3 rounded-md border ${
                          isCurrent && isReady
                            ? 'border-status-success-border bg-status-success-bg'
                            : !driver.implemented
                              ? 'border-border bg-muted/30 opacity-60'
                              : 'border-border bg-muted/30'
                        }`}
                      >
                        <div className={`flex h-8 w-8 items-center justify-center rounded-full flex-shrink-0 ${
                          isCurrent && isReady
                            ? 'bg-status-success-bg text-status-success-icon'
                            : 'bg-muted text-muted-foreground'
                        }`}>
                          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4" />
                          </svg>
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className={`text-sm font-medium ${isCurrent && isReady ? 'text-status-success-text' : ''}`}>
                              {driver.name}
                            </p>
                            {isCurrent && (
                              <span className="text-overline px-1.5 py-0.5 rounded bg-status-success-bg text-status-success-text">
                                {t('search.settings.vector.active', 'Active')}
                              </span>
                            )}
                            {!driver.implemented && (
                              <span className="text-overline px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                {t('search.settings.vector.comingSoon', 'Coming soon')}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 space-y-0.5">
                            {driver.envVars.map((envVar) => (
                              <div key={envVar.name} className="flex items-center justify-between gap-1.5">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <div className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${envVar.set ? 'bg-status-success-icon' : 'bg-muted-foreground/40'}`} />
                                  <code className="text-overline text-muted-foreground font-mono truncate">{envVar.name}</code>
                                </div>
                                <span className="text-overline text-muted-foreground flex-shrink-0">
                                  {envVar.set
                                    ? t('search.settings.vector.envSet', 'Set')
                                    : t('search.settings.vector.envNotSet', 'Not set')}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Embedding Provider Selection */}
              <div>
                <h3 className="text-sm font-semibold mb-2">{t('search.settings.vector.providers', 'Embedding Provider')}</h3>
                <p className="text-xs text-muted-foreground mb-1">{t('search.settings.vector.providersHint', 'Select a provider to generate embeddings. Only reachable providers can be selected.')}</p>
                {embeddingSettings?.embeddingConfigSource && embeddingSettings.embeddingConfigSource !== 'tenant' && (
                  <p className="text-xs text-muted-foreground mb-3">
                    {t('search.settings.vector.inheritingDefault', 'This tenant is inheriting the instance/environment default. Saving a provider creates an override for this tenant.')}
                  </p>
                )}
                {embeddingSettings?.embeddingConfigSource === 'tenant' && (
                  <p className="text-xs text-muted-foreground mb-3">
                    {t('search.settings.vector.usingTenantConfig', 'This tenant is using its own embedding settings.')}
                  </p>
                )}
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 items-start">
                  {providerOptions.map((providerId) => {
                    const info = EMBEDDING_PROVIDERS[providerId]
                    const availability = embeddingSettings?.providerAvailability?.find((entry) => entry.providerId === providerId)
                    const isConfigured = availability
                      ? availability.available
                      : embeddingSettings?.configuredProviders?.includes(providerId)
                    const isSelected = displayProvider === providerId
                    const isCurrentlySaved = savedProvider === providerId
                    return (
                      <div
                        key={providerId}
                        className={`rounded-lg border-2 transition-all ${
                          isSelected
                            ? 'border-primary bg-primary/5 ring-1 ring-primary/20'
                            : isConfigured
                              ? 'border-border hover:border-primary/50 hover:bg-muted/50'
                              : 'cursor-not-allowed border-border bg-muted/30 opacity-50'
                        }`}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => handleProviderChange(providerId)}
                          disabled={!isConfigured || embeddingLoading || embeddingSaving}
                          aria-pressed={isSelected}
                          aria-expanded={isConfigured ? isSelected : undefined}
                          aria-controls={isSelected && isConfigured ? `provider-${providerId}-configuration` : undefined}
                          className="h-auto w-full justify-start whitespace-normal rounded-lg p-3 text-left"
                        >
                          <div className="flex w-full items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <p className={`text-sm font-medium ${isSelected ? 'text-primary' : isConfigured ? '' : 'text-muted-foreground'}`}>
                                  {info.name}
                                </p>
                                {isCurrentlySaved && isConfigured && (
                                  <span className="text-overline rounded bg-status-success-bg px-1.5 py-0.5 text-status-success-text">
                                    {t('search.settings.vector.active', 'Active')}
                                  </span>
                                )}
                              </div>
                              {isConfigured ? (
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {info.models.length} {t('search.settings.vector.modelsAvailable', 'models available')}
                                </p>
                              ) : availability?.reason ? (
                                <p className="mt-1 break-words text-xs text-status-warning-text">
                                  {availability.reason}
                                </p>
                              ) : (
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {t('search.settings.vector.setEnvVar', 'Set')} <code className="rounded bg-muted px-1 font-mono text-overline">{info.envKeyRequired}</code>
                                </p>
                              )}
                            </div>
                            <div className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full ${
                              isSelected
                                ? 'bg-primary text-primary-foreground'
                                : isConfigured
                                  ? 'bg-status-success-bg text-status-success-icon'
                                  : 'bg-muted text-muted-foreground'
                            }`}>
                              {isConfigured ? (
                                <Check className="size-3" aria-hidden="true" />
                              ) : (
                                <Plus className="size-3" aria-hidden="true" />
                              )}
                            </div>
                          </div>
                        </Button>

                        {/* Model Selection */}
                        {isSelected && isConfigured && (
                          <div
                            id={`provider-${providerId}-configuration`}
                            className="mx-3 mb-3 space-y-2 border-t border-border pt-3"
                          >
                            <div className="space-y-1">
                              <Label htmlFor={`model-${providerId}`} className="text-xs font-medium">
                                {t('search.settings.model.label', 'Model')}
                              </Label>
                              <Select
                                value={displayModel}
                                onValueChange={handleModelChange}
                                disabled={embeddingLoading || embeddingSaving}
                              >
                                <SelectTrigger id={`model-${providerId}`} size="sm">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {savedCustomModel && displayProvider === savedProvider && (
                                    <SelectItem key={savedCustomModel.id} value={savedCustomModel.id}>
                                      {savedCustomModel.name} ({savedCustomModel.dimension}d)
                                    </SelectItem>
                                  )}
                                  {displayProviderInfo.models.map((model) => (
                                    <SelectItem key={model.id} value={model.id}>
                                      {model.name} ({model.dimension}d)
                                    </SelectItem>
                                  ))}
                                  <SelectItem value="custom">{t('search.settings.model.custom', 'Custom...')}</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>

                            {providerId === 'ollama' && (
                              <div className="space-y-1">
                                <Label htmlFor="ollama-base-url" className="text-xs font-medium">
                                  {t('search.settings.ollama.baseUrl.label', 'Base URL')}
                                </Label>
                                <Input
                                  id="ollama-base-url"
                                  type="url"
                                  size="sm"
                                  value={ollamaBaseUrlDraft ?? savedOllamaBaseUrl}
                                  onChange={(event) => {
                                    captureEmbeddingVersion()
                                    setOllamaBaseUrlDraft(event.target.value)
                                  }}
                                  placeholder="http://localhost:11434"
                                  aria-describedby="ollama-base-url-hint"
                                  disabled={embeddingLoading || embeddingSaving}
                                />
                                <p id="ollama-base-url-hint" className="text-xs text-muted-foreground">
                                  {t('search.settings.ollama.baseUrl.hint', 'Leave empty to use the OLLAMA_BASE_URL environment variable.')}
                                </p>
                              </div>
                            )}

                            {isCustomModel && (
                              <div className="space-y-2 rounded border border-input bg-muted/30 p-2">
                                <div className="space-y-1">
                                  <Label htmlFor={`custom-model-name-${providerId}`} className="text-xs font-medium">
                                    {t('search.settings.model.namePlaceholder', 'Model name')}
                                  </Label>
                                  <Input
                                    id={`custom-model-name-${providerId}`}
                                    type="text"
                                    size="sm"
                                    value={customModelName}
                                    onChange={(event) => {
                                      captureEmbeddingVersion()
                                      setCustomModelName(event.target.value)
                                    }}
                                    placeholder={t('search.settings.model.namePlaceholder', 'Model name')}
                                    disabled={embeddingLoading || embeddingSaving}
                                  />
                                </div>
                                <div className="space-y-1">
                                  <Label htmlFor={`custom-model-dimension-${providerId}`} className="text-xs font-medium">
                                    {t('search.settings.dimension.label', 'Dimensions')}
                                  </Label>
                                  <Input
                                    id={`custom-model-dimension-${providerId}`}
                                    type="number"
                                    size="sm"
                                    value={customDimension}
                                    onChange={(event) => {
                                      captureEmbeddingVersion()
                                      setCustomDimension(Number(event.target.value) || 768)
                                    }}
                                    placeholder="768"
                                    min={1}
                                    disabled={embeddingLoading || embeddingSaving}
                                  />
                                </div>
                              </div>
                            )}

                            <div className="flex items-center justify-between text-xs">
                              <span className="text-muted-foreground">
                                {t('search.settings.dimension.label', 'Dimensions')}: {displayDimension}
                              </span>
                              {embeddingSettings?.indexedDimension && embeddingSettings.indexedDimension !== displayDimension && (
                                <span className="text-status-warning-text">
                                  {t('search.settings.dimension.mismatch', 'mismatch')}: {embeddingSettings.indexedDimension}
                                </span>
                              )}
                            </div>

                            {hasUnsavedEmbeddingChanges && (
                              <div className="flex gap-2 pt-1">
                                <Button ref={embeddingApplyButtonRef} type="button" variant="default" size="sm" className="flex-1" onClick={handleApplyEmbeddingChanges} disabled={embeddingLoading || embeddingSaving}>
                                  {embeddingSaving ? <Spinner size="sm" className="mr-1" /> : null}
                                  {t('search.settings.actions.apply', 'Apply')}
                                </Button>
                                <Button type="button" variant="outline" size="sm" onClick={handleCancelEmbeddingSelection} disabled={embeddingLoading || embeddingSaving}>
                                  {t('search.settings.actions.cancel', 'Cancel')}
                                </Button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Setup Instructions */}
              <div className="p-3 rounded-md bg-status-info-bg border border-status-info-border">
                <div className="flex items-start gap-2">
                  <svg className="h-5 w-5 text-status-info-icon flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <div className="text-sm text-status-info-text">
                    <p className="font-medium mb-1">{t('search.settings.vector.howTo', 'How to set up')}</p>
                    <p className="text-xs">{t('search.settings.vector.howToDescription', 'Add the API key for your preferred provider to your .env file. Only providers with configured API keys can be selected.')}</p>
                  </div>
                </div>
              </div>
            </div>
          )}
        </TabsContent>

        {/* Index Management Tab */}
        <TabsContent value="index">
          {embeddingLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" />
              <span>{t('search.settings.loadingLabel', 'Loading settings...')}</span>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
                <p className="text-xs text-muted-foreground" data-testid="vector-reindex-destination">
                  {t('search.settings.vectorReindex.destination', 'Destination: {{store}} · Current tenant', {
                    store: activeStoreLabel,
                  })}
                </p>
                {storeStatusBadge}
              </div>

              {isStoreUnavailable ? (
                storeUnavailableBanner
              ) : !isEmbeddingConfigured ? (
                <div className="p-4 rounded-md bg-status-warning-bg border border-status-warning-border">
                  <div className="flex items-start gap-3">
                    <svg className="h-5 w-5 text-status-warning-icon flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                    <div>
                      <p className="text-sm font-medium text-status-warning-text">
                        {t('search.settings.vectorNotConfigured', 'No embedding provider configured')}
                      </p>
                      <p className="text-xs text-status-warning-text mt-1">
                        {t('search.settings.vectorNotConfiguredHint', 'Configure an embedding provider in the Configuration tab to enable indexing.')}
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {/* Document Count */}
                  {embeddingSettings?.documentCount !== null && embeddingSettings?.documentCount !== undefined && (
                    <div className="rounded-md border border-border p-4 max-w-xs">
                      <p className="text-sm text-muted-foreground">{t('search.settings.vectorDocumentsLabel', 'Embeddings')}</p>
                      <p className="text-2xl font-bold">{embeddingSettings.documentCount.toLocaleString()}</p>
                    </div>
                  )}

                  {/* Auto-Indexing Toggle */}
                  <div className="flex items-start gap-4 p-4 rounded-md border border-border">
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <input
                          id="search-auto-indexing"
                          type="checkbox"
                          className="h-4 w-4 rounded border-muted-foreground/40"
                          checked={autoIndexingChecked}
                          onChange={(event) => updateAutoIndexing(event.target.checked)}
                          disabled={autoIndexingDisabled}
                        />
                        <Label htmlFor="search-auto-indexing" className="text-sm font-medium">
                          {t('search.settings.autoIndexing.label', 'Enable auto-indexing')}
                        </Label>
                        {embeddingSaving ? <Spinner size="sm" className="text-muted-foreground" /> : null}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1 ml-6">
                        {t('search.settings.autoIndexing.description', 'Automatically index new and updated records for vector search.')}
                      </p>
                      {embeddingSettings?.autoIndexingLocked && (
                        <p className="text-xs text-destructive mt-1 ml-6">
                          {t('search.settings.autoIndexing.locked', 'Disabled via environment variable.')}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Reindex Actions */}
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold">{t('search.settings.vectorReindex.title', 'Reindex Data')}</h3>
                    <p className="text-xs text-muted-foreground">
                      {t('search.settings.vectorReindex.description', 'Rebuild vector embeddings for all indexed entities. This will purge existing data and regenerate all embeddings.')}
                    </p>

                    {!activeStoreCanPurge && (
                      <div role="alert" className="p-3 rounded-md bg-status-warning-bg border border-status-warning-border">
                        <p className="text-xs text-status-warning-text">
                          {t('search.settings.vectorReindex.purgeUnsupported', 'Full rebuild with purge is not supported by the active vector store.')}
                        </p>
                      </div>
                    )}

                    {/* Active reindex lock banner */}
                    {vectorReindexLock && (
                      <div className="p-3 rounded-md bg-status-info-bg border border-status-info-border">
                        <div className="flex items-start gap-3">
                          <Spinner size="sm" className="flex-shrink-0 mt-0.5 text-status-info-icon" />
                          <div className="flex-1">
                            <p className="text-sm font-medium text-status-info-text">
                              {t('search.settings.reindexInProgress', 'Reindex operation in progress')}
                            </p>
                            <p className="text-xs text-status-info-text mt-1">
                              {t('search.settings.reindexInProgressDetails', 'Action: {{action}} | Started {{minutes}} minutes ago', {
                                action: vectorReindexLock.action,
                                minutes: vectorReindexLock.elapsedMinutes,
                              })}
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="flex items-center gap-2 p-2 rounded bg-status-warning-bg">
                      <svg className="h-4 w-4 text-status-warning-icon flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                      </svg>
                      <p className="text-xs text-status-warning-text">
                        {t('search.settings.vectorReindex.warning', 'This may take a while for large datasets and will consume API credits.')}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      onClick={handleVectorReindexClick}
                      disabled={embeddingLoading || embeddingSaving || vectorReindexing || vectorReindexLock !== null || isStoreUnavailable || !activeStoreCanPurge}
                    >
                      {vectorReindexing || vectorReindexLock !== null ? (
                        <>
                          <Spinner size="sm" className="mr-2" />
                          {t('search.settings.vectorReindex.running', 'Reindexing...')}
                        </>
                      ) : (
                        t('search.settings.vectorReindex.button', 'Full Reindex')
                      )}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
        </TabsContent>

        {/* Activity Tab */}
        <TabsContent value="activity">
          {activityLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" />
              <span>{t('search.settings.loadingLabel', 'Loading...')}</span>
            </div>
          ) : activityLogs.length === 0 ? (
            <div className="p-4 rounded-md bg-muted/50 text-center">
              <p className="text-sm text-muted-foreground">
                {t('search.settings.activity.noLogs', 'No recent indexing activity')}
              </p>
            </div>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {activityLogs.map((log) => (
                <div
                  key={log.id}
                  className={`p-2 rounded-md text-sm ${
                    log.level === 'error'
                      ? 'bg-status-error-bg border border-status-error-border'
                      : 'bg-muted/50'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {log.level === 'error' && (
                      <svg className="h-4 w-4 text-status-error-icon flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className={`text-xs ${log.level === 'error' ? 'text-status-error-text' : 'text-foreground'}`}>
                        {log.message}
                      </p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {(() => {
                          const d = new Date(log.occurredAt)
                          const pad = (n: number) => n.toString().padStart(2, '0')
                          return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
                        })()}
                        {log.entityType && ` · ${log.entityType}`}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="mt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={fetchActivityLogs}
              disabled={activityLoading}
            >
              {activityLoading ? (
                <>
                  <Spinner size="sm" className="mr-2" />
                  {t('search.settings.loadingLabel', 'Loading...')}
                </>
              ) : (
                t('search.settings.refreshLabel', 'Refresh')
              )}
            </Button>
          </div>
        </TabsContent>
      </Tabs>

      {/* Vector Reindex Confirmation Dialog */}
      <ConfirmDialog
        open={showVectorReindexDialog}
        onOpenChange={setShowVectorReindexDialog}
        onConfirm={handleVectorReindexConfirm}
        title={t('search.settings.reindex.confirmTitle', 'Confirm Reindex')}
        text={t('search.settings.reindex.confirmDescription', 'This will rebuild all vector embeddings. Existing data will be purged first.')}
        confirmText={t('search.settings.reindex.confirmButton', 'Start Reindex')}
        cancelText={t('search.settings.actions.cancel', 'Cancel')}
        loading={vectorReindexing}
      />

      {/* Embedding Provider Change Confirmation Dialog */}
      {showEmbeddingConfirmDialog && pendingEmbeddingConfig && (
        <Dialog open={showEmbeddingConfirmDialog} onOpenChange={(open) => { if (!open) handleEmbeddingCancelChange() }}>
          <DialogContent
            onKeyDown={handleEmbeddingDialogKeyDown}
            onPointerDownOutside={(event) => {
              const bounds = embeddingApplyButtonRef.current?.getBoundingClientRect()
              if (!bounds) return
              const { clientX, clientY } = event.detail.originalEvent
              if (clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom) {
                event.preventDefault()
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>{t('search.settings.change.title', 'Confirm Provider Change')}</DialogTitle>
              <DialogDescription>
                {t('search.settings.change.description', 'Changing the embedding provider will require reindexing all data.')}
              </DialogDescription>
            </DialogHeader>
            <div className="mb-4 p-3 rounded-md bg-muted/50 text-sm">
              <p className="font-medium">
                {embeddingSettings?.embeddingConfig
                  ? `${EMBEDDING_PROVIDERS[embeddingSettings.embeddingConfig.providerId].name} (${embeddingSettings.embeddingConfig.model})`
                  : 'Default'}
                {' → '}
                {EMBEDDING_PROVIDERS[pendingEmbeddingConfig.providerId].name} ({pendingEmbeddingConfig.model})
              </p>
              <p className="text-muted-foreground">
                {embeddingSettings?.indexedDimension ?? 'N/A'} → {pendingEmbeddingConfig.dimension} dimensions
              </p>
            </div>
            <ul className="mb-4 space-y-1 text-sm">
              <li className="flex items-start gap-2">
                <span className="text-destructive">•</span>
                <span>{t('search.settings.change.bullet1', 'Existing vector data will be cleared')}</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="text-destructive">•</span>
                <span>{t('search.settings.change.bullet2', 'Vector search will be unavailable during reindex')}</span>
              </li>
            </ul>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={handleEmbeddingCancelChange} disabled={embeddingSaving}>
                {t('search.settings.actions.cancel', 'Cancel')}
              </Button>
              <Button type="button" variant="destructive-solid" onClick={handleEmbeddingConfirmChange} disabled={embeddingSaving}>
                {embeddingSaving ? <Spinner size="sm" className="mr-2" /> : null}
                {t('search.settings.actions.confirm', 'Confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

export default VectorSearchSection
