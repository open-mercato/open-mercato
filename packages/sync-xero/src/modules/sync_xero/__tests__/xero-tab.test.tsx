/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { LoadedInjectionWidget } from '@open-mercato/shared/modules/widgets/injection-loader'
import type { WidgetInjectionEventHandlers } from '@open-mercato/shared/modules/widgets/injection'
import enDict from '../i18n/en.json'
import type { XeroConnectionView, XeroOrganisationsView } from '../widgets/injection/xero-tab/types'

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockFlash = jest.fn()
const mockReplace = jest.fn()
const mockConfirm = jest.fn()
const mockReportError = jest.fn()
const mockSpotWidgets = new Map<string, LoadedInjectionWidget[]>()
let mockSearch = ''
let scopedHeaders: Record<string, string> = {}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  withScopedApiRequestHeaders: async <T,>(headers: Record<string, string>, operation: () => Promise<T>) => {
    const outerHeaders = scopedHeaders
    scopedHeaders = { ...outerHeaders, ...headers }
    try {
      return await operation()
    } finally {
      scopedHeaders = outerHeaders
    }
  },
}))

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  getInjectionRegistryError: () => null,
  isInjectionRegistryReady: () => true,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: async (spotId: string) => mockSpotWidgets.get(spotId) ?? [],
  loadInjectionDataWidgetsForSpot: async () => [],
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args), ConfirmDialogElement: null }),
}))

const mockNavigate = jest.fn()

jest.mock('../widgets/injection/xero-tab/navigation', () => ({
  navigateToXero: (...args: unknown[]) => mockNavigate(...args),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => '/backend/integrations/sync_xero',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

import { useSearchParams } from 'next/navigation'
import { BACKEND_MUTATION_ERROR_EVENT, GLOBAL_MUTATION_INJECTION_SPOT_ID } from '@open-mercato/ui/backend/injection/mutationEvents'
import { resolveRequestedIntegrationDetailTab } from '@open-mercato/core/modules/integrations/backend/integrations/detail-page-widgets'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import XeroTabWidget from '../widgets/injection/xero-tab/widget.client'
import { resolveXeroTabState, revocationUnconfirmed } from '../widgets/injection/xero-tab/ConnectionStatePanel'
import { injectionTable, XERO_TAB_WIDGET_ID } from '../widgets/injection-table'
import { integration, syncXeroDetailWidgetSpotId } from '../integration'

const XERO_ORG_A = '996096ec-5362-40dd-be90-3e6a2be09dce'
const XERO_ORG_B = '1b2c3d4e-5f60-4718-a9b0-c1d2e3f4a5b6'

function connectionView(overrides: Partial<XeroConnectionView> = {}, grant: Partial<XeroConnectionView['grant']> = {}): XeroConnectionView {
  return {
    redirectUri: 'http://localhost:3000/api/sync_xero/oauth/callback',
    baseUrlMissing: false,
    configured: true,
    canManage: true,
    canConfigureSchedules: true,
    seamActive: false,
    schedules: [{ entityType: 'xero.contacts', exists: true, isEnabled: true, fullSync: false, scheduleValue: '1h' }],
    ...overrides,
    grant: {
      status: 'active',
      connectionState: 'active',
      unavailableReason: null,
      organisation: { id: XERO_ORG_A, name: 'Demo Company (Global)' },
      previousOrganisation: null,
      revisedAt: '2026-10-13T10:00:00.000Z',
      refreshedAt: null,
      obtainedAt: '2026-10-13T10:00:00.000Z',
      refreshExpiresInDays: 60,
      clientChanged: false,
      missingScopes: [],
      lastDisconnect: null,
      ...grant,
    },
  }
}

const CONFLICT_CURRENT_REVISION = '2026-05-02T10:00:00.000Z'

function lockConflict() {
  return Object.assign(new Error('Record changed'), {
    status: 409,
    code: 'optimistic_lock_conflict',
    currentUpdatedAt: CONFLICT_CURRENT_REVISION,
    expectedUpdatedAt: '2026-05-01T10:00:00.000Z',
  })
}

const organisations: XeroOrganisationsView = {
  organisations: [
    { xeroOrganisationId: XERO_ORG_A, xeroConnectionId: 'a0a0a0a0-0000-4000-8000-00000000000a', name: 'Demo Company (Global)' },
    { xeroOrganisationId: XERO_ORG_B, xeroConnectionId: 'b0b0b0b0-0000-4000-8000-00000000000b', name: 'Second Ltd' },
  ],
  filtered: true,
  selected: null,
  previous: [],
}

function serve(connection: XeroConnectionView, organisationsView: XeroOrganisationsView = organisations): void {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url === '/api/sync_xero/connection') return { ok: true, status: 200, result: connection }
    if (url.startsWith('/api/sync_xero/organisations')) return { ok: true, status: 200, result: organisationsView }
    return { ok: false, status: 404, result: null }
  })
}

function renderTab(context: Record<string, unknown> = {}) {
  return renderWithProviders(<XeroTabWidget context={{ integrationId: 'sync_xero', ...context }} />, { dict: enDict })
}

function lifecycleWidget(id: string, eventHandlers: WidgetInjectionEventHandlers<Record<string, unknown>, Record<string, unknown>>): LoadedInjectionWidget {
  return { metadata: { id }, moduleId: 'test_guards', key: id, Widget: () => null, eventHandlers }
}

let mockUrlChanged: (() => void) | null = null

function IntegrationTabsHost() {
  const searchParams = useSearchParams()
  const [, rerender] = React.useReducer((count: number) => count + 1, 0)
  const [activeTab, setActiveTab] = React.useState('credentials')
  const visibleTabIds = ['credentials', 'xero']
  React.useEffect(() => {
    mockUrlChanged = rerender
    return () => {
      mockUrlChanged = null
    }
  }, [])
  React.useEffect(() => {
    setActiveTab(resolveRequestedIntegrationDetailTab(searchParams?.get('tab'), visibleTabIds))
  }, [searchParams, visibleTabIds])
  const hostContext: Record<string, unknown> = { integrationId: 'sync_xero', activeTab, setActiveTab }
  return (
    <div data-testid="integration-host" data-active-tab={activeTab}>
      {activeTab === 'xero' ? <XeroTabWidget context={{ ...hostContext }} /> : null}
    </div>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSearch = ''
  scopedHeaders = {}
  mockSpotWidgets.clear()
  mockConfirm.mockResolvedValue(true)
  dismissRecordConflict()
})

describe('Xero tab placement', () => {
  it('injects the tab with groupId equal to the integration connectTabId', () => {
    const [slot] = injectionTable[integration.detailPage?.widgetSpotId as string] as Array<{ widgetId: string; groupId?: string; kind?: string }>
    expect(slot.widgetId).toBe(XERO_TAB_WIDGET_ID)
    expect(slot.kind).toBe('tab')
    expect(slot.groupId).toBe(integration.detailPage?.connectTabId)
  })
})

describe('resolveXeroTabState', () => {
  it.each([
    [{ connectionState: 'not_configured' as const }, 'not_configured'],
    [{ status: 'none' as const, connectionState: 'not_connected' as const }, 'not_connected'],
    [{ status: 'unavailable' as const, connectionState: 'unavailable' as const }, 'unavailable'],
    [{ status: 'invalidated' as const, connectionState: 'invalidated' as const }, 'invalidated'],
    [{ organisation: null }, 'account_pending'],
    [{}, 'connected'],
  ])('maps %p to %s', (grant, expected) => {
    expect(resolveXeroTabState(connectionView({}, grant))).toBe(expected)
  })

  it('treats a failed or long-pending revocation as unconfirmed', () => {
    const at = '2026-10-13T10:00:00.000Z'
    const now = Date.parse(at) + 6 * 60 * 1000
    expect(revocationUnconfirmed(connectionView({}, { lastDisconnect: { at, disconnectId: 'd', revocation: 'failed' } }), now)).toBe(true)
    expect(revocationUnconfirmed(connectionView({}, { lastDisconnect: { at, disconnectId: 'd', revocation: 'pending' } }), now)).toBe(true)
    expect(revocationUnconfirmed(connectionView({}, { lastDisconnect: { at, disconnectId: 'd', revocation: 'pending' } }), Date.parse(at))).toBe(false)
    expect(revocationUnconfirmed(connectionView({}, { lastDisconnect: { at, disconnectId: 'd', revocation: 'confirmed' } }), now)).toBe(false)
  })
})

describe('Xero tab', () => {
  it('keeps the unconfirmed revocation warning after the Client Configuration was removed too', async () => {
    const lastDisconnect = { at: '2026-10-13T10:00:00.000Z', disconnectId: 'd1', revocation: 'failed' as const }
    serve(connectionView({ configured: false }, { status: 'none', connectionState: 'not_configured', organisation: null, lastDisconnect }))
    renderTab()
    expect(await screen.findByText(enDict['sync_xero.tab.revocationUnconfirmed'])).toBeTruthy()
  })

  it('asks for the Client Configuration and opens the Credentials tab of a host that follows the tab URL', async () => {
    serve(connectionView({ configured: false }, { status: 'none', connectionState: 'not_configured', organisation: null }))
    mockSearch = 'tab=xero'
    mockReplace.mockImplementation((href: string) => {
      mockSearch = href.split('?')[1] ?? ''
      mockUrlChanged?.()
    })
    renderWithProviders(<IntegrationTabsHost />, { dict: enDict })
    expect(await screen.findByText(enDict['sync_xero.tab.notConfigured'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.tab.openCredentials'] }))
    await waitFor(() => expect(screen.getByTestId('integration-host').getAttribute('data-active-tab')).toBe('credentials'))
    expect(mockReplace).toHaveBeenCalledWith('/backend/integrations/sync_xero?tab=credentials')
    expect(screen.queryByTestId('sync-xero-tab')).toBeNull()
  })

  it('sends no request when a global mutation handler blocks the write', async () => {
    serve(connectionView({}, { status: 'none', connectionState: 'not_connected', organisation: null }))
    const onBeforeSave = jest.fn(async () => ({ ok: false, message: 'Record is locked by another user' }))
    mockSpotWidgets.set(GLOBAL_MUTATION_INJECTION_SPOT_ID, [lifecycleWidget('test_guards.record-lock', { onBeforeSave })])
    renderTab({ integrationDetailWidgetSpotId: syncXeroDetailWidgetSpotId })
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Record is locked by another user', 'error'))
    expect(onBeforeSave).toHaveBeenCalledWith({ replaceUnreadable: false }, expect.objectContaining({ actionId: 'connect' }))
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it('sends no request when an integration detail handler blocks the write', async () => {
    serve(connectionView({}, { status: 'none', connectionState: 'not_connected', organisation: null }))
    mockSpotWidgets.set(syncXeroDetailWidgetSpotId, [lifecycleWidget('test_guards.detail', { onBeforeSave: async () => false })])
    renderTab({ integrationDetailWidgetSpotId: syncXeroDetailWidgetSpotId })
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(expect.any(String), 'error'))
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it.each([
    ['a failed request', () => {
      mockApiCallOrThrow.mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409 }))
    }],
    ['an integration detail block', () => {
      mockSpotWidgets.set(syncXeroDetailWidgetSpotId, [lifecycleWidget('test_guards.detail', { onBeforeSave: async () => false })])
    }],
  ])('reports %s through the mutation error event once', async (_label, arrange) => {
    serve(connectionView({ schedules: [{ entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null }] }))
    arrange()
    const errorEvents: Event[] = []
    const listener = (event: Event) => {
      errorEvents.push(event)
    }
    window.addEventListener(BACKEND_MUTATION_ERROR_EVENT, listener)
    try {
      renderTab({ integrationDetailWidgetSpotId: syncXeroDetailWidgetSpotId, state: { isEnabled: true } })
      fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.schedules.create'] }))
      await waitFor(() => expect(errorEvents).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(errorEvents).toHaveLength(1)
    } finally {
      window.removeEventListener(BACKEND_MUTATION_ERROR_EVENT, listener)
    }
  })

  it('runs the global and the integration detail lifecycles around the write, with both handlers\' headers', async () => {
    serve(connectionView({ schedules: [{ entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null }] }))
    const steps: string[] = []
    mockSpotWidgets.set(GLOBAL_MUTATION_INJECTION_SPOT_ID, [
      lifecycleWidget('test_guards.global', {
        onBeforeSave: async () => {
          steps.push('global:before')
          return { ok: true, requestHeaders: { 'x-om-record-lock-token': 'lock-1' } }
        },
        onAfterSave: async () => {
          steps.push('global:after')
        },
      }),
    ])
    mockSpotWidgets.set(syncXeroDetailWidgetSpotId, [
      lifecycleWidget('test_guards.detail', {
        onBeforeSave: async () => {
          steps.push('detail:before')
          return { ok: true, requestHeaders: { 'x-test-detail': 'detail-1' } }
        },
        onAfterSave: async () => {
          steps.push('detail:after')
        },
      }),
    ])
    const sentHeaders: Array<Record<string, string>> = []
    mockApiCallOrThrow.mockImplementation(async () => {
      steps.push('request')
      sentHeaders.push({ ...scopedHeaders })
      return { ok: true, status: 200, result: { schedules: [] } }
    })
    renderTab({ integrationDetailWidgetSpotId: syncXeroDetailWidgetSpotId, state: { isEnabled: true } })
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.schedules.create'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.schedules.created'], 'success'))
    expect(steps).toEqual(['global:before', 'detail:before', 'request', 'detail:after', 'global:after'])
    expect(sentHeaders).toEqual([{ 'x-om-record-lock-token': 'lock-1', 'x-test-detail': 'detail-1' }])
  })

  it('starts the Connect and navigates to the Xero authorization URL', async () => {
    serve(connectionView({}, { status: 'none', connectionState: 'not_connected', organisation: null }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { authorizeUrl: 'https://login.xero.com/identity/connect/authorize?x=1' } })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] }))
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('https://login.xero.com/identity/connect/authorize?x=1'))
    expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/sync_xero/oauth/initiate', expect.objectContaining({ method: 'POST', body: '{}' }))
  })

  it('disables Connect while APP_URL is missing', async () => {
    serve(connectionView({ baseUrlMissing: true, redirectUri: null }, { status: 'none', connectionState: 'not_connected', organisation: null }))
    renderTab()
    const connect = await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] })
    expect((connect as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(enDict['sync_xero.tab.baseUrlMissing'])).toBeTruthy()
  })

  it('disables every action for a viewer who cannot manage credentials', async () => {
    serve(connectionView({ canManage: false }))
    renderTab()
    expect(await screen.findByText(enDict['sync_xero.tab.readOnly'])).toBeTruthy()
    for (const button of screen.getAllByRole('button').filter((entry) => entry.getAttribute('aria-label') === null)) {
      expect((button as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it('offers Reconnect for an invalidated grant', async () => {
    serve(connectionView({}, { status: 'invalidated', connectionState: 'invalidated' }))
    renderTab()
    expect(await screen.findByText(enDict['sync_xero.tab.invalidated'])).toBeTruthy()
    expect(screen.getByRole('button', { name: enDict['sync_xero.tab.reconnect'] })).toBeTruthy()
  })

  it('replaces an unreadable connection only after confirmation, with replaceUnreadable in the initiate body', async () => {
    serve(connectionView({}, { status: 'unavailable', connectionState: 'unavailable', unavailableReason: 'unreadable', organisation: null }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { authorizeUrl: 'https://login.xero.com/x' } })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.unavailable.replace'] }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled())
    await waitFor(() =>
      expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/sync_xero/oauth/initiate', expect.objectContaining({ body: JSON.stringify({ replaceUnreadable: true }) })),
    )
  })

  it('does not replace an unreadable connection when the confirmation is declined', async () => {
    serve(connectionView({}, { status: 'unavailable', connectionState: 'unavailable', unavailableReason: 'unreadable', organisation: null }))
    mockConfirm.mockResolvedValue(false)
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.unavailable.replace'] }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled())
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it('saves the chosen Organisation with the grant revision, and confirms a change', async () => {
    serve(connectionView({}, { organisation: null }), { ...organisations, previous: [{ xeroOrganisationId: XERO_ORG_A, name: 'Demo Company (Global)' }] })
    const confirmationError = Object.assign(new Error('Confirm the change of Xero Organisation.'), {
      status: 409,
      code: 'xero.organisation_change_confirmation_required',
      previous: [{ xeroOrganisationId: XERO_ORG_A, name: 'Demo Company (Global)', companyCount: 12 }],
    })
    const sentHeaders: Array<Record<string, string>> = []
    mockApiCallOrThrow.mockImplementation(async () => {
      sentHeaders.push({ ...scopedHeaders })
      if (sentHeaders.length === 1) throw confirmationError
      return { ok: true, status: 200, result: {} }
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.chooseOrganisation'] }))
    fireEvent.click(await screen.findByLabelText('Second Ltd'))
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.picker.save'] }))
    expect(await screen.findByText('12 companies were imported from Demo Company (Global).')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.picker.confirm.submit'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.picker.saved'], 'success'))
    const bodies = mockApiCallOrThrow.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(bodies).toEqual([{ xeroOrganisationId: XERO_ORG_B }, { xeroOrganisationId: XERO_ORG_B, confirmChange: true }])
    expect(sentHeaders[0]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-10-13T10:00:00.000Z' })
  })

  it('shows the switch block with the invoice count and offers no save', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockRejectedValue(
      Object.assign(new Error('blocked'), {
        status: 409,
        code: 'xero.organisation_switch_blocked',
        previous: [{ xeroOrganisationId: XERO_ORG_A, name: 'Demo Company (Global)', invoiceCount: 4 }],
      }),
    )
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.changeOrganisation'] }))
    fireEvent.click(await screen.findByLabelText('Second Ltd'))
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.picker.save'] }))
    expect(await screen.findByText('4 invoices were imported from Demo Company (Global).')).toBeTruthy()
    expect(screen.queryByRole('button', { name: enDict['sync_xero.picker.save'] })).toBeNull()
  })

  it('shows the callback result once and removes it from the URL', async () => {
    mockSearch = 'tab=xero&xeroResult=account_pending'
    serve(connectionView({}, { organisation: null }))
    renderTab()
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.result.account_pending'], 'info'))
    expect(mockReplace).toHaveBeenCalledWith('/backend/integrations/sync_xero?tab=xero')
  })

  it('disconnects with the grant revision, names the other Organisations and removes the credentials on request', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    const sentHeaders: Array<Record<string, string>> = []
    mockApiCallOrThrow.mockImplementation(async () => {
      sentHeaders.push({ ...scopedHeaders })
      return {
        ok: true,
        status: 200,
        result: { erased: true, revocation: 'confirmed', failureReason: null, steps: { healthCheck: 'ok', disable: 'ok', removeClientCredentials: 'ok' }, reconnected: false },
      }
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    expect(await within(dialog).findByText('This connection also covers: Second Ltd. Revoking it may end their connection too.')).toBeTruthy()
    expect(within(dialog).getByText(enDict['sync_xero.disconnect.revokeReach'])).toBeTruthy()
    fireEvent.click(within(dialog).getByLabelText(enDict['sync_xero.disconnect.removeClientCredentials']))
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.disconnect.done'], 'success'))
    expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/sync_xero/disconnect', expect.objectContaining({ body: JSON.stringify({ removeClientCredentials: true }) }))
    expect(sentHeaders[0]).toEqual({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-10-13T10:00:00.000Z' })
  })

  it('offers Disconnect anyway when the grant turns out unreadable, and forces it after confirmation', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow
      .mockRejectedValueOnce(Object.assign(new Error('unreadable'), { status: 409, code: 'disconnect_tokens_unreadable' }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { erased: true, revocation: 'failed', failureReason: 'undecryptable', steps: { healthCheck: 'ok', disable: 'ok', removeClientCredentials: 'skipped' }, reconnected: false },
      })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: enDict['sync_xero.disconnect.anywayTitle'] })))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(2))
    expect(JSON.parse(mockApiCallOrThrow.mock.calls[1][1].body)).toEqual({ force: true, removeClientCredentials: false })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.disconnect.doneWithoutRevoke'], 'success'))
  })

  it.each([
    { failureReason: 'client_not_configured', message: 'sync_xero.disconnect.doneWithoutRevoke', level: 'success' },
    { failureReason: 'platform_unavailable', message: 'sync_xero.disconnect.doneWithoutRevoke', level: 'success' },
    { failureReason: 'error', message: 'sync_xero.disconnect.revocationFailed', level: 'warning' },
    { failureReason: 'cleanup_failed', message: 'sync_xero.disconnect.revocationFailed', level: 'warning' },
  ])('reports a failed revocation with reason $failureReason as $message', async ({ failureReason, message, level }) => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { erased: true, revocation: 'failed', failureReason, steps: { healthCheck: 'ok', disable: 'ok', removeClientCredentials: 'skipped' }, reconnected: false },
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict[message], level))
    expect(mockFlash).toHaveBeenCalledTimes(1)
  })

  it('offers only Disconnect anyway for a grant the platform cannot read', async () => {
    serve(connectionView({}, { status: 'unavailable', connectionState: 'unavailable', unavailableReason: 'platform', organisation: null }))
    renderTab()
    expect(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.anyway'] })).toBeTruthy()
    expect(screen.queryByRole('button', { name: enDict['sync_xero.tab.unavailable.replace'] })).toBeNull()
    expect(screen.queryByRole('button', { name: enDict['sync_xero.disconnect.open'] })).toBeNull()
  })

  it('warns that the integration stays enabled when the caller may not disable it', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      status: 200,
      result: { erased: true, revocation: 'confirmed', failureReason: null, steps: { healthCheck: 'ok', disable: 'skipped', removeClientCredentials: 'skipped' }, reconnected: false },
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.disconnect.disableSkipped'], 'warning'))
  })

  it('says the new connection was kept, not that a permission is missing, when Xero was reconnected meanwhile', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      status: 200,
      result: { erased: true, revocation: 'skipped_reconnected', failureReason: null, steps: { healthCheck: 'skipped', disable: 'skipped', removeClientCredentials: 'skipped' }, reconnected: true },
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.disconnect.reconnected'], 'warning'))
    expect(mockFlash).not.toHaveBeenCalledWith(enDict['sync_xero.disconnect.disableSkipped'], 'warning')
  })

  it('reports follow-up steps that failed after the erase', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      status: 200,
      result: { erased: true, revocation: 'confirmed', failureReason: null, steps: { healthCheck: 'ok', disable: 'failed', removeClientCredentials: 'skipped' }, reconnected: false },
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Some follow-up steps failed: disabling the integration.', 'warning'))
  })

  it('creates the missing default schedule from the tab', async () => {
    serve(connectionView({ schedules: [{ entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null }] }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { schedules: [] } })
    renderTab({ state: { isEnabled: true } })
    expect(await screen.findByText(enDict['sync_xero.schedules.missing'])).toBeTruthy()
    expect(screen.getByText("Nothing keeps Open Mercato's Xero access alive: Xero ends it in 60 days without a sync.")).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.schedules.create'] }))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/sync_xero/schedules', { method: 'POST' }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.schedules.created'], 'success'))
  })

  it('disables Create default schedule without data_sync.configure', async () => {
    serve(connectionView({ canConfigureSchedules: false, schedules: [{ entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null }] }))
    renderTab()
    const button = await screen.findByRole('button', { name: enDict['sync_xero.schedules.create'] })
    expect((button as HTMLButtonElement).disabled).toBe(true)
  })

  it('warns that a paused integration lets Xero end the access, with the days left', async () => {
    serve(connectionView({}, { refreshExpiresInDays: 12 }))
    renderTab({ state: { isEnabled: false } })
    expect(await screen.findByText('Syncing is paused, so Open Mercato does not renew its Xero access: Xero will require a Reconnect in 12 days.')).toBeTruthy()
    expect(screen.getByText('Every 1h')).toBeTruthy()
  })

  it('says the access has probably expired once the days run out', async () => {
    serve(connectionView({}, { refreshExpiresInDays: -3 }))
    renderTab({ state: { isEnabled: false } })
    expect(await screen.findByText(enDict['sync_xero.schedules.expired'])).toBeTruthy()
  })

  it('warns about a schedule with full sync on and shows no keep-alive warning for an enabled one', async () => {
    serve(connectionView({ schedules: [{ entityType: 'xero.contacts', exists: true, isEnabled: true, fullSync: true, scheduleValue: '1h' }] }))
    renderTab({ state: { isEnabled: true } })
    expect(await screen.findByText(enDict['sync_xero.schedules.fullSyncWarning'])).toBeTruthy()
    expect(screen.queryByText(/Nothing keeps Open Mercato/)).toBeNull()
  })

  it('flashes a failed Connect start and enables Connect again', async () => {
    serve(connectionView({}, { status: 'none', connectionState: 'not_connected', organisation: null }))
    mockApiCallOrThrow.mockRejectedValue('network down')
    renderTab()
    const connect = await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] })
    fireEvent.click(connect)
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.tab.connectFailed'], 'error'))
    expect(mockNavigate).not.toHaveBeenCalled()
    await waitFor(() => expect((connect as HTMLButtonElement).disabled).toBe(false))
  })

  it('keeps Connect disabled while the browser leaves for Xero', async () => {
    serve(connectionView({}, { status: 'none', connectionState: 'not_connected', organisation: null }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { authorizeUrl: 'https://login.xero.com/identity/connect/authorize?x=1' } })
    renderTab()
    const connect = await screen.findByRole('button', { name: enDict['sync_xero.tab.connect'] })
    fireEvent.click(connect)
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledTimes(1))
    expect((connect as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the load error with a retry that loads the connection again', async () => {
    let fail = true
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/sync_xero/connection') return fail ? { ok: false, status: 503, result: null } : { ok: true, status: 200, result: connectionView() }
      return { ok: false, status: 404, result: null }
    })
    renderTab()
    expect(await screen.findByText(enDict['sync_xero.tab.loadFailed'])).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.tab.retry'] }))
    expect((await screen.findByTestId('sync-xero-tab')).getAttribute('data-state')).toBe('connected')
  })

  it('shows the picker load error', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/sync_xero/connection') return { ok: true, status: 200, result: connectionView({}, { organisation: null }) }
      return { ok: false, status: 503, result: null }
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.chooseOrganisation'] }))
    expect(await screen.findByText(enDict['sync_xero.picker.loadFailed'])).toBeTruthy()
  })

  it('shows the load error when the connection request throws', async () => {
    mockApiCall.mockRejectedValue(new Error('Forbidden'))
    renderTab()
    expect(await screen.findByText(enDict['sync_xero.tab.loadFailed'])).toBeTruthy()
  })

  it('shows the picker load error when the Organisations request throws', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/sync_xero/connection') return { ok: true, status: 200, result: connectionView({}, { organisation: null }) }
      throw new Error('Network down')
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.chooseOrganisation'] }))
    expect(await screen.findByText(enDict['sync_xero.picker.loadFailed'])).toBeTruthy()
  })

  it('reports a failed Organisations request of the dialog, keeps the generic warning and still disconnects', async () => {
    const networkDown = new Error('Network down')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/sync_xero/connection') return { ok: true, status: 200, result: connectionView() }
      throw networkDown
    })
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      status: 200,
      result: { erased: true, revocation: 'confirmed', failureReason: null, steps: { healthCheck: 'ok', disable: 'ok', removeClientCredentials: 'skipped' }, reconnected: false },
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    await waitFor(() =>
      expect(mockReportError).toHaveBeenCalledWith(networkDown, { module: 'sync_xero', code: 'sync_xero.disconnect_organisations_load_failed' }),
    )
    expect(within(dialog).getByText(enDict['sync_xero.disconnect.revokeReach'])).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.disconnect.done'], 'success'))
  })

  it('shows the conflict bar, closes the picker and reloads the tab on an optimistic-lock conflict', async () => {
    serve(connectionView({}, { organisation: null }))
    mockApiCallOrThrow.mockRejectedValue(lockConflict())
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.tab.chooseOrganisation'] }))
    fireEvent.click(await screen.findByLabelText('Second Ltd'))
    const fetchesBefore = mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_xero/connection').length
    fireEvent.click(screen.getByRole('button', { name: enDict['sync_xero.picker.save'] }))
    await waitFor(() => expect(screen.queryByRole('button', { name: enDict['sync_xero.picker.save'] })).toBeNull())
    await waitFor(() => expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_xero/connection').length).toBeGreaterThan(fetchesBefore))
    expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'error')
    expect(getRecordConflictForTest()).toMatchObject({ currentUpdatedAt: CONFLICT_CURRENT_REVISION })
  })

  it('shows the conflict bar, closes the disconnect dialog and reloads the tab on an optimistic-lock conflict', async () => {
    serve(connectionView(), { ...organisations, selected: XERO_ORG_A })
    mockApiCallOrThrow.mockRejectedValue(lockConflict())
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: enDict['sync_xero.disconnect.open'] }))
    const dialog = await screen.findByTestId('sync-xero-disconnect-dialog')
    const fetchesBefore = mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_xero/connection').length
    fireEvent.click(within(dialog).getByRole('button', { name: enDict['sync_xero.disconnect.confirm'] }))
    await waitFor(() => expect(screen.queryByTestId('sync-xero-disconnect-dialog')).toBeNull())
    await waitFor(() => expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_xero/connection').length).toBeGreaterThan(fetchesBefore))
    expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'error')
    expect(getRecordConflictForTest()).toMatchObject({ currentUpdatedAt: CONFLICT_CURRENT_REVISION })
  })

  it('shows the callback result only once when the effect runs again for the same URL', async () => {
    mockSearch = 'tab=xero&xeroResult=connected'
    serve(connectionView())
    const { rerender } = renderTab()
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(enDict['sync_xero.result.connected'], 'success'))
    rerender(<XeroTabWidget context={{ integrationId: 'sync_xero', refresh: 1 }} />)
    await screen.findByTestId('sync-xero-tab')
    expect(mockFlash.mock.calls.filter(([message]) => message === enDict['sync_xero.result.connected'])).toHaveLength(1)
  })
})
