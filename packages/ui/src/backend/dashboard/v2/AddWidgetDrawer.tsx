"use client"

import * as React from 'react'
import { LayoutGrid, Sparkles, Wand2 } from 'lucide-react'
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
import type { DashboardWidgetCatalogItem } from './WidgetCardV2'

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
}

function humanizeModuleId(moduleId: string): string {
  return moduleId.replace(/[_-]+/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase())
}

function WidgetIconTile({ meta, featured }: { meta: DashboardWidgetCatalogItem; featured: boolean }) {
  const Featured = FEATURED_WIDGET_ICON[meta.id]
  const Resolved = Featured ?? resolveRegisteredLucideIcon(meta.icon ?? undefined) ?? LayoutGrid
  return (
    <span
      className={
        featured
          ? 'flex size-9 flex-none items-center justify-center rounded-md bg-brand-violet/10 text-brand-violet'
          : 'flex size-9 flex-none items-center justify-center rounded-md bg-muted text-muted-foreground'
      }
    >
      <Resolved className="size-4" aria-hidden="true" />
    </span>
  )
}

export function AddWidgetDrawer({ open, widgets, titleFor, descriptionFor, onOpenChange, onAdd }: AddWidgetDrawerProps) {
  const t = useT()
  const [query, setQuery] = React.useState('')

  React.useEffect(() => {
    if (open) setQuery('')
  }, [open])

  const normalizedQuery = query.trim().toLowerCase()
  const matches = React.useCallback((meta: DashboardWidgetCatalogItem) => {
    if (!normalizedQuery) return true
    const haystack = `${titleFor(meta)} ${descriptionFor(meta) ?? ''}`.toLowerCase()
    return haystack.includes(normalizedQuery)
  }, [descriptionFor, normalizedQuery, titleFor])

  const visible = widgets.filter(matches)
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

  const renderRow = (meta: DashboardWidgetCatalogItem, isFeatured: boolean) => {
    const description = descriptionFor(meta)
    return (
      <div key={meta.id} className="flex items-start gap-3 rounded-lg border border-border p-3">
        <WidgetIconTile meta={meta} featured={isFeatured} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground">{titleFor(meta)}</p>
          {description ? <p className="line-clamp-2 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => onAdd(meta)}>
          {t('dashboard.v2.catalog.add')}
        </Button>
      </div>
    )
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('dashboard.v2.addWidget')}</DrawerTitle>
          <DrawerDescription>{t('dashboard.v2.catalog.subtitle')}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="space-y-4">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={t('dashboard.v2.catalog.searchPlaceholder')}
            aria-label={t('dashboard.v2.catalog.searchPlaceholder')}
          />
          {visible.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {normalizedQuery
                ? t('dashboard.v2.catalog.noResults', { query: query.trim() })
                : t('dashboard.v2.noWidgetsToAdd')}
            </p>
          ) : null}
          {featured.length > 0 ? (
            <div className="space-y-2">
              <p className="text-overline font-semibold uppercase tracking-widest text-muted-foreground">{t('dashboard.v2.featuredWidgets')}</p>
              <div className="space-y-2">{featured.map((meta) => renderRow(meta, true))}</div>
            </div>
          ) : null}
          {groups.map(([moduleId, entries]) => (
            <div key={moduleId} className="space-y-2">
              <p className="text-overline font-semibold uppercase tracking-widest text-muted-foreground">
                {t(`dashboard.v2.catalog.module.${moduleId}`, humanizeModuleId(moduleId))}
              </p>
              <div className="space-y-2">{entries.map((meta) => renderRow(meta, false))}</div>
            </div>
          ))}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}
