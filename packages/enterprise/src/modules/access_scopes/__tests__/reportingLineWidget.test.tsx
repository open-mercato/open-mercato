/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import UserReportingLineWidget from '../widgets/injection/user-reporting-line/widget.client'
import { injectionTable } from '../widgets/injection-table'
import { readReportingLineError } from '../lib/reportingLineErrors'

let activeHeaders: Record<string, string> = {}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    activeHeaders = headers
    try {
      return await run()
    } finally {
      activeHeaders = {}
    }
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/inputs/LookupPickers', () => ({
  LookupSinglePicker: ({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) => (
    <input data-testid="manager-picker" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
  ),
}))

jest.mock('@open-mercato/ui/backend/inputs/lookupSources', () => ({
  pickLookupString: () => null,
  createIdsLookupSource: () => ({
    id: 'users',
    search: async () => [],
    resolve: async (ids: readonly string[]) => ids.map((id) => ({ value: id, label: `User ${id.slice(-2)}` })),
  }),
}))

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock
const conflictMock = surfaceRecordConflict as jest.Mock
const flashMock = flash as jest.Mock

const USER = '30000000-0000-4000-8000-000000000001'
const MANAGER = '30000000-0000-4000-8000-000000000002'
const OTHER = '30000000-0000-4000-8000-000000000003'
const REPORT = '30000000-0000-4000-8000-000000000004'
const LINE_UPDATED = '2026-12-11T09:00:00.000Z'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function line(userId: string, managerUserId: string, source: 'manual' | 'sso' | 'integration') {
  return { id: `${userId.slice(0, -2)}9${userId.slice(-1)}`, userId, managerUserId, source, createdAt: LINE_UPDATED, updatedAt: LINE_UPDATED }
}

function respond(own: unknown[], reports: unknown[]) {
  apiCallMock.mockImplementation(async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.searchParams.get('managerUserId')) return { ok: true, status: 200, result: { items: reports, total: reports.length } }
    return { ok: true, status: 200, result: { items: own, total: own.length } }
  })
}

function grantedFeatures(features: string[]) {
  chromeMock.mockReturnValue({ payload: { grantedFeatures: features }, isLoading: false, isReady: true, refresh: async () => {} })
}

const MANAGE = ['access_scopes.hierarchy.view', 'access_scopes.hierarchy.manage']

beforeEach(() => {
  jest.clearAllMocks()
  activeHeaders = {}
  readMock.mockImplementation(async (url: string, init?: RequestInit) => ({ url, init, headers: { ...activeHeaders } }))
})

describe('user reporting line widget', () => {
  it('is injected into the user edit form next to the limit scope widget', () => {
    expect(injectionTable['crud-form:auth.user'].map((entry) => (typeof entry === 'string' ? entry : entry.widgetId))).toEqual([
      'access_scopes.injection.user-limit-scope',
      'access_scopes.injection.user-reporting-line',
    ])
  })

  it('is hidden without the hierarchy view feature or on the create form', async () => {
    grantedFeatures(['auth.users.edit'])
    respond([], [])
    const hidden = renderWithProviders(<UserReportingLineWidget context={{ recordId: USER }} />)
    expect(hidden.container.innerHTML).toBe('')
    grantedFeatures(MANAGE)
    const create = renderWithProviders(<UserReportingLineWidget context={{ recordId: null }} />)
    expect(create.container.innerHTML).toBe('')
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('shows the manager, direct reports and source badges, and saves with the lock header', async () => {
    grantedFeatures(MANAGE)
    respond([line(USER, MANAGER, 'manual')], [line(REPORT, USER, 'integration')])
    renderWithProviders(<UserReportingLineWidget context={{ recordId: USER }} />)
    expect(await screen.findByTestId('reporting-line-source-manual')).toBeTruthy()
    expect(screen.getByTestId('reporting-line-reports').textContent).toContain('User 04')
    expect(screen.getByTestId('reporting-line-source-integration').textContent).toBe('Integration')
    fireEvent.change(screen.getByTestId('manager-picker'), { target: { value: OTHER } })
    fireEvent.click(screen.getByTestId('reporting-line-save'))
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/reporting-lines')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ userId: USER, managerUserId: OTHER })
    expect(await readMock.mock.results[0].value).toMatchObject({ headers: { [LOCK_HEADER]: LINE_UPDATED } })
  })

  it('maps a 422 cycle error to a translated message', async () => {
    grantedFeatures(MANAGE)
    respond([], [])
    readMock.mockRejectedValueOnce(Object.assign(new Error('raw server message'), { status: 422, code: 'ACCESS_SCOPE_REPORTING_CYCLE' }))
    renderWithProviders(<UserReportingLineWidget context={{ recordId: USER }} />)
    fireEvent.change(await screen.findByTestId('manager-picker'), { target: { value: REPORT } })
    fireEvent.click(screen.getByTestId('reporting-line-save'))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
      'This manager reports to the user, directly or indirectly. Choose another manager.',
      'error',
    ))
    expect(conflictMock).toHaveBeenCalled()
  })

  it('maps cap errors with the cap from the error body', () => {
    expect(readReportingLineError({ code: 'ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED', cap: 5 })).toEqual({ kind: 'depth_exceeded', cap: 5 })
    expect(readReportingLineError({ code: 'ACCESS_SCOPE_REPORTING_REACH_EXCEEDED', cap: 500 })).toEqual({ kind: 'reach_exceeded', cap: 500 })
    expect(readReportingLineError({ code: 'OTHER' })).toBeNull()
  })

  it('keeps an sso-sourced line read-only with a hint', async () => {
    grantedFeatures(MANAGE)
    respond([line(USER, MANAGER, 'sso')], [])
    renderWithProviders(<UserReportingLineWidget context={{ recordId: USER }} />)
    expect(await screen.findByTestId('reporting-line-sso-hint')).toBeTruthy()
    expect(screen.getByTestId('reporting-line-source-sso').textContent).toBe('Single sign-on')
    expect(screen.getByTestId('reporting-line-manager').textContent).toBe('User 02')
    expect(screen.queryByTestId('manager-picker')).toBeNull()
    expect(screen.queryByTestId('reporting-line-save')).toBeNull()
    expect(screen.queryByTestId('reporting-line-clear')).toBeNull()
  })
})
