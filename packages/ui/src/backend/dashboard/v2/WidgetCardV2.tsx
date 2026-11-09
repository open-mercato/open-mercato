"use client"

import * as React from 'react'
import { Copy, GripVertical, LayoutGrid, MoreHorizontal, Settings2, Trash2, X } from 'lucide-react'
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
  DashboardLayoutItem,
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
  widgetModule: DashboardWidgetModule<any> | null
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
  onEditWizard,
  onEdit,
  editorNote,
}: WidgetCardV2Props) {
  const t = useT()
  const [renderResetKey, setRenderResetKey] = React.useState(0)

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

  const WidgetComponent = widgetModule?.Widget as React.ComponentType<DashboardWidgetComponentProps<any>> | undefined
  const mode = settingsOpen && !onEditWizard ? 'settings' : 'view'
  const showHeader = editing || !meta.hideCardHeader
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
          <WidgetComponent
            mode={mode}
            layout={layout}
            settings={hydratedSettings}
            context={context}
            onSettingsChange={handleSettingsChange}
            refreshToken={refreshToken}
          />
        </React.Suspense>
      </WidgetErrorBoundary>
    )
  }

  return (
    <section
      className={cn(
        'flex h-full flex-col rounded-2xl',
        !chromeless && 'min-h-40 bg-card p-5 shadow-xs',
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
          <h2 className="min-w-0 truncate text-base leading-tight text-muted-foreground" title={title}>{title}</h2>
          {meta.moduleId && editing ? (
            <Tag variant="default" className="shrink-0">{t(`dashboard.v2.catalog.module.${meta.moduleId}`, humanizeModuleId(meta.moduleId))}</Tag>
          ) : null}
        </div>
        {editing ? (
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
        ) : onEdit ? (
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
        ) : null}
      </div>
      ) : null}
      {editing && editorNote ? <p className="mt-1 text-xs text-muted-foreground">{editorNote}</p> : null}
      <div className={cn('flex min-h-0 flex-1 flex-col', showHeader && 'mt-4')}>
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

/** A properties-panel group: a small heading above compact label and control rows. */
function PropertyGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl bg-muted/40 p-4">
      <h3 className="text-sm text-foreground">{title}</h3>
      {children}
    </section>
  )
}

function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      <span className="w-20 shrink-0 text-sm text-muted-foreground">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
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
