/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import UserLimitScopeWidget from '../widgets/injection/user-limit-scope/widget.client'
import RoleLimitScopeWidget from '../widgets/injection/role-limit-scope/widget.client'
import { injectionTable } from '../widgets/injection-table'

const scopedHeaders: Array<Record<string, string>> = []
let activeHeaders: Record<string, string> = {}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeaders.push(headers)
    activeHeaders = headers
    try {
      return await run()
    } finally {
      activeHeaders = {}
    }
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({
  OrganizationSelect: ({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) => (
    <select data-testid="organization-select" value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">-</option>
      <option value="00000000-0000-4000-8000-0000000000a1">North Retail</option>
      <option value="00000000-0000-4000-8000-0000000000b2">South Retail</option>
    </select>
  ),
}))

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock

const USER_ID = '00000000-0000-4000-8000-000000000010'
const ROLE_ID = '00000000-0000-4000-8000-000000000020'
const ASSIGNMENT_ID = '00000000-0000-4000-8000-000000000030'
const GRANT_ID = '00000000-0000-4000-8000-000000000040'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'
const VIEW_FEATURES = ['transport.tours.view', 'transport.trucks.view']
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const MANAGE = ['access_scopes.grants.view', 'access_scopes.grants.manage', 'auth.users.edit']

function grantedFeatures(features: string[]) {
  chromeMock.mockReturnValue({ payload: { grantedFeatures: features }, isLoading: false, isReady: true, refresh: async () => {} })
}

function respond(grantsBySubject: Record<string, unknown[]>) {
  apiCallMock.mockImplementation(async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.pathname === '/api/access_scopes/subjects') {
      if (parsed.searchParams.get('roleId')) {
        return { ok: true, status: 200, result: { items: [{ kind: 'role', id: ROLE_ID, roleId: ROLE_ID, roleName: 'Dispatcher', viewFeatures: VIEW_FEATURES }], hasUserAcl: false } }
      }
      return {
        ok: true,
        status: 200,
        result: { items: [{ kind: 'role_assignment', id: ASSIGNMENT_ID, roleId: ROLE_ID, roleName: 'Dispatcher', viewFeatures: VIEW_FEATURES }], hasUserAcl: false },
      }
    }
    const subjectId = parsed.searchParams.get('subjectId') ?? ''
    return { ok: true, status: 200, result: { items: grantsBySubject[subjectId] ?? [] } }
  })
}

describe('limit scope widgets', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    readMock.mockReset()
    scopedHeaders.length = 0
    readMock.mockImplementation(async (url: string, init?: RequestInit) => ({ url, init, headers: { ...activeHeaders } }))
  })

  test('injects into the auth user and role edit forms', () => {
    expect(Object.keys(injectionTable)).toEqual([
      'crud-form:auth.user',
      'crud-form:auth.role',
      'detail:customers.deal:header',
      'crud-form:customers.deal:fields',
      'data-table:customers.deals.list:filters',
    ])
  })

  test('is hidden without the grants view feature', async () => {
    grantedFeatures(['auth.users.edit'])
    respond({})
    const view = renderWithProviders(<UserLimitScopeWidget context={{ recordId: USER_ID }} />)
    await act(async () => {})
    expect(view.container.innerHTML).toBe('')
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  test('is collapsed by default with the all companies summary chip', async () => {
    grantedFeatures(MANAGE)
    respond({})
    renderWithProviders(<UserLimitScopeWidget context={{ recordId: USER_ID }} />)
    const chips = await screen.findAllByTestId('access-scope-summary')
    await waitFor(() => expect(chips[0].textContent).toBe('All companies of the role'))
    expect(screen.getByText('Limit scope: Dispatcher')).toBeTruthy()
    expect(screen.queryByText('Save scope')).toBeNull()
    expect(screen.getAllByRole('button', { expanded: false }).length).toBeGreaterThan(0)
  })

  test('a view only row is saved as a grant with the exact view features of the role', async () => {
    grantedFeatures(MANAGE)
    respond({})
    renderWithProviders(<UserLimitScopeWidget context={{ recordId: USER_ID }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Limit scope: Dispatcher section' }))
    fireEvent.click(await screen.findByText('Add company'))
    fireEvent.change(screen.getByTestId('organization-select'), { target: { value: SOUTH } })
    const viewOnly = screen.getByRole('radio', { name: 'View only' })
    fireEvent.mouseDown(viewOnly)
    fireEvent.click(viewOnly)
    fireEvent.click(screen.getByText('Save scope'))

    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/grants')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({
      subjectKind: 'role_assignment',
      subjectId: USER_ID,
      roleId: ROLE_ID,
      featurePatterns: VIEW_FEATURES,
      organizationIds: [SOUTH],
      includeDescendants: true,
      replacesGeneral: false,
      restrictions: {},
    })
  })

  test('saving an existing role grant sends the optimistic lock header', async () => {
    grantedFeatures(MANAGE)
    const updatedAt = '2026-12-11T10:00:00.000Z'
    respond({
      [ROLE_ID]: [{
        id: GRANT_ID,
        tenantId: '00000000-0000-4000-8000-000000000099',
        subjectKind: 'role',
        subjectId: ROLE_ID,
        featurePatterns: null,
        organizationIds: [SOUTH],
        includeDescendants: true,
        replacesGeneral: false,
        restrictions: {},
        source: 'manual',
        note: null,
        updatedAt,
      }],
    })
    renderWithProviders(<RoleLimitScopeWidget context={{ recordId: ROLE_ID }} />)
    const chip = await screen.findByTestId('access-scope-summary')
    await waitFor(() => expect(chip.textContent).toBe('Companies: 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Expand Default scope of this role section' }))
    fireEvent.click(screen.getByRole('switch', { name: /Replaces general scope/ }))
    fireEvent.click(screen.getByText('Save scope'))

    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/grants')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual(expect.objectContaining({ id: GRANT_ID, replacesGeneral: true, organizationIds: [SOUTH] }))
    expect(scopedHeaders).toEqual([{ [LOCK_HEADER]: updatedAt }])
    expect(await readMock.mock.results[0].value).toEqual(expect.objectContaining({ headers: { [LOCK_HEADER]: updatedAt } }))
  })
})
