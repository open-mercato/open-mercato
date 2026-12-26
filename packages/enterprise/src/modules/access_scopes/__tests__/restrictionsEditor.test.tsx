/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import RoleLimitScopeWidget from '../widgets/injection/role-limit-scope/widget.client'
import { DimensionValuePicker, dimensionValuesUrl } from '../components/DimensionValuePicker'

const scopedHeaders: Array<Record<string, string>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeaders.push(headers)
    return run()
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
  OrganizationSelect: () => <select data-testid="organization-select" />,
}))

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock

const ROLE_ID = '00000000-0000-4000-8000-000000000020'
const GRANT_ID = '00000000-0000-4000-8000-000000000040'
const UPDATED_AT = '2026-12-11T10:00:00.000Z'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const MANAGE = ['access_scopes.grants.view', 'access_scopes.grants.manage', 'auth.users.edit']

const dimensions = [
  { code: 'catalog.supplier', origin: 'declared', readOnly: true, id: null, moduleId: 'catalog', label: null, labelKey: null, valueSource: 'entity', dictionaryId: null, multiValue: false, updatedAt: null },
  { code: 'custom.region', origin: 'custom', readOnly: false, id: '00000000-0000-4000-8000-000000000050', moduleId: null, label: 'Region', labelKey: null, valueSource: 'dictionary', dictionaryId: '00000000-0000-4000-8000-000000000060', multiValue: true, updatedAt: UPDATED_AT },
]

const reachValues = [
  { value: 's-1', label: 'Acme Supplies' },
  { value: 's-2', label: 'Birch Trading' },
]

function respond(restrictions: Record<string, string[]>) {
  apiCallMock.mockImplementation(async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.pathname === '/api/access_scopes/subjects') {
      return { ok: true, status: 200, result: { items: [{ kind: 'role', id: ROLE_ID, roleId: ROLE_ID, roleName: 'Purchaser', viewFeatures: [] }], hasUserAcl: false } }
    }
    if (parsed.pathname === '/api/access_scopes/dimensions') {
      return { ok: true, status: 200, result: { items: dimensions } }
    }
    if (parsed.pathname.startsWith('/api/access_scopes/dimensions/')) {
      return { ok: true, status: 200, result: { items: reachValues, unrestricted: false, freeText: false } }
    }
    return {
      ok: true,
      status: 200,
      result: {
        items: [{
          id: GRANT_ID,
          subjectKind: 'role',
          subjectId: ROLE_ID,
          featurePatterns: null,
          organizationIds: null,
          includeDescendants: true,
          replacesGeneral: false,
          restrictions,
          source: 'manual',
          note: null,
          updatedAt: UPDATED_AT,
        }],
      },
    }
  })
}

describe('restrictions in the limit scope editor', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    readMock.mockReset()
    scopedHeaders.length = 0
    readMock.mockResolvedValue({ ok: true })
    chromeMock.mockReturnValue({ payload: { grantedFeatures: MANAGE }, isLoading: false, isReady: true, refresh: async () => {} })
  })

  test('role default restrictions load with value labels and save as unrestricted with the lock header', async () => {
    respond({ 'catalog.supplier': ['s-1'] })
    renderWithProviders(<RoleLimitScopeWidget context={{ recordId: ROLE_ID }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Default scope of this role section' }))
    const restriction = await screen.findByTestId('access-scope-restriction')
    expect(restriction.textContent).toContain('catalog.supplier')
    await waitFor(() => expect(restriction.textContent).toContain('Acme Supplies'))
    expect(apiCallMock.mock.calls.map(([url]) => url)).toContain('/api/access_scopes/dimensions/catalog.supplier/values')

    const all = screen.getByRole('radio', { name: 'All values' })
    fireEvent.mouseDown(all)
    fireEvent.click(all)
    fireEvent.click(screen.getByText('Save scope'))

    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/grants')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual(expect.objectContaining({ id: GRANT_ID, restrictions: { 'catalog.supplier': ['__all__'] } }))
    expect(scopedHeaders).toEqual([{ [LOCK_HEADER]: UPDATED_AT }])
  })

  test('removing the last restriction clears restrictions on the grant', async () => {
    respond({ 'custom.region': ['north'] })
    renderWithProviders(<RoleLimitScopeWidget context={{ recordId: ROLE_ID }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Default scope of this role section' }))
    const restriction = await screen.findByTestId('access-scope-restriction')
    expect(restriction.textContent).toContain('Region')
    fireEvent.click(screen.getByRole('button', { name: 'Remove restriction' }))
    fireEvent.click(screen.getByText('Save scope'))

    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [, init] = readMock.mock.calls[0]
    expect(init.method).toBe('DELETE')
  })
})

describe('dimension value picker', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: reachValues, unrestricted: false, freeText: false } })
  })

  test('builds the values url with an encoded code and search', () => {
    expect(dimensionValuesUrl('custom.region')).toBe('/api/access_scopes/dimensions/custom.region/values')
    expect(dimensionValuesUrl('catalog.supplier', ' acme ')).toBe('/api/access_scopes/dimensions/catalog.supplier/values?q=acme')
  })

  test('offers only the values the endpoint returns for the caller reach', async () => {
    const onChange = jest.fn()
    renderWithProviders(<DimensionValuePicker code="catalog.supplier" value={[]} onChange={onChange} />)
    const input = screen.getByPlaceholderText('Search values')
    await act(async () => {
      fireEvent.focus(input)
    })
    const suggestion = await screen.findByText('Acme Supplies', {}, { timeout: 2000 })
    expect(screen.getByText('Birch Trading')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'outside-reach' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(await screen.findByText('Acme Supplies', {}, { timeout: 2000 }))
    expect(onChange).toHaveBeenCalledWith(['s-1'])
    expect(suggestion).toBeTruthy()
  })
})
