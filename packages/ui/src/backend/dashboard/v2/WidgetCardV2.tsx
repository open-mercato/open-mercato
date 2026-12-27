"use client"

import * as React from 'react'
import { Copy, Filter, FilterX, GripVertical, LayoutGrid, MoreHorizontal, Settings2, Trash2, X } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { resolveRegisteredLucideIcon } from '@open-mercato/ui/backend/icons/lucideRegistry'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import type {
  DashboardBlockQuery,
  DashboardLayoutItem,
  DashboardViewFilter,
  DashboardWidgetAccent,
  DashboardWidgetComponentProps,
  DashboardWidgetHeight,
  DashboardWidgetMetadata,
  DashboardWidgetModule,
  DashboardWidgetRenderContext,
  DashboardWidgetSize,
} from '@open-mercato/shared/modules/dashboard/widgets'
import type { DashboardSortableHandle } from './GridLayout'
import { humanizeModuleId } from './AddWidgetDrawer'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { BlockQueryProvider, useBlockQueryController } from '../blockQuery'
import { useAnalyticsCatalog } from '../analyticsCatalog'
import { PropertyGroup, PropertyRow } from './PropertyRow'

const BlockDataSection = React.lazy(() => import('./BlockDataSection'))

const logger = createLogger('ui').child({ component: 'DashboardWidgetCardV2' })

export type DashboardWidgetCatalogItem = Omit<DashboardWidgetMetadata, 'description'> & {
  description?: string | null
  defaultSize?: DashboardWidgetSize
  defaultEnabled?: boolean
  defaultSettings?: unknown
  features?: string[]
  moduleId?: string
  icon?: string | null
  loaderKey: string
}

type WidgetCardV2Props = {
  layout: DashboardLayoutItem
  meta: DashboardWidgetCatalogItem
  title: string
  description?: string | null
  widgetModule: DashboardWidgetModule<unknown> | null
  loading: boolean
  loadError?: string | null
  context: DashboardWidgetRenderContext
  editing: boolean
  settingsOpen: boolean
  refreshToken: number
  dragHandle: DashboardSortableHandle
  dragging?: boolean
  onRetry: () => void
  onRemove: () => void
  onDuplicate: () => void
  onSizeChange: (size: DashboardWidgetSize) => void
  onHeightChange: (height: DashboardWidgetHeight | undefined) => void
  onAccentChange: (accent: DashboardWidgetAccent | undefined) => void
  onSettingsChange: (next: unknown) => void
  onToggleSettings: () => void
  /** Stores the block's own filters, order and date; absent on read-only cards. */
  onQueryChange?: (query: DashboardBlockQuery | undefined) => void
  /** Filters of the open view; every block that can apply them is narrowed. */
  viewFilters?: DashboardViewFilter[]
  /** Names of the view filter dimensions, for the mark on a block that a filter does not reach. */
  viewFilterLabels?: Record<string, string>
  /** Reports the analytics entities the block requests, so the view can offer matching filters. */
  onEntityTypes?: (entityTypes: string[]) => void
  onEditWizard?: () => void
  /** View-mode entry point into customizing this card (enters draft mode with its settings open). */
  onEdit?: () => void
  /** Why the composer placed this card; shown under the title while editing a composed draft. */
  editorNote?: string | null
}

type ErrorBoundaryProps = {
  children: React.ReactNode
  errorLabel: string
  retryLabel: string
  resetKey: number
  onRetry: () => void
}

type ErrorBoundaryState = { hasError: boolean }

class WidgetErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false })
    }
  }

  componentDidCatch(error: unknown) {
    logger.error('Dashboard widget render failed', { err: error })
  }

  render() {
    if (!this.state.hasError) return this.props.children
    return (
      <ErrorMessage
        label={this.props.errorLabel}
        action={(
          <Button type="button" variant="outline" size="sm" onClick={this.props.onRetry}>
            {this.props.retryLabel}
          </Button>
        )}
      />
    )
  }
}

const SIZE_OPTIONS: DashboardWidgetSize[] = ['sm', 'md', 'lg', 'full']
const HEIGHT_OPTIONS: (DashboardWidgetHeight | undefined)[] = [undefined, 'sm', 'md', 'lg']
const ACCENT_OPTIONS: DashboardWidgetAccent[] = ['neutral', 'info', 'success', 'warning', 'error', 'brand']

// Ambient identity: a faint surface wash + accent border, anchored by a solid
// icon tile in the header (see ACCENT_SWATCH). Kept subtle so the value stays
// the loudest thing on the card; absent accent renders the neutral card as before.
const ACCENT_CLASS: Record<DashboardWidgetAccent, string> = {
  neutral: 'border-status-neutral-border bg-status-neutral-bg/40',
  info: 'border-status-info-border bg-status-info-bg/40',
  success: 'border-status-success-border bg-status-success-bg/40',
  warning: 'border-status-warning-border bg-status-warning-bg/40',
  error: 'border-status-error-border bg-status-error-bg/40',
  brand: 'border-brand-violet/40 bg-brand-violet/5',
}

const ACCENT_SWATCH: Record<DashboardWidgetAccent, string> = {
  neutral: 'bg-status-neutral-icon',
  info: 'bg-status-info-icon',
  success: 'bg-status-success-icon',
  warning: 'bg-status-warning-icon',
  error: 'bg-status-error-icon',
  brand: 'bg-brand-violet',
}

function WidgetAccentIcon({ name, className }: { name?: string | null; className?: string }) {
  const Resolved = resolveRegisteredLucideIcon(name ?? undefined) ?? LayoutGrid
  return <Resolved className={className} aria-hidden="true" />
}

export function WidgetCardV2({
  layout,
  meta,
  title,
  widgetModule,
  loading,
  loadError,
  context,
  editing,
  settingsOpen,
  refreshToken,
  dragHandle,
  dragging,
  onRetry,
  onRemove,
  onDuplicate,
  onSizeChange,
  onHeightChange,
  onAccentChange,
  onSettingsChange,
  onToggleSettings,
  onQueryChange,
  viewFilters,
  viewFilterLabels,
  onEntityTypes,
  onEditWizard,
  onEdit,
  editorNote,
}: WidgetCardV2Props) {
  const t = useT()
  const [renderResetKey, setRenderResetKey] = React.useState(0)
  const blockQuery = useBlockQueryController(layout.query, viewFilters, layout.id)
  const observation = blockQuery.observation
  const catalog = useAnalyticsCatalog(observation.usesSharedData)

  const dataEntities = React.useMemo(() => {
    if (!catalog) return []
    return observation.entityTypes
      .map((entityType) => catalog.find((entity) => entity.entityType === entityType))
      .filter((entity): entity is NonNullable<typeof entity> => Boolean(entity))
      .filter((entity) => entity.filterFields.some((filterField) => !filterField.via) || entity.dateFields.length > 1)
  }, [catalog, observation.entityTypes])

  const dateLabel = React.useMemo(() => {
    if (!catalog || meta.chromelessCard) return null
    const entityType = layout.query && observation.dateFields[layout.query.entityType]
      ? layout.query.entityType
      : observation.entityTypes.find((candidate) => observation.dateFields[candidate])
    if (!entityType) return null
    const field = observation.dateFields[entityType]
    return catalog.find((entity) => entity.entityType === entityType)?.dateFields.find((dateField) => dateField.field === field)?.label ?? null
  }, [catalog, layout.query, meta.chromelessCard, observation.dateFields, observation.entityTypes])

  const ownFilterCount = layout.query?.filters?.length ?? 0

  const onEntityTypesRef = React.useRef(onEntityTypes)
  React.useEffect(() => { onEntityTypesRef.current = onEntityTypes }, [onEntityTypes])
  React.useEffect(() => { onEntityTypesRef.current?.(observation.entityTypes) }, [observation.entityTypes])

  // A shared dimension (one that spans entities, such as the owner) is expected to narrow the whole
  // view. A block that could not apply it, or that reads its own endpoint, says so.
  const unappliedFilterLabels = React.useMemo(() => {
    const sharedDimensions = (viewFilters ?? []).map((filter) => filter.dimension).filter((dimension) => !dimension.includes(':'))
    if (sharedDimensions.length === 0 || meta.chromelessCard) return []
    const readsOwnEndpoint = !observation.usesSharedData && !!meta.visualization && meta.visualization !== 'text'
    const skipped = new Set(Object.values(observation.skippedByEntity).flat())
    return sharedDimensions
      .filter((dimension) => readsOwnEndpoint || skipped.has(dimension))
      .map((dimension) => viewFilterLabels?.[dimension] ?? dimension)
  }, [meta.chromelessCard, meta.visualization, observation.skippedByEntity, observation.usesSharedData, viewFilterLabels, viewFilters])

  const hydratedSettings = React.useMemo(() => {
    const raw = layout.settings ?? meta.defaultSettings ?? null
    if (!widgetModule?.hydrateSettings) return raw
    try {
      return widgetModule.hydrateSettings(raw)
    } catch (err) {
      logger.warn('Failed to hydrate dashboard widget settings', { err })
      return raw
    }
  }, [layout.settings, meta.defaultSettings, widgetModule])

  const handleSettingsChange = React.useCallback((next: unknown) => {
    let raw = next
    if (widgetModule?.dehydrateSettings) {
      try {
        raw = widgetModule.dehydrateSettings(next as never)
      } catch (err) {
        logger.warn('Failed to dehydrate dashboard widget settings', { err })
      }
    }
    onSettingsChange(raw)
  }, [onSettingsChange, widgetModule])

  const handleRetry = React.useCallback(() => {
    setRenderResetKey((value) => value + 1)
    onRetry()
  }, [onRetry])

  const WidgetComponent = widgetModule?.Widget as React.ComponentType<DashboardWidgetComponentProps<unknown>> | undefined
  const mode = settingsOpen && !onEditWizard ? 'settings' : 'view'
  // A widget that draws its own header keeps it while editing: the card then adds only its controls, so
  // the title never shows twice. The card header returns while the properties panel replaces the widget.
  const ownHeader = !!meta.hideCardHeader && !meta.chromelessCard
  const showHeader = ownHeader ? settingsOpen : editing || !meta.hideCardHeader
  // A widget that owns its identity (hero panels) renders without the card chrome
  // in view mode; editing restores it so the drag handle and title have a frame.
  const chromeless = !editing && !!meta.chromelessCard
  const dragAttributes = dragHandle.attributes as React.ButtonHTMLAttributes<HTMLButtonElement>
  const dragListeners = dragHandle.listeners as React.ButtonHTMLAttributes<HTMLButtonElement> | undefined

  const renderWidgetBody = () => {
    if (loading) return <WidgetSkeleton />
    if (loadError || !WidgetComponent) {
      return (
        <ErrorMessage
          label={loadError ?? t('dashboard.v2.widgetLoadFailed')}
          action={<Button type="button" variant="outline" size="sm" onClick={onRetry}>{t('dashboard.widget.refresh')}</Button>}
        />
      )
    }
    return (
      <WidgetErrorBoundary
        errorLabel={t('dashboard.v2.widgetLoadFailed')}
        retryLabel={t('dashboard.widget.refresh')}
        resetKey={renderResetKey + refreshToken}
        onRetry={handleRetry}
      >
        <React.Suspense fallback={<WidgetSkeleton />}>
          <BlockQueryProvider scope={blockQuery.scope} dateLabel={dateLabel}>
            <WidgetComponent
              mode={mode}
              layout={layout}
              settings={hydratedSettings}
              context={context}
              onSettingsChange={handleSettingsChange}
              refreshToken={refreshToken}
            />
          </BlockQueryProvider>
        </React.Suspense>
      </WidgetErrorBoundary>
    )
  }

  // Every card opens customization from the same top-right button, also when the widget draws its own header.
  const editButton = onEdit ? (
    <IconButton
      type="button"
      variant="ghost"
      size="sm"
      className="shrink-0 text-muted-foreground"
      aria-label={t('dashboard.v2.customizeCard.title')}
      title={t('dashboard.v2.customizeCard.title')}
      onClick={onEdit}
    >
      <MoreHorizontal className="size-4" />
    </IconButton>
  ) : null

  const ownFiltersLabel = t('dashboard.v2.block.data.filtersCount', { count: ownFilterCount })
  const filterIndicator = ownFilterCount === 0 ? null : onEdit ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="shrink-0 gap-1 px-1.5 tabular-nums text-muted-foreground"
      aria-label={ownFiltersLabel}
      title={ownFiltersLabel}
      data-slot="block-filter-count"
      onClick={onEdit}
    >
      <Filter className="size-4" aria-hidden="true" />
      {ownFilterCount}
    </Button>
  ) : (
    <span
      className="inline-flex h-8 shrink-0 items-center gap-1 px-1.5 text-sm tabular-nums text-muted-foreground"
      title={ownFiltersLabel}
      data-slot="block-filter-count"
    >
      <Filter className="size-4" aria-hidden="true" />
      {ownFilterCount}
      <span className="sr-only">{ownFiltersLabel}</span>
    </span>
  )
  const unappliedLabel = unappliedFilterLabels.length > 0
    ? t('dashboard.v2.filters.notNarrowed', { filters: unappliedFilterLabels.join(', ') })
    : null
  const unappliedMark = unappliedLabel ? (
    <SimpleTooltip content={unappliedLabel}>
      <span
        className="inline-flex size-8 shrink-0 items-center justify-center text-muted-foreground"
        tabIndex={0}
        role="img"
        aria-label={unappliedLabel}
        data-slot="block-filter-skipped"
      >
        <FilterX className="size-4" aria-hidden="true" />
      </span>
    </SimpleTooltip>
  ) : null
  const viewControls = unappliedMark || filterIndicator || editButton ? (
    <div className="flex shrink-0 items-center gap-1">
      {unappliedMark}
      {filterIndicator}
      {editButton}
    </div>
  ) : null

  const controls = editing ? (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              ref={dragHandle.setActivatorNodeRef as React.Ref<HTMLButtonElement>}
              type="button"
              variant="ghost"
              size="sm"
              className="cursor-grab touch-none active:cursor-grabbing"
              aria-label={t('dashboard.v2.dragWidget')}
              {...dragAttributes}
              {...dragListeners}
            >
              <GripVertical className="size-4" />
            </IconButton>
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              className={cn(settingsOpen && 'bg-muted text-foreground')}
              aria-label={t('dashboard.v2.customizeCard.title')}
              title={t('dashboard.v2.customizeCard.title')}
              onClick={onToggleSettings}
            >
              <Settings2 className="size-4" />
            </IconButton>
            <WidgetActionsMenu onDuplicate={onDuplicate} onRemove={onRemove} />
          </div>
  ) : viewControls

  return (
    <section
      className={cn(
        'relative flex h-full flex-col rounded-2xl',
        // A widget that is a canvas of its own cards (generated view, brief) gets an outline while editing, not a
        // filled card: a white surface under white tiles would erase them.
        !chromeless && (meta.chromelessCard ? 'min-h-40 border border-dashed border-border p-5' : 'min-h-40 border border-border bg-card p-5 shadow-xs has-[[data-slot=kpi-explorer-trigger]]:transition-shadow has-[[data-slot=kpi-explorer-trigger]]:hover:shadow-md'),
        !chromeless && layout.accent && cn('border', ACCENT_CLASS[layout.accent]),
        dragging && 'opacity-70',
      )}
    >
      {showHeader ? (
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={cn('flex size-8 flex-none items-center justify-center rounded-lg', layout.accent ? cn('text-white', ACCENT_SWATCH[layout.accent]) : 'bg-muted text-muted-foreground')}>
            <WidgetAccentIcon name={meta.icon} className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col">
            <h2 className="min-w-0 truncate text-base leading-tight text-muted-foreground" title={title}>{title}</h2>
            {dateLabel && !settingsOpen ? (
              <span className="min-w-0 truncate text-xs text-muted-foreground" data-slot="tile-date">{dateLabel}</span>
            ) : null}
          </div>
          {meta.moduleId && editing ? (
            <Tag variant="default" className="shrink-0">{t(`dashboard.v2.catalog.module.${meta.moduleId}`, humanizeModuleId(meta.moduleId))}</Tag>
          ) : null}
        </div>
        {controls}
      </div>
      ) : null}
      {!showHeader && !chromeless && controls ? (
        <div className="absolute right-4 top-4 z-10">{controls}</div>
      ) : null}
      {editing && editorNote ? <p className="mt-1 text-xs text-muted-foreground">{editorNote}</p> : null}
      <div className={cn('flex min-h-0 flex-1 flex-col', showHeader && 'mt-4', !showHeader && !chromeless && controls && (editing ? '[&_[data-slot=tile-header]]:pr-24' : unappliedMark && filterIndicator ? '[&_[data-slot=tile-header]]:pr-28' : unappliedMark || filterIndicator ? '[&_[data-slot=tile-header]]:pr-20' : '[&_[data-slot=tile-header]]:pr-8'))}>
        {settingsOpen ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3" data-slot="widget-properties">
            <PropertyGroup title={t('dashboard.v2.customizeCard.content')}>
              {onEditWizard ? (
                <Button type="button" variant="outline" size="sm" onClick={onEditWizard}>
                  <Settings2 className="size-4" />
                  {t('dashboard.v2.customizeCard.editContent')}
                </Button>
              ) : (
                <div className="text-sm">{renderWidgetBody()}</div>
              )}
            </PropertyGroup>
            {onQueryChange && dataEntities.length > 0 ? (
              <PropertyGroup title={t('dashboard.v2.block.data.title')}>
                <React.Suspense fallback={null}>
                  <BlockDataSection
                    entities={dataEntities}
                    query={layout.query}
                    observedDateFields={observation.dateFields}
                    sortableEntityTypes={observation.sortableEntityTypes}
                    onChange={onQueryChange}
                  />
                </React.Suspense>
              </PropertyGroup>
            ) : null}
            <PropertyGroup title={t('dashboard.v2.customizeCard.appearance')}>
              <AppearanceControls
                size={layout.size ?? meta.defaultSize ?? 'md'}
                height={layout.height}
                accent={layout.accent}
                onSizeChange={onSizeChange}
                onHeightChange={onHeightChange}
                onAccentChange={onAccentChange}
              />
            </PropertyGroup>
            <div className="flex justify-end">
              <Button type="button" size="sm" onClick={onToggleSettings}>
                {t('dashboard.v2.settingsDone')}
              </Button>
            </div>
          </div>
        ) : (
          renderWidgetBody()
        )}
      </div>
    </section>
  )
}

function AppearanceControls({
  size,
  height,
  accent,
  onSizeChange,
  onHeightChange,
  onAccentChange,
}: {
  size: DashboardWidgetSize
  height?: DashboardWidgetHeight
  accent?: DashboardWidgetAccent
  onSizeChange: (size: DashboardWidgetSize) => void
  onHeightChange: (height: DashboardWidgetHeight | undefined) => void
  onAccentChange: (accent: DashboardWidgetAccent | undefined) => void
}) {
  const t = useT()
  return (
    <div className="space-y-2.5">
      <PropertyRow label={t('dashboard.v2.sizeLabel')}>
        <SegmentedControl
          size="sm"
          value={size}
          onValueChange={(value) => onSizeChange(value as DashboardWidgetSize)}
          aria-label={t('dashboard.v2.sizeLabel')}
        >
          {SIZE_OPTIONS.map((option) => (
            <SegmentedControlItem key={option} value={option} className="min-w-10" title={t(`dashboard.v2.size.${option}`)}>
              {t(`dashboard.v2.sizeShort.${option}`)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </PropertyRow>
      <PropertyRow label={t('dashboard.v2.heightLabel')}>
        <SegmentedControl
          size="sm"
          value={height ?? 'auto'}
          onValueChange={(value) => onHeightChange(value === 'auto' ? undefined : (value as DashboardWidgetHeight))}
          aria-label={t('dashboard.v2.heightLabel')}
        >
          {HEIGHT_OPTIONS.map((option) => (
            <SegmentedControlItem key={option ?? 'auto'} value={option ?? 'auto'} className="min-w-10" title={t(`dashboard.v2.height.${option ?? 'auto'}`)}>
              {t(`dashboard.v2.heightShort.${option ?? 'auto'}`)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </PropertyRow>
      <PropertyRow label={t('dashboard.v2.accent.label')}>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label={t('dashboard.v2.accent.label')}>
          <SwatchButton label={t('dashboard.v2.accent.none')} selected={!accent} onClick={() => onAccentChange(undefined)}>
            <X className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </SwatchButton>
          {ACCENT_OPTIONS.map((option) => (
            <SwatchButton key={option} label={t(`dashboard.v2.accent.${option}`)} selected={accent === option} onClick={() => onAccentChange(option)}>
              <span className={cn('size-4 rounded-full', ACCENT_SWATCH[option])} aria-hidden="true" />
            </SwatchButton>
          ))}
        </div>
      </PropertyRow>
    </div>
  )
}

function SwatchButton({ label, selected, onClick, children }: { label: string; selected: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="sm"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn('rounded-full bg-card', selected ? 'ring-2 ring-foreground' : 'ring-1 ring-border hover:ring-muted-foreground/50')}
    >
      {children}
    </IconButton>
  )
}

function WidgetActionsMenu({ onDuplicate, onRemove }: { onDuplicate: () => void; onRemove: () => void }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const closeAnd = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton type="button" variant="ghost" size="sm" aria-label={t('dashboard.v2.widgetActions')} title={t('dashboard.v2.widgetActions')}>
          <MoreHorizontal className="size-4" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 space-y-1 p-1">
        <Button type="button" variant="ghost" size="sm" className="w-full justify-start" onClick={closeAnd(onDuplicate)}>
          <Copy className="size-4" />
          {t('dashboard.v2.duplicateWidget')}
        </Button>
        <Button type="button" variant="ghost" size="sm" className="w-full justify-start text-destructive hover:text-destructive" onClick={closeAnd(onRemove)}>
          <Trash2 className="size-4" />
          {t('dashboard.v2.removeWidget')}
        </Button>
      </PopoverContent>
    </Popover>
  )
}

function WidgetSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      <div className="h-6 w-24 animate-pulse rounded-md bg-muted" />
      <div className="h-16 animate-pulse rounded-md bg-muted" />
      <div className="h-4 w-2/3 animate-pulse rounded-md bg-muted" />
    </div>
  )
}
