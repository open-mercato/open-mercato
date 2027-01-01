/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RecordShareDialog, describeGranteeAccess } from '../components/RecordShareDialog'
import { RecordSharesDetails } from '../components/RelationshipLayerView'
import DealShareActionWidget from '../widgets/injection/deal-share-action/widget.client'
import keepSharesWidget, { keepSharesHeaders, KEEP_SHARES_FIELD, LOADED_OWNER_FIELD } from '../widgets/injection/deal-keep-shares/widget'
import { injectionTable } from '../widgets/injection-table'
import { KEEP_SHARES_HEADER, readRecordShareError } from '../lib/recordShareContract'
import type { AccessScopeEffectiveAccessResponse } from '../data/validators'

let activeHeaders: Record<string, string> = {}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true, writable: true })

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

const confirmMock = jest.fn(async () => true)
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const mutationCalls: Array<{ context: Record<string, unknown>; mutationPayload: Record<string, unknown> }> = []
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (input: { operation: () => Promise<unknown>; context: Record<string, unknown>; mutationPayload: Record<string, unknown> }) => {
      mutationCalls.push({ context: input.context, mutationPayload: input.mutationPayload })
      return input.operation()
    },
    retryLastMutation: jest.fn(async () => true),
  }),
}))

const pickerSources: Array<{ id: string; search: (query?: string) => Promise<unknown> }> = []
jest.mock('@open-mercato/ui/backend/inputs/LookupPickers', () => ({
  LookupSinglePicker: ({ value, onChange, source }: { value: string; onChange: (value: string) => void; source: { id: string; search: (query?: string) => Promise<unknown> } }) => {
    pickerSources.push(source)
    return <input data-testid="grantee-picker" data-source={source.id} value={value} onChange={(event) => onChange(event.target.value)} />
  },
  useLookupLabelMap: (_source: unknown, ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `Name ${id.slice(-2)}`])),
}))

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock
const flashMock = flash as jest.Mock

const DEAL = 'customers:customer_deal'
const RECORD = '40000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-000000000001'
const USER = '30000000-0000-4000-8000-000000000011'
const TEAM = '60000000-0000-4000-8000-000000000022'
const SHARE = '50000000-0000-4000-8000-000000000031'
const UPDATED = '2026-12-11T10:00:00.000Z'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function shareItem(overrides: Record<string, unknown> = {}) {
  return {
    id: SHARE,
    entityId: DEAL,
    recordId: RECORD,
    organizationId: ORG,
    granteeKind: 'user',
    granteeId: USER,
    access: 'read',
    sharedByUserId: null,
    source: 'manual',
    note: null,
    createdAt: UPDATED,
    updatedAt: UPDATED,
    ...overrides,
  }
}

function report(overrides: Partial<AccessScopeEffectiveAccessResponse['layers']> = {}): AccessScopeEffectiveAccessResponse {
  return {
    userId: USER,
    userLabel: 'user',
    feature: 'customers.deals.view',
    organizationId: ORG,
    decision: 'allowed',
    complete: false,
    notes: [],
    layers: {
      feature: { status: 'allowed', isSuperAdmin: false },
      companies: { status: 'allowed', source: 'grants', replacingApplied: false, organizationIds: [ORG], organizations: [], grants: [] },
      restrictions: { status: 'unrestricted', dimensions: [] },
      relationship: { status: 'not_evaluated' },
      fields: { status: 'not_evaluated' },
      ...overrides,
    },
  }
}

function respond(items: unknown[], effectiveReport: AccessScopeEffectiveAccessResponse | null = null) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/access_scopes/effective-access')) return { ok: true, status: 200, result: effectiveReport }
    return { ok: true, status: 200, result: { items, total: items.length } }
  })
}

function apiError(status: number, body: Record<string, unknown>) {
  return Object.assign(new Error(String(body.error ?? 'failed')), { status, ...body })
}

function renderDialog(props: Partial<React.ComponentProps<typeof RecordShareDialog>> = {}) {
  const onOpenChange = jest.fn()
  renderWithProviders(
    <RecordShareDialog open onOpenChange={onOpenChange} entityId={DEAL} recordId={RECORD} recordLabel="Big deal" canShare {...props} />,
  )
  return { onOpenChange }
}

function writes(method: string) {
  return readMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === method)
    .map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mutationCalls.length = 0
  activeHeaders = {}
  readMock.mockImplementation(async (url: string, init?: RequestInit) => ({ url, init, headers: { ...activeHeaders } }))
})

describe('record share dialog', () => {
  it('lists the current shares with their grantee names and levels', async () => {
    respond([shareItem(), shareItem({ id: `${SHARE.slice(0, -2)}32`, granteeKind: 'team', granteeId: TEAM, access: 'edit', source: 'integration' })])
    renderDialog()
    const items = await screen.findAllByTestId('record-share-item')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('Name 11')
    expect(items[1].textContent).toContain('Name 22')
    expect(items[1].textContent).toContain('Integration')
    expect(apiCallMock.mock.calls[0][0]).toBe(`/api/access_scopes/record-shares?entityId=${encodeURIComponent(DEAL)}&recordId=${RECORD}&pageSize=100`)
  })

  it('searches grantees through the share-scoped directory, not the auth or staff lists', async () => {
    respond([])
    renderDialog()
    await screen.findByTestId('record-share-empty')
    readMock.mockResolvedValue({ items: [] })
    await pickerSources[pickerSources.length - 1].search('ann')
    fireEvent.click(screen.getByTestId('record-share-kind-role'))
    await pickerSources[pickerSources.length - 1].search('sal')
    const urls = readMock.mock.calls.map(([url]) => String(url))
    expect(urls).toEqual([
      '/api/access_scopes/record-shares/grantees?kind=user&search=ann&pageSize=50',
      '/api/access_scopes/record-shares/grantees?kind=role&search=sal&pageSize=50',
    ])
  })

  it('switches the grantee picker between users, teams and roles and shares at the chosen level', async () => {
    respond([])
    renderDialog()
    await screen.findByTestId('record-share-empty')
    expect(screen.getByTestId('grantee-picker').getAttribute('data-source')).toBe('access_scopes.record-share.users')
    fireEvent.click(screen.getByTestId('record-share-kind-role'))
    expect(screen.getByTestId('grantee-picker').getAttribute('data-source')).toBe('access_scopes.record-share.roles')
    fireEvent.click(screen.getByTestId('record-share-kind-team'))
    expect(screen.getByTestId('grantee-picker').getAttribute('data-source')).toBe('access_scopes.record-share.teams')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: TEAM } })
    fireEvent.click(screen.getByTestId('record-share-level-edit'))
    readMock.mockResolvedValueOnce({ id: SHARE, granteeKind: 'team', granteeId: TEAM, access: 'edit', changed: true, effective: true })
    fireEvent.click(screen.getByTestId('record-share-submit'))
    await screen.findByTestId('record-share-group-note')
    expect(writes('POST')).toEqual([{
      url: '/api/access_scopes/record-shares',
      body: { entityId: DEAL, recordId: RECORD, granteeKind: 'team', granteeId: TEAM, access: 'edit' },
    }])
    expect(mutationCalls[0].context).toMatchObject({ entityId: DEAL, recordId: RECORD })
    expect(typeof mutationCalls[0].context.retryLastMutation).toBe('function')
    expect(flashMock).toHaveBeenCalledWith('Record shared.', 'success')
  })

  it('notes that a share on an open record type has no effect', async () => {
    respond([])
    renderDialog()
    await screen.findByTestId('record-share-empty')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: USER } })
    readMock.mockResolvedValueOnce({ id: SHARE, granteeKind: 'user', granteeId: USER, access: 'read', changed: true, effective: false })
    fireEvent.click(screen.getByTestId('record-share-submit'))
    expect(await screen.findByTestId('record-share-not-effective')).toBeTruthy()
  })

  it('runs the effective-access check for a user grantee and explains a missing company', async () => {
    respond([], report({ companies: { status: 'denied', source: 'grants', replacingApplied: false, organizationIds: [], organizations: [], grants: [] } }))
    renderDialog({ checker: { feature: 'customers.deals.view', organizationId: ORG } })
    await screen.findByTestId('record-share-empty')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: USER } })
    readMock.mockResolvedValueOnce({ id: SHARE, granteeKind: 'user', granteeId: USER, access: 'read', changed: true, effective: true })
    fireEvent.click(screen.getByTestId('record-share-submit'))
    const alert = await screen.findByTestId('record-share-check-blocked')
    expect(alert.textContent).toContain('no access to the company')
    const checkUrl = apiCallMock.mock.calls.map(([url]) => String(url)).find((url) => url.startsWith('/api/access_scopes/effective-access'))
    expect(checkUrl).toContain(`userId=${USER}`)
    expect(checkUrl).toContain(`organizationId=${ORG}`)
    expect(checkUrl).toContain(`recordId=${RECORD}`)
  })

  it('offers to update the existing share when the grantee already holds one', async () => {
    respond([shareItem()])
    renderDialog()
    await screen.findAllByTestId('record-share-item')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: USER } })
    fireEvent.click(screen.getByTestId('record-share-level-edit'))
    readMock.mockRejectedValueOnce(apiError(409, { error: 'exists', code: 'ACCESS_SCOPE_SHARE_EXISTS', shareId: SHARE }))
    fireEvent.click(screen.getByTestId('record-share-submit'))
    const error = await screen.findByTestId('record-share-error')
    expect(error.textContent).toContain('already shared with Name 11')
    readMock.mockResolvedValueOnce({ id: SHARE, granteeKind: 'user', granteeId: USER, access: 'edit', changed: true, effective: true })
    fireEvent.click(screen.getByTestId('record-share-update-existing'))
    await waitFor(() => expect(writes('PUT')).toHaveLength(1))
    expect(writes('PUT')[0].body).toEqual({ id: SHARE, access: 'edit', updatedAt: UPDATED })
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Share updated.', 'success'))
  })

  it('explains that sharing edit access needs edit access', async () => {
    respond([])
    renderDialog()
    await screen.findByTestId('record-share-empty')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: USER } })
    fireEvent.click(screen.getByTestId('record-share-level-edit'))
    readMock.mockRejectedValueOnce(apiError(403, { error: 'escalation', code: 'ACCESS_SCOPE_ESCALATION' }))
    fireEvent.click(screen.getByTestId('record-share-submit'))
    const error = await screen.findByTestId('record-share-error')
    expect(error.textContent).toContain('only give edit access when you can edit this record yourself')
    expect(screen.queryByTestId('record-share-update-existing')).toBeNull()
  })

  it('changes the level and revokes a share with the lock header', async () => {
    respond([shareItem()])
    renderDialog()
    await screen.findAllByTestId('record-share-item')
    readMock.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      expect(activeHeaders[LOCK_HEADER]).toBe(UPDATED)
      return { id: SHARE, granteeKind: 'user', granteeId: USER, access: 'edit', changed: true, effective: true, url, init }
    })
    fireEvent.click(screen.getByTestId(`record-share-item-edit-${SHARE}`))
    await waitFor(() => expect(writes('PUT')).toHaveLength(1))
    readMock.mockImplementationOnce(async () => {
      expect(activeHeaders[LOCK_HEADER]).toBe(UPDATED)
      return { ok: true }
    })
    await waitFor(() => expect(screen.getByTestId(`record-share-revoke-${SHARE}`)).not.toHaveProperty('disabled', true))
    fireEvent.click(screen.getByTestId(`record-share-revoke-${SHARE}`))
    await waitFor(() => expect(writes('DELETE')).toEqual([{ url: '/api/access_scopes/record-shares', body: { id: SHARE, updatedAt: UPDATED } }]))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Share revoked.', 'success'))
  })

  it('submits with Cmd/Ctrl+Enter and cancels with Escape', async () => {
    respond([])
    const { onOpenChange } = renderDialog()
    await screen.findByTestId('record-share-empty')
    fireEvent.change(screen.getByTestId('grantee-picker'), { target: { value: USER } })
    readMock.mockResolvedValueOnce({ id: SHARE, granteeKind: 'user', granteeId: USER, access: 'read', changed: true, effective: true })
    fireEvent.keyDown(screen.getByTestId('access-scopes-record-share-dialog'), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(writes('POST')).toHaveLength(1))
    await screen.findByTestId('record-share-result')
    fireEvent.keyDown(screen.getByTestId('access-scopes-record-share-dialog'), { key: 'Escape' })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('is read-only without the share feature and uses server-side grantee labels without /grantees lookups', async () => {
    respond([{ ...shareItem(), granteeLabel: 'Ada Lovelace' }])
    renderDialog({ canShare: false })
    const items = await screen.findAllByTestId('record-share-item')
    expect(items[0].textContent).toContain('Ada Lovelace')
    expect(screen.getByTestId('record-share-read-only')).toBeTruthy()
    expect(screen.queryByTestId('record-share-submit')).toBeNull()
    expect(screen.queryByTestId(`record-share-revoke-${SHARE}`)).toBeNull()
    const urls = (apiCall as jest.Mock).mock.calls.map((call) => String(call[0]))
    expect(urls.some((url) => url.includes('/record-shares/grantees'))).toBe(false)
  })
})

describe('share helpers', () => {
  it('reads share error codes', () => {
    expect(readRecordShareError({ code: 'ACCESS_SCOPE_SHARE_EXISTS', shareId: SHARE })).toEqual({ kind: 'exists', shareId: SHARE })
    expect(readRecordShareError({ code: 'ACCESS_SCOPE_ESCALATION' })).toEqual({ kind: 'escalation', shareId: null })
    expect(readRecordShareError({ code: 'OTHER' })).toBeNull()
    expect(readRecordShareError(null)).toBeNull()
  })

  it('names the layer that blocks a grantee', () => {
    expect(describeGranteeAccess(report())).toEqual({ status: 'allowed' })
    expect(describeGranteeAccess(report({ feature: { status: 'denied', isSuperAdmin: false } }))).toEqual({ status: 'blocked', layer: 'feature' })
    expect(describeGranteeAccess(report({ restrictions: { status: 'restricted', dimensions: [] } }))).toEqual({ status: 'restricted' })
  })
})

describe('deal share action widget', () => {
  it('is injected into the deal detail header and the deal form fields', () => {
    const ids = (spot: string) => (injectionTable[spot] ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.widgetId))
    expect(ids('detail:customers.deal:header')).toEqual(['access_scopes.injection.deal-share-action', 'access_scopes.injection.deal-field-reveal'])
    expect(ids('crud-form:customers.deal:fields')).toEqual(['access_scopes.injection.deal-keep-shares'])
  })

  it('needs the view feature and a record, and opens the dialog', async () => {
    chromeMock.mockReturnValue({ payload: { grantedFeatures: ['customers.deals.view'] } })
    const hidden = renderWithProviders(<DealShareActionWidget context={{ resourceId: RECORD }} />)
    expect(hidden.container.innerHTML).toBe('')
    hidden.unmount()
    chromeMock.mockReturnValue({ payload: { grantedFeatures: ['access_scopes.record_shares.view'] } })
    respond([])
    renderWithProviders(<DealShareActionWidget context={{ resourceId: RECORD }} data={{ deal: { id: RECORD, title: 'Big deal', organizationId: ORG } }} />)
    fireEvent.click(screen.getByTestId('access-scopes-deal-share'))
    const dialog = await screen.findByTestId('access-scopes-record-share-dialog')
    expect(within(dialog).getByText('Share "Big deal"')).toBeTruthy()
    expect(within(dialog).getByTestId('record-share-read-only')).toBeTruthy()
  })
})

describe('keep shares on owner change', () => {
  const OWNER = '30000000-0000-4000-8000-0000000000a1'
  const NEXT = '30000000-0000-4000-8000-0000000000a2'

  it('sends the keep-shares header only when ticked and the owner changes', async () => {
    expect(keepSharesHeaders({ [KEEP_SHARES_FIELD]: true, [LOADED_OWNER_FIELD]: OWNER, ownerUserId: NEXT })).toEqual({ [KEEP_SHARES_HEADER]: 'true' })
    expect(keepSharesHeaders({ [KEEP_SHARES_FIELD]: false, [LOADED_OWNER_FIELD]: OWNER, ownerUserId: NEXT })).toBeNull()
    expect(keepSharesHeaders({ [KEEP_SHARES_FIELD]: true, [LOADED_OWNER_FIELD]: OWNER, ownerUserId: OWNER })).toBeNull()
    expect(keepSharesHeaders({ [KEEP_SHARES_FIELD]: true, [LOADED_OWNER_FIELD]: null, ownerUserId: NEXT })).toBeNull()
    const handlers = keepSharesWidget.eventHandlers
    await expect(handlers?.onBeforeSave?.({ [KEEP_SHARES_FIELD]: true, [LOADED_OWNER_FIELD]: OWNER, ownerUserId: NEXT }, {}))
      .resolves.toEqual({ ok: true, requestHeaders: { [KEEP_SHARES_HEADER]: 'true' } })
    await expect(handlers?.onBeforeSave?.({ ownerUserId: NEXT }, {})).resolves.toEqual({ ok: true })
  })

  it('remembers the loaded owner and shows the option only on deals that have an owner', async () => {
    const transformed = await keepSharesWidget.eventHandlers?.transformDisplayData?.({ title: 'Deal', ownerUserId: OWNER }, {})
    expect(transformed).toMatchObject({ [LOADED_OWNER_FIELD]: OWNER, [KEEP_SHARES_FIELD]: false })
    const field = keepSharesWidget.fields[0]
    expect(field).toMatchObject({ group: 'details', placement: { relativeTo: 'ownerUserId' }, visibleWhen: { field: LOADED_OWNER_FIELD, operator: 'truthy' } })
  })
})

describe('checker shares view', () => {
  it('lists shares with their path and level and says which access a share admits', () => {
    renderWithProviders(
      <RecordSharesDetails
        shares={{
          items: [
            { shareId: SHARE, granteeKind: 'user', granteeId: USER, granteeLabel: null, access: 'read' },
            { shareId: `${SHARE.slice(0, -2)}32`, granteeKind: 'team', granteeId: TEAM, granteeLabel: 'North', access: 'edit' },
          ],
          admitsRead: true,
          admitsWrite: false,
        }}
      />,
    )
    const rows = screen.getAllByTestId('effective-access-share')
    expect(rows[0].textContent).toContain('Shared with the user directly')
    expect(rows[0].textContent).toContain('Can view')
    expect(rows[1].textContent).toContain('Through the team North')
    expect(rows[1].textContent).toContain('Can edit')
    expect(screen.getAllByTestId('effective-access-share-admits').map((node) => node.textContent)).toEqual(['A share is what lets this user read the record.'])
  })

  it('says when no share applies and when shares are redundant', () => {
    const empty = renderWithProviders(<RecordSharesDetails shares={{ items: [], admitsRead: false, admitsWrite: false }} />)
    expect(screen.getByTestId('effective-access-shares-empty')).toBeTruthy()
    empty.unmount()
    renderWithProviders(
      <RecordSharesDetails shares={{ items: [{ shareId: SHARE, granteeKind: 'role', granteeId: TEAM, granteeLabel: 'Sales', access: 'read' }], admitsRead: false, admitsWrite: false }} />,
    )
    expect(screen.getByTestId('effective-access-share-redundant')).toBeTruthy()
  })
})
