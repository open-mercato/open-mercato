/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import VisibilityPage from '../backend/access-scopes/visibility/page'
import { ReportingCapsForm } from '../components/ReportingCapsForm'
import { EffectiveAccessReportView } from '../components/EffectiveAccessReportView'
import type { AccessScopeEffectiveAccessResponse, AccessScopeVisibilityPolicyItem } from '../data/validators'
import {
  readPresetOptions,
  withReadPreset,
  writePresetOptions,
} from '../lib/visibilityForm'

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

jest.mock('@open-mercato/ui/primitives/select', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react')
  type SelectProps = { value?: string; onValueChange?: (value: string) => void; disabled?: boolean; children?: React.ReactNode }
  const Select = ({ value, onValueChange, disabled, children }: SelectProps) => ReactModule.createElement(
    'select',
    { value, disabled, onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value) },
    children,
  )
  const SelectContent = ({ children }: { children?: React.ReactNode }) => ReactModule.createElement(ReactModule.Fragment, null, children)
  const SelectItem = ({ value, disabled, children }: { value: string; disabled?: boolean; children?: React.ReactNode }) =>
    ReactModule.createElement('option', { value, disabled }, children)
  const Nothing = () => null
  return { Select, SelectContent, SelectItem, SelectTrigger: Nothing, SelectValue: Nothing }
})

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock
const conflictMock = surfaceRecordConflict as jest.Mock
const flashMock = flash as jest.Mock

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const DEAL = 'customers:customer_deal'
const POLICY_ID = '50000000-0000-4000-8000-000000000001'
const UPDATED_AT = '2026-12-11T10:00:00.000Z'

function dealPolicy(overrides: Partial<AccessScopeVisibilityPolicyItem> = {}): AccessScopeVisibilityPolicyItem {
  return {
    entityId: DEAL,
    moduleId: 'access_scopes',
    readPreset: 'own_team',
    writePreset: null,
    effectiveWritePreset: 'own_team',
    configured: true,
    id: POLICY_ID,
    updatedAt: UPDATED_AT,
    sources: { owner: ['owner_user_id'], assignee: [], team: 'owner_team', hierarchy: true, sharing: true },
    broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
    ...overrides,
  }
}

function grantedFeatures(features: string[]) {
  chromeMock.mockReturnValue({ payload: { grantedFeatures: features }, isLoading: false, isReady: true, refresh: async () => {} })
}

beforeEach(() => {
  jest.clearAllMocks()
  activeHeaders = {}
  readMock.mockImplementation(async (url: string, init?: RequestInit) => ({ url, init, headers: { ...activeHeaders } }))
})

describe('visibility preset gating', () => {
  const sources = { team: true, hierarchy: true }

  it('never offers a write preset wider than the read preset', () => {
    const enabled = (read: Parameters<typeof writePresetOptions>[0]) =>
      writePresetOptions(read, sources).filter((option) => !option.disabled).map((option) => option.value)
    expect(enabled('open')).toEqual(['open', 'own', 'own_team', 'own_subordinates', 'own_team_subordinates'])
    expect(enabled('own_team')).toEqual(['own', 'own_team'])
    expect(enabled('own_subordinates')).toEqual(['own', 'own_subordinates'])
    expect(enabled('own')).toEqual(['own'])
    expect(writePresetOptions('own', sources).find((option) => option.value === 'open')?.reason).toBe('wider_than_read')
  })

  it('disables presets whose relationship source the record type does not declare', () => {
    const options = readPresetOptions({ team: false, hierarchy: true })
    expect(options.filter((option) => option.disabled).map((option) => option.value)).toEqual(['own_team', 'own_team_subordinates'])
    expect(options.find((option) => option.value === 'own_team')?.reason).toBe('no_team_source')
  })

  it('resets a write preset that becomes wider than a narrowed read preset', () => {
    expect(withReadPreset({ readPreset: 'own_team', writePreset: 'own_team' }, 'own')).toEqual({ readPreset: 'own', writePreset: null })
    expect(withReadPreset({ readPreset: 'open', writePreset: 'own' }, 'own_team')).toEqual({ readPreset: 'own_team', writePreset: 'own' })
  })
})

describe('visibility policies page', () => {
  it('shows read and write presets side by side with wider write options disabled', async () => {
    grantedFeatures(['access_scopes.visibility.view', 'access_scopes.visibility.manage'])
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [dealPolicy()] } })
    renderWithProviders(<VisibilityPage />)
    const card = await screen.findByTestId(`visibility-policy-${DEAL}`)
    const [readSelect, writeSelect] = within(card).getAllByRole('combobox') as HTMLSelectElement[]
    expect(readSelect.value).toBe('own_team')
    const writeOptions = Array.from(writeSelect.options)
    expect(writeOptions.find((option) => option.value === 'open')?.disabled).toBe(true)
    expect(writeOptions.find((option) => option.value === 'own_subordinates')?.disabled).toBe(true)
    expect(writeOptions.find((option) => option.value === 'own')?.disabled).toBe(false)
    expect(within(card).getByTestId('visibility-broad-grants').textContent).toContain('customers.deals.view_all')
    expect(within(card).getByTestId('visibility-broad-grants').textContent).toContain('customers.deals.modify_all')
  })

  it('saves with the optimistic lock header and surfaces a 409 conflict', async () => {
    grantedFeatures(['access_scopes.visibility.view', 'access_scopes.visibility.manage'])
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [dealPolicy()] } })
    renderWithProviders(<VisibilityPage />)
    const card = await screen.findByTestId(`visibility-policy-${DEAL}`)
    const [, writeSelect] = within(card).getAllByRole('combobox')
    fireEvent.change(writeSelect, { target: { value: 'own' } })
    fireEvent.click(within(card).getByTestId('visibility-save'))
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/visibility-policies')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ entityId: DEAL, readPreset: 'own_team', writePreset: 'own' })
    expect(await readMock.mock.results[0].value).toMatchObject({ headers: { [LOCK_HEADER]: UPDATED_AT } })

    const conflict = Object.assign(new Error('conflict'), { status: 409, code: 'optimistic_lock_conflict' })
    readMock.mockRejectedValueOnce(conflict)
    conflictMock.mockReturnValueOnce(true)
    await waitFor(() => expect(within(card).getByTestId('visibility-save')).toBeTruthy())
    fireEvent.change(within(screen.getByTestId(`visibility-policy-${DEAL}`)).getAllByRole('combobox')[1], { target: { value: 'own' } })
    fireEvent.click(within(screen.getByTestId(`visibility-policy-${DEAL}`)).getByTestId('visibility-save'))
    await waitFor(() => expect(conflictMock).toHaveBeenCalledWith(conflict, expect.any(Function), expect.objectContaining({ onRefresh: expect.any(Function) })))
    expect(flashMock).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('keeps sibling drafts mounted while refreshing the saved policy and its lock version', async () => {
    grantedFeatures(['access_scopes.visibility.view', 'access_scopes.visibility.manage'])
    const productId = 'catalog:catalog_product'
    const nextVersion = '2026-12-11T11:00:00.000Z'
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [dealPolicy(), dealPolicy({ entityId: productId })] } })
      .mockResolvedValue({ ok: true, result: { items: [dealPolicy({ writePreset: 'own', updatedAt: nextVersion }), dealPolicy({ entityId: productId })] } })
    renderWithProviders(<VisibilityPage />)
    const dealCard = await screen.findByTestId(`visibility-policy-${DEAL}`)
    const productCard = screen.getByTestId(`visibility-policy-${productId}`)
    fireEvent.change(within(productCard).getAllByRole('combobox')[0], { target: { value: 'own' } })
    fireEvent.change(within(dealCard).getAllByRole('combobox')[1], { target: { value: 'own' } })
    fireEvent.click(within(dealCard).getByTestId('visibility-save'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect((within(dealCard).getAllByRole('combobox')[1] as HTMLSelectElement).value).toBe('own'))
    expect(screen.getByTestId(`visibility-policy-${productId}`)).toBe(productCard)
    expect((within(productCard).getAllByRole('combobox')[0] as HTMLSelectElement).value).toBe('own')
    expect(within(productCard).getByTestId('visibility-save').hasAttribute('disabled')).toBe(false)
    fireEvent.change(within(dealCard).getAllByRole('combobox')[1], { target: { value: '__same_as_read__' } })
    fireEvent.click(within(dealCard).getByTestId('visibility-save'))
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    expect(await readMock.mock.results[1].value).toMatchObject({ headers: { [LOCK_HEADER]: nextVersion } })
  })

  it('is read-only without the manage feature', async () => {
    grantedFeatures(['access_scopes.visibility.view'])
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [dealPolicy()] } })
    renderWithProviders(<VisibilityPage />)
    const card = await screen.findByTestId(`visibility-policy-${DEAL}`)
    expect(within(card).queryByTestId('visibility-save')).toBeNull()
    expect((within(card).getAllByRole('combobox')[0] as HTMLSelectElement).disabled).toBe(true)
  })
})

describe('reporting caps form', () => {
  const caps = {
    depthCap: 5,
    reachCap: 500,
    configured: true,
    updatedAt: UPDATED_AT,
    defaults: { depthCap: 5, reachCap: 500 },
    limits: { depthCap: 50, reachCap: 100_000 },
  }

  it('blocks invalid caps without calling the API', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: caps })
    renderWithProviders(<ReportingCapsForm canManage />)
    const depth = await screen.findByLabelText('Levels below a manager')
    fireEvent.change(depth, { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('Reports per manager'), { target: { value: '100001' } })
    fireEvent.click(screen.getByTestId('reporting-caps-save'))
    expect(await screen.findAllByRole('alert')).toHaveLength(2)
    expect(screen.getByText('Enter a whole number from 1 to 50.')).toBeTruthy()
    expect(readMock).not.toHaveBeenCalled()
  })

  it('saves valid caps with the optimistic lock header', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: caps })
    renderWithProviders(<ReportingCapsForm canManage />)
    fireEvent.change(await screen.findByLabelText('Levels below a manager'), { target: { value: '3' } })
    fireEvent.click(screen.getByTestId('reporting-caps-save'))
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/reporting-caps')
    expect(JSON.parse(init.body)).toEqual({ depthCap: 3, reachCap: 500 })
    expect(await readMock.mock.results[0].value).toMatchObject({ headers: { [LOCK_HEADER]: UPDATED_AT } })
  })
})

describe('checker relationship layer view', () => {
  const baseReport: AccessScopeEffectiveAccessResponse = {
    userId: '30000000-0000-4000-8000-000000000001',
    userLabel: 'Ada',
    feature: 'customers.deals.view',
    organizationId: null,
    decision: 'allowed',
    complete: false,
    notes: [],
    layers: {
      feature: { status: 'allowed', isSuperAdmin: false },
      companies: { status: 'allowed', source: 'oss', replacingApplied: false, organizationIds: null, organizations: [], grants: [] },
      restrictions: { status: 'unrestricted', dimensions: [] },
      relationship: {
        status: 'restricted',
        entityId: DEAL,
        policy: { readPreset: 'own_team', writePreset: 'own', configured: true },
        sources: { owner: true, assignee: false, team: true, hierarchy: true, assignments: false },
        broadGrant: {
          read: { feature: 'customers.deals.view_all', scope: 'none', organizationIds: [] },
          write: { feature: 'customers.deals.modify_all', scope: 'none', organizationIds: [] },
        },
        reach: { team: 3, subordinates: 10, subordinatesTotal: 42, depthCap: 5, reachCap: 10, overReachCap: true },
        record: {
          recordId: '40000000-0000-4000-8000-000000000001',
          found: true,
          organizationId: null,
          relation: 'team',
          matches: ['team'],
          read: true,
          write: false,
        },
      },
      fields: { status: 'not_evaluated' },
    },
  }

  it('renders the policy, broad grants, reach, the over-cap notice and the record relation', () => {
    renderWithProviders(<EffectiveAccessReportView report={baseReport} />)
    const layer = screen.getByTestId('effective-access-layer-relationship')
    expect(within(layer).getByTestId('effective-access-relationship-policy').textContent).toContain('read Own + team, change Own only')
    expect(within(layer).getAllByTestId('effective-access-broad-grant')).toHaveLength(2)
    expect(within(layer).getByTestId('effective-access-relationship-reach').textContent).toContain('Team members: 3')
    expect(within(layer).getByTestId('effective-access-relationship-reach').textContent).toContain('Subordinates within 5 levels: 10')
    expect(within(layer).getByTestId('effective-access-relationship-over-cap').textContent).toContain('42')
    expect(within(layer).getByTestId('effective-access-relationship-relation').textContent).toBe('Team record')
    expect(within(layer).getByText('Read: Allowed')).toBeTruthy()
    expect(within(layer).getByText('Change: Denied')).toBeTruthy()
    expect(screen.getByText('Choose a record type to evaluate relationship rules and field access.')).toBeTruthy()
  })

  it('keeps the layer collapsed when no record type was chosen', () => {
    renderWithProviders(<EffectiveAccessReportView report={{ ...baseReport, layers: { ...baseReport.layers, relationship: { status: 'not_evaluated' } } }} />)
    expect(screen.queryByTestId('effective-access-relationship')).toBeNull()
    expect(within(screen.getByTestId('effective-access-layer-relationship')).getByText('Not evaluated yet')).toBeTruthy()
    expect(screen.getByText('Choose a record type to evaluate relationship rules and field access.')).toBeTruthy()
  })
})
