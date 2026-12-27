import { registerAnalyticsModuleConfigs } from '@open-mercato/shared/modules/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '@open-mercato/core/modules/customers/analytics'
import {
  applyStarterView,
  buildStarterView,
  canSeeStarterView,
  isUntouchedLayout,
  listStarterViews,
  markStarterViewsConsidered,
  type DefaultViewWidget,
} from '../defaultViews'
import { normalizeLayoutState, type DashboardLayoutState } from '../layoutState'

registerAnalyticsModuleConfigs([customersAnalyticsConfig])
const crmView = listStarterViews().find((view) => view.id === 'crm')!
const CRM_DEFAULT_VIEW_KEY = crmView.id
const canSeeCrmDefaultView = (viewAccess: Parameters<typeof canSeeStarterView>[1]) => canSeeStarterView(crmView, viewAccess)
const buildCrmDefaultView = (viewAccess: Parameters<typeof buildStarterView>[1], translateText: Parameters<typeof buildStarterView>[2]) =>
  buildStarterView(crmView, viewAccess, translateText)

const CRM_WIDGETS = [
  'dashboards.analytics.customMetric',
  'dashboards.analytics.newCustomersKpi',
  'dashboards.analytics.pipelineSummary',
  'customers.dashboard.nextInteractions',
  'customers.dashboard.todos',
  'customers.dashboard.newDeals',
  'dashboards.attention',
]
const CRM_FEATURES = ['dashboards.view', 'analytics.view', 'customers.deals.view']

const translate = (key: string, fallback?: string) => fallback ?? key

const access = (widgetIds: string[] = CRM_WIDGETS, features: string[] = CRM_FEATURES) => ({
  allowedWidgetIds: new Set(widgetIds),
  grantedFeatures: features,
})

const defaultWidgets: DefaultViewWidget[] = [
  { id: 'customers.dashboard.newDeals', defaultEnabled: true, defaultSize: 'sm', defaultSettings: { pageSize: 5 } },
  { id: 'customers.dashboard.todos', defaultEnabled: true, defaultSize: 'md', defaultSettings: null },
  { id: 'dashboards.analytics.pipelineSummary', defaultEnabled: false, defaultSize: 'md', defaultSettings: null },
]

const untouchedItems = [
  { id: 'a', widgetId: 'customers.dashboard.newDeals', order: 0, priority: 0, size: 'sm' as const, settings: { pageSize: 5 } },
  { id: 'b', widgetId: 'customers.dashboard.todos', order: 1, priority: 1, size: 'md' as const },
]

describe('CRM starter view', () => {
  it('is declared by the customers module', () => {
    expect(listStarterViews().map((view) => view.id)).toEqual(['crm'])
  })

  it('is offered to a caller who sees deals and enough of its blocks', () => {
    expect(canSeeCrmDefaultView(access())).toBe(true)
  })

  it('is not offered without access to deals', () => {
    expect(canSeeCrmDefaultView(access(CRM_WIDGETS, ['dashboards.view', 'analytics.view']))).toBe(false)
    expect(buildCrmDefaultView(access(CRM_WIDGETS, ['dashboards.view']), translate)).toBeNull()
  })

  it('is not offered when only a couple of blocks are visible', () => {
    expect(canSeeCrmDefaultView(access(['dashboards.analytics.pipelineSummary', 'dashboards.attention']))).toBe(false)
  })

  it('honours wildcard grants', () => {
    expect(canSeeCrmDefaultView(access(CRM_WIDGETS, ['dashboards.*', 'analytics.*', 'customers.*']))).toBe(true)
  })

  it('lays out four numbers, the pipeline pair and the work lists in order', () => {
    const view = buildCrmDefaultView(access(), translate)
    expect(view?.name).toBe('CRM')
    expect(view?.items.map((item) => [item.widgetId, item.size])).toEqual([
      ['dashboards.analytics.customMetric', 'sm'],
      ['dashboards.analytics.customMetric', 'sm'],
      ['dashboards.analytics.customMetric', 'sm'],
      ['dashboards.analytics.newCustomersKpi', 'sm'],
      ['dashboards.analytics.pipelineSummary', 'md'],
      ['dashboards.analytics.customMetric', 'md'],
      ['customers.dashboard.nextInteractions', 'md'],
      ['customers.dashboard.todos', 'md'],
      ['customers.dashboard.newDeals', 'md'],
      ['dashboards.attention', 'md'],
    ])
    expect(view?.items.map((item) => item.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(new Set(view?.items.map((item) => item.id)).size).toBe(10)
  })

  it('titles the composed numbers and narrows open and won deals', () => {
    const view = buildCrmDefaultView(access(), translate)
    const metrics = (view?.items ?? []).filter((item) => item.widgetId === 'dashboards.analytics.customMetric')
    expect(metrics.map((item) => (item.settings as { title: string }).title)).toEqual([
      'Open pipeline',
      'Deals created',
      'Won deals',
      'Deals by owner',
    ])
    expect(metrics[0].query?.filters).toEqual([
      { filterId: 'closureOutcome', operator: 'in', values: [], includeEmpty: true },
      { filterId: 'status', operator: 'not_in', values: ['win', 'won', 'lost', 'loose', 'closed'] },
    ])
    expect(metrics[1].query).toBeUndefined()
    expect(metrics[2].query?.filters).toEqual([{ filterId: 'closureOutcome', operator: 'in', values: ['won'] }])
    expect(metrics[3].settings).toMatchObject({ groupByField: 'ownerUserId', visualization: 'breakdown', aggregate: 'count' })
  })

  it('survives the layout normalizer unchanged', () => {
    const view = buildCrmDefaultView(access(), translate)
    const stored = normalizeLayoutState({ items: view?.items, presets: [view], activePresetId: view?.id, homeDefault: view?.id })
    expect(stored.presets?.[0].items).toEqual(view?.items)
    expect(stored.homeDefault).toBe(view?.id)
  })

  it('leaves out blocks the caller may not see', () => {
    const view = buildCrmDefaultView(access(CRM_WIDGETS.filter((id) => id !== 'dashboards.analytics.customMetric')), translate)
    expect(view?.items.map((item) => item.widgetId)).toEqual([
      'dashboards.analytics.newCustomersKpi',
      'dashboards.analytics.pipelineSummary',
      'customers.dashboard.nextInteractions',
      'customers.dashboard.todos',
      'customers.dashboard.newDeals',
      'dashboards.attention',
    ])
  })
})

describe('isUntouchedLayout', () => {
  it('accepts the widgets the dashboard placed on its own, as a bare list or as the one saved view', () => {
    expect(isUntouchedLayout({ items: untouchedItems }, defaultWidgets)).toBe(true)
    expect(isUntouchedLayout({ items: untouchedItems, presets: [{ id: 'p', name: 'My dashboard', items: untouchedItems }], activePresetId: 'p' }, defaultWidgets)).toBe(true)
    expect(isUntouchedLayout({ items: [] }, defaultWidgets)).toBe(true)
  })

  it('reads settings the database returned with its keys in another order as unchanged', () => {
    const widgets: DefaultViewWidget[] = [{ id: 'customers.dashboard.newCustomers', defaultEnabled: true, defaultSize: 'sm', defaultSettings: { pageSize: 5, kind: 'all', nested: { b: 1, a: 2 } } }]
    const items = [{ id: 'a', widgetId: 'customers.dashboard.newCustomers', size: 'sm' as const, settings: { kind: 'all', nested: { a: 2, b: 1 }, pageSize: 5 } }]
    expect(isUntouchedLayout({ items }, widgets)).toBe(true)
  })

  it.each<[string, DashboardLayoutState]>([
    ['a chosen default view', { items: untouchedItems, homeDefault: 'brief' }],
    ['a second saved view', { items: untouchedItems, presets: [{ id: 'p', name: 'A', items: untouchedItems }, { id: 'q', name: 'B', items: [] }] }],
    ['a widget that is not placed by default', { items: [...untouchedItems, { id: 'c', widgetId: 'dashboards.analytics.pipelineSummary', size: 'md' }] }],
    ['a widget placed twice', { items: [...untouchedItems, { ...untouchedItems[1], id: 'c' }] }],
    ['a resized widget', { items: [{ ...untouchedItems[0], size: 'lg' }] }],
    ['changed settings', { items: [{ ...untouchedItems[0], settings: { pageSize: 10 } }] }],
    ['a block query', { items: [{ ...untouchedItems[1], query: { entityType: 'customers:deals', dateField: 'expectedCloseAt' } }] }],
    ['an accent', { items: [{ ...untouchedItems[1], accent: 'info' }] }],
  ])('rejects %s', (_label, state) => {
    expect(isUntouchedLayout(state, defaultWidgets)).toBe(false)
  })
})

describe('applyStarterView', () => {
  const view = { id: 'crm-view', name: 'CRM', items: [{ id: 'k', widgetId: 'dashboards.analytics.pipelineSummary', order: 0, priority: 0, size: 'md' as const }] }

  it('starts a new layout with the CRM view alone, opened first', () => {
    expect(applyStarterView({ items: [] }, view, [CRM_DEFAULT_VIEW_KEY], '')).toEqual({
      items: view.items,
      presets: [view],
      activePresetId: 'crm-view',
      homeDefault: 'crm-view',
      starterViews: [CRM_DEFAULT_VIEW_KEY],
    })
  })

  it('keeps the widgets of a layout without views as the next saved view, with its date range', () => {
    const dateRange = { preset: 'last_7_days' as const, compare: 'none' as const }
    const personal = { 'owner:view': [{ dimension: 'owner', operator: 'in' as const, values: ['u1'] }] }
    const next = applyStarterView({ items: untouchedItems, preferences: { dateRange, viewFilters: personal } }, view, [CRM_DEFAULT_VIEW_KEY], 'My dashboard')
    expect(next.items).toEqual(view.items)
    expect(next.presets?.map((preset) => preset.name)).toEqual(['CRM', 'My dashboard'])
    expect(next.presets?.[1].items).toEqual(untouchedItems)
    expect(next.presets?.[1].preferences).toEqual({ dateRange })
    expect(next.preferences).toEqual({ viewFilters: personal })
    expect(next.activePresetId).toBe('crm-view')
    expect(next.homeDefault).toBe('crm-view')
  })

  it('keeps the one saved view as it is, after the CRM view', () => {
    const saved = { id: 'p', name: 'Mój pulpit', items: untouchedItems }
    const next = applyStarterView({ items: untouchedItems, presets: [saved], activePresetId: 'p' }, view, [CRM_DEFAULT_VIEW_KEY], 'My dashboard')
    expect(next.presets).toEqual([view, saved])
  })

  it('marks a layout as considered without changing it', () => {
    const state: DashboardLayoutState = { items: untouchedItems, homeDefault: 'brief', starterViews: ['other'] }
    expect(markStarterViewsConsidered(state, [CRM_DEFAULT_VIEW_KEY])).toEqual({ ...state, starterViews: ['other', CRM_DEFAULT_VIEW_KEY] })
  })
})
