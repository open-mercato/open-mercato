"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { getDashboardWidgets, loadDashboardWidgetModule } from '../widgetRegistry'
import { normalizeViewFilters } from '@open-mercato/shared/modules/dashboard/blockQuery'
import { BlockQueryProvider, useBlockQueryController } from '../blockQuery'
import { normalizeDateRange } from '../v2/dateRange'
import type { DashboardLayoutItem as LayoutItem, DashboardWidgetModule, DashboardWidgetSize, DashboardGlobalDateRange, DashboardViewFilter } from '@open-mercato/shared/modules/dashboard/widgets'
import { cn } from '@open-mercato/shared/lib/utils'
import { GripVertical, Plus, RefreshCw, Settings2, Trash2, X, Loader2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { InjectionSpot } from '../../injection/InjectionSpot'
import { WidgetDataBatchProvider } from '../widgetData'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui').child({ component: 'DashboardScreenLegacy' })

type WidgetMeta = {
  id: string
  title: string
  description: string | null
  defaultSize: DashboardWidgetSize
  defaultEnabled: boolean
  defaultSettings: unknown
  features: string[]
  moduleId: string
  icon: string | null
  loaderKey: string
  supportsRefresh: boolean
}

type LayoutContext = {
  dateRange?: DashboardGlobalDateRange
  userId: string
  tenantId: string | null
  organizationId: string | null
  userName: string | null
  userEmail: string | null
  userLabel: string | null
}

type LayoutResponse = {
  updatedAt?: string | null
  layout: {
    items: LayoutItem[]
    preferences?: { dateRange?: Partial<DashboardGlobalDateRange>; filters?: DashboardViewFilter[] }
    activePresetId?: string
  }
  widgets: WidgetMeta[]
  allowedWidgetIds: string[]
  canConfigure: boolean
  context: LayoutContext
  meta?: { degraded: boolean }
}

type WidgetModule = DashboardWidgetModule<any>

function sizeClass(size: DashboardWidgetSize | undefined) {
  switch (size) {
    case 'lg':
    case 'full':
      return 'md:col-span-2'
    case 'md':
      return 'md:col-span-1'
    case 'sm':
    default:
      return 'md:col-span-1'
  }
}

function sortLayout(items: LayoutItem[]): LayoutItem[] {
  return [...items]
    .sort((a, b) => {
      const aOrder = a.order ?? a.priority ?? 0
      const bOrder = b.order ?? b.priority ?? 0
      return aOrder - bOrder
    })
    .map((item, index) => ({ ...item, order: index, priority: index }))
}

const DEFAULT_SIZE: DashboardWidgetSize = 'md'

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // Fallback: timestamp + random for better uniqueness
  return Date.now().toString(36) + Math.random().toString(36).slice(2)
}

export function DashboardScreenLegacy() {
  const scopeVersion = useOrganizationScopeVersion()
  return <ScopedLegacyDashboard key={scopeVersion} scopeVersion={scopeVersion} />
}

function ScopedLegacyDashboard({ scopeVersion }: { scopeVersion: number }) {
  const t = useT()
  const tRef = React.useRef(t)
  tRef.current = t
  const versionRef = React.useRef<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [degraded, setDegraded] = React.useState(false)
  const [hasRegisteredWidgets, setHasRegisteredWidgets] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [layout, setLayout] = React.useState<LayoutItem[]>([])
  const [widgetCatalog, setWidgetCatalog] = React.useState<WidgetMeta[]>([])
  const [allowedWidgetIds, setAllowedWidgetIds] = React.useState<string[]>([])
  const [canConfigure, setCanConfigure] = React.useState(false)
  const [viewFilters, setViewFilters] = React.useState<DashboardViewFilter[]>([])
  const [context, setContext] = React.useState<LayoutContext | null>(null)
  const [editing, setEditing] = React.useState(false)
  const [settingsId, setSettingsId] = React.useState<string | null>(null)
  const pendingOpsRef = React.useRef(0)
  const saveQueueRef = React.useRef(Promise.resolve())
  const layoutRevisionRef = React.useRef(0)
  const pendingLayoutRevisionsRef = React.useRef(new Set<number>())
  const draggingIdRef = React.useRef<string | null>(null)

  const adjustSaving = React.useCallback((delta: number) => {
    pendingOpsRef.current = Math.max(0, pendingOpsRef.current + delta)
    setSaving(pendingOpsRef.current > 0)
  }, [])

  const load = React.useCallback(async () => {
    const layoutRevisionAtStart = layoutRevisionRef.current
    const hadPendingLayoutMutationAtStart = pendingLayoutRevisionsRef.current.size > 0
    setLoading(true)
    setError(null)
    try {
      const call = await apiCall<LayoutResponse>('/api/dashboards/layout')
      if (!call.ok || !call.result) {
        throw new Error(`Failed with status ${call.status}`)
      }
      const data = call.result
      setDegraded(data.meta?.degraded === true)
      const registeredWidgetCount = getDashboardWidgets().length
      const normalizedLayout = sortLayout(data.layout?.items ?? [])
      if (
        !hadPendingLayoutMutationAtStart
        && layoutRevisionAtStart === layoutRevisionRef.current
      ) {
        versionRef.current = data.updatedAt ?? null
        setViewFilters(normalizeViewFilters(data.layout?.preferences?.filters))
        setLayout(normalizedLayout)
      }
      setWidgetCatalog(data.widgets ?? [])
      setHasRegisteredWidgets(registeredWidgetCount > 0 || (data.widgets ?? []).length > 0)
      setAllowedWidgetIds(data.allowedWidgetIds ?? [])
      setCanConfigure(!!data.canConfigure)
      if (data.context) {
        const savedRange = data.layout?.preferences?.dateRange
        setContext({
          ...(savedRange || data.layout?.activePresetId ? { dateRange: normalizeDateRange(savedRange) } : {}),
          userId: data.context.userId,
          tenantId: data.context.tenantId ?? null,
          organizationId: data.context.organizationId ?? null,
          userName: data.context.userName ?? null,
          userEmail: data.context.userEmail ?? null,
          userLabel: data.context.userLabel ?? null,
        })
      } else {
        setContext(null)
      }
      if (!data.canConfigure) {
        setEditing(false)
        setSettingsId(null)
      }
    } catch (err) {
      logger.error('Failed to load dashboard layout', { err })
      setError(tRef.current('dashboard.loadError'))
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  const metaById = React.useMemo(() => {
    const map = new Map<string, WidgetMeta>()
    for (const meta of widgetCatalog) map.set(meta.id, meta)
    return map
  }, [widgetCatalog])

  const availableWidgets = React.useMemo(() => {
    const currentIds = new Set(layout.map((item) => item.widgetId))
    return widgetCatalog.filter((meta) => !currentIds.has(meta.id))
  }, [layout, widgetCatalog])

  const resolveWidgetTitle = React.useCallback((meta: WidgetMeta): string => {
    const keys = [
      `${meta.id}.title`,
      `dashboard.widgets.${meta.id}.title`,
    ]
    if (meta.id.includes('.')) {
      const parts = meta.id.split('.')
      const lastPart = parts.pop()
      keys.unshift(`${parts.join('.')}.widgets.${lastPart}.title`)
    }
    for (const key of keys) {
      const translated = t(key)
      if (translated !== key) return translated
    }
    return meta.title
  }, [t])

  const resolveWidgetDescription = React.useCallback((meta: WidgetMeta): string | null => {
    if (!meta.description) return null
    const keys = [
      `${meta.id}.description`,
      `dashboard.widgets.${meta.id}.description`,
    ]
    if (meta.id.includes('.')) {
      const parts = meta.id.split('.')
      const lastPart = parts.pop()
      keys.unshift(`${parts.join('.')}.widgets.${lastPart}.description`)
    }
    for (const key of keys) {
      const translated = t(key)
      if (translated !== key) return translated
    }
    return meta.description
  }, [t])

  // Serialize item edits and whole-layout changes. Each request carries the
  // version returned by the preceding write in this organization.
  const queueSave = React.useCallback((path: string, method: 'PUT' | 'PATCH', payload: unknown) => {
    const revision = ++layoutRevisionRef.current
    pendingLayoutRevisionsRef.current.add(revision)
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      adjustSaving(1)
      try {
        if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
        const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(versionRef.current), () =>
          apiCall<{ updatedAt?: string }>(path, {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        )
        if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
        if (!call.ok) throw new Error(`Failed with status ${call.status}`)
        if (call.result?.updatedAt) versionRef.current = call.result.updatedAt
        setError(null)
      } catch (err) {
        if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
        logger.error('Failed to save layout', { err })
        setError(t('dashboard.saveError'))
      } finally {
        pendingLayoutRevisionsRef.current.delete(revision)
        adjustSaving(-1)
      }
    })
  }, [adjustSaving, scopeVersion, t])

  const queueLayoutSave = React.useCallback((items: LayoutItem[]) => {
    queueSave('/api/dashboards/layout', 'PUT', {
      items: items.map((item, index) => ({
        ...item,
        order: index,
        priority: index,
        size: item.size ?? DEFAULT_SIZE,
        settings: item.settings ?? null,
      })),
    })
  }, [queueSave])

  const handleAddWidget = React.useCallback((widgetId: string) => {
    const meta = metaById.get(widgetId)
    if (!meta) return
    setLayout((prev) => {
      const next: LayoutItem[] = sortLayout([
        ...prev,
        {
          id: generateId(),
          widgetId: meta.id,
          order: prev.length,
          priority: prev.length,
          size: meta.defaultSize ?? DEFAULT_SIZE,
          settings: meta.defaultSettings ?? null,
        },
      ])
      queueLayoutSave(next)
      return next
    })
    setSettingsId(null)
  }, [metaById, queueLayoutSave])

  const handleRemoveWidget = React.useCallback((itemId: string) => {
    setLayout((prev) => {
      const next = sortLayout(prev.filter((item) => item.id !== itemId))
      queueLayoutSave(next)
      return next
    })
    if (settingsId === itemId) setSettingsId(null)
  }, [queueLayoutSave, settingsId])

  const handleReorder = React.useCallback((dragId: string | null, targetId: string) => {
    if (!dragId || dragId === targetId) return
    setLayout((prev) => {
      const items = [...prev]
      const from = items.findIndex((item) => item.id === dragId)
      const to = items.findIndex((item) => item.id === targetId)
      if (from === -1 || to === -1) return prev
      const [moved] = items.splice(from, 1)
      items.splice(to, 0, moved)
      const next = items.map((item, index) => ({
        ...item,
        order: index,
        priority: index,
      }))
      queueLayoutSave(next)
      return next
    })
  }, [queueLayoutSave])

  const handleSettingsChange = React.useCallback((itemId: string, nextSettings: unknown) => {
    setLayout((prev) => prev.map((item) => (item.id === itemId ? { ...item, settings: nextSettings } : item)))
    queueSave(`/api/dashboards/layout/${encodeURIComponent(itemId)}`, 'PATCH', { settings: nextSettings })
  }, [queueSave])

  const toggleEditing = React.useCallback(() => {
    if (!canConfigure) return
    setEditing((prev) => {
      const next = !prev
      if (!next) setSettingsId(null)
      return next
    })
  }, [canConfigure])

  const handleRefresh = React.useCallback(() => {
    load()
  }, [load])

  const injectionContext = React.useMemo(
    () => ({
      layout,
      widgetCatalog,
      allowedWidgetIds,
      canConfigure,
      editing,
      userContext: context,
    }),
    [allowedWidgetIds, canConfigure, context, editing, layout, widgetCatalog],
  )
  const dashboardBeforeSpotId = 'dashboard:before'
  const dashboardAfterSpotId = 'dashboard:after'

  if (loading) {
    return (
      <div className="flex min-h-[320px] items-center justify-center">
        <Spinner size="lg" />
      </div>
    )
  }

  if (error && layout.length === 0) {
    return (
      <Alert status="error">
        <AlertTitle>{t('dashboard.unavailable')}</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
        <div className="mt-2"><Button variant="outline" onClick={handleRefresh}>{t('dashboard.retry')}</Button></div>
      </Alert>
    )
  }

  if (!hasRegisteredWidgets && layout.length === 0) {
    return (
      <Alert status="information">
        <AlertTitle>{t('dashboard.empty.noWidgets.title', 'No dashboard widgets yet')}</AlertTitle>
        <AlertDescription>
          {t(
            'dashboard.empty.noWidgets.description',
            'After you add the first module that exposes dashboard widgets, they will appear here.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('dashboard.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('dashboard.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          {saving && (
            <div className="flex items-center gap-1 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t('dashboard.saving')}</span>
            </div>
          )}
          {canConfigure && (
            <Button variant={editing ? 'secondary' : 'outline'} size="sm" onClick={toggleEditing}>
              <Settings2 className="h-4 w-4" />
              <span>{editing ? t('dashboard.action.done') : t('dashboard.action.customize')}</span>
            </Button>
          )}
        </div>
      </div>

      {error && layout.length > 0 && (
        <Alert status="error">
          <AlertTitle>{t('dashboard.error.partial')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <div className="mt-2"><Button variant="ghost" onClick={handleRefresh}>{t('dashboard.error.reload')}</Button></div>
        </Alert>
      )}

      {!error && degraded && (
        <Alert status="warning">
          <AlertDescription>{t('api.errors.serviceUnavailable')}</AlertDescription>
        </Alert>
      )}

      <InjectionSpot spotId={dashboardBeforeSpotId} context={injectionContext} />

      {editing && availableWidgets.length > 0 && (
        <div className="rounded-lg border border-dashed bg-muted/50 p-4">
          <div className="mb-2 text-sm font-medium text-muted-foreground">{t('dashboard.addWidget')}</div>
          <div className="flex flex-wrap gap-2">
            {availableWidgets.map((meta) => (
              <Button
                key={meta.id}
                variant="outline"
                size="sm"
                onClick={() => handleAddWidget(meta.id)}
              >
                <Plus className="h-4 w-4" />
                {resolveWidgetTitle(meta)}
              </Button>
            ))}
          </div>
        </div>
      )}

      <WidgetDataBatchProvider>
      <div className={cn(
        'grid gap-3 sm:gap-4 md:gap-6',
        'grid-cols-1',
        'md:grid-cols-2',
        'xl:grid-cols-3'
      )}
      onDragOver={(event) => {
        if (!editing || !canConfigure) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(event) => {
        if (!editing || !canConfigure) return
        event.preventDefault()
        const dragId = event.dataTransfer.getData('text/plain') || draggingIdRef.current
        if (!dragId) return
        setLayout((prev) => {
          const items = [...prev]
          const from = items.findIndex((entry) => entry.id === dragId)
          if (from === -1) return prev
          const [moved] = items.splice(from, 1)
          items.push(moved)
          const next = items.map((item, index) => ({
            ...item,
            order: index,
            priority: index,
          }))
          queueLayoutSave(next)
          return next
        })
        draggingIdRef.current = null
      }}>
        {layout.map((item) => {
          const meta = metaById.get(item.widgetId)
          if (!meta) return null
          const title = resolveWidgetTitle(meta)
          const description = resolveWidgetDescription(meta)
          return (
            <DashboardWidgetCard
              key={item.id}
              item={item}
              meta={meta}
              title={title}
              description={description}
              context={context}
              viewFilters={viewFilters}
              editing={editing && canConfigure}
              activeSettings={settingsId === item.id}
              onToggleSettings={() => setSettingsId((current) => (current === item.id ? null : item.id))}
              onRemove={() => handleRemoveWidget(item.id)}
              onSettingsChange={(settings) => handleSettingsChange(item.id, settings)}
              onDragStart={() => { draggingIdRef.current = item.id }}
              onDragEnd={() => { draggingIdRef.current = null }}
              onDrop={(event) => {
                const dragId = event.dataTransfer.getData('text/plain') || draggingIdRef.current
                handleReorder(dragId, item.id)
                draggingIdRef.current = null
              }}
              onDragEnter={() => {}}
              onDragLeave={() => {}}
              sizeClass={sizeClass(item.size)}
            />
          )
        })}
      </div>
      </WidgetDataBatchProvider>

      {layout.length === 0 && (
        <div className="rounded-lg border border-dashed bg-muted/30 p-10 text-center text-sm text-muted-foreground">
          {!hasRegisteredWidgets
            ? t(
              'dashboard.empty.noWidgets.description',
              'After you add the first module that exposes dashboard widgets, they will appear here.',
            )
            : canConfigure ? t('dashboard.empty.configurable') : t('dashboard.empty.readonly')}
        </div>
      )}

      <InjectionSpot spotId={dashboardAfterSpotId} context={injectionContext} />
    </div>
  )
}

type DashboardWidgetCardProps = {
  item: LayoutItem
  meta: WidgetMeta
  title: string
  description: string | null
  context: LayoutContext | null
  viewFilters: DashboardViewFilter[]
  editing: boolean
  activeSettings: boolean
  onToggleSettings: () => void
  onRemove: () => void
  onSettingsChange: (next: unknown) => void
  onDragStart: () => void
  onDragEnd: () => void
  onDrop: (event: React.DragEvent<HTMLDivElement>) => void
  onDragEnter: () => void
  onDragLeave: () => void
  sizeClass: string
}

function DashboardWidgetCard({
  item,
  meta,
  title,
  description,
  context,
  viewFilters,
  editing,
  activeSettings,
  onToggleSettings,
  onRemove,
  onSettingsChange,
  onDragStart,
  onDragEnd,
  onDrop,
  onDragEnter,
  onDragLeave,
  sizeClass,
}: DashboardWidgetCardProps) {
  const t = useT()
  const blockQuery = useBlockQueryController(item.query, viewFilters, item.id)
  const [module, setModule] = React.useState<WidgetModule | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [isDragOver, setIsDragOver] = React.useState(false)
  const [refreshToken, setRefreshToken] = React.useState(0)
  const [refreshing, setRefreshing] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    loadDashboardWidgetModule(meta.loaderKey)
      .then((loaded) => {
        if (cancelled) return
        if (!loaded) {
          setModule(null)
          setLoadError(t('dashboard.widget.loadError'))
          setLoading(false)
          return
        }
        setModule(loaded)
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        logger.error('Failed to load widget module', { err })
        setLoadError(t('dashboard.widget.loadError'))
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [meta.loaderKey, t])

  React.useEffect(() => {
    if (!meta.supportsRefresh) {
      setRefreshing(false)
    }
  }, [meta.supportsRefresh])

  React.useEffect(() => {
    if (activeSettings) {
      setRefreshing(false)
    }
  }, [activeSettings])

  React.useEffect(() => {
    if (loadError) {
      setRefreshing(false)
    }
  }, [loadError])

  const handleRefreshStateChange = React.useCallback((next: boolean) => {
    setRefreshing(next)
  }, [])

  const triggerRefresh = React.useCallback(() => {
    if (loading || !!loadError) return
    setRefreshing(true)
    setRefreshToken((current) => current + 1)
  }, [loadError, loading])

  const hydratedSettings = React.useMemo(() => {
    const raw = item.settings ?? meta.defaultSettings ?? null
    if (module?.hydrateSettings) {
      try {
        return module.hydrateSettings(raw)
      } catch (err) {
        logger.warn('Failed to hydrate widget settings', { err })
        return raw
      }
    }
    return raw
  }, [item.settings, meta.defaultSettings, module])

  const handleSettingsChange = React.useCallback((next: unknown) => {
    let raw = next
    if (module?.dehydrateSettings) {
      try {
        raw = module.dehydrateSettings(next as never)
      } catch (err) {
        logger.warn('Failed to dehydrate widget settings', { err })
      }
    }
    onSettingsChange(raw)
  }, [module, onSettingsChange])

  const WidgetComponent = module?.Widget
  const mode = activeSettings ? 'settings' : 'view'

  return (
    <div
      className={cn(
        'group relative flex h-full flex-col rounded-lg border bg-background shadow-sm transition',
        isDragOver ? 'border-primary ring-2 ring-primary/20' : 'hover:border-primary/40',
        editing ? 'cursor-grab' : 'cursor-default',
        sizeClass
      )}
      draggable={editing}
      onDragStart={(event) => {
        if (!editing) return
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', item.id)
        onDragStart()
      }}
      onDragEnd={() => {
        if (!editing) return
        onDragEnd()
      }}
      onDragOver={(event) => {
        if (!editing) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        if (!isDragOver) {
          setIsDragOver(true)
          onDragEnter()
        }
      }}
      onDrop={(event) => {
        if (!editing) return
        event.preventDefault()
        event.stopPropagation()
        onDrop(event)
        setIsDragOver(false)
        onDragLeave()
      }}
      onDragLeave={(event) => {
        if (!editing) return
        event.stopPropagation()
        if (event.currentTarget.contains(event.relatedTarget as Node)) return
        setIsDragOver(false)
        onDragLeave()
      }}
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex items-center gap-2">
          {editing && <GripVertical className="h-4 w-4 text-muted-foreground" />}
          <div>
            <div className="text-sm font-medium leading-none">{title}</div>
            {description ? <div className="mt-1 text-xs text-muted-foreground">{description}</div> : null}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {!editing && meta.supportsRefresh && (
            <IconButton
              variant="ghost"
              size="sm"
              disabled={refreshing || loading || !!loadError}
              onClick={triggerRefresh}
              aria-label={t('dashboard.widget.refresh')}
            >
              {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            </IconButton>
          )}
          {editing && (
            <>
              <IconButton
                variant={activeSettings ? 'outline' : 'ghost'}
                size="sm"
                onClick={onToggleSettings}
                aria-label={activeSettings ? t('dashboard.widget.closeSettings') : t('dashboard.widget.editSettings')}
              >
                {activeSettings ? <X className="h-4 w-4" /> : <Settings2 className="h-4 w-4" />}
              </IconButton>
              <IconButton
                variant="ghost"
                size="sm"
                onClick={onRemove}
                aria-label={t('dashboard.widget.remove')}
              >
                <Trash2 className="h-4 w-4" />
              </IconButton>
            </>
          )}
        </div>
      </div>
      <div className="flex-1 p-4">
        {loading && (
          <div className="flex h-full min-h-[120px] items-center justify-center">
            <Spinner />
          </div>
        )}
        {loadError && !loading && (
          <div className="text-sm text-muted-foreground">{loadError}</div>
        )}
        {!loading && !loadError && WidgetComponent && (
          <BlockQueryProvider scope={blockQuery.scope}>
            <WidgetComponent
              mode={mode as 'view' | 'settings'}
              layout={item}
              context={context ?? { userId: '', tenantId: null, organizationId: null, userName: null, userEmail: null, userLabel: null }}
              settings={hydratedSettings}
              onSettingsChange={handleSettingsChange}
              refreshToken={refreshToken}
              onRefreshStateChange={handleRefreshStateChange}
            />
          </BlockQueryProvider>
        )}
      </div>
    </div>
  )
}
