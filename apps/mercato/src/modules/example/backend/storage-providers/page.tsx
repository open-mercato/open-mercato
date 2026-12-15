"use client"

import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { Page, PageHeader, PageBody } from '@open-mercato/ui/backend/Page'
import { Card, CardHeader, CardTitle, CardContent, CardDescription } from '@open-mercato/ui/primitives/card'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert, AlertTitle, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import {
  Activity,
  Code2,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  HardDrive,
  Lock,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react'

interface StorageCapabilities {
  streamingUpload: boolean
  streamingDownload: boolean
  conditionalCreateOnly: boolean
  signedUrls: boolean
  listObjects: boolean
  pendingUploadCleanup: boolean
}

interface StorageProviderSummary {
  id: string
  driverKey: string
  defaultLabel: string
  labelKey: string
  mode: 'local' | 'cloud'
  edition: 'oss' | 'enterprise'
  status: 'ready' | 'enterprise_required' | 'disabled' | 'misconfigured'
  capabilities: StorageCapabilities
}

interface StoredDemoFile {
  key: string
  size: number
  lastModified: string
  visibility: 'private' | 'public'
  fileName?: string
  downloadUrl?: string
  publicUrl?: string
}

interface StorageDemoListResponse {
  namespace: string
  defaultProviderKey: string
  selectedProviderKey: string
  capabilities: StorageCapabilities | null
  providers: StorageProviderSummary[]
  files: Array<{ key: string; size: number; lastModified: string }>
  listWarning?: string
}

interface StoredObjectResponse {
  item: {
    providerKey: string
    providerId: string
    key: string
    namespace: string
    fileName: string
    size: number
    contentType?: string
    visibility: 'private' | 'public'
    downloadUrl: string
    publicUrl?: string
  }
}

interface PreviewResponse {
  providerKey: string
  key: string
  size: number
  contentType: string
  visibility: 'private' | 'public'
  content: string
  publicUrl?: string
}

interface ProbeResponse {
  providerKey: string
  ok: boolean
  code?: string
  detail?: string
}

const PROVIDER_STATUS_VARIANT: Record<StorageProviderSummary['status'], 'default' | 'secondary' | 'destructive' | 'outline'> = {
  ready: 'default',
  disabled: 'secondary',
  enterprise_required: 'outline',
  misconfigured: 'destructive',
}

function extractFileNameFromKey(key: string): string {
  const lastSegment = key.split('/').pop() ?? key
  const match = /^\d+_[a-f0-9]+_(.+)$/i.exec(lastSegment)
  return match ? match[1] : lastSegment
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KiB`
}

const CODE_SNIPPET = `import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'

const container = await createRequestContainer()
const storage = container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)

// Resolve the default provider (or use storage.forProvider('s3', { scope }))
const client = await storage.forDefault({
  scope: { tenantId, organizationId },
  namespace: 'example-demo',
})

// Store a private or public object
const stored = await client.putObject({
  namespace: 'example-demo',
  fileName: 'report.txt',
  buffer: Buffer.from('Hello from Open Mercato', 'utf8'),
  contentType: 'text/plain; charset=utf-8',
  visibility: 'public', // or 'private' (default)
})

// Read, list, mint public links, and delete
const { buffer } = await client.getObject({ namespace: 'example-demo', key: stored.key })
const { files } = await client.listObjects({ namespace: 'example-demo' })
await client.deleteObject({ namespace: 'example-demo', key: stored.key })`

export default function StorageProvidersDemoPage() {
  const t = useT()
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [probing, setProbing] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [providers, setProviders] = useState<StorageProviderSummary[]>([])
  const [defaultProviderKey, setDefaultProviderKey] = useState<string>('local')
  const [selectedProviderKey, setSelectedProviderKey] = useState<string>('local')
  const [listWarning, setListWarning] = useState<string | null>(null)
  const [listedFiles, setListedFiles] = useState<StoredDemoFile[]>([])
  const [sessionPublicFiles, setSessionPublicFiles] = useState<StoredDemoFile[]>([])
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null)
  const [preview, setPreview] = useState<PreviewResponse | null>(null)
  const [fileName, setFileName] = useState('hello-storage.txt')
  const [content, setContent] = useState('Hello from Open Mercato pluggable storage providers!')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')

  const loadState = useCallback(async (providerOverride?: string) => {
    setLoading(true)
    setError(null)
    try {
      const query = providerOverride ? `?provider=${encodeURIComponent(providerOverride)}` : ''
      const response = await apiCall<StorageDemoListResponse>(`/api/example/storage-demo${query}`)
      if (!response.ok || !response.result) {
        const body = response.result as { error?: string } | null
        setError(body?.error ?? t('example.storage.error.loadFailed', 'Failed to load storage providers.'))
        return
      }
      setProviders(response.result.providers)
      setDefaultProviderKey(response.result.defaultProviderKey)
      setSelectedProviderKey(response.result.selectedProviderKey)
      setListWarning(response.result.listWarning ?? null)
      setListedFiles(
        response.result.files.map((file) => ({
          key: file.key,
          size: file.size,
          lastModified: file.lastModified,
          visibility: 'private',
          fileName: extractFileNameFromKey(file.key),
        })),
      )
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('example.storage.error.loadFailed', 'Failed to load storage providers.'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadState()
  }, [loadState])

  const selectedProvider = providers.find(
    (entry) => entry.driverKey === selectedProviderKey || entry.id === selectedProviderKey,
  )

  const handleSelectProvider = (driverKey: string) => {
    setSelectedProviderKey(driverKey)
    setProbeResult(null)
    setPreview(null)
    setNotice(null)
    setSessionPublicFiles([])
    void loadState(driverKey)
  }

  const handleProbe = async () => {
    setProbing(true)
    setError(null)
    setNotice(null)
    setProbeResult(null)
    try {
      const response = await apiCall<ProbeResponse>('/api/example/storage-demo', {
        method: 'POST',
        body: JSON.stringify({
          action: 'probe',
          providerKey: selectedProviderKey,
        }),
      })
      if (response.result && typeof response.result.ok === 'boolean') {
        setProbeResult(response.result)
        if (response.result.ok) {
          setNotice(t('example.storage.probe.passed', 'Provider connectivity probe succeeded.'))
        } else {
          setError(response.result.detail ?? t('example.storage.probe.failed', 'Provider connectivity probe failed.'))
        }
        return
      }
      const errBody = response.result as { error?: string } | null
      setError(errBody?.error ?? t('example.storage.probe.failed', 'Provider connectivity probe failed.'))
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('example.storage.probe.failed', 'Provider connectivity probe failed.'))
    } finally {
      setProbing(false)
    }
  }

  const handleStore = async (event: React.FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    setError(null)
    setNotice(null)
    try {
      const response = await apiCall<StoredObjectResponse>('/api/example/storage-demo', {
        method: 'POST',
        body: JSON.stringify({
          action: 'store',
          providerKey: selectedProviderKey,
          fileName: fileName.trim(),
          content,
          visibility,
        }),
      })
      if (!response.ok || !response.result?.item) {
        const errBody = response.result as { error?: string } | null
        setError(errBody?.error ?? t('example.storage.error.storeFailed', 'Failed to store object.'))
        return
      }
      const stored = response.result.item
      setNotice(
        stored.visibility === 'public'
          ? t('example.storage.success.storedPublic', 'Stored public object {fileName} with a verified public URL.', { fileName: stored.fileName })
          : t('example.storage.success.storedPrivate', 'Stored private object {fileName} under tenant scope.', { fileName: stored.fileName }),
      )
      if (stored.visibility === 'public') {
        setSessionPublicFiles((prev) => [
          {
            key: stored.key,
            size: stored.size,
            lastModified: new Date().toISOString(),
            visibility: 'public',
            fileName: stored.fileName,
            downloadUrl: stored.downloadUrl,
            publicUrl: stored.publicUrl,
          },
          ...prev.filter((item) => item.key !== stored.key),
        ])
      } else {
        await loadState(selectedProviderKey)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('example.storage.error.storeFailed', 'Failed to store object.'))
    } finally {
      setSubmitting(false)
    }
  }

  const handlePreview = async (key: string) => {
    setError(null)
    try {
      const response = await apiCall<PreviewResponse>(
        `/api/example/storage-demo?provider=${encodeURIComponent(selectedProviderKey)}&key=${encodeURIComponent(key)}`,
      )
      if (!response.ok || !response.result) {
        const errBody = response.result as { error?: string } | null
        setError(errBody?.error ?? t('example.storage.error.readFailed', 'Failed to read object.'))
        return
      }
      setPreview(response.result)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('example.storage.error.readFailed', 'Failed to read object.'))
    }
  }

  const handleDelete = async (file: StoredDemoFile) => {
    setDeletingKey(file.key)
    setError(null)
    setNotice(null)
    try {
      const response = await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(file.lastModified),
        () =>
          apiCall<{ ok: boolean }>('/api/example/storage-demo', {
            method: 'DELETE',
            body: JSON.stringify({
              providerKey: selectedProviderKey,
              key: file.key,
            }),
          }),
      )
      if (!response.ok) {
        const errBody = response.result as { error?: string } | null
        setError(errBody?.error ?? t('example.storage.error.deleteFailed', 'Failed to delete object.'))
        return
      }
      setSessionPublicFiles((prev) => prev.filter((item) => item.key !== file.key))
      setListedFiles((prev) => prev.filter((item) => item.key !== file.key))
      if (preview?.key === file.key) setPreview(null)
      setNotice(t('example.storage.success.deleted', 'Object deleted from storage.'))
    } catch (err: unknown) {
      if (!surfaceRecordConflict(err, t)) {
        setError(err instanceof Error ? err.message : t('example.storage.error.deleteFailed', 'Failed to delete object.'))
      }
    } finally {
      setDeletingKey(null)
    }
  }

  const allFiles: StoredDemoFile[] = [
    ...sessionPublicFiles,
    ...listedFiles.filter((file) => !sessionPublicFiles.some((pub) => pub.key === file.key)),
  ]

  return (
    <Page>
      <PageHeader
        title={t('example.storage.title', 'Storage Providers Demo')}
        description={t(
          'example.storage.description',
          'Reference example calling storageProviderService from custom module code to store, read, list, probe, and publish objects.',
        )}
      />
      <PageBody>
        <div className="mx-auto max-w-4xl space-y-6">
          {error ? (
            <Alert status="error" data-testid="storage-demo-error">
              <AlertTitle>{t('example.storage.error.title', 'Error')}</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {notice ? (
            <Alert status="success" data-testid="storage-demo-notice">
              <AlertTitle>{t('example.storage.success.title', 'Success')}</AlertTitle>
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          ) : null}

          {/* Registered Storage Providers */}
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <HardDrive className="size-5 text-muted-foreground" />
                    {t('example.storage.providers.title', 'Registered Storage Providers')}
                  </CardTitle>
                  <CardDescription>
                    {t(
                      'example.storage.providers.description',
                      'Providers discovered from src/providers/storage.ts. Default provider: {provider}.',
                      { provider: defaultProviderKey },
                    )}
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleProbe()}
                    disabled={loading || probing}
                    data-testid="storage-demo-probe-btn"
                  >
                    {probing ? <Spinner className="mr-1.5 size-3.5" /> : <Activity className="mr-1.5 size-3.5" />}
                    {t('example.storage.actions.probe', 'Probe provider')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void loadState(selectedProviderKey)}
                    disabled={loading}
                    data-testid="storage-demo-refresh-btn"
                  >
                    <RefreshCw className="mr-1.5 size-3.5" />
                    {t('example.storage.actions.refresh', 'Refresh')}
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {loading && providers.length === 0 ? (
                <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                  <Spinner className="size-4" />
                  {t('example.storage.loading', 'Loading storage providers...')}
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2" data-testid="storage-demo-provider-list">
                  {providers.map((provider) => {
                    const isSelected =
                      provider.driverKey === selectedProviderKey || provider.id === selectedProviderKey
                    return (
                      <button
                        key={provider.id}
                        type="button"
                        onClick={() => handleSelectProvider(provider.driverKey)}
                        data-testid={`storage-demo-provider-${provider.driverKey}`}
                        className={`flex flex-col gap-2 rounded-lg border p-3 text-left transition-colors ${
                          isSelected
                            ? 'border-primary bg-muted/40'
                            : 'border-border bg-card hover:bg-muted/20'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-semibold">
                            {t(provider.labelKey, provider.defaultLabel)}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline">
                              {provider.edition === 'enterprise'
                                ? t('example.storage.edition.enterprise', 'Enterprise')
                                : t('example.storage.edition.oss', 'OSS')}
                            </Badge>
                            <Badge variant={PROVIDER_STATUS_VARIANT[provider.status] ?? 'secondary'}>
                              {t(`example.storage.status.${provider.status}`, provider.status)}
                            </Badge>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="font-mono">{provider.driverKey}</span>
                          {provider.driverKey === defaultProviderKey ? (
                            <Badge variant="secondary">{t('example.storage.defaultBadge', 'Default')}</Badge>
                          ) : null}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}

              {probeResult ? (
                <div
                  className="rounded-md border bg-muted/30 px-3 py-2 text-xs"
                  data-testid="storage-demo-probe-result"
                >
                  <span className="font-medium">
                    {t('example.storage.probe.label', 'Last probe ({provider}):', { provider: probeResult.providerKey })}
                  </span>{' '}
                  <span className="font-mono">
                    {probeResult.ok
                      ? t('example.storage.probe.ok', 'OK')
                      : probeResult.detail || probeResult.code || t('example.storage.probe.failedShort', 'FAILED')}
                  </span>
                </div>
              ) : null}

              {listWarning ? (
                <Alert status="information" data-testid="storage-demo-list-warning">
                  <AlertTitle>{t('example.storage.warning.title', 'Provider notice')}</AlertTitle>
                  <AlertDescription>
                    {t(
                      'example.storage.warning.providerNotReady',
                      'Provider "{provider}" returned "{code}" when listing objects. Select a ready provider to store or list objects.',
                      { provider: selectedProviderKey, code: listWarning },
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}
            </CardContent>
          </Card>

          {/* Store Object Form */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Upload className="size-5 text-muted-foreground" />
                {t('example.storage.upload.title', 'Store an Object via storageProviderService')}
              </CardTitle>
              <CardDescription>
                {t(
                  'example.storage.upload.description',
                  'Calls POST /api/example/storage-demo which resolves storageProviderService from DI and stores a tenant-scoped text object in the example-demo namespace.',
                )}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleStore(e)} className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label htmlFor="storage-demo-filename" className="text-sm font-medium">
                      {t('example.storage.upload.fileName', 'File name (.txt, .md, .json, .csv)')}
                    </label>
                    <Input
                      id="storage-demo-filename"
                      data-testid="storage-demo-filename"
                      value={fileName}
                      onChange={(e) => setFileName(e.target.value)}
                      placeholder="hello-storage.txt"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <span className="text-sm font-medium block">
                      {t('example.storage.upload.visibility', 'Visibility')}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={visibility === 'private' ? 'default' : 'outline'}
                        onClick={() => setVisibility('private')}
                        data-testid="storage-demo-visibility-private"
                      >
                        <Lock className="mr-1.5 size-3.5" />
                        {t('example.storage.visibility.private', 'Private')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={visibility === 'public' ? 'default' : 'outline'}
                        onClick={() => setVisibility('public')}
                        data-testid="storage-demo-visibility-public"
                      >
                        <Globe className="mr-1.5 size-3.5" />
                        {t('example.storage.visibility.public', 'Public')}
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="storage-demo-content" className="text-sm font-medium">
                    {t('example.storage.upload.content', 'File content')}
                  </label>
                  <textarea
                    id="storage-demo-content"
                    data-testid="storage-demo-content"
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    rows={3}
                    required
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {visibility === 'public'
                      ? t(
                          'example.storage.upload.publicHint',
                          'Public objects are stored under the isolated public/ prefix and return a verified HMAC public URL.',
                        )
                      : t(
                          'example.storage.upload.privateHint',
                          'Private objects are isolated per organization and tenant and can never be exposed on public URLs.',
                        )}
                  </span>
                  <Button
                    type="submit"
                    disabled={submitting || (selectedProvider != null && selectedProvider.status !== 'ready')}
                    data-testid="storage-demo-submit-btn"
                  >
                    {submitting ? <Spinner className="mr-2 size-4" /> : <Upload className="mr-2 size-4" />}
                    {t('example.storage.actions.store', 'Store object')}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* Stored Objects */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <FileText className="size-5 text-muted-foreground" />
                {t('example.storage.objects.title', 'Stored Objects (example-demo)')}
              </CardTitle>
              <CardDescription>
                {t(
                  'example.storage.objects.description',
                  'Private objects come from client.listObjects(). Public objects stored in this session also appear here with their verified anonymous public URL.',
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {allFiles.length === 0 ? (
                <p className="py-4 text-sm text-muted-foreground" data-testid="storage-demo-empty">
                  {t('example.storage.objects.empty', 'No objects stored in example-demo yet. Store one above to test the round trip.')}
                </p>
              ) : (
                <div className="divide-y rounded-md border" data-testid="storage-demo-object-list">
                  {allFiles.map((file) => (
                    <div
                      key={file.key}
                      className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium truncate">
                            {file.fileName ?? extractFileNameFromKey(file.key)}
                          </span>
                          <Badge variant={file.visibility === 'public' ? 'default' : 'secondary'}>
                            {file.visibility === 'public'
                              ? t('example.storage.visibility.public', 'Public')
                              : t('example.storage.visibility.private', 'Private')}
                          </Badge>
                          <span className="text-xs text-muted-foreground">{formatBytes(file.size)}</span>
                        </div>
                        <p className="font-mono text-xs text-muted-foreground break-all">{file.key}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void handlePreview(file.key)}
                          data-testid="storage-demo-preview-btn"
                        >
                          <Eye className="mr-1.5 size-3.5" />
                          {t('example.storage.actions.preview', 'Preview')}
                        </Button>
                        {file.publicUrl ? (
                          <Button type="button" size="sm" variant="outline" asChild>
                            <a
                              href={file.publicUrl}
                              target="_blank"
                              rel="noreferrer"
                              data-testid="storage-demo-public-link"
                            >
                              <ExternalLink className="mr-1.5 size-3.5" />
                              {t('example.storage.actions.openPublicLink', 'Public link')}
                            </a>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          onClick={() => void handleDelete(file)}
                          disabled={deletingKey === file.key}
                          data-testid="storage-demo-delete-btn"
                        >
                          {deletingKey === file.key ? (
                            <Spinner className="mr-1.5 size-3.5" />
                          ) : (
                            <Trash2 className="mr-1.5 size-3.5" />
                          )}
                          {t('example.storage.actions.delete', 'Delete')}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {preview ? (
                <div className="space-y-2 rounded-md border bg-muted/30 p-3" data-testid="storage-demo-preview">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold">
                      {t('example.storage.preview.title', 'Object preview')} —{' '}
                      <span className="font-mono font-normal">{preview.key}</span>
                    </span>
                    <Badge variant="outline">{preview.contentType}</Badge>
                  </div>
                  <pre className="overflow-x-auto rounded bg-background p-3 text-xs font-mono whitespace-pre-wrap break-words">
                    {preview.content}
                  </pre>
                  {preview.publicUrl ? (
                    <a
                      href={preview.publicUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-primary underline break-all"
                    >
                      <ExternalLink className="size-3.5" />
                      {preview.publicUrl}
                    </a>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>

          {/* Developer Code Reference */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Code2 className="size-5 text-muted-foreground" />
                {t('example.storage.code.title', 'How to Call Storage Providers from Your Module')}
              </CardTitle>
              <CardDescription>
                {t(
                  'example.storage.code.description',
                  'See apps/mercato/src/modules/example/api/storage-demo/route.ts for the full server-side route backed by storageProviderService.',
                )}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-x-auto rounded-md border bg-muted/30 p-4 text-xs font-mono leading-relaxed">
                {CODE_SNIPPET}
              </pre>
            </CardContent>
          </Card>
        </div>
      </PageBody>
    </Page>
  )
}
