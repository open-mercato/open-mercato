/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { getDashboardWidgets, loadDashboardWidgetModule } from '../widgetRegistry'
import { DASHBOARD_GENERATED_WIDGET_ID, DASHBOARD_SAVE_GENERATED_VIEW_EVENT } from '../events'
import { DashboardHeader } from '../v2/DashboardHeader'
import { DashboardToolbar } from '../v2/DashboardToolbar'
import { DashboardScreenV2, reorderLayoutItems } from '../v2/DashboardScreenV2'
import { sizeToSpanClass } from '../v2/GridLayout'
import { dismissRecordConflict, getRecordConflictForTest } from '../../conflicts'
import type { DashboardWidgetComponentProps, DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'

const mockScopedHeaders: Array<Record<string, string>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    mockScopedHeaders.push(headers)
    return run()
  },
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

jest.mock('@open-mercato/ui/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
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
  'dashboard.v2.moreOptions': 'More options',
  'dashboard.v2.done': 'Done',
  'dashboard.v2.refreshAll': 'Refresh all',
  'dashboard.v2.addWidget': 'Add widget',
  'dashboard.v2.resetLayout': 'Reset layout',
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
  'dashboard.widget.refresh': 'Refresh widget',
  'dashboard.v2.edit.draft': 'Draft',
  'dashboard.v2.edit.editingDashboard': 'Editing dashboard',
  'dashboard.v2.edit.editingView': 'Editing: {name}',
  'dashboard.v2.edit.undo': 'Undo',
  'dashboard.v2.edit.redo': 'Redo',
  'dashboard.v2.edit.cancel': 'Cancel',
  'dashboard.v2.edit.save': 'Save',
  'dashboard.v2.edit.saved': 'Layout saved',
  'dashboard.v2.edit.removedWidget': 'Removed widget {title}',
  'dashboard.v2.widgetActions': 'Widget actions',
  'dashboard.v2.duplicateWidget': 'Duplicate',
  'dashboard.v2.toolbar.label': 'View tools',
  'dashboard.v2.toolbar.editLayout': 'Edit layout',
  'dashboard.v2.views.setDefault': 'Open by default',
  'dashboard.v2.views.isDefault': 'Opens by default',
  'dashboard.v2.views.unsetDefault': 'Stop opening by default',
  'dashboard.v2.views.label': 'Views',
  'dashboard.v2.views.add': 'New view',
  'dashboard.v2.views.create': 'Create',
  'dashboard.v2.views.audience.organization': 'Organization',
  'dashboard.v2.edit.discardConfirm': 'Discard',
}

function dashboardInLocale(locale: 'en' | 'pl') {
  return <I18nProvider locale={locale} dict={dict}><DashboardScreenV2 /></I18nProvider>
}

async function pickView(current: string, next: string) {
  fireEvent.click(await screen.findByRole('button', { name: `Views: ${current}` }))
  fireEvent.click(await screen.findByRole('option', { name: next }))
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
    fireEvent.click(within(card!).getByRole('button', { name: 'Refresh widget' }))
    expect(await screen.findByText('Recovered widget')).toBeInTheDocument()
    expect(loadDashboardWidgetModule).toHaveBeenCalledTimes(2)
  })

  it.each(['before', 'during'])('keeps the selected view when a reload starts %s the save', async (timing) => {
    Element.prototype.scrollIntoView = jest.fn()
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
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    const startReload = () => rerender(dashboardInLocale('pl'))
    if (timing === 'before') startReload()
    await pickView('Executive', 'Sales')
    expect(await screen.findByRole('button', { name: 'Views: Sales' })).toBeInTheDocument()
    if (timing === 'during') startReload()
    await act(async () => { finishSave() })
    await act(async () => { finishReload() })
    expect(screen.getByRole('button', { name: 'Views: Sales' })).toBeInTheDocument()
    expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
    expect(screen.getByTitle(/2026-07-01/)).toBeInTheDocument()
  })

  it('discards queued old-scope saves and a late old-scope read when organizations change', async () => {
    Element.prototype.scrollIntoView = jest.fn()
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
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    rerender(dashboardInLocale('pl'))
    await pickView('Old organization', 'Empty view')
    await waitFor(() => expect(writes).toEqual([0]))
    await pickView('Empty view', 'Old organization')
    mockOrganizationScopeVersion += 1
    rerender(dashboardInLocale('pl'))
    expect(await screen.findByRole('button', { name: 'Views: New organization' })).toBeInTheDocument()
    await act(async () => { finishSave(); finishReload() })
    expect(writes).toEqual([0])
    expect(screen.getByRole('button', { name: 'Views: New organization' })).toBeInTheDocument()
    expect(screen.queryByText('Old organization')).not.toBeInTheDocument()
  })

  it('continues saving after a failed queued write and accepts a later reload', async () => {
    Element.prototype.scrollIntoView = jest.fn()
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
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    await pickView('Executive', 'Sales')
    await pickView('Sales', 'Executive')
    expect(writes).toBe(1)
    await act(async () => { finishFailedSave() })
    expect(writes).toBe(2)
    expect(screen.queryByText('Save failed')).not.toBeInTheDocument()
    rerender(dashboardInLocale('pl'))
    expect(await screen.findByRole('button', { name: 'Views: Sales' })).toBeInTheDocument()
  })

  it('localizes the description of a repeatable widget in the picker', async () => {
    const widget = {
      ...layoutResponse.widgets[0], id: 'sales.orderTrend',
      title: 'Order trend', description: 'Orders per day', supportsMultipleInstances: true,
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, result: {
      ...layoutResponse, widgets: [widget], allowedWidgetIds: [widget.id],
      layout: { ...layoutResponse.layout, items: [{ ...layoutResponse.layout.items[0], widgetId: widget.id }] },
    } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: widget, Widget: () => null })
    const description = 'Zamówienia dziennie'
    renderWithProviders(<DashboardScreenV2 />, { dict: { ...dict, 'sales.widgets.orderTrend.description': description } })
    expect(await screen.findByText('Order trend')).toBeInTheDocument()
    expect(screen.queryByText(description)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const drawer = await screen.findByRole('dialog', { name: 'Add widget' })
    expect(within(drawer).getByTitle(description)).toBeInTheDocument()
  })

  it('explicitly clears the last saved View in the PUT payload', async () => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute('open', '')
      },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute('open')
      },
    })
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: {
      ...layoutResponse,
      layout: { ...layoutResponse.layout, presets: [{
        id: 'view-1', name: 'Executive', items: layoutResponse.layout.items,
      }], activePresetId: 'view-1' },
    } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'Delete view' }))
    fireEvent.click(await screen.findByRole('button', { name: 'dashboard.v2.views.deleteConfirm' }))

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

  it('keeps draft edits local until Save flushes them in one PUT, with working undo', async () => {
    function MockWidget() {
      return <div data-testid="widget-body">Widget body</div>
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: MockWidget,
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Widget actions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove widget' }))
    await waitFor(() => {
      expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
    })
    const putCalls = () => (apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(putCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    expect(putCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => {
      expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(putCalls()).toHaveLength(1)
    })
    const [, putInit] = putCalls()[0]
    expect(JSON.parse(putInit.body as string).items).toHaveLength(0)
    expect(screen.queryByText('Draft')).not.toBeInTheDocument()
  })

  it('keeps the original shared view available after a failed copy', async () => {
    const shared = {
      ownerUserId: 'owner-2', ownerLabel: 'Grace', presetId: 'shared-1', name: 'Team pipeline',
      items: layoutResponse.layout.items, isDefault: true, hidden: false,
    }
    ;(apiCall as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return { ok: false, status: 500, result: {} }
      if (url.startsWith('/api/dashboards/views/shared')) return { ok: true, status: 200, result: { views: [shared] } }
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: { views: {} } }
      return { ok: true, status: 200, result: layoutResponse }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict: { ...dict, 'dashboard.v2.share.saveAsMine': 'Save a copy' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy' }))
    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save a copy' })).toBeEnabled()
    expect(screen.getByText('Widget Foo')).toBeInTheDocument()
  })

  it('keeps a composed draft for retry if saving it as a new view fails', async () => {
    const view = { name: 'Pipeline', summary: 'Pending orders', items: [{ layout: { ...layoutResponse.layout.items[0], id: 'composed' }, rationale: null }] }
    ;(apiCall as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body))
        return payload.presets.length === 1 ? { ok: true, status: 200, result: {} } : { ok: false, status: 500, result: {} }
      }
      if (url.startsWith('/api/dashboards/compose')) return { ok: true, status: 200, result: { view, source: 'heuristic', repairs: [] } }
      return { ok: true, status: 200, result: layoutResponse }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict: {
      ...dict,
      'dashboard.v2.compose.cta': 'Compose',
      'dashboard.v2.compose.title': 'Dashboard goal',
      'dashboard.v2.compose.generate': 'Generate',
      'dashboard.v2.compose.apply': 'Apply view',
      'dashboard.v2.compose.saveAsView': 'Save as view',
    } })
    fireEvent.click(await screen.findByTitle('2026-06-01 - 2026-06-30'))
    fireEvent.click(await screen.findByRole('button', { name: 'Last 30 days' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Compose' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Dashboard goal' }), { target: { value: 'Show my pending orders' } })
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply view' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save as view' }))
    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save as view' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    const writes = (apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(JSON.parse(writes.at(-1)[1].body).presets[0]).toMatchObject({
      items: [{ id: 'item-1' }], preferences: { dateRange: { preset: 'last_30_days' } },
    })
  })

  it('blocks undo and cancel until a pending save finishes', async () => {
    let finish!: (value: unknown) => void
    const saving = new Promise((resolve) => { finish = resolve })
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? saving : { ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('Widget Foo')
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget actions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove widget' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
    await act(async () => { finish({ ok: true, status: 200, result: { ok: true } }) })
    expect(await screen.findByRole('button', { name: 'Edit layout' })).toBeEnabled()
    expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
  })

  it('blocks date changes in the shell header while creating a view', async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => { finish = resolve })
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? pending : { ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('Widget Foo')
    fireEvent.click(screen.getByRole('button', { name: 'New view' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'New view' }), { target: { value: 'Our view' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const dateButton = screen.getByTitle('2026-06-01 - 2026-06-30')
    expect(dateButton.closest('header')).toHaveAttribute('inert')
    // jsdom can still deliver synthetic clicks on an inert header. The handler also guards the queue.
    fireEvent.click(dateButton)
    fireEvent.click(await screen.findByRole('button', { name: 'Last 30 days' }))
    await act(async () => { finish({ ok: true, status: 200, result: { ok: true } }) })
    expect((apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
    expect(await screen.findByRole('button', { name: 'Views: Our view' })).toBeEnabled()
  })

  it.each([true, false])('keeps the name for retry and skips sharing if creation fails (empty grid %s)', async (empty) => {
    ;(apiCall as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return { ok: false, status: 500, result: {} }
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: { views: {}, canShareEveryone: true } }
      return { ok: true, status: 200, result: empty ? { ...layoutResponse, layout: { ...layoutResponse.layout, items: [] } } : layoutResponse }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'New view' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'New view' }), { target: { value: 'Our view' } })
    fireEvent.click(await screen.findByText('Organization'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    if (!empty) expect(screen.getByText('Widget Foo')).toBeInTheDocument()
    const writes = (apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(writes.map(([url]) => url)).toEqual(['/api/dashboards/layout'])
    fireEvent.click(screen.getByRole('button', { name: 'New view' }))
    expect(await screen.findByRole('textbox', { name: 'New view' })).toHaveValue('Our view')
  })

  it('does not replace the current grid with a generated view when saving fails', async () => {
    const generated = { ...layoutResponse.widgets[0], id: DASHBOARD_GENERATED_WIDGET_ID, loaderKey: 'generated.loader' }
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return { ok: false, status: 500, result: {} }
      return { ok: true, status: 200, result: { ...layoutResponse, widgets: [...layoutResponse.widgets, generated], allowedWidgetIds: ['foo', generated.id] } }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('Widget Foo')
    act(() => {
      window.dispatchEvent(new CustomEvent(DASHBOARD_SAVE_GENERATED_VIEW_EVENT, { detail: { name: 'Daily', goal: 'Sales', spec: {} } }))
    })
    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    expect(screen.getByText('Widget Foo')).toBeInTheDocument()
  })

  it('prevents a queued widget from arriving in the saved layout after Cancel', async () => {
    const slowWidget = { ...layoutResponse.widgets[0], id: 'bar', title: 'Widget Bar', loaderKey: 'bar.loader' }
    let finish!: (module: DashboardWidgetModule) => void
    const pending = new Promise<DashboardWidgetModule>((resolve) => { finish = resolve })
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true, status: 200, result: { ...layoutResponse, widgets: [...layoutResponse.widgets, slowWidget], allowedWidgetIds: ['foo', 'bar'] },
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation((loaderKey: string) => loaderKey === slowWidget.loaderKey
      ? pending
      : Promise.resolve({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null }))
    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('Widget Foo')
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const drawer = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Bar/ }))
    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await act(async () => { finish({ metadata: { id: 'bar', title: 'Widget Bar' }, Widget: () => null }) })
    expect(screen.queryByText('Widget Bar')).not.toBeInTheDocument()
    expect((apiCall as jest.Mock).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('sends the loaded layout version with a save and shows the conflict bar when another tab saved first', async () => {
    let version = '2026-11-10T09:00:00.000Z'
    mockScopedHeaders.length = 0
    dismissRecordConflict()
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        if (version.endsWith('10:00:00.000Z')) return { ok: true, status: 200, result: { ok: true } }
        version = '2026-11-10T10:00:00.000Z'
        return { ok: false, status: 409, result: { error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-11-10T10:00:00.000Z', expectedUpdatedAt: '2026-11-10T09:00:00.000Z' } }
      }
      return { ok: true, status: 200, result: { ...layoutResponse, updatedAt: version } }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget actions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove widget' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(getRecordConflictForTest()).not.toBeNull()
    })
    expect(mockScopedHeaders).toContainEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-11-10T09:00:00.000Z' })
    expect(screen.queryByText('Save failed')).not.toBeInTheDocument()
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(screen.queryByText('Widget Foo')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    act(() => {
      getRecordConflictForTest()?.onRefresh?.()
      dismissRecordConflict()
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget actions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove widget' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockScopedHeaders.at(-1)).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': version }))
    expect(await screen.findByRole('button', { name: 'Edit layout' })).toBeEnabled()
  })

  it('keeps the draft and its undo history when a save fails', async () => {
    let failSave = true
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return failSave ? { ok: false, status: 500, result: { error: 'boom' } } : { ok: true, status: 200, result: { ok: true, updatedAt: '2026-11-10T11:00:00.000Z' } }
      return { ok: true, status: 200, result: layoutResponse }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget actions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove widget' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()

    failSave = false
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByText('Draft')).not.toBeInTheDocument())
  })

  it('puts a pinned block into the draft, so cancelling the draft removes it without a save', async () => {
    const withBar = {
      ...layoutResponse,
      widgets: [...layoutResponse.widgets, { ...layoutResponse.widgets[0], id: 'bar', title: 'Widget Bar', loaderKey: 'bar.loader' }],
      allowedWidgetIds: ['foo', 'bar'],
    }
    ;(getDashboardWidgets as jest.Mock).mockReturnValue([{ key: 'foo.loader', loader: jest.fn() }, { key: 'bar.loader', loader: jest.fn() }])
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: withBar })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation(async (key: string) => ({
      metadata: { id: key === 'bar.loader' ? 'bar' : 'foo', title: key === 'bar.loader' ? 'Widget Bar' : 'Widget Foo' },
      Widget: () => null,
    }))
    const putCalls = () => (apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')

    renderWithProviders(<DashboardScreenV2 />, { dict: { ...dict, 'dashboard.v2.edit.discardConfirm': 'Discard', 'dashboard.v2.edit.discardTitle': 'Discard changes?' } })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new CustomEvent('om:dashboard:pin-widget', { detail: { widgetId: 'bar' } }))
    })

    expect(await screen.findByText('Widget Bar')).toBeInTheDocument()
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(putCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))

    await waitFor(() => expect(screen.queryByText('Widget Bar')).not.toBeInTheDocument())
    expect(screen.queryByText('Draft')).not.toBeInTheDocument()
    expect(putCalls()).toHaveLength(0)
  })

  it('keeps the mounted blocks through a background reload and asks them to refresh', async () => {
    let mounts = 0
    const seenRefreshTokens: number[] = []
    function MockWidget(props: DashboardWidgetComponentProps) {
      React.useEffect(() => {
        mounts += 1
      }, [])
      seenRefreshTokens.push(props.refreshToken)
      return <div data-testid="widget-body">Widget body</div>
    }
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: MockWidget,
    })
    const layoutReads = () => (apiCall as jest.Mock).mock.calls.filter(([url, init]) => url === '/api/dashboards/layout' && !init?.method).length

    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    expect(await screen.findByTestId('widget-body')).toBeInTheDocument()
    expect(mounts).toBe(1)
    const tokenBeforeReload = seenRefreshTokens[seenRefreshTokens.length - 1]

    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    expect(screen.getByText('Draft')).toBeInTheDocument()

    const readsBeforeReload = layoutReads()
    rerender(dashboardInLocale('pl'))

    await waitFor(() => expect(layoutReads()).toBe(readsBeforeReload + 1))
    await waitFor(() => expect(seenRefreshTokens[seenRefreshTokens.length - 1]).toBeGreaterThan(tokenBeforeReload))
    expect(mounts).toBe(1)
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(screen.getByTestId('widget-body')).toBeInTheDocument()
  })

  it('applies a viewer’s date range locally without saving the layout', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: { ...layoutResponse, canConfigure: false } })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: ({ context }: DashboardWidgetComponentProps) => <div>{context.dateRange?.preset}</div>,
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('custom')
    fireEvent.click(screen.getByTitle('2026-06-01 - 2026-06-30'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' })) })

    expect(await screen.findByText('last_30_days')).toBeInTheDocument()
    expect((apiCall as jest.Mock).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('keeps the personal date range apart from the range of a view shared by someone else', async () => {
    const sharedView = {
      ownerUserId: 'owner-2',
      ownerLabel: 'Grace',
      presetId: 'shared-1',
      name: 'Team pipeline',
      items: [{ id: 'shared-item', widgetId: 'foo', order: 0, size: 'md' }],
      preferences: { dateRange: { preset: 'custom', from: '2026-05-01', to: '2026-05-31', compare: 'previous_period' } },
      isDefault: true,
      hidden: false,
    }
    ;(apiCall as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return { ok: true, status: 200, result: { ok: true, updatedAt: '2026-11-10T11:00:00.000Z' } }
      if (url.startsWith('/api/dashboards/views/shared')) return { ok: true, status: 200, result: { views: [sharedView] } }
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: { views: {} } }
      return { ok: true, status: 200, result: layoutResponse }
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: ({ context }: DashboardWidgetComponentProps) => <div>{`range ${context.dateRange?.preset} ${context.dateRange?.from ?? ''}`}</div>,
    })
    const putCalls = () => (apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')

    renderWithProviders(<DashboardScreenV2 />, { dict: { ...dict, 'dashboard.v2.share.backToMine': 'Back to my dashboard' } })
    expect(await screen.findByText('range custom 2026-05-01')).toBeInTheDocument()

    fireEvent.click(screen.getByTitle('2026-05-01 - 2026-05-31'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' })) })
    expect(await screen.findByText(/^range last_30_days/)).toBeInTheDocument()
    expect(putCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Back to my dashboard' }))
    expect(await screen.findByText('range custom 2026-06-01')).toBeInTheDocument()
    expect(putCalls()).toHaveLength(0)
  })

  it('waits for a widget module before adding it, so a setup wizard still opens', async () => {
    const wizardWidget = { ...layoutResponse.widgets[0], id: 'bar', title: 'Widget Bar', loaderKey: 'bar.loader' }
    let finishLoad!: (module: DashboardWidgetModule) => void
    const pendingModule = new Promise<DashboardWidgetModule>((resolve) => { finishLoad = resolve })
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: { ...layoutResponse, widgets: [...layoutResponse.widgets, wizardWidget], allowedWidgetIds: ['foo', 'bar'] },
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation((loaderKey: string) => (
      loaderKey === wizardWidget.loaderKey
        ? pendingModule
        : Promise.resolve({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => <div>Ready widget</div> })
    ))

    renderWithProviders(<DashboardScreenV2 />, { dict })
    await screen.findByText('Ready widget')
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const drawer = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Bar/ }))
    expect(screen.queryByRole('dialog', { name: 'Bar setup' })).not.toBeInTheDocument()

    await act(async () => {
      finishLoad({
        metadata: { id: 'bar', title: 'Widget Bar' },
        Widget: () => null,
        SetupWizard: () => <div role="dialog" aria-label="Bar setup" />,
      })
    })

    expect(await screen.findByRole('dialog', { name: 'Bar setup' })).toBeInTheDocument()
    expect((apiCall as jest.Mock).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('keeps every quickly clicked widget, in click order, when the first one is still loading', async () => {
    const slowWidget = { ...layoutResponse.widgets[0], id: 'bar', title: 'Widget Bar', loaderKey: 'bar.loader' }
    const fastWidget = { ...layoutResponse.widgets[0], id: 'baz', title: 'Widget Baz', loaderKey: 'baz.loader' }
    let finishSlowLoad!: (module: DashboardWidgetModule) => void
    const slowModule = new Promise<DashboardWidgetModule>((resolve) => { finishSlowLoad = resolve })
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: { ...layoutResponse, widgets: [...layoutResponse.widgets, slowWidget, fastWidget], allowedWidgetIds: ['foo', 'bar', 'baz'] },
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockImplementation((loaderKey: string) => {
      if (loaderKey === slowWidget.loaderKey) return slowModule
      if (loaderKey === fastWidget.loaderKey) return Promise.resolve({ metadata: { id: 'baz', title: 'Widget Baz' }, Widget: () => null })
      return Promise.resolve({ metadata: { id: 'foo', title: 'Widget Foo' }, Widget: () => null })
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const drawer = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Baz/ }))
    await waitFor(() => expect(loadDashboardWidgetModule).toHaveBeenCalledWith(fastWidget.loaderKey))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Bar/ }))
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Baz/ }))

    await act(async () => {
      finishSlowLoad({ metadata: { id: 'bar', title: 'Widget Bar' }, Widget: () => null })
    })
    fireEvent.keyDown(drawer, { key: 'Escape' })

    await waitFor(() => {
      const titles = screen.getAllByText(/^Widget (Foo|Bar|Baz)$/).map((node) => node.textContent)
      expect(titles).toEqual(['Widget Foo', 'Widget Baz', 'Widget Bar', 'Widget Baz'])
    })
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
    const layoutReads = () => (apiCall as jest.Mock).mock.calls.filter(([url, init]) => url === '/api/dashboards/layout' && !init?.method).length

    const { rerender } = renderWithProviders(dashboardInLocale('en'), { dict })
    await screen.findByText('Ready widget')
    fireEvent.click(screen.getByRole('button', { name: 'Add widget' }))
    const drawer = await screen.findByRole('dialog', { name: 'Add widget' })
    fireEvent.click(within(drawer).getByRole('button', { name: /Widget Foo/ }))
    const draft = await screen.findByRole('textbox', { name: 'Metric draft' })
    fireEvent.change(draft, { target: { value: 'Orders by day' } })

    const readsBeforeReload = layoutReads()
    let finishReload!: () => void
    ;(apiCall as jest.Mock).mockReturnValueOnce(new Promise((resolve) => {
      finishReload = () => resolve({ ok: true, status: 200, result: layoutResponse })
    }))
    rerender(dashboardInLocale('pl'))

    await waitFor(() => expect(layoutReads()).toBe(readsBeforeReload + 1))
    expect(draft).toBeInTheDocument()
    expect(draft).toHaveValue('Orders by day')
    await act(async () => { finishReload() })
    expect(screen.getByRole('textbox', { name: 'Metric draft' })).toBe(draft)
    expect(draft).toHaveValue('Orders by day')
  })

  it('cancel without changes exits editing without a confirmation or a save', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({ ok: true, status: 200, result: layoutResponse })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      metadata: { id: 'foo', title: 'Widget Foo' },
      Widget: () => null,
    })

    renderWithProviders(<DashboardScreenV2 />, { dict })
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByText('Draft')).not.toBeInTheDocument()
    })
    expect((apiCall as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)
  })

  it('renders the view header without a greeting or view actions', () => {
    renderWithProviders(
      <DashboardHeader
        dateRange={{ ...range }}
        canConfigure
        editing={false}
        presets={[]}
        activePresetId={null}
        maxPresets={12}
        onSelectPreset={jest.fn()}
        onCreateView={jest.fn()}
        onDateRangeChange={jest.fn()}
        onRefreshAll={jest.fn()}
        editingName={null}
        sharedViews={[]}
        activeSharedKey={null}
        onSelectShared={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByRole('button', { name: 'Refresh all' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit layout' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
  })

  it('lists the default view first in the view switcher, the brief right after it', async () => {
    Element.prototype.scrollIntoView = jest.fn()
    const views = [
      { id: 'pipeline', name: 'Pipeline review', items: [], preferences: null },
      { id: 'crm', name: 'CRM', items: [], preferences: null },
    ]
    const renderSwitcher = (homeDefault: string | null) => renderWithProviders(
      <DashboardHeader
        dateRange={{ ...range }}
        canConfigure
        editing={false}
        presets={views}
        activePresetId="crm"
        maxPresets={12}
        onSelectPreset={jest.fn()}
        onCreateView={jest.fn()}
        onDateRangeChange={jest.fn()}
        onRefreshAll={jest.fn()}
        editingName={null}
        sharedViews={[]}
        activeSharedKey={null}
        onSelectShared={jest.fn()}
        homeMode="grid"
        briefAvailable
        onSelectBrief={jest.fn()}
        homeDefault={homeDefault}
      />,
      { dict: { ...dict, 'dashboard.v2.views.label': 'View', 'dashboard.v2.mode.brief': 'Brief' } },
    )
    const listed = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'View: CRM' }))
      const options = await screen.findAllByRole('option')
      return options.map((option) => option.textContent)
    }

    const withCrmDefault = renderSwitcher('crm')
    expect(await listed()).toEqual(['CRM', 'Brief', 'Pipeline review'])
    withCrmDefault.unmount()

    renderSwitcher(null)
    expect(await listed()).toEqual(['Brief', 'Pipeline review', 'CRM'])
  })

  it('keeps the Brief default action below mobile charts and available until selected', () => {
    const onSetDefault = jest.fn()
    const { rerender } = renderWithProviders(
      <DashboardToolbar mode="brief" isDefault={false} onSetDefault={onSetDefault} />,
      { dict },
    )
    const dock = screen.getByRole('toolbar').closest('[data-slot="dashboard-toolbar"]')
    expect(dock).not.toHaveClass('sticky')
    expect(dock).toHaveClass('sm:sticky')
    fireEvent.click(screen.getByRole('button', { name: 'Open by default' }))
    expect(onSetDefault).toHaveBeenCalledTimes(1)

    rerender(<DashboardToolbar mode="brief" isDefault onSetDefault={onSetDefault} />)
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument()
  })

  it('offers view tools in the toolbar and editing tools while a draft is open', () => {
    const onStartEditing = jest.fn()
    const { rerender } = renderWithProviders(
      <DashboardToolbar mode="view" isDefault={false} onStartEditing={onStartEditing} onAddWidget={jest.fn()} onSetDefault={jest.fn()} />,
      { dict },
    )
    expect(screen.getByRole('toolbar', { name: 'View tools' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }))
    expect(onStartEditing).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Open by default' })).toBeEnabled()

    const onUnsetDefault = jest.fn()
    rerender(<DashboardToolbar mode="view" isDefault onUnsetDefault={onUnsetDefault} onSetDefault={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop opening by default' }))
    expect(onUnsetDefault).toHaveBeenCalledTimes(1)

    rerender(<DashboardToolbar mode="edit" isDefault={false} dirty={false} canUndo={false} canRedo={false} onSaveDraft={jest.fn()} onCancelEditing={jest.fn()} />)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Edit layout' })).not.toBeInTheDocument()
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
