/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { mergeBlockRequest, useBlockQueryScope } from '../blockQuery'
import { DashboardScreenLegacy } from '../legacy/DashboardScreenLegacy'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { getDashboardWidgets, loadDashboardWidgetModule } from '../widgetRegistry'

jest.setTimeout(20000)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (headers: Record<string, string>, operation: () => Promise<unknown>) => {
    mockHeaders.push(headers)
    return operation()
  },
}))

jest.mock('../widgetRegistry', () => ({
  getDashboardWidgets: jest.fn(),
  loadDashboardWidgetModule: jest.fn(),
}))

const mockHeaders: Array<Record<string, string>> = []
let mockOrganizationScopeVersion = 0

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/frontend/organizationEvents'),
  getCurrentOrganizationScopeVersion: () => mockOrganizationScopeVersion,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockOrganizationScopeVersion,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: jest.fn(),
    push: jest.fn(),
    replace: jest.fn(),
  }),
}))

const createMockResponse = (status: number): Response => ({ status } as Response)

function successfulApiCall<T>(result: T) {
  return {
    ok: true,
    status: 200,
    result,
    response: createMockResponse(200),
  }
}

const dict = {
  'api.errors.serviceUnavailable': 'Service temporarily unavailable. Please try again in a moment.',
  'dashboard.loadError': 'Failed to load dashboard',
  'dashboard.retry': 'Retry',
  'dashboard.widget.loadError': 'Unable to load widget.',
  'dashboard.empty.noWidgets.title': 'No dashboard widgets yet',
  'dashboard.empty.noWidgets.description': 'Dashboard widgets will appear here after you add a module.',
  'dashboard.widgets.foo.title': 'Widget Foo',
  'dashboard.widgets.foo.description': 'Widget description',
  'dashboard.widgets.bar.title': 'Widget Bar',
  'dashboard.widgets.bar.description': 'Another widget description',
  'dashboard.action.customize': 'Customize',
  'dashboard.action.done': 'Done',
  'dashboard.addWidget': 'Add a widget',
}

const widgetResponse = {
  layout: { items: [{ id: 'item-1', widgetId: 'foo', order: 0, size: 'md' }] },
  widgets: [
    {
      id: 'foo',
      title: 'Widget Foo',
      description: 'Widget description',
      defaultSize: 'md',
      defaultEnabled: true,
      defaultSettings: null,
      features: [],
      moduleId: 'example',
      icon: null,
      loaderKey: 'foo.loader',
      supportsRefresh: false,
    },
  ],
  allowedWidgetIds: ['foo'],
  canConfigure: true,
  context: {
    userId: 'user',
    tenantId: null,
    organizationId: null,
    userName: 'Demo',
    userEmail: 'demo@example.com',
    userLabel: 'Demo User',
  },
}

const secondWidget = {
  id: 'bar',
  title: 'Widget Bar',
  description: 'Another widget description',
  defaultSize: 'md',
  defaultEnabled: false,
  defaultSettings: null,
  features: [],
  moduleId: 'example',
  icon: null,
  loaderKey: 'bar.loader',
  supportsRefresh: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

function MockWidget() {
  return <div>Widget body</div>
}

describe('DashboardScreen', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockHeaders.length = 0
    mockOrganizationScopeVersion = 0
    ;(getDashboardWidgets as jest.Mock).mockReturnValue([{ key: 'foo.loader', loader: jest.fn() }])
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({
      Widget: MockWidget,
      hydrateSettings: (value: unknown) => value,
      dehydrateSettings: (value: unknown) => value,
    })
  })

  it('renders widget cards when layout loads successfully', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: widgetResponse,
      response: createMockResponse(200),
    })

    renderWithProviders(<DashboardScreenLegacy />, { dict })

    // Wait for the layout to load first
    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    // Then wait for the widget module to load
    expect(await screen.findByText('Widget body')).toBeInTheDocument()
  })

  it('keeps distinct CRM block filters and the saved view range on the legacy page', async () => {
    const filters = [{ dimension: 'owner', operator: 'in', values: ['user-1'] }]
    const dateRange = { preset: 'custom', from: '2026-07-01', to: '2026-07-31', compare: 'none' }
    const items = ['open', 'won'].map((outcome, order) => ({
      ...widgetResponse.layout.items[0], id: outcome, order,
      query: {
        entityType: 'customers:deals',
        dateField: 'expectedCloseAt',
        filters: [{ filterId: 'closureOutcome', operator: 'in', values: [outcome] }],
      },
    }))
    ;(apiCall as jest.Mock).mockResolvedValue(successfulApiCall({
      ...widgetResponse, layout: { items, preferences: { dateRange, filters } },
    }))
    function Metric({ layout, context }: DashboardWidgetComponentProps) {
      const scope = useBlockQueryScope()
      const request = { entityType: 'customers:deals', dateRange: { ...context.dateRange, field: 'createdAt' } }
      return <output data-testid={layout.id}>{JSON.stringify(scope ? mergeBlockRequest(request, scope) : request)}</output>
    }
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue({ Widget: Metric })
    renderWithProviders(<DashboardScreenLegacy />, { dict })
    for (const item of items) {
      expect(JSON.parse((await screen.findByTestId(item.id)).textContent ?? '{}')).toMatchObject({
        dateRange: { ...dateRange, field: 'expectedCloseAt' }, viewFilters: filters, fieldFilters: item.query.filters,
      })
    }
  })

  it('shows a translated notice alongside readable widgets when part of the layout is unavailable', async () => {
    jest.mocked(apiCall).mockResolvedValue(successfulApiCall({
      ...widgetResponse,
      meta: { degraded: true },
    }))

    renderWithProviders(<DashboardScreenLegacy />, { dict })

    expect(await screen.findByText(dict['api.errors.serviceUnavailable'])).toBeInTheDocument()
    expect(await screen.findByText('Widget body')).toBeInTheDocument()
  })

  it('reloads the dashboard when the organization scope changes', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: widgetResponse,
      response: createMockResponse(200),
    })

    const { rerender } = renderWithProviders(<DashboardScreenLegacy />, { dict })

    expect(await screen.findByText('Widget body')).toBeInTheDocument()
    expect(apiCall).toHaveBeenCalledTimes(1)

    mockOrganizationScopeVersion = 1
    rerender(<DashboardScreenLegacy />)

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledTimes(2)
    })
  })

  it('sends the loaded version and preserves v2 metadata through a legacy whole-layout save', async () => {
    const item = { ...widgetResponse.layout.items[0], height: 'lg', accent: 'info', query: { entityType: 'sales:orders', dateField: 'placedAt' } }
    const version = '2026-07-07T01:00:00.000Z'
    const updated = '2026-07-07T02:00:00.000Z'
    ;(apiCall as jest.Mock).mockImplementation(async (_url: string, options?: RequestInit) => options?.method
      ? successfulApiCall({ updatedAt: updated })
      : successfulApiCall({ ...widgetResponse, updatedAt: version, layout: { items: [item] }, widgets: [...widgetResponse.widgets, secondWidget], allowedWidgetIds: ['foo', 'bar'] }))
    renderWithProviders(<DashboardScreenLegacy />, { dict })
    fireEvent.click(await screen.findByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget Bar' }))
    await waitFor(() => expect(mockHeaders).toHaveLength(1))
    expect(mockHeaders[0]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': version })
    const [, options] = (apiCall as jest.Mock).mock.calls.find(([, request]) => request?.method === 'PUT')
    expect(JSON.parse(options.body).items[0]).toMatchObject(item)
    fireEvent.click(screen.getAllByRole('button', { name: 'dashboard.widget.remove' })[0])
    await waitFor(() => expect(mockHeaders[1]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': updated }))
  })

  it('drops queued writes and optimistic changes when switching organizations during a save', async () => {
    const firstSave = deferred<unknown>()
    const staleReload = deferred<unknown>()
    let getCount = 0
    let putCount = 0
    const emptyLayoutResponse = {
      ...widgetResponse,
      layout: { items: [] },
      widgets: [widgetResponse.widgets[0], secondWidget],
      allowedWidgetIds: ['foo', 'bar'],
    }
    const staleLayoutResponse = {
      ...emptyLayoutResponse,
      layout: { items: [{ id: 'server-item-1', widgetId: 'foo', order: 0, size: 'md' as const }] },
    }

    ;(getDashboardWidgets as jest.Mock).mockReturnValue([
      { key: 'foo.loader', loader: jest.fn() },
      { key: 'bar.loader', loader: jest.fn() },
    ])
    ;(apiCall as jest.Mock).mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === 'PUT') {
        putCount += 1
        return putCount === 1 ? firstSave.promise : Promise.resolve(successfulApiCall(null))
      }
      getCount += 1
      return getCount === 1
        ? Promise.resolve(successfulApiCall(emptyLayoutResponse))
        : staleReload.promise
    })

    const { rerender } = renderWithProviders(<DashboardScreenLegacy />, { dict })

    fireEvent.click(await screen.findByRole('button', { name: 'Customize' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget Foo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Widget Bar' }))
    await waitFor(() => expect(putCount).toBe(1))

    mockOrganizationScopeVersion = 1
    rerender(<DashboardScreenLegacy />)
    await waitFor(() => expect(getCount).toBe(2))

    await act(async () => {
      staleReload.resolve(successfulApiCall(staleLayoutResponse))
    })

    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    expect(screen.queryByText('Widget Bar')).not.toBeInTheDocument()

    await act(async () => {
      firstSave.resolve(successfulApiCall(null))
    })
    expect(putCount).toBe(1)
    expect(screen.queryByText('Widget Bar')).not.toBeInTheDocument()
  })

  it('shows an error when the layout request fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: false,
      status: 500,
      result: null,
      response: createMockResponse(500),
    })

    renderWithProviders(<DashboardScreenLegacy />, { dict })

    await waitFor(() => {
      expect(screen.getByText('Failed to load dashboard')).toBeInTheDocument()
    })

    errorSpy.mockRestore()
  })

  it('shows an informational empty state when no dashboard widgets are registered', async () => {
    ;(getDashboardWidgets as jest.Mock).mockReturnValue([])
    ;(apiCall as jest.Mock).mockResolvedValue(successfulApiCall({
      layout: { items: [] },
      widgets: [],
      allowedWidgetIds: [],
      canConfigure: false,
      context: null,
    }))

    renderWithProviders(<DashboardScreenLegacy />, { dict })

    expect(await screen.findByText('No dashboard widgets yet')).toBeInTheDocument()
    expect(screen.getByText('Dashboard widgets will appear here after you add a module.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to load dashboard')).not.toBeInTheDocument()
  })

  it.each([500, 503])('offers retry after a cold layout request fails with %s and the client registry is empty', async (status) => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.mocked(getDashboardWidgets).mockReturnValue([])
    jest.mocked(apiCall)
      .mockResolvedValueOnce({
        ok: false,
        status,
        result: null,
        response: createMockResponse(status),
      })
      .mockResolvedValue(successfulApiCall(widgetResponse))

    try {
      renderWithProviders(<DashboardScreenLegacy />, { dict })

      expect(await screen.findByText('Failed to load dashboard')).toBeInTheDocument()
      expect(screen.queryByText('No dashboard widgets yet')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

      expect(await screen.findByText('Widget body')).toBeInTheDocument()
      expect(screen.queryByText('Failed to load dashboard')).not.toBeInTheDocument()
      expect(apiCall).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('shows a widget load error when the registered module cannot be found', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: widgetResponse,
      response: createMockResponse(200),
    })
    ;(loadDashboardWidgetModule as jest.Mock).mockResolvedValue(null)

    renderWithProviders(<DashboardScreenLegacy />, { dict })

    expect(await screen.findByText('Widget Foo')).toBeInTheDocument()
    expect(await screen.findByText('Unable to load widget.')).toBeInTheDocument()
    expect(screen.queryByText('Widget body')).not.toBeInTheDocument()
  })
})
