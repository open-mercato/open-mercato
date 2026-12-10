"use client"

import * as React from 'react'
import { Check, LayoutGrid, Sparkles, Wand2 } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@open-mercato/ui/primitives/drawer'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { resolveRegisteredLucideIcon } from '@open-mercato/ui/backend/icons/lucideRegistry'
import { VisualizationIllustration, type VisualizationKind, type WidgetIllustrationKind } from '@open-mercato/ui/backend/charts'
import type { DashboardWidgetCatalogItem } from './WidgetCardV2'

export const CUSTOM_METRIC_WIDGET_ID = 'dashboards.analytics.customMetric'
const CUSTOM_VISUALIZATIONS: VisualizationKind[] = ['kpi', 'line', 'bar', 'donut', 'table']
const ADDED_FEEDBACK_MS = 1500

export const FEATURED_WIDGET_IDS = new Set(['dashboards.analytics.customMetric', 'dashboards.analytics.aiInsights'])
const FEATURED_WIDGET_ICON: Record<string, typeof Sparkles> = {
  'dashboards.analytics.customMetric': Wand2,
  'dashboards.analytics.aiInsights': Sparkles,
}
const MODULE_GROUP_ORDER = ['dashboards', 'customers', 'sales', 'staff']

type AddWidgetDrawerProps = {
  open: boolean
  widgets: DashboardWidgetCatalogItem[]
  titleFor: (meta: DashboardWidgetCatalogItem) => string
  descriptionFor: (meta: DashboardWidgetCatalogItem) => string | null
  onOpenChange: (open: boolean) => void
  onAdd: (meta: DashboardWidgetCatalogItem) => void
  /** Thumbnail kind for a ready-made widget; widgets without one fall back to their icon. */
  illustrationFor?: (meta: DashboardWidgetCatalogItem) => WidgetIllustrationKind | null
  /** Starts the custom-metric wizard with the chosen chart type; enables the "New chart" section. */
  onCreateCustom?: (kind: VisualizationKind) => void
  /** How many copies of a widget the open view already holds; drives the "On this view" marker. */
  countFor?: (meta: DashboardWidgetCatalogItem) => number
}

export function humanizeModuleId(moduleId: string): string {
  return moduleId.replace(/[_-]+/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase())
}

function widgetGlyph(meta: DashboardWidgetCatalogItem) {
  return FEATURED_WIDGET_ICON[meta.id] ?? resolveRegisteredLucideIcon(meta.icon ?? undefined) ?? LayoutGrid
}

function WidgetIconTile({ meta, featured }: { meta: DashboardWidgetCatalogItem; featured: boolean }) {
  const Featured = FEATURED_WIDGET_ICON[meta.id]
  const Resolved = Featured ?? resolveRegisteredLucideIcon(meta.icon ?? undefined) ?? LayoutGrid
  return (
    <span
      className={
        featured
          ? 'flex size-9 flex-none items-center justify-center rounded-md bg-card text-foreground'
          : 'flex size-9 flex-none items-center justify-center rounded-md bg-card text-muted-foreground'
      }
    >
      <Resolved className="size-4" aria-hidden="true" />
    </span>
  )
}

export function AddWidgetDrawer({ open, widgets, titleFor, descriptionFor, onOpenChange, onAdd, illustrationFor, onCreateCustom, countFor }: AddWidgetDrawerProps) {
  const t = useT()
  const [query, setQuery] = React.useState('')
  const [justAdded, setJustAdded] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (open) setQuery('')
  }, [open])

  React.useEffect(() => {
    if (!justAdded) return
    const handle = setTimeout(() => setJustAdded(null), ADDED_FEEDBACK_MS)
    return () => clearTimeout(handle)
  }, [justAdded])

  const customMeta = onCreateCustom ? widgets.find((meta) => meta.id === CUSTOM_METRIC_WIDGET_ID) ?? null : null

  const normalizedQuery = query.trim().toLowerCase()
  const matches = React.useCallback((meta: DashboardWidgetCatalogItem) => {
    if (!normalizedQuery) return true
    const haystack = `${titleFor(meta)} ${descriptionFor(meta) ?? ''}`.toLowerCase()
    return haystack.includes(normalizedQuery)
  }, [descriptionFor, normalizedQuery, titleFor])

  const visible = widgets.filter((meta) => matches(meta) && !(customMeta && meta.id === CUSTOM_METRIC_WIDGET_ID))
  const customKinds = customMeta
    ? CUSTOM_VISUALIZATIONS.filter((kind) => !normalizedQuery || t(`dashboard.v2.catalog.visualization.${kind}`).toLowerCase().includes(normalizedQuery) || titleFor(customMeta).toLowerCase().includes(normalizedQuery))
    : []
  const featured = visible.filter((meta) => FEATURED_WIDGET_IDS.has(meta.id))
  const rest = visible.filter((meta) => !FEATURED_WIDGET_IDS.has(meta.id))

  const groups = React.useMemo(() => {
    const byModule = new Map<string, DashboardWidgetCatalogItem[]>()
    for (const meta of rest) {
      const moduleId = meta.moduleId ?? 'other'
      const bucket = byModule.get(moduleId) ?? []
      bucket.push(meta)
      byModule.set(moduleId, bucket)
    }
    return [...byModule.entries()].sort(([left], [right]) => {
      const leftIndex = MODULE_GROUP_ORDER.indexOf(left)
      const rightIndex = MODULE_GROUP_ORDER.indexOf(right)
      if (leftIndex !== -1 || rightIndex !== -1) {
        return (leftIndex === -1 ? MODULE_GROUP_ORDER.length : leftIndex) - (rightIndex === -1 ? MODULE_GROUP_ORDER.length : rightIndex)
      }
      return left.localeCompare(right)
    })
  }, [rest])

  const tileClass = 'h-auto w-full flex-col items-stretch gap-2 whitespace-normal rounded-xl p-2 text-left font-normal'

  const renderTile = (meta: DashboardWidgetCatalogItem, isFeatured: boolean) => {
    const description = descriptionFor(meta)
    const illustration = illustrationFor?.(meta) ?? null
    const justNow = justAdded === meta.id
    const count = countFor?.(meta) ?? (justNow ? 1 : 0)
    const onViewLabel = count > 1 ? t('dashboard.v2.catalog.onViewCount', { count }) : t('dashboard.v2.catalog.onView')
    return (
      <Button
        key={meta.id}
        type="button"
        variant="outline"
        className={cn(tileClass, count > 0 && 'border-status-success-icon', justNow && 'ring-2 ring-status-success-border')}
        title={description ?? undefined}
        onClick={() => { onAdd(meta); setJustAdded(meta.id) }}
      >
        <span className="relative flex aspect-video items-center justify-center overflow-hidden rounded-lg bg-muted/40">
          {illustration ? <VisualizationIllustration kind={illustration} seed={meta.id} icon={widgetGlyph(meta)} /> : <WidgetIconTile meta={meta} featured={isFeatured} />}
          {count > 0 ? (
            <span
              className="absolute right-1.5 top-1.5 inline-flex h-5 min-w-5 items-center justify-center gap-0.5 rounded-full bg-status-success-icon px-1 text-xs tabular-nums text-white"
              title={onViewLabel}
              data-slot="widget-on-view"
            >
              <Check className="size-3" aria-hidden="true" />
              {count > 1 ? count : null}
              <span className="sr-only">{onViewLabel}</span>
            </span>
          ) : null}
        </span>
        <span className="line-clamp-2 px-1 pb-0.5 text-sm text-foreground">{titleFor(meta)}</span>
      </Button>
    )
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('dashboard.v2.addWidget')}</DrawerTitle>
          <DrawerDescription>{t('dashboard.v2.catalog.subtitle')}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="space-y-10">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={t('dashboard.v2.catalog.searchPlaceholder')}
            aria-label={t('dashboard.v2.catalog.searchPlaceholder')}
          />
          {visible.length === 0 && customKinds.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {normalizedQuery
                ? t('dashboard.v2.catalog.noResults', { query: query.trim() })
                : t('dashboard.v2.noWidgetsToAdd')}
            </p>
          ) : null}
          {customMeta && onCreateCustom && customKinds.length > 0 ? (
            <div className="space-y-4">
              <h3 className="text-base text-foreground">{t('dashboard.v2.catalog.newChart')}</h3>
              <div className="grid grid-cols-3 gap-3">
                {customKinds.map((kind) => (
                  <Button key={kind} type="button" variant="outline" className={tileClass} onClick={() => onCreateCustom(kind)}>
                    <span className="flex aspect-video overflow-hidden rounded-lg bg-muted/40">
                      <VisualizationIllustration kind={kind} />
                    </span>
                    <span className="line-clamp-2 px-1 pb-0.5 text-sm text-foreground">{t(`dashboard.v2.catalog.visualization.${kind}`)}</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
          {featured.length > 0 ? (
            <div className="space-y-4">
              <h3 className="text-base text-foreground">{t('dashboard.v2.featuredWidgets')}</h3>
              <div className="grid grid-cols-3 gap-3">{featured.map((meta) => renderTile(meta, true))}</div>
            </div>
          ) : null}
          {groups.map(([moduleId, entries]) => (
            <div key={moduleId} className="space-y-4">
              <h3 className="text-base text-foreground">
                {t(`dashboard.v2.catalog.module.${moduleId}`, humanizeModuleId(moduleId))}
              </h3>
              <div className="grid grid-cols-3 gap-3">{entries.map((meta) => renderTile(meta, false))}</div>
            </div>
          ))}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}
