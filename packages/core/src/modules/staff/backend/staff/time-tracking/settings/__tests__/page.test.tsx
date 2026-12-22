/**
 * @jest-environment jsdom
 */
/**
 * Screen 16. Two things are worth a rendered test rather than a helper test:
 * the worked examples must move the moment the control moves (note 1), and the
 * retro-rounding action must behave like an action — confirmed, gated, and never
 * fired from a rule that has not been saved.
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import type { TimeTrackingSettingsTabContext } from '../../../../../lib/time-tracking-ui/settingsTabs'
import TimeTrackingSettingsPage from '../page'

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] === undefined ? match : String(params[key]),
  )
}

let mockTranslate = (
  key: string,
  fallbackOrParams?: string | Record<string, string | number>,
  params?: Record<string, string | number>,
): string => {
  if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
  return interpolate(key, fallbackOrParams)
}

let mockLocale = 'en'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => mockLocale,
  useT: () => mockTranslate,
}))

let mockScopeVersion = 1
let mockScope: { tenantId: string | null; organizationId: string | null } = { tenantId: null, organizationId: null }

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
  useOrganizationScopeDetail: () => mockScope,
}))

const mockRequestOrganizationScopeSync = jest.fn(() => false)
const mockGetCurrentOrganizationScopeVersion = jest.fn(() => mockScopeVersion)

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/frontend/organizationEvents')
  return {
    ...actual,
    getCurrentOrganizationScopeVersion: () => mockGetCurrentOrganizationScopeVersion(),
    requestOrganizationScopeSync: (...args: unknown[]) => mockRequestOrganizationScopeSync(...args),
  }
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))

const mockAfterSave = jest.fn()
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => {
  const result = await operation()
  mockAfterSave()
  return result
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (input: { operation: () => Promise<unknown> }) => mockRunMutation(input),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: jest.fn() }))

const mockRouterReplace = jest.fn()
let mockSearch = ''
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
  usePathname: () => '/backend/staff/time-tracking/settings',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/injection/InjectionSpot')
  return { ...actual, useInjectionWidgets: jest.fn() }
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return { ...actual, apiCall: jest.fn() }
})

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const mockUseBackendChrome = useBackendChrome as jest.MockedFunction<typeof useBackendChrome>
const mockUseConfirmDialog = useConfirmDialog as jest.MockedFunction<typeof useConfirmDialog>
const mockFlash = flash as jest.MockedFunction<typeof flash>

const mockUseInjectionWidgets = useInjectionWidgets as jest.MockedFunction<typeof useInjectionWidgets>

const confirmMock = jest.fn(async () => true)

function SupportTabStub({ context }: { context: TimeTrackingSettingsTabContext }) {
  return <div data-testid="support-tab">{context.settings.support?.referencePrefix}</div>
}

const supportTabWidget = {
  widgetId: 'staff.injection.time-tracking-settings-support',
  placement: { kind: 'tab', groupId: 'support', groupLabel: 'staff.support.settings.title', priority: 50 },
  module: { metadata: { id: 'staff.injection.time-tracking-settings-support', title: 'Support' }, Widget: SupportTabStub },
}

function installTabWidgets(widgets: unknown[]) {
  mockUseInjectionWidgets.mockReturnValue({ widgets, loading: false, error: null } as never)
}

function lastTabContext(): TimeTrackingSettingsTabContext {
  const calls = mockUseInjectionWidgets.mock.calls.filter(
    ([spotId]) => spotId === 'staff.time_tracking.settings:tabs',
  )
  const options = calls[calls.length - 1]?.[1] as { context: TimeTrackingSettingsTabContext | null } | undefined
  if (!options?.context) throw new Error('[internal] the tabs spot has no context yet')
  return options.context
}

let settings = {
  rounding: { unitMinutes: 15 as 0 | 5 | 10 | 15, direction: 'up' as 'up' | 'nearest' },
  defaults: { billable: true, chainStartFromPreviousEnd: true, entryMode: 'task' },
  targets: { dailyHours: 8 as number | null },
  warnings: { overlap: true, runningTimer: true },
  access: { assignmentGraceDays: 14 },
  support: { referencePrefix: 'SUP' },
}

let impactResponse: unknown = {
  windowDays: 90,
  rounding: { unitMinutes: 15, direction: 'up' },
  projected: { entryCount: 1284, rawMinutes: 94455, roundedMinutes: 96750, deltaMinutes: 2295 },
  current: { entryCount: 1284, rawMinutes: 94455, roundedMinutes: 96750, deltaMinutes: 2295 },
  lockedEntryCount: 0,
}

let reapplyResponse: unknown = { ok: true, progressJobId: 'job-1', candidateCount: 1284 }

const putBodies: unknown[] = []

let putGate: Promise<void> | null = null

let putOutcome: 'saved' | 'tenantScopeChanged' = 'saved'
let putResult: typeof settings | null = null

function ok<T>(result: T) {
  return { ok: true, status: 200, result, response: {} as Response, cacheStatus: null }
}

function tenantScopeChanged() {
  return {
    ok: false,
    status: 409,
    result: { error: 'The selected tenant changed before the request was processed.', code: 'tenant_scope_changed' },
    response: {} as Response,
    cacheStatus: null,
  }
}

function installRouter() {
  mockApiCall.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/settings/rounding-impact')) return ok(impactResponse) as never
    if (url.includes('/settings/reapply-rounding')) return ok(reapplyResponse) as never
    if (url.includes('/timesheets/settings')) {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)))
        if (putGate) await putGate
        if (putOutcome === 'tenantScopeChanged') return tenantScopeChanged() as never
        return ok(putResult ?? JSON.parse(String(init.body))) as never
      }
      return ok(settings) as never
    }
    throw new Error(`[internal] unexpected request ${url}`)
  })
}

function renderPage() {
  return render(<TimeTrackingSettingsPage />)
}

const examples = () => screen.getByTestId('rounding-examples').textContent ?? ''

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] })
  putBodies.length = 0
  putGate = null
  putOutcome = 'saved'
  putResult = null
  mockLocale = 'en'
  mockScopeVersion = 1
  mockScope = { tenantId: null, organizationId: null }
  mockTranslate = (
    key: string,
    fallbackOrParams?: string | Record<string, string | number>,
    params?: Record<string, string | number>,
  ): string => {
    if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
    return interpolate(key, fallbackOrParams)
  }
  mockRequestOrganizationScopeSync.mockReset()
  mockRequestOrganizationScopeSync.mockReturnValue(false)
  mockGetCurrentOrganizationScopeVersion.mockReset()
  mockGetCurrentOrganizationScopeVersion.mockImplementation(() => mockScopeVersion)
  document.cookie = 'om_selected_tenant=; path=/; max-age=0'
  document.cookie = 'om_selected_org=; path=/; max-age=0'
  settings = {
    rounding: { unitMinutes: 15, direction: 'up' },
    defaults: { billable: true, chainStartFromPreviousEnd: true, entryMode: 'task' },
    targets: { dailyHours: 8 },
    warnings: { overlap: true, runningTimer: true },
    access: { assignmentGraceDays: 14 },
    support: { referencePrefix: 'SUP' },
  }
  reapplyResponse = { ok: true, progressJobId: 'job-1', candidateCount: 1284 }
  confirmMock.mockResolvedValue(true)
  mockUseConfirmDialog.mockReturnValue({ confirm: confirmMock, ConfirmDialogElement: null } as never)
  mockUseBackendChrome.mockReturnValue({
    payload: { grantedFeatures: ['staff.timesheets.settings.manage'] },
  } as never)
  installRouter()
  mockSearch = ''
  installTabWidgets([])
})

afterEach(() => {
  jest.useRealTimers()
})

describe('time tracking settings page', () => {
  it('renders the mockup examples for the stored rule', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())
    expect(examples()).toBe('1:02 → 1:15 · 1:16 → 1:30 · 0:03 → 0:15 · 2:00 → 2:00')
  })

  it('recomputes the examples live when the unit changes, before anything is saved', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('radio', { name: '5 min' }))

    await waitFor(() => expect(examples()).toBe('1:02 → 1:05 · 1:16 → 1:20 · 0:03 → 0:05 · 2:00 → 2:00'))
    expect(putBodies).toHaveLength(0)
  })

  it('recomputes the examples when the direction changes', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('radio', { name: 'To nearest' }))

    await waitFor(() => expect(examples()).toBe('1:02 → 1:00 · 1:16 → 1:15 · 0:03 → 0:00 · 2:00 → 2:00'))
  })

  it('shows the 90 day impact for the candidate rule', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    await waitFor(() => expect(screen.getByTestId('rounding-impact')).toBeInTheDocument())
    const text = screen.getByTestId('rounding-impact').textContent ?? ''
    expect(text).toContain('1284')
    expect(text).toContain('1612:30')
    expect(text).toContain('+38:15')
  })

  it('asks the impact endpoint for the candidate rule rather than the stored one', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('radio', { name: 'None' }))

    await waitFor(() =>
      expect(
        mockApiCall.mock.calls.some(([input]) => String(input).includes('unitMinutes=0')),
      ).toBe(true),
    )
  })

  it('saves every group, including the access grace window that had no UI before', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Access grace period after an assignment ends'), {
      target: { value: '30' },
    })
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    expect(putBodies[0]).toEqual({
      rounding: { unitMinutes: 15, direction: 'up' },
      defaults: { billable: true, chainStartFromPreviousEnd: true, entryMode: 'task' },
      targets: { dailyHours: 8 },
      warnings: { overlap: true, runningTimer: true },
      access: { assignmentGraceDays: 30 },
      support: { referencePrefix: 'SUP' },
    })
  })

  it('saves the entry mode chosen in the entry defaults card', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('radio', { name: 'a project' }))
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    expect((putBodies[0] as { defaults: { entryMode: string } }).defaults.entryMode).toBe('project')
  })

  it('keeps Save disabled until something changes and while a field is unsaveable', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(screen.getByTestId('save-settings')).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '30' } })
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(screen.getByText('Enter a number of hours between 0 and 24, or leave the field empty.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    expect(screen.getByTestId('save-settings')).not.toBeDisabled()
  })

  it('keeps an unsaved edit and its Save state when the organization scope settles after the first load', async () => {
    const view = renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    expect(screen.getByTestId('save-settings')).not.toBeDisabled()

    settings = { ...settings, targets: { dailyHours: 5 } }
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)
    await waitFor(() => {
      const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
      expect(settingsGets).toHaveLength(2)
    })
    await waitFor(() => expect(screen.getByTestId('save-settings')).not.toBeDisabled())

    expect(screen.getByLabelText('Daily hours target')).toHaveValue('6')
  })

  it('re-seeds a dirty draft when the scope changes to a different tenant', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    const view = renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    expect(screen.getByTestId('save-settings')).not.toBeDisabled()

    settings = { ...settings, targets: { dailyHours: 5 } }
    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)

    await waitFor(() => expect(screen.getByLabelText('Daily hours target')).toHaveValue('5'))
    expect(screen.getByTestId('save-settings')).toBeDisabled()
  })

  it('does not apply a save response that resolves after the tenant scope changed', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    const view = renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))

    settings = { ...settings, targets: { dailyHours: 5 } }
    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)
    await waitFor(() => expect(screen.getByLabelText('Daily hours target')).toHaveValue('5'))

    releasePut()
    await waitFor(() => expect(screen.getByTestId('save-settings')).toBeDisabled())
    await waitFor(() => {
      const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
      expect(settingsGets).toHaveLength(3)
    })
    expect(screen.getByLabelText('Daily hours target')).toHaveValue('5')
  })

  it('pins the save to the tenant the form was edited in', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(putCall?.[0])).toBe('/api/staff/timesheets/settings?expectedTenantId=tenant-a&changedKeys=targets.dailyHours')
  })

  it('sends each changed key as its own query parameter', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })
    fireEvent.change(screen.getByLabelText('Access grace period after an assignment ends'), { target: { value: '21' } })
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    const changedKeys = new URL(String(putCall?.[0]), 'http://localhost').searchParams.getAll('changedKeys')
    expect(changedKeys.sort()).toEqual(['access.assignmentGraceDays', 'targets.dailyHours'])
  })

  it('redisplays a Polish decimal after applying the complete partial-save response', async () => {
    mockLocale = 'pl'
    settings = { ...settings, targets: { dailyHours: 7.123456789 } }
    renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    expect(dailyHours).toHaveValue('7,123456789')

    fireEvent.change(dailyHours, { target: { value: '7,5' } })
    putResult = {
      ...settings,
      defaults: { ...settings.defaults, chainStartFromPreviousEnd: false },
      targets: { dailyHours: 7.5 },
    }
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    expect(dailyHours).toHaveValue('7,5')
    expect(screen.getByRole('switch', { name: 'Start = end of the previous entry' })).not.toBeChecked()
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(putBodies[0]).toMatchObject({ targets: { dailyHours: 7.5 } })
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(putCall?.[0])).toBe('/api/staff/timesheets/settings?changedKeys=targets.dailyHours')
  })

  it('reformats an untouched decimal and preserves a pending edit when the locale changes', async () => {
    settings = { ...settings, targets: { dailyHours: 7.5 } }
    const view = renderPage()
    expect(await screen.findByLabelText('Daily hours target')).toHaveValue('7.5')

    const graceDays = screen.getByLabelText('Access grace period after an assignment ends')
    fireEvent.change(graceDays, { target: { value: '21' } })
    mockLocale = 'pl'
    view.rerender(<TimeTrackingSettingsPage />)

    await waitFor(() => expect(screen.getByLabelText('Daily hours target')).toHaveValue('7,5'))
    expect(screen.getByLabelText('Access grace period after an assignment ends')).toHaveValue('21')
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(putCall?.[0])).toBe('/api/staff/timesheets/settings?changedKeys=access.assignmentGraceDays')
  })

  it('preserves edits made after the submitted draft while the save is in flight', async () => {
    renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    const graceDays = screen.getByLabelText('Access grace period after an assignment ends')
    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })

    fireEvent.change(dailyHours, { target: { value: '7.5' } })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))
    fireEvent.change(graceDays, { target: { value: '21' } })
    await act(async () => { releasePut() })

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    expect(graceDays).toHaveValue('21')
    expect(screen.getByTestId('save-settings')).toBeEnabled()
  })

  it('does not send a save when the tenant changes before the request goes out', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    const view = renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })

    let releaseBeforeSave: () => void = () => undefined
    const beforeSaveGate = new Promise<void>((resolve) => {
      releaseBeforeSave = resolve
    })
    mockRunMutation.mockImplementationOnce(async ({ operation }) => {
      await beforeSaveGate
      return operation()
    })
    fireEvent.click(screen.getByTestId('save-settings'))

    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)
    releaseBeforeSave()

    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith(
        'The tenant changed before the settings were saved. Nothing was saved.',
        'warning',
      ),
    )
    expect(putBodies).toHaveLength(0)
  })

  it('reports a save the server refused because the tenant changed', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })

    putOutcome = 'tenantScopeChanged'
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith(
        'The tenant changed before the settings were saved. Nothing was saved.',
        'warning',
      ),
    )
    expect(putBodies).toHaveLength(1)
    expect(mockFlash).not.toHaveBeenCalledWith('Settings saved.', 'success')
    expect(mockFlash).not.toHaveBeenCalledWith('Failed to save the settings.', 'error')
    expect(mockAfterSave).not.toHaveBeenCalled()
  })

  it('discards the edit and shows the reloaded tenant as saved after the server refused a save before the scope event arrived', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '6' } })

    settings = { ...settings, targets: { dailyHours: 5 } }
    putOutcome = 'tenantScopeChanged'
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => {
      const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
      expect(settingsGets).toHaveLength(2)
    })
    await waitFor(() => expect(screen.getByLabelText('Daily hours target')).toHaveValue('5'))
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('requests switcher sync before reloading when another tab changed tenant cookies before Save', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    document.cookie = 'om_selected_tenant=tenant-a; path=/; max-age=3600'
    let syncDetail: { onSettled?: (result: { ok: boolean; scope: { tenantId: string; organizationId: string } | null }) => void } | null = null
    mockRequestOrganizationScopeSync.mockImplementation((detail) => {
      syncDetail = detail as typeof syncDetail
      return true
    })
    const view = renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '7' } })

    // Second tab switches tenant cookies without notifying this tab's React state.
    settings = { ...settings, targets: { dailyHours: 6 } }
    document.cookie = 'om_selected_tenant=tenant-b; path=/; max-age=3600'
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith(
        'The tenant changed before the settings were saved. Nothing was saved.',
        'warning',
      ),
    )
    expect(putBodies).toHaveLength(0)
    expect(mockRequestOrganizationScopeSync).toHaveBeenCalledTimes(1)
    // Must not fetch tenant B values while the header is still showing tenant A.
    const getsBeforeSync = mockApiCall.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
    expect(getsBeforeSync).toHaveLength(1)
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(dailyHours).toHaveValue('7')

    // Switcher finishes loading tenant B and emits the new scope version.
    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    mockScopeVersion = 2
    act(() => {
      syncDetail?.onSettled?.({ ok: true, scope: { tenantId: 'tenant-b', organizationId: 'org-b' } })
    })
    view.rerender(<TimeTrackingSettingsPage />)

    await waitFor(() => expect(dailyHours).toHaveValue('6'))
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    // First save in the synced tenant succeeds and pins to tenant-b.
    fireEvent.change(dailyHours, { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(putCall?.[0])).toBe('/api/staff/timesheets/settings?expectedTenantId=tenant-b&changedKeys=targets.dailyHours')
  })

  it('requests switcher sync on server 409 and falls back to loadError instead of showing tenant B under tenant A when sync fails', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    let syncDetail: { onSettled?: (result: { ok: boolean; scope: null }) => void } | null = null
    mockRequestOrganizationScopeSync.mockImplementation((detail) => {
      syncDetail = detail as typeof syncDetail
      return true
    })
    renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '7' } })

    settings = { ...settings, targets: { dailyHours: 6 } }
    putOutcome = 'tenantScopeChanged'
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(mockRequestOrganizationScopeSync).toHaveBeenCalledTimes(1))
    act(() => {
      syncDetail?.onSettled?.({ ok: false, scope: null })
    })

    await waitFor(() => expect(screen.getByText('Failed to load the settings.')).toBeInTheDocument())
    expect(screen.queryByLabelText('Daily hours target')).not.toBeInTheDocument()
  })

  it('reloads and discards the draft when switcher sync settles on the same scope version after server 409', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    mockRequestOrganizationScopeSync.mockImplementation((detail) => {
      ;(detail as { onSettled?: (result: { ok: boolean; scope: { tenantId: string; organizationId: string } }) => void })
        .onSettled?.({ ok: true, scope: { tenantId: 'tenant-a', organizationId: 'org-a' } })
      return true
    })
    renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '7' } })

    settings = { ...settings, targets: { dailyHours: 8 } }
    putOutcome = 'tenantScopeChanged'
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(dailyHours).toHaveValue('8'))
    expect(screen.getByTestId('save-settings')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('does not reload settings or suppress the saved flash when translator identity changes', async () => {
    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    const view = renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '5' } })

    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))

    // Simulates router.refresh() producing a new I18nProvider `t` identity mid-save.
    mockTranslate = (
      key: string,
      fallbackOrParams?: string | Record<string, string | number>,
      params?: Record<string, string | number>,
    ): string => (typeof fallbackOrParams === 'string' ? interpolate(fallbackOrParams, params) : interpolate(key, fallbackOrParams))
    view.rerender(<TimeTrackingSettingsPage />)

    await act(async () => { releasePut() })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
    expect(settingsGets).toHaveLength(1)
  })

  it('shows Settings saved and ignores a stale in-flight same-tenant reload when a save resolves', async () => {
    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    const view = renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '5' } })

    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })
    let releaseStaleGet: () => void = () => undefined
    let getCount = 0
    mockApiCall.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/settings/rounding-impact')) return ok(impactResponse) as never
      if (url.includes('/timesheets/settings')) {
        if (init?.method === 'PUT') {
          putBodies.push(JSON.parse(String(init.body)))
          await putGate
          return ok(JSON.parse(String(init.body))) as never
        }
        getCount += 1
        await new Promise<void>((resolve) => { releaseStaleGet = resolve })
        return ok({ ...settings, targets: { dailyHours: 6 } }) as never
      }
      throw new Error(`[internal] unexpected request ${url}`)
    })

    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))

    // Trigger a same-tenant reload while the save PUT is in flight (e.g. locale or org settle).
    mockLocale = 'en'
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)
    await waitFor(() => expect(getCount).toBe(1))

    await act(async () => { releasePut() })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    expect(dailyHours).toHaveValue('5')

    await act(async () => { releaseStaleGet() })
    expect(dailyHours).toHaveValue('5')
    expect(screen.getByTestId('save-settings')).toBeDisabled()
  })

  it('pins cold-load saves to the tenant cookie and flashes Settings saved when hydration settles on the same tenant', async () => {
    mockScope = { tenantId: null, organizationId: null }
    document.cookie = 'om_selected_tenant=tenant-a; path=/; max-age=3600'
    const view = renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '5' } })

    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))
    const putCall = mockApiCall.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(putCall?.[0])).toBe('/api/staff/timesheets/settings?expectedTenantId=tenant-a&changedKeys=targets.dailyHours')

    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)

    await act(async () => { releasePut() })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Settings saved.', 'success'))
    expect(dailyHours).toHaveValue('5')
  })

  it('ignores a save response when the tenant bounced A -> B -> A while the PUT was in flight', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    const view = renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '7' } })

    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))

    mockScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    mockScopeVersion = 3
    view.rerender(<TimeTrackingSettingsPage />)

    await act(async () => { releasePut() })
    await waitFor(() => {
      const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
      expect(settingsGets.length).toBeGreaterThanOrEqual(4)
    })
    expect(mockFlash).not.toHaveBeenCalledWith('Settings saved.', 'success')
  })

  it('requests switcher sync instead of reloading settings directly when a 200 save lands after another tab changed tenant cookies', async () => {
    mockScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    document.cookie = 'om_selected_tenant=tenant-a; path=/; max-age=3600'
    mockRequestOrganizationScopeSync.mockReturnValue(true)
    renderPage()
    const dailyHours = await screen.findByLabelText('Daily hours target')
    fireEvent.change(dailyHours, { target: { value: '7' } })

    let releasePut: () => void = () => undefined
    putGate = new Promise<void>((resolve) => { releasePut = resolve })
    fireEvent.click(screen.getByTestId('save-settings'))
    await waitFor(() => expect(putBodies).toHaveLength(1))

    // Cookie flips to tenant B while the tenant-a PUT resolves 200 OK.
    document.cookie = 'om_selected_tenant=tenant-b; path=/; max-age=3600'
    await act(async () => { releasePut() })

    await waitFor(() => expect(mockRequestOrganizationScopeSync).toHaveBeenCalledTimes(1))
    expect(mockFlash).not.toHaveBeenCalledWith('Settings saved.', 'success')
    const settingsGets = mockApiCall.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/timesheets/settings') && init?.method !== 'PUT')
    expect(settingsGets).toHaveLength(1)
  })

  it('re-seeds a pristine form when the organization scope changes', async () => {
    const view = renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    settings = { ...settings, targets: { dailyHours: 5 } }
    mockScopeVersion = 2
    view.rerender(<TimeTrackingSettingsPage />)

    await waitFor(() => expect(screen.getByLabelText('Daily hours target')).toHaveValue('5'))
    expect(screen.getByTestId('save-settings')).toBeDisabled()
  })

  it('keeps an emptied daily target as a real null', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    expect((putBodies[0] as { targets: { dailyHours: number | null } }).targets.dailyHours).toBeNull()
  })

  it('refuses to reapply rounding from a rule that has not been saved', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(screen.getByTestId('reapply-rounding')).not.toBeDisabled()

    fireEvent.click(screen.getByRole('radio', { name: '5 min' }))

    await waitFor(() => expect(screen.getByTestId('reapply-rounding')).toBeDisabled())
  })

  it('confirms before queueing the retro-rounding job', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    confirmMock.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId('reapply-rounding'))

    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    expect(
      mockApiCall.mock.calls.some(([input]) => String(input).includes('reapply-rounding')),
    ).toBe(false)
  })

  it('queues the job and reports the count once confirmed', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('reapply-rounding'))

    await waitFor(() =>
      expect(
        mockApiCall.mock.calls.some(([input]) => String(input).includes('reapply-rounding')),
      ).toBe(true),
    )
    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith(expect.stringContaining('1284'), 'success'),
    )
  })

  it('says so plainly when there is nothing to restate', async () => {
    reapplyResponse = { ok: true, progressJobId: null, candidateCount: 0 }
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('reapply-rounding'))

    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith('There is nothing to recalculate.', 'info'),
    )
  })

  it('reports the queued count without a progress bar when the progress module is disabled', async () => {
    reapplyResponse = { ok: true, progressJobId: null, candidateCount: 1284 }
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('reapply-rounding'))

    await waitFor(() =>
      expect(mockFlash).toHaveBeenCalledWith(
        'Recalculating rounded time on 1284 entries in the background.',
        'success',
      ),
    )
    expect(mockFlash).not.toHaveBeenCalledWith('There is nothing to recalculate.', 'info')
  })

  it('degrades to a stated message when the impact preview fails', async () => {
    mockApiCall.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/settings/rounding-impact')) {
        return { ok: false, status: 500, result: null, response: {} as Response, cacheStatus: null } as never
      }
      return ok(settings) as never
    })

    renderPage()

    await waitFor(() =>
      expect(screen.getByText('The impact preview is unavailable.')).toBeInTheDocument(),
    )
  })

  it('states that the rules are global, so nobody looks for a per-project override', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(
      screen.getByText('These rules are global — they cannot be set per customer or per project.'),
    ).toBeInTheDocument()
  })

  it('renders read-only for a caller without the manage feature', async () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['staff.timesheets.view'] } } as never)

    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(screen.getByTestId('reapply-rounding')).toBeDisabled()
    expect(screen.getByLabelText('Daily hours target')).toBeDisabled()
    expect(screen.getByTestId('save-settings')).toBeDisabled()
  })

  it('shows no tab strip while no module contributes a tab', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
  })

  it('renders the general form outside any tab panel while no module contributes a tab', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
    expect(screen.getByTestId('save-settings')).toBeInTheDocument()
  })

  it('opens a contributed tab from the tab param and keeps the Save bar on the Time tracking tab', async () => {
    installTabWidgets([supportTabWidget])
    mockSearch = 'tab=support'

    renderPage()

    await waitFor(() => expect(screen.getByTestId('support-tab')).toHaveTextContent('SUP'))
    expect(screen.getByRole('tab', { name: 'Support' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('save-settings')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Time tracking' }))
    expect(mockRouterReplace).toHaveBeenCalledWith('/backend/staff/time-tracking/settings')
  })

  it('falls back to the Time tracking tab for an unknown tab param', async () => {
    installTabWidgets([supportTabWidget])
    mockSearch = 'tab=nope'

    renderPage()

    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())
    expect(screen.getByRole('tab', { name: 'Time tracking' })).toHaveAttribute('aria-selected', 'true')
  })

  it('does not write back a prefix the Support tab changed while other edits are pending', async () => {
    installTabWidgets([supportTabWidget])

    renderPage()
    await waitFor(() => expect(screen.getByTestId('rounding-examples')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('Daily hours target'), { target: { value: '7' } })
    act(() => {
      lastTabContext().onSettingsSaved({ ...settings, support: { referencePrefix: 'HELP' } })
    })
    expect(lastTabContext().settings.support?.referencePrefix).toBe('HELP')

    fireEvent.click(screen.getByTestId('save-settings'))

    await waitFor(() => expect(putBodies).toHaveLength(1))
    expect(putBodies[0]).toMatchObject({ targets: { dailyHours: 7 }, support: { referencePrefix: 'HELP' } })
  })
})
