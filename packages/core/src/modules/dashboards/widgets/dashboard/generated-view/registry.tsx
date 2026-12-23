"use client"

import * as React from 'react'
import { JSONUIProvider, Renderer, defineRegistry } from '@json-render/react'
import type { DashboardLayoutItem, DashboardWidgetModule, DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { cn } from '@open-mercato/shared/lib/utils'
import { useDashboardCatalog } from '@open-mercato/ui/backend/dashboard/catalogContext'
import { loadDashboardWidgetModule } from '@open-mercato/ui/backend/dashboard/widgetRegistry'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { TileHeader } from '@open-mercato/ui/backend/charts'
import { resolveRegisteredLucideIcon } from '@open-mercato/ui/backend/icons/lucideRegistry'
import CustomMetricWidgetClient from '../custom-metric/widget.client'
import { generativeCatalog, type GenerativeSpec } from '../../../lib/generative/catalog'
import { toCustomMetricSettings, type QueryBlockType } from '../../../lib/generative/validate'
import { BreakdownBlock, FunnelBlock, LeaderBlock, StatusStripBlock, TargetBlock } from './blocks'

const logger = createLogger('dashboards').child({ component: 'generative-registry' })

type GenerativeHost = {
  context: DashboardWidgetRenderContext
  refreshToken: number
}

const GenerativeHostContext = React.createContext<GenerativeHost | null>(null)

function useGenerativeHost(): GenerativeHost {
  const host = React.useContext(GenerativeHostContext)
  if (!host) throw new Error('[internal] generative blocks must render inside GenerativeCanvas')
  return host
}

const GRID_COLUMNS: Record<number, string> = {
  2: 'md:grid-cols-2',
  3: 'md:grid-cols-3',
  4: 'md:grid-cols-2 xl:grid-cols-4',
}

function Block({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('flex h-full min-w-0 flex-col rounded-2xl border border-border bg-card p-5 shadow-xs has-[[data-slot=kpi-explorer-trigger]]:transition-shadow has-[[data-slot=kpi-explorer-trigger]]:hover:shadow-md', className)}>{children}</div>
}

function syntheticLayout(id: string, widgetId: string, settings: unknown): DashboardLayoutItem {
  return { id, widgetId, order: 0, priority: 0, size: 'md', settings }
}

function QueryBlock({ type, props }: { type: QueryBlockType; props: Record<string, unknown> }) {
  const host = useGenerativeHost()
  const settings = React.useMemo(() => toCustomMetricSettings(type, props), [props, type])
  const layout = React.useMemo(() => syntheticLayout(`generative-${type}`, 'dashboards.analytics.customMetric', settings), [settings, type])
  const content = <CustomMetricWidgetClient mode="view" layout={layout} settings={settings} context={host.context} onSettingsChange={() => {}} refreshToken={host.refreshToken} />
  return <Block>{content}</Block>
}

type CustomBlockType = Exclude<QueryBlockType, 'Metric' | 'Chart' | 'Table'>

function CustomBlock({ type, props }: { type: CustomBlockType; props: Record<string, unknown> }) {
  const host = useGenerativeHost()
  const settings = React.useMemo(() => toCustomMetricSettings(type, props), [props, type])
  const title = typeof props.title === 'string' ? props.title : ''
  const shared = { title, settings, context: host.context, refreshToken: host.refreshToken }
  return (
    <Block>
      {type === 'Funnel' ? <FunnelBlock {...shared} /> : null}
      {type === 'Target' ? <TargetBlock {...shared} target={Number(props.target)} /> : null}
      {type === 'Leader' ? <LeaderBlock {...shared} /> : null}
      {type === 'Breakdown' ? <BreakdownBlock {...shared} /> : null}
      {type === 'StatusStrip' ? <StatusStripBlock {...shared} /> : null}
    </Block>
  )
}

function WidgetGlyph({ name }: { name: string }) {
  const Icon = resolveRegisteredLucideIcon(name)
  return Icon ? <Icon aria-hidden="true" /> : null
}

function EmbeddedWidget({ widgetId }: { widgetId: string }) {
  const t = useT()
  const host = useGenerativeHost()
  const catalog = useDashboardCatalog()
  const entry = catalog?.entries.find((candidate) => candidate.id === widgetId) ?? null
  const [module, setModule] = React.useState<DashboardWidgetModule<unknown> | null>(null)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    if (!entry) return
    let cancelled = false
    setFailed(false)
    loadDashboardWidgetModule(entry.loaderKey)
      .then((loaded) => { if (!cancelled) setModule((loaded as DashboardWidgetModule<unknown> | null) ?? null) })
      .catch((err) => {
        logger.error('Failed to load an embedded dashboard widget', { err, widgetId })
        if (!cancelled) setFailed(true)
      })
    return () => { cancelled = true }
  }, [entry, widgetId])

  if (!entry || failed) {
    return <Block><p className="text-sm text-muted-foreground">{t('dashboards.widgets.ask.embedUnavailable')}</p></Block>
  }
  if (!module) {
    return <Block><div className="flex min-h-24 items-center justify-center"><Spinner className="size-4" /></div></Block>
  }
  const settings = module.hydrateSettings ? module.hydrateSettings(entry.defaultSettings ?? module.metadata.defaultSettings ?? null) : (entry.defaultSettings ?? module.metadata.defaultSettings ?? null)
  const layout = syntheticLayout(`generative-widget-${widgetId}`, widgetId, settings)
  const WidgetComponent = module.Widget
  const showTitle = !module.metadata.hideCardHeader
  return (
    <Block className={cn(module.metadata.chromelessCard && 'border-0 bg-transparent p-0')}>
      {showTitle ? <TileHeader className="mb-4" title={entry.title} icon={entry.icon ? <WidgetGlyph name={entry.icon} /> : undefined} /> : null}
      <WidgetComponent mode="view" layout={layout} settings={settings} context={host.context} onSettingsChange={() => {}} refreshToken={host.refreshToken} />
    </Block>
  )
}

const { registry } = defineRegistry(generativeCatalog, {
  components: {
    Section: ({ props, children }) => (
      <section className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-lg tracking-tight text-foreground">{props.title}</h2>
          {props.description ? <p className="text-sm text-muted-foreground">{props.description}</p> : null}
        </div>
        <div className="space-y-4">{children}</div>
      </section>
    ),
    Grid: ({ props, children }) => (
      <div className={cn('grid grid-cols-1 gap-4', GRID_COLUMNS[props.columns] ?? GRID_COLUMNS[3])}>{children}</div>
    ),
    Metric: ({ props }) => <QueryBlock type="Metric" props={props} />,
    Chart: ({ props }) => <QueryBlock type="Chart" props={props} />,
    Table: ({ props }) => <QueryBlock type="Table" props={props} />,
    Funnel: ({ props }) => <CustomBlock type="Funnel" props={props} />,
    Target: ({ props }) => <CustomBlock type="Target" props={props} />,
    Leader: ({ props }) => <CustomBlock type="Leader" props={props} />,
    Breakdown: ({ props }) => <CustomBlock type="Breakdown" props={props} />,
    StatusStrip: ({ props }) => <CustomBlock type="StatusStrip" props={props} />,
    Text: ({ props }) => <p className="max-w-prose text-sm text-muted-foreground">{props.body}</p>,
    Widget: ({ props }) => <EmbeddedWidget widgetId={props.widgetId} />,
  },
})

export type GenerativeCanvasProps = {
  spec: GenerativeSpec | null
  context: DashboardWidgetRenderContext
  refreshToken: number
  className?: string
  /** When the root is a Section, render its children directly: the host already shows the view name, so the heading would repeat it. */
  hideRootHeading?: boolean
}

/** Renders a validated spec with design-system blocks; the host context carries the dashboard scope and refresh signal to every block. */
export function GenerativeCanvas({ spec, context, refreshToken, className, hideRootHeading = false }: GenerativeCanvasProps) {
  const host = React.useMemo(() => ({ context, refreshToken }), [context, refreshToken])
  if (!spec || !spec.root || !spec.elements[spec.root]) return null
  const root = spec.elements[spec.root]
  const roots = hideRootHeading && root.type === 'Section' && root.children && root.children.length > 0 ? root.children : [spec.root]
  return (
    <GenerativeHostContext.Provider value={host}>
      <div className={cn('space-y-6', className)} data-slot="generative-canvas">
        <JSONUIProvider registry={registry} initialState={spec.state}>
          {roots.map((key) => <Renderer key={key} spec={{ ...spec, root: key }} registry={registry} />)}
        </JSONUIProvider>
      </div>
    </GenerativeHostContext.Provider>
  )
}
