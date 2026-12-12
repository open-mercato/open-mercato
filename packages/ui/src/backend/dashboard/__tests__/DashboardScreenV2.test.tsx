/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { getDashboardWidgets, loadDashboardWidgetModule } from '../widgetRegistry'
import { DashboardHeader } from '../v2/DashboardHeader'
import { DashboardScreenV2, reorderLayoutItems } from '../v2/DashboardScreenV2'
import { sizeToSpanClass } from '../v2/GridLayout'
import type { DashboardWidgetComponentProps, DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div role="alert">{label}{action}</div>,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('../../injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))

jest.mock('../widgetRegistry', () => ({
  getDashboardWidgets: jest.fn(),
  loadDashboardWidgetModule: jest.fn(),
}))

let mockOrganizationScopeVersion = 0

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockOrganizationScopeVersion,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/frontend/organizationEvents'),
  getCurrentOrganizationScopeVersion: () => mockOrganizationScopeVersion,
}))

const dict = {
  'api.errors.serviceUnavailable': 'Service temporarily unavailable',
  'dashboard.v2.loadFailed': 'Failed to load dashboard',
  'dashboard.v2.greeting.morning': 'Morning {name}',
  'dashboard.v2.greeting.afternoon': 'Afternoon {name}',
  'dashboard.v2.greeting.evening': 'Evening {name}',
  'dashboard.v2.customize': 'Customize',
  'dashboard.v2.done': 'Done',
  'dashboard.v2.refreshAll': 'Refresh all',
  'dashboard.v2.addWidget': 'Add widget',
  'dashboard.v2.resetLayout': 'Reset layout',
  'dashboard.v2.legacyLink': 'Switch to legacy dashboard',
  'dashboard.v2.emptyTitle': 'No widgets',
  'dashboard.v2.emptyCta': 'Add widgets',
  'dashboard.v2.removeWidget': 'Remove widget',
  'dashboard.v2.widgetSettings': 'Widget settings',
  'dashboard.v2.sizeLabel': 'Size',
  'dashboard.v2.saveFailed': 'Save failed',
  'dashboard.v2.widgetLoadFailed': 'Widget failed',
  'dashboard.v2.presets.delete': 'Delete view',
  'dashboard.v2.dateRange.preset.last_30_days': 'Last 30 days',
  'dashboard.v2.dateRange.apply': 'Apply',
  'dashboard.widgets.foo.title': 'Widget Foo',
}

function dashboardInLocale(locale: 'en' | 'pl') {
  return <I18nProvider locale={locale} dict={dict}><DashboardScreenV2 /></I18nProvider>
}

const range = {
  preset: 'custom' as const,
  from: '2026-06-01',
  to: '2026-06-30',
  compare: 'previous_year' as const,
}

const layoutResponse = {
  layout: {
    items: [{ id: 'item-1', widgetId: 'foo', order: 0, size: 'md' }],
    preferences: { dateRange: range },
  },
  widgets: [{
    id: 'foo',
    title: 'Widget Foo',
    description: null,
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: null,
    features: [],
    moduleId: 'example',
    icon: null,
    loaderKey: 'foo.loader',
    supportsRefresh: false,
  }],
  allowedWidgetIds: ['foo'],
  canConfigure: true,
  context: {
    userId: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userName: 'Ada',
    userEmail: 'ada@example.com',
    userLabel: 'Ada Lovelace',
  },
}

describe('DashboardScreenV2', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.useRealTimers()
    mockOrganizationScopeVersion = 0
    ;(getDashboardWidgets as jest.Mock).mockReturnValue([{ key: 'foo.loader', loader: jest.fn() }])
  })

  it('retries a failed cold load and displays readable widgets with a partial response warning', async () => {
    jest.mocked(getDashboardWidgets).mockReturnValue([])
    ;(apiCall as jest.Mock)
      .mockResolvedValueOnce({ ok: false, status: 503, result: null })
      .mockResolvedValue({ ok: true, status: 200, result: { ...layoutResponse, meta: { degraded: true } } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: () => <div>Recovered widget</div>,
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })

    expect(await screen.findByText('Failed to load dashboard')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh all' }))
    expect(await screen.findByText('Recovered widget')).toBeInTheDocument()
    expect(screen.getByText('Service temporarily unavailable')).toBeInTheDocument()
  })

  it('maps dashboard widget sizes to static grid spans', () => {
    expect(sizeToSpanClass('sm')).toBe('md:col-span-3 xl:col-span-3')
    expect(sizeToSpanClass('md')).toBe('md:col-span-6 xl:col-span-6')
    expect(sizeToSpanClass('lg')).toBe('md:col-span-6 xl:col-span-9')
    expect(sizeToSpanClass('full')).toBe('md:col-span-6 xl:col-span-12')
  })

  it('keeps other widgets visible when a saved settings hydrator throws', async () => {
    const brokenMeta = { ...layoutResponse.widgets[0], id: 'broken', loaderKey: 'broken.loader', title: 'Broken widget' }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: {
      ...layoutResponse,
      layout: { ...layoutResponse.layout, items: [
        ...layoutResponse.layout.items,
        { id: 'item-broken', widgetId: 'broken', order: 1, size: 'md' },
      ] },
      widgets: [...layoutResponse.widgets, brokenMeta],
    } })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation(async (key: string) => ({
      metadata: { id: key === 'broken.loader' ? 'broken' : 'foo', title: 'Widget' },
      Widget: () => <div>{key === 'broken.loader' ? 'Broken content' : 'Healthy content'}</div>,
      ...(key === 'broken.loader' ? { hydrateSettings: () => { throw new Error('[internal] stale settings') } } : {}),
    }))

    renderWithProviders(<DashboardScreenV2 />, { dict })

    expect(await screen.findByText('Healthy content')).toBeInTheDocument()
    expect(await screen.findByText('Broken content')).toBeInTheDocument()
    expect(screen.getByText('Widget Foo')).toBeInTheDocument()
  })

  it('retains a failed module load until the user explicitly retries', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock)
      .mockRejectedValueOnce(new Error('[internal] chunk unavailable'))
      .mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => <div>Recovered widget</div> })

    renderWithProviders(<DashboardScreenV2 />, { dict })

    expect(await screen.findByText('Widget failed')).toBeInTheDocument()
    await act(async () => { await Promise.resolve() })
    expect(loadDashboardWidgetModule).toHaveBeenCalledTimes(1)
    const card = screen.getByText('Widget Foo').closest('section')
    expect(card).not.toBeNull()
    fireEvent.click(within(card!).getByRole('button', { name: 'Refresh all' }))
    expect(await screen.findByText('Recovered widget')).toBeInTheDocument()
    expect(loadDashboardWidgetModule).toHaveBeenCalledTimes(2)
  })

  it.each(['before', 'during'])('keeps the selected view when a reload starts %s the save', async (timing) => {
    const secondRange = { ...range, from: '2026-07-01', to: '2026-07-31' }
    const firstView = { id: 'first', name: 'Executive', ...layoutResponse.layout }
    const secondView = { id: 'second', name: 'Sales', items: [], preferences: { dateRange: secondRange } }
    const initial = { ...layoutResponse, layout: { ...layoutResponse.layout, presets: [firstView, secondView], activePresetId: firstView.id } }
    let finishReload!: () => void
    let finishSave!: () => void
    const reload = new Promise((resolve) => {
      finishReload = () => resolve({ ok: true, result: { ...initial, layout: { ...initial.layout, presets: [firstView] } } })
    })
    const save = new Promise((resolve) => { finishSave = () => resolve({ ok: true }) })
    ;(apiCall as jest.Mock).mockResolvedValueOnce({ ok: true, result: initial })
      .mockImplementation((_path, options) => options?.method === 'PUT' ? save : reload)
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: layoutResponse.widgets[0], Widget: () => null })
    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    const trigger = await screen.findByRole('button', { name: 'Executive' })
    const startReload = () => rerender(dashboardInLocale('pl'))
    if (timing === 'before') startReload()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Sales' }))
    expect(await screen.findByRole('button', { name: 'Sales' })).toBeInTheDocument()
    if (timing === 'during') startReload()
    await act(async () => { finishSave() })
    await act(async () => { finishReload() })
    expect(screen.getByText('No widgets')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /2026-07-01/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sales' }))
    expect(screen.getByRole('menuitemradio', { name: 'Sales', checked: true })).toBeInTheDocument()
  })

  it('discards queued old-scope saves and a late old-scope read when organizations change', async () => {
    const oldView = { id: 'old', name: 'Old organization', ...layoutResponse.layout }
    const emptyView = { id: 'empty', name: 'Empty view', items: [] }
    const newView = { id: 'new', name: 'New organization', items: [] }
    const initial = { ...layoutResponse, layout: { ...layoutResponse.layout, presets: [oldView, emptyView], activePresetId: oldView.id } }
    let finishReload!: () => void
    let finishSave!: () => void
    const oldRead = new Promise((resolve) => { finishReload = () => resolve({ ok: true, result: initial }) })
    const oldSave = new Promise((resolve) => { finishSave = () => resolve({ ok: true }) })
    const next = { ...layoutResponse, layout: { items: [], presets: [newView], activePresetId: newView.id },
      context: { ...layoutResponse.context, organizationId: 'org-2' } }
    const writes: number[] = []
    ;(apiCall as jest.Mock).mockResolvedValueOnce({ ok: true, result: initial })
      .mockImplementation((_path, options) => {
        if (options?.method !== 'PUT') return mockOrganizationScopeVersion === 0 ? oldRead : Promise.resolve({ ok: true, result: next })
        writes.push(mockOrganizationScopeVersion)
        return oldSave
      })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: layoutResponse.widgets[0], Widget: () => null })
    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    const trigger = await screen.findByRole('button', { name: 'Old organization' })
    rerender(dashboardInLocale('pl'))
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Empty view' }))
    await waitFor(() => expect(writes).toEqual([0]))
    fireEvent.click(screen.getByRole('button', { name: 'Empty view' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Old organization' }))
    mockOrganizationScopeVersion += 1
    rerender(dashboardInLocale('pl'))
    expect(await screen.findByRole('button', { name: 'New organization' })).toBeInTheDocument()
    await act(async () => { finishSave(); finishReload() })
    expect(writes).toEqual([0])
    expect(screen.getByRole('button', { name: 'New organization' })).toBeInTheDocument()
    expect(screen.queryByText('Old organization')).not.toBeInTheDocument()
  })

  it('continues saving after a failed queued write and accepts a later reload', async () => {
    const first = { id: 'first', name: 'Executive', ...layoutResponse.layout }
    const second = { id: 'second', name: 'Sales', items: [] }
    const initial = { ...layoutResponse, layout: { ...layoutResponse.layout, presets: [first, second], activePresetId: first.id } }
    let finishFailedSave!: () => void
    const failed = new Promise((resolve) => { finishFailedSave = () => resolve({ ok: false, status: 503 }) })
    let writes = 0
    ;(apiCall as jest.Mock).mockResolvedValueOnce({ ok: true, result: initial })
      .mockImplementation((_path, options) => {
        if (options?.method === 'PUT') return ++writes === 1 ? failed : Promise.resolve({ ok: true })
        return Promise.resolve({ ok: true, result: { ...initial, layout: { items: [], presets: [second], activePresetId: second.id } } })
      })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: layoutResponse.widgets[0], Widget: () => null })
    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'Executive' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Sales' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sales' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Executive' }))
    expect(writes).toBe(1)
    await act(async () => { finishFailedSave() })
    expect(writes).toBe(2)
    expect(screen.queryByText('Save failed')).not.toBeInTheDocument()
    rerender(dashboardInLocale('pl'))
    expect(await screen.findByRole('button', { name: 'Sales' })).toBeInTheDocument()
  })

  it('localizes a repeated widget description in the card and the picker', async () => {
    const widget = {
      ...layoutResponse.widgets[0], id: 'dashboards.analytics.customMetric',
      title: 'Custom metric', description: 'Build a chart', supportsMultipleInstances: true,
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: {
      ...layoutResponse, widgets: [widget], allowedWidgetIds: [widget.id],
      layout: { ...layoutResponse.layout, items: [{ ...layoutResponse.layout.items[0], widgetId: widget.id }] },
    } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: widget, Widget: () => null })
    const description = 'Zbuduj wykres'
    renderWithProviders(<DashboardScreenV2 />, { dict: { ...dict, 'dashboards.analytics.widgets.customMetric.description': description } })
    expect(await screen.findByText(description)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add widget' })
    expect(within(dialog).getByText(description)).toBeInTheDocument()
  })

  it('explicitly clears the last saved View in the PUT payload', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: {
      ...layoutResponse,
      layout: { ...layoutResponse.layout, presets: [{
        id: 'view-1', name: 'Executive', items: layoutResponse.layout.items,
      }], activePresetId: 'view-1' },
    } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'Executive' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete view' }))

    await waitFor(() => {
      const saves = (apiCall as jest.Mock).mock.calls.filter(([, options]) => options?.method === 'PUT')
      expect(saves).toHaveLength(1)
      expect(JSON.parse(saves[0][1].body)).toMatchObject({ presets: [] })
    })
  })

  it('renders mocked registry widgets with the active global date range in context', async () => {
    const seenRanges: unknown[] = []
    function MockWidget(props: DashboardWidgetComponentProps) {
      seenRanges.push(props.context.dateRange)
      return <div data-testid="widget-range">{props.context.dateRange?.from}</div>
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: MockWidget,
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })

    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    expect(await screen.findByTestId('widget-range')).toHaveTextContent('2026-06-01')
    await waitFor(() => {
      expect(seenRanges).toContainEqual(range)
    })
  })

  it('applies a viewer’s date filter locally without saving the layout', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: { ...layoutResponse, canConfigure: false } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: layoutResponse.widgets[0],
      Widget: ({ context }: DashboardWidgetComponentProps) => <div>{context.dateRange?.preset}</div>,
    })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('custom')
    fireEvent.click(screen.getByRole('button', { name: /2026-06-01/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply' })) })
    expect(screen.getByText('last_30_days')).toBeInTheDocument()
    expect((apiCall as jest.Mock).mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  })

  it('closes inline widget settings when customization ends', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: layoutResponse.widgets[0],
      Widget: ({ mode }: DashboardWidgetComponentProps) => <div>{mode}</div>,
    })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('view')
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget settings' }))
    expect(screen.getByText('settings')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByText('view')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    expect(screen.getByText('view')).toBeInTheDocument()
  })

  it('preserves the selected widget and waits for its module before adding it', async () => {
    const firstWidget = {
      ...layoutResponse.widgets[0],
      id: 'dashboards.analytics.aiInsights',
      title: 'AI insights',
      loaderKey: 'insights.loader',
    }
    const customMetric = {
      ...layoutResponse.widgets[0],
      id: 'dashboards.analytics.customMetric',
      title: 'Custom metric',
      loaderKey: 'metric.loader',
    }
    let finishInsightsLoad!: (module: DashboardWidgetModule) => void
    const pendingInsights = new Promise<DashboardWidgetModule>((resolve) => { finishInsightsLoad = resolve })
    let finishMetricLoad!: (module: DashboardWidgetModule) => void
    const pendingMetric = new Promise<DashboardWidgetModule>((resolve) => { finishMetricLoad = resolve })
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: { ...layoutResponse, widgets: [firstWidget, customMetric, ...layoutResponse.widgets] },
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation((loaderKey: string) => {
      if (loaderKey === firstWidget.loaderKey) return pendingInsights
      if (loaderKey === customMetric.loaderKey) return pendingMetric
      return Promise.resolve({
        metadata: { id: 'foo', title: 'Widget' },
        Widget: () => null,
      })
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Custom metric' }))

    await act(async () => {
      finishInsightsLoad({ metadata: { id: firstWidget.id, title: firstWidget.title }, Widget: () => null })
    })
    expect(within(dialog).getByRole('button', { name: 'Add widget' })).toBeDisabled()
    fireEvent.doubleClick(within(dialog).getByRole('button', { name: 'Custom metric' }))
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    expect(dialog).toBeInTheDocument()
    await act(async () => {
      finishMetricLoad({
        metadata: { id: customMetric.id, title: customMetric.title },
        Widget: () => null,
        SetupWizard: () => <div role="dialog" aria-label="Create custom metric" />,
      })
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add widget' }))

    expect(await screen.findByRole('dialog', { name: 'Create custom metric' })).toBeInTheDocument()
    expect((apiCall as jest.Mock).mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  })

  it('preserves an open wizard draft throughout a background layout reload', async () => {
    function MockWizard() {
      const [draft, setDraft] = React.useState('')
      return <input aria-label="Metric draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo', supportsMultipleInstances: true },
      Widget: () => <div>Ready widget</div>,
      SetupWizard: MockWizard,
    })
    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    await screen.findByText('Ready widget')
    fireEvent.click(await screen.findByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add widget' }))
    const draft = await screen.findByRole('textbox', { name: 'Metric draft' })
    fireEvent.change(draft, { target: { value: 'Orders by day' } })

    let finishReload!: () => void
    ;(apiCall as jest.Mock).mockReturnValueOnce(new Promise((resolve) => {
      finishReload = () => resolve({ ok: true, status: 200, result: layoutResponse })
    }))
    rerender(dashboardInLocale('pl'))

    expect(apiCall).toHaveBeenCalledTimes(2)
    expect(draft).toBeInTheDocument()
    expect(draft).toHaveValue('Orders by day')
    await act(async () => { finishReload() })
    expect(screen.getByRole('textbox', { name: 'Metric draft' })).toBe(draft)
    expect(draft).toHaveValue('Orders by day')
  })

  it.each([
    [9, 'Morning Ada'],
    [13, 'Afternoon Ada'],
    [19, 'Evening Ada'],
  ])('selects the greeting key for local hour %i', (hour, expected) => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 6, 2, hour))
    renderWithProviders(
      <DashboardHeader
        context={layoutResponse.context}
        dateRange={{ ...range }}
        canConfigure
        editing={false}
        presets={[]}
        activePresetId={null}
        maxPresets={12}
        onSelectPreset={jest.fn()}
        onSavePreset={jest.fn()}
        onDeletePreset={jest.fn()}
        onDateRangeChange={jest.fn()}
        onRefreshAll={jest.fn()}
        onResetLayout={jest.fn()}
        onToggleCustomize={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByText(expected)).toBeInTheDocument()
    jest.useRealTimers()
  })
})

describe('reorderLayoutItems', () => {
  const items = [
    { id: 'a', widgetId: 'w.a', order: 0, priority: 0 },
    { id: 'b', widgetId: 'w.b', order: 1, priority: 1 },
    { id: 'c', widgetId: 'w.c', order: 2, priority: 2 },
  ]

  it('moves the active item to the over position and reindexes order/priority', () => {
    const next = reorderLayoutItems(items, 'a', 'b')
    expect(next.map((item) => item.id)).toEqual(['b', 'a', 'c'])
    expect(next.map((item) => item.order)).toEqual([0, 1, 2])
    expect(next.map((item) => item.priority)).toEqual([0, 1, 2])
  })

  it('survives the order-based re-sort applied by updateLayout', () => {
    const next = reorderLayoutItems(items, 'a', 'c')
    const resorted = [...next].sort((x, y) => (x.order ?? 0) - (y.order ?? 0))
    expect(resorted.map((item) => item.id)).toEqual(['b', 'c', 'a'])
  })

  it('returns the input untouched when either id is unknown', () => {
    expect(reorderLayoutItems(items, 'a', 'missing')).toBe(items)
    expect(reorderLayoutItems(items, 'missing', 'b')).toBe(items)
  })
})
