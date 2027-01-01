/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { apiCall, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ContactPointsSection } from '../ContactPointsSection'
import type { ContactPointItem, ContactPointList, ContactPointValues } from '../contactPointsApi'
import type { ContactPointDialog } from '../ContactPointDialog'
import type { GuardedMutationRunner } from '../hooks/useInteractionMutations'

jest.mock('@open-mercato/ui/backend/utils/api', () => ({}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'), apiCall: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <p>{label}</p>,
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div><p role="alert">{label}</p>{action}</div>,
  TabEmptyState: ({ title }: { title: string }) => <p>{title}</p>,
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: { id: string; onSelect: () => void }[] }) => items.map(({ id, onSelect }) =>
    <button key={id} onClick={onSelect}>{id}</button>),
}))

type TableProps = {
  extensionTableId: string
  actions?: React.ReactNode
  data: ContactPointItem[]
  emptyState: React.ReactNode
  columns: { id?: string; accessorKey?: keyof ContactPointItem; meta?: { maxWidth?: string }; cell?: (args: { row: { original: ContactPointItem } }) => React.ReactNode }[]
  rowActions?: (row: ContactPointItem) => React.ReactNode
  pagination: { page: number; totalPages: number; onPageChange: (page: number) => void }
}
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, data, emptyState, columns, rowActions, pagination, extensionTableId }: TableProps) => <>
    {actions}
    <table aria-label={extensionTableId}><tbody>{data.map((row) =>
      <tr key={row.id}>{columns.map((column) =>
        <td key={column.id ?? column.accessorKey} data-max-width={column.meta?.maxWidth}>{column.cell
          ? column.cell({ row: { original: row } }) : String(row[column.accessorKey!])}</td>)}
        <td>{rowActions?.(row)}</td>
      </tr>)}</tbody></table>
    {!data.length && emptyState}
    {pagination.page < pagination.totalPages && <button onClick={() => pagination.onPageChange(pagination.page + 1)}>Next page</button>}
  </>,
}))

const mockFormRejected = jest.fn()
jest.mock('../ContactPointDialog', () => ({
  ContactPointDialog: function Dialog({ row, onSubmit }: React.ComponentProps<typeof ContactPointDialog>) {
    const [values, setValues] = React.useState<ContactPointValues>(row ?? { kind: 'email', type: null, value: '', isPrimary: false })
    const [failure, setFailure] = React.useState<{ message: string; fieldErrors?: Record<string, string> } | null>(null)
    return <div role="dialog">
      {!row && <select aria-label="Kind" value={values.kind} onChange={(event) => {
        setValues({ ...values, kind: event.target.value === 'phone' ? 'phone' : 'email' })
      }}><option value="email">Email</option><option value="phone">Phone</option></select>}
      <input aria-label="Value" value={values.value} onChange={(event) => setValues({ ...values, value: event.target.value })} />
      <label><input type="checkbox" checked={values.isPrimary}
        onChange={(event) => setValues({ ...values, isPrimary: event.target.checked })} />Primary</label>
      <button onClick={() => {
        setFailure(null)
        void onSubmit(values).catch((error) => { mockFormRejected(error); setFailure(error) })
      }}>Save</button>
      {failure && <p>{failure.message}</p>}
      {Object.entries(failure?.fieldErrors ?? {}).map(([field, message]) => <p key={field}>{field} · {message}</p>)}
    </div>
  },
}))

const endpoint = '/api/customers/contact-points'
const entityId = 'company-id'
const v1 = '2026-10-22T01:00:00.001Z'
const v2 = '2026-10-22T02:00:00.001Z'
const v3 = '2026-10-22T03:00:00.001Z'
const rowVersion = '2026-10-22T00:00:00.001Z'
const primary: ContactPointItem = {
  id: 'primary', entityId, kind: 'email', type: 'office', value: 'sales@example.com', normalizedValue: 'sales@example.com',
  typeEntry: { label: 'Head office', icon: null, color: null }, isPrimary: true, normalizationState: 'valid',
  deliveryStatus: 'deliverable', deliveryStatusAt: null, createdAt: rowVersion, updatedAt: rowVersion, deletedAt: null,
}
const secondary: ContactPointItem = {
  ...primary, id: 'secondary', type: 'retired-token', typeEntry: null, value: 'billing@example.com',
  normalizedValue: 'billing@example.com', isPrimary: false, deliveryStatus: 'bounced',
}
const stored = (item: ContactPointItem) => ({ ...item, pending: false as const })
const pending = (item: ContactPointItem) => ({ kind: item.kind, value: item.value, id: null, pending: true as const })
function list(overrides: Partial<ContactPointList> = {}): ContactPointList {
  return {
    items: [primary, secondary], total: 2, page: 1, totalPages: 1, pageSize: 20,
    entityUpdatedAt: v1, primaries: { email: stored(primary), phone: null },
    reconciliation: { email: 'reconciled', phone: 'reconciled' }, ...overrides,
  }
}
function required() {
  return list({ items: [secondary], total: 1, primaries: { email: pending(primary), phone: null }, reconciliation: { email: 'required', phone: 'reconciled' } })
}
const projection = { email: primary.value, phone: null }
const reconciliation = { previousEntityUpdatedAt: v1, entityUpdatedAt: v2, projection, changedPoints: [], reconciliation: list().reconciliation }
const write = { item: secondary, entityUpdatedAt: v3, projectionChanged: ['email'], changedPoints: [] }
const requiredError = { code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'email', error: 'Reconcile' }
const t: TranslateWithFallbackFn = (key, _fallback, params) =>
  [key.replace('customers.contactPoints.', ''), ...Object.values(params ?? {})].join(' · ')

type ObservedRequest = { method: string; path: string; query: Record<string, string>; body?: unknown; lock?: string }
const requests: ObservedRequest[] = []
const mockApiCall = jest.mocked(apiCall)
const onParentVersionChanged = jest.fn()
const guardPayload = jest.fn()
const runGuardedMutation: GuardedMutationRunner = async (run, payload) => { guardPayload(payload); return run() }
function reply(body: Record<string, unknown>, status = 200) {
  mockApiCall.mockImplementationOnce(async (input, init, options) => {
    const url = new URL(String(input), 'https://example.test')
    const headers = new Headers(init?.headers)
    if (options?.inheritScopedHeaders !== false) {
      for (const [name, value] of Object.entries(readScopedApiRequestHeaders())) headers.set(name, value)
    }
    requests.push({
      method: init?.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: init?.body == null ? undefined : JSON.parse(String(init.body)),
      lock: headers.get(OPTIMISTIC_LOCK_HEADER_NAME) ?? undefined,
    })
    return { ok: status < 400, status, result: body, response: new Response(), cacheStatus: null }
  })
}
function mount(canManage = true) {
  return render(<ContactPointsSection entityId={entityId} parentKind="company" canManage={canManage}
    onParentVersionChanged={onParentVersionChanged} runGuardedMutation={runGuardedMutation} t={t} />)
}
async function click(label: string) { fireEvent.click(await screen.findByRole('button', { name: label })) }
async function startCreate() {
  await click('actions.add')
  fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: 'new@example.com' } })
}
const writes = () => requests.filter(({ method }) => method !== 'GET')
beforeEach(() => {
  jest.clearAllMocks()
  mockApiCall.mockReset()
  requests.length = 0
  mockConfirm.mockReset().mockResolvedValue(true)
})

it('shows dictionary labels, unknown tokens, primary and repair status, and materializes a pending summary only through Manage', async () => {
  const legacy: ContactPointItem = {
    ...secondary, kind: 'phone', value: 'ask at reception', normalizedValue: null, normalizationState: 'legacy_unparsed',
  }
  const pendingPhone = { ...legacy, id: 'pending-phone', value: 'legacy switchboard' }
  reply(list({ items: [primary, legacy], primaries: { email: stored(primary), phone: pending(pendingPhone) },
    reconciliation: { email: 'reconciled', phone: 'required' } }))
  mount()
  const table = await screen.findByRole('table', { name: 'customers.contact_points' })
  expect(within(table).getByText('Head office')).toBeInTheDocument()
  expect(within(table).getByText('retired-token')).toBeInTheDocument()
  expect(within(table).getByText('fields.isPrimary')).toBeInTheDocument()
  expect(within(table).getByText('delivery.deliverable')).toBeInTheDocument()
  expect(within(table).getByText('delivery.bounced')).toBeInTheDocument()
  expect(within(table).getByText('repair')).toBeInTheDocument()
  expect(within(table).getByText(primary.value).closest('td')).toHaveAttribute('data-max-width', '320px')
  expect(within(table).queryByText(/legacy switchboard/)).toBeNull()
  expect(screen.getByText('kinds.phone · legacy switchboard')).toBeInTheDocument()
  expect(screen.getByText('pendingHint')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'manage' })).toHaveAttribute('type', 'button')
  expect(screen.getByRole('button', { name: 'actions.add' })).toHaveAttribute('type', 'button')
  expect(writes()).toHaveLength(0)
  reply({ ...reconciliation, projection: { ...projection, phone: pendingPhone.value } })
  reply(list({ items: [pendingPhone], primaries: { email: stored(primary), phone: stored(pendingPhone) }, entityUpdatedAt: v2 }))
  await click('manage')
  await screen.findByText('legacy switchboard', { exact: true })
  expect(screen.queryByText('pendingHint')).toBeNull()
  expect(writes()).toEqual([{ method: 'POST', path: endpoint + '/reconcile', query: {}, body: { entityId, kinds: ['phone'] }, lock: undefined }])
  expect(guardPayload).toHaveBeenCalledWith(expect.objectContaining({ operation: 'reconcile', kind: 'phone' }))
  expect(onParentVersionChanged).toHaveBeenCalledWith({
    source: 'reconcile', previousEntityUpdatedAt: v1, entityUpdatedAt: v2, projection: { ...projection, phone: pendingPhone.value },
  })
})

it('keeps a view-only record readable and never exposes a write action or posts reconciliation', async () => {
  reply(required())
  mount(false)
  await screen.findByText('pendingHint')
  expect(screen.getByText(secondary.value)).toBeInTheDocument()
  expect(screen.queryByRole('button')).toBeNull()
  expect(guardPayload).not.toHaveBeenCalled()
  expect(requests.map(({ method }) => method)).toEqual(['GET'])
})

it('reconciles an Add only after submit and creates with the refreshed token when the pending primary identity is unchanged', async () => {
  const phone: ContactPointItem = { ...primary, kind: 'phone', id: 'phone', value: '+48600100200', normalizedValue: '+48600100200' }
  const pendingPhone = { ...pending(phone), value: '+48 600 100 200' }
  reply(list({ primaries: { email: stored(primary), phone: pendingPhone }, reconciliation: { email: 'reconciled', phone: 'required' } }))
  mount()
  await click('actions.add')
  fireEvent.change(screen.getByRole('combobox', { name: 'Kind' }), { target: { value: 'phone' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: '+48555100200' } })
  expect(writes()).toHaveLength(0)
  reply({ ...reconciliation, projection: { ...projection, phone: pendingPhone.value } })
  reply(list({ entityUpdatedAt: v2, primaries: { email: stored(primary), phone: stored(phone) } }))
  reply({ ...write, projectionChanged: [] })
  reply(list({ entityUpdatedAt: v3, primaries: { email: stored(primary), phone: stored(phone) } }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes().map(({ path, body }) => [path, body])).toEqual([
    [endpoint + '/reconcile', { entityId, kinds: ['phone'] }],
    [endpoint, { entityId, kind: 'phone', value: '+48555100200', type: null, isPrimary: false, entityUpdatedAt: v2 }],
  ])
  expect(onParentVersionChanged).toHaveBeenLastCalledWith({ source: 'write', entityUpdatedAt: v3, projectionChanged: [] })
})

it('shows the changed destination and keeps the Add draft until the user submits it again', async () => {
  const replacement = { ...secondary, isPrimary: true }
  reply(required())
  mount()
  await startCreate()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Primary' }))
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(list({ entityUpdatedAt: v2, primaries: { email: stored(replacement), phone: null } }))
  await click('Save')
  expect(await screen.findByText('review · ' + replacement.value)).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('new@example.com')
  expect(screen.getByRole('checkbox', { name: 'Primary' })).toBeChecked()
  expect(mockFormRejected).toHaveBeenCalledTimes(1)
  expect(writes()).toHaveLength(1)
  reply(write)
  reply(list({ entityUpdatedAt: v3 }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()[1]).toMatchObject({ method: 'POST', path: endpoint, body: { value: 'new@example.com', isPrimary: true, entityUpdatedAt: v2 } })
})

it('requires a successful refresh before writing again when the list GET after a late reconciliation fails', async () => {
  const replacement = { ...secondary, isPrimary: true }
  reply(list())
  mount()
  await startCreate()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Primary' }))
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply({ error: 'List failed' }, 500)
  await click('Save')
  await waitFor(() => expect(mockFormRejected).toHaveBeenCalledTimes(1))
  expect(writes().map(({ path }) => path)).toEqual([endpoint, endpoint + '/reconcile'])
  reply(list({ entityUpdatedAt: v2, primaries: { email: stored(replacement), phone: null } }))
  await click('Save')
  expect(await screen.findByText('review · ' + replacement.value)).toBeInTheDocument()
  expect(writes()).toHaveLength(2)
  expect(screen.getByRole('textbox')).toHaveValue('new@example.com')
  reply(write)
  reply(list({ entityUpdatedAt: v3 }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()[2]).toMatchObject({ method: 'POST', path: endpoint, body: { value: 'new@example.com', isPrimary: true, entityUpdatedAt: v2 } })
})

it.each([false, true])('caps reconciliation at one call when the write returns 409 (initially required %s)', async (initiallyRequired) => {
  reply(initiallyRequired ? required() : list())
  mount()
  await startCreate()
  if (initiallyRequired) { reply(reconciliation); reply(list({ entityUpdatedAt: v2 })) }
  reply(requiredError, 409)
  if (!initiallyRequired) reply(reconciliation)
  reply(list({ entityUpdatedAt: v2 }))
  await click('Save')
  expect(await screen.findByText('review · ' + primary.value)).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('new@example.com')
  expect(mockFormRejected).toHaveBeenCalledTimes(1)
  expect(writes().map(({ path }) => path)).toEqual(initiallyRequired ? [endpoint + '/reconcile', endpoint] : [endpoint, endpoint + '/reconcile'])
  expect(surfaceRecordConflict).not.toHaveBeenCalled()
})

it('closes an unchanged edit without sending a write or reconciling', async () => {
  reply(list({ items: [secondary], total: 1 }))
  mount()
  reply(list({ items: [secondary], total: 1 }))
  await click('edit')
  expect(await screen.findByRole('textbox')).toHaveValue(secondary.value)
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()).toEqual([])
  expect(onParentVersionChanged).not.toHaveBeenCalled()
})

it('refetches an off-page edit target by ID after reconciliation and uses its new row version and only the changed value', async () => {
  reply(required())
  mount()
  reply(reconciliation)
  reply(list({ items: [primary], entityUpdatedAt: v2 }))
  reply(list({ items: [{ ...secondary, updatedAt: v2 }], entityUpdatedAt: v2 }))
  await click('edit')
  const input = await screen.findByRole('textbox')
  expect(input).toHaveValue(secondary.value)
  expect(requests.at(-1)).toMatchObject({ method: 'GET', query: { entityId, id: secondary.id } })
  fireEvent.change(input, { target: { value: 'edited@example.com' } })
  reply(write)
  reply(list({ entityUpdatedAt: v3 }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()[1]).toEqual({
    method: 'PUT', path: endpoint, query: {}, body: { id: secondary.id, entityUpdatedAt: v2, value: 'edited@example.com' }, lock: v2,
  })
})

it.each(['gone', 'changed value', 'changed primary'])('stops editing a reconciled row when reloading reports %s', async (scenario) => {
  reply(required())
  mount()
  reply(reconciliation)
  const items = scenario === 'gone' ? [] : [scenario === 'changed value' ? { ...secondary, value: 'other@example.com' } : secondary]
  reply(list({ items, primaries: { email: stored(scenario === 'changed primary' ? secondary : primary), phone: null } }))
  if (scenario === 'gone') reply(list({ items: [] }))
  await click('edit')
  expect(await screen.findByText('rowChanged')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes().map(({ path }) => path)).toEqual([endpoint + '/reconcile'])
})

it('uses the off-page primary for a page-two promotion and guards it with both loaded versions', async () => {
  reply(list({ items: [primary], totalPages: 2 }))
  mount()
  reply(list({ items: [secondary], page: 2, totalPages: 2, entityUpdatedAt: v2 }))
  await click('Next page')
  await screen.findByText(secondary.value)
  expect(requests.at(-1)?.query).toEqual({ entityId, page: '2' })
  reply(write)
  reply(list({ items: [secondary], page: 2, totalPages: 2, entityUpdatedAt: v3 }))
  await click('make-primary')
  await waitFor(() => expect(onParentVersionChanged).toHaveBeenCalled())
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('confirm.makePrimary') }))
  expect(mockConfirm.mock.calls[0][0].text).toContain(primary.value)
  expect(mockConfirm.mock.calls[0][0].text).toContain(secondary.value)
  expect(writes()).toEqual([{
    method: 'PUT', path: endpoint, query: {}, body: { id: secondary.id, isPrimary: true, entityUpdatedAt: v2 }, lock: rowVersion,
  }])
})

it.each([
  ['changed in place', 'changed@example.com'],
  ['refreshed with a new version', null],
])('resolves a row action against the refreshed row after a failed post-reconcile list read when the row was %s', async (_scenario, changedValue) => {
  reply(required())
  mount()
  reply(reconciliation)
  reply({ error: 'Unavailable' }, 500)
  await click('manage')
  await waitFor(() => expect(flash).toHaveBeenCalledWith('saveError', 'error'))
  expect(screen.getByText(secondary.value)).toBeInTheDocument()
  const refreshed = { ...secondary, value: changedValue ?? secondary.value, updatedAt: v2 }
  reply(list({ entityUpdatedAt: v2, items: [refreshed] }))
  if (!changedValue) {
    reply({ id: secondary.id, updatedAt: v3, deletedAt: v3, entityUpdatedAt: v3, changedPoints: [], projectionChanged: [] })
    reply(list({ entityUpdatedAt: v3, items: [], total: 0 }))
  }
  await click('delete')
  if (changedValue) {
    expect(await screen.findByText('rowChanged')).toBeInTheDocument()
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(writes().map(({ method }) => method)).toEqual(['POST'])
    return
  }
  await screen.findByText('empty')
  expect(mockConfirm.mock.calls[0][0].text).toContain(secondary.value)
  expect(writes()[1]).toEqual({
    method: 'DELETE', path: endpoint, query: { id: secondary.id, entityUpdatedAt: v2 }, lock: v2, body: undefined,
  })
})

it('retries a failed initial load from the error state', async () => {
  reply({ error: 'Boom' }, 500)
  mount()
  expect(await screen.findByRole('alert')).toHaveTextContent('loadError')
  expect(screen.queryByText('actions.add')).toBeNull()
  reply(list({ items: [secondary], total: 1 }))
  await click('retry')
  expect(await screen.findByText(secondary.value)).toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(requests.map(({ method }) => method)).toEqual(['GET', 'GET'])
})

it('keeps the last list visible with a retry when the refresh after a successful write fails', async () => {
  reply(list({ items: [secondary], total: 1 }))
  mount()
  reply({ id: secondary.id, updatedAt: v3, deletedAt: v3, entityUpdatedAt: v3, changedPoints: [], projectionChanged: [] })
  reply({ code: 'ENCRYPTION_UNAVAILABLE', error: 'Unavailable' }, 503)
  await click('delete')
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable')
  expect(screen.getByText(secondary.value)).toBeInTheDocument()
  expect(onParentVersionChanged).toHaveBeenCalledWith(expect.objectContaining({ source: 'write', entityUpdatedAt: v3 }))
  reply(list({ items: [], total: 0, entityUpdatedAt: v3 }))
  await click('retry')
  await screen.findByText('empty')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(writes().map(({ method }) => method)).toEqual(['DELETE'])
})

it('confirms that deleting a primary clears its destination and sends the ID and parent version in the query', async () => {
  reply(list({ items: [primary] }))
  mount()
  mockConfirm.mockResolvedValueOnce(false)
  await click('delete')
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining('confirm.deletePrimary'), variant: 'destructive',
  }))
  expect(mockConfirm.mock.calls[0][0].text).toContain(primary.value)
  expect(writes()).toHaveLength(0)
  reply({ id: primary.id, updatedAt: v3, deletedAt: v3, entityUpdatedAt: v3, changedPoints: [], projectionChanged: ['email'] })
  reply(list({ items: [], total: 0, primaries: { email: null, phone: null }, entityUpdatedAt: v3 }))
  await click('delete')
  await screen.findByText('empty')
  expect(writes()).toEqual([{ method: 'DELETE', path: endpoint, query: { id: primary.id, entityUpdatedAt: v1 }, lock: rowVersion, body: undefined }])
})

it('reopens the confirmation with the current primary after a late reconciliation conflict and honors cancellation', async () => {
  const replacement: ContactPointItem = { ...primary, id: 'alternate', value: 'alternate@example.com', normalizedValue: 'alternate@example.com' }
  reply(list())
  mount()
  mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(list({ entityUpdatedAt: v2, items: [replacement, secondary], primaries: { email: stored(replacement), phone: null } }))
  await click('make-primary')
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2))
  const second = mockConfirm.mock.calls[1][0]
  expect([second.text, second.description].join(' ')).toContain('review')
  expect([second.text, second.description].join(' ')).toContain(replacement.value)
  expect(writes().map(({ method, path }) => [method, path])).toEqual([['PUT', endpoint], ['POST', endpoint + '/reconcile']])
  expect(onParentVersionChanged).toHaveBeenCalledTimes(1)
  expect(onParentVersionChanged).toHaveBeenCalledWith(expect.objectContaining({ source: 'reconcile' }))
})

it('reconciles once per confirmed attempt when a row action keeps meeting a reconciliation conflict', async () => {
  const replacement: ContactPointItem = { ...primary, id: 'alternate', value: 'alternate@example.com', normalizedValue: 'alternate@example.com' }
  const reconciled = list({ entityUpdatedAt: v2, items: [replacement, secondary], primaries: { email: stored(replacement), phone: null } })
  reply(list())
  mount()
  mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(reconciled)
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(reconciled)
  await click('make-primary')
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(3))
  expect(writes().map(({ method, path }) => [method, path])).toEqual([
    ['PUT', endpoint], ['POST', endpoint + '/reconcile'], ['PUT', endpoint], ['POST', endpoint + '/reconcile'],
  ])
  expect(writes()[2]).toMatchObject({ body: { id: secondary.id, entityUpdatedAt: v2, isPrimary: true } })
  expect([mockConfirm.mock.calls[2][0].text, mockConfirm.mock.calls[2][0].description].join(' ')).toContain('review')
})

it('shows the reconciliation message when the reconcile call itself reports that reconciliation is still required', async () => {
  reply(required())
  mount()
  await startCreate()
  reply(requiredError, 409)
  await click('Save')
  await within(screen.getByRole('dialog')).findByText('errors.reconciliationRequired')
  expect(mockFormRejected).toHaveBeenCalledTimes(1)
  expect(writes().map(({ path }) => path)).toEqual([endpoint + '/reconcile'])
})

it('keeps an edit draft when a late reconciliation demotes the edited row and resubmits it with the reloaded row version', async () => {
  const replacement: ContactPointItem = { ...primary, id: 'alternate', value: 'alternate@example.com', normalizedValue: 'alternate@example.com' }
  const demoted = { ...primary, isPrimary: false, updatedAt: v2 }
  reply(list({ items: [primary], total: 1 }))
  mount()
  await click('edit')
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited@example.com' } })
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(list({ entityUpdatedAt: v2, items: [demoted, replacement], primaries: { email: stored(replacement), phone: null } }))
  await click('Save')
  expect(await within(screen.getByRole('dialog')).findByText('review · ' + replacement.value)).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('edited@example.com')
  expect(screen.getByRole('checkbox', { name: 'Primary' })).toBeChecked()
  reply({ ...write, item: { ...primary, value: 'edited@example.com', updatedAt: v3 } })
  reply(list({ entityUpdatedAt: v3, items: [{ ...primary, value: 'edited@example.com', updatedAt: v3 }, { ...replacement, isPrimary: false }] }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()).toEqual([
    { method: 'PUT', path: endpoint, query: {}, body: { id: primary.id, entityUpdatedAt: v1, value: 'edited@example.com' }, lock: rowVersion },
    { method: 'POST', path: endpoint + '/reconcile', query: {}, body: { entityId, kinds: ['email'] }, lock: undefined },
    { method: 'PUT', path: endpoint, query: {}, body: { id: primary.id, entityUpdatedAt: v2, value: 'edited@example.com', isPrimary: true }, lock: v2 },
  ])
  expect(surfaceRecordConflict).not.toHaveBeenCalled()
})

it('reloads when the page reports a newer parent version, so a later write carries it instead of meeting a false conflict', async () => {
  const section = (parentVersion: string) => <ContactPointsSection entityId={entityId} parentKind="company" canManage parentVersion={parentVersion}
    onParentVersionChanged={onParentVersionChanged} runGuardedMutation={runGuardedMutation} t={t} />
  const reads = () => requests.filter(({ method }) => method === 'GET')
  reply(list())
  const { rerender } = render(section(v1))
  await screen.findByText(secondary.value)
  reply(list({ entityUpdatedAt: v2 }))
  rerender(section(v2))
  await waitFor(() => expect(reads()).toHaveLength(2))
  reply(write)
  reply(list({ entityUpdatedAt: v3 }))
  await click('make-primary')
  await waitFor(() => expect(onParentVersionChanged).toHaveBeenCalledWith(expect.objectContaining({ entityUpdatedAt: v3 })))
  rerender(section(v3))
  await act(async () => {})
  expect(writes()).toEqual([{ method: 'PUT', path: endpoint, query: {}, body: { id: secondary.id, isPrimary: true, entityUpdatedAt: v2 }, lock: rowVersion }])
  expect(reads()).toHaveLength(3)
})

it('offers a section-only refresh for a row-action conflict, and the retry writes with the reloaded versions', async () => {
  reply(list())
  mount()
  reply({ code: 'optimistic_lock_conflict', error: 'Conflict' }, 409)
  await click('make-primary')
  await waitFor(() => expect(surfaceRecordConflict).toHaveBeenCalledTimes(1))
  const [failure, translate, options] = jest.mocked(surfaceRecordConflict).mock.calls[0]
  expect(failure).toMatchObject({ status: 409 })
  expect(translate).toBe(t)
  reply(list({ entityUpdatedAt: v2, items: [primary, { ...secondary, updatedAt: v2 }] }))
  act(() => options!.onRefresh!())
  await waitFor(() => expect(requests.filter(({ method }) => method === 'GET')).toHaveLength(2))
  reply(write)
  reply(list({ entityUpdatedAt: v3 }))
  await click('make-primary')
  await waitFor(() => expect(writes()).toHaveLength(2))
  expect(writes()[1]).toEqual({ method: 'PUT', path: endpoint, query: {}, body: { id: secondary.id, isPrimary: true, entityUpdatedAt: v2 }, lock: v2 })
})

it('reloads and re-targets an open edit after a conflict so resubmitting the draft uses the current versions', async () => {
  reply(list({ items: [primary], total: 1 }))
  mount()
  await click('edit')
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited@example.com' } })
  reply({ code: 'optimistic_lock_conflict', error: 'Conflict' }, 409)
  reply(list({ items: [{ ...primary, updatedAt: v2 }], total: 1, entityUpdatedAt: v2 }))
  await click('Save')
  await waitFor(() => expect(mockFormRejected).toHaveBeenCalledWith(expect.objectContaining({ status: 409 })))
  expect(surfaceRecordConflict).not.toHaveBeenCalled()
  expect(screen.getByRole('textbox')).toHaveValue('edited@example.com')
  reply({ ...write, item: { ...primary, value: 'edited@example.com', updatedAt: v3 } })
  reply(list({ entityUpdatedAt: v3, items: [{ ...primary, value: 'edited@example.com', updatedAt: v3 }], total: 1 }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()).toEqual([
    { method: 'PUT', path: endpoint, query: {}, body: { id: primary.id, entityUpdatedAt: v1, value: 'edited@example.com' }, lock: rowVersion },
    { method: 'PUT', path: endpoint, query: {}, body: { id: primary.id, entityUpdatedAt: v2, value: 'edited@example.com' }, lock: v2 },
  ])
})

it('keeps a late primary change unreviewed when the off-page edit target lookup fails and presents it before the next PUT', async () => {
  const replacement: ContactPointItem = { ...primary, id: 'alternate', value: 'alternate@example.com', normalizedValue: 'alternate@example.com' }
  const moved = list({ entityUpdatedAt: v2, items: [replacement], primaries: { email: stored(replacement), phone: null } })
  reply(list({ items: [secondary], total: 1 }))
  mount()
  await click('edit')
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited@example.com' } })
  reply(requiredError, 409)
  reply({ ...reconciliation, projection: { ...projection, email: replacement.value } })
  reply(moved)
  reply({ error: 'Unavailable' }, 500)
  await click('Save')
  expect(await within(screen.getByRole('dialog')).findByText('saveError')).toBeInTheDocument()
  reply(list({ ...moved, items: [{ ...secondary, updatedAt: v2 }] }))
  await click('Save')
  expect(await within(screen.getByRole('dialog')).findByText('review · ' + replacement.value)).toBeInTheDocument()
  expect(writes().map(({ method }) => method)).toEqual(['PUT', 'POST'])
  reply({ ...write, item: { ...secondary, value: 'edited@example.com', updatedAt: v3 } })
  reply(list({ ...moved, entityUpdatedAt: v3 }))
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()[2]).toEqual({
    method: 'PUT', path: endpoint, query: {}, body: { id: secondary.id, entityUpdatedAt: v2, value: 'edited@example.com' }, lock: v2,
  })
})

it.each(['gone', 'changed value', 'not found'])('closes an edit with the changed-row notice when its target is %s after a late conflict', async (scenario) => {
  reply(list({ items: [primary], total: 1 }))
  mount()
  await click('edit')
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited@example.com' } })
  if (scenario === 'not found') {
    reply({ error: 'Contact record not found.' }, 404)
  } else {
    reply(requiredError, 409)
    reply(reconciliation)
    reply(list({ entityUpdatedAt: v2, items: scenario === 'gone' ? [] : [{ ...primary, value: 'other@example.com', updatedAt: v2 }] }))
    if (scenario === 'gone') reply(list({ entityUpdatedAt: v2, items: [] }))
  }
  reply(list({ entityUpdatedAt: v2, items: [], total: 0, primaries: { email: null, phone: null } }))
  await click('Save')
  expect(await screen.findByText('rowChanged')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  await screen.findByText('empty')
  expect(mockFormRejected).not.toHaveBeenCalled()
  expect(writes().map(({ method }) => method)).toEqual(scenario === 'not found' ? ['PUT'] : ['PUT', 'POST'])
  expect(flash).not.toHaveBeenCalled()
})

it.each([
  [404, 'rowChanged'],
  [423, 'Guard rejected this update'],
] as const)('ends a confirmed delete answered with %s instead of asking again', async (status, surface) => {
  reply(list({ items: [primary] }))
  mount()
  mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  reply({ code: status === 423 ? 'record_locked' : undefined, error: 'Guard rejected this update' }, status)
  if (status === 404) reply(list({ items: [], total: 0, primaries: { email: null, phone: null } }))
  await click('delete')
  if (status === 404) {
    expect(await screen.findByText(surface)).toBeInTheDocument()
    await screen.findByText('empty')
    expect(flash).not.toHaveBeenCalled()
  } else {
    await waitFor(() => expect(flash).toHaveBeenCalledWith(surface, 'error'))
  }
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(writes().map(({ method }) => method)).toEqual(['DELETE'])
  expect(requests.filter(({ method }) => method === 'GET')).toHaveLength(status === 404 ? 2 : 1)
})

it.each([
  [409, 'optimistic_lock_conflict', 'conflict'],
  [409, 'record_lock_conflict', 'conflict'],
  [409, 'CONTACT_POINT_DUPLICATE', 'value · errors.duplicate'],
  [409, 'CONTACT_POINT_TARGET_MISMATCH', 'errors.targetMismatch'],
  [422, 'CONTACT_POINT_LIMIT', 'errors.limit'],
  [423, 'record_locked', 'flash'],
  [422, 'custom-guard', 'flash'],
  [422, 'field-errors', 'value · Invalid address'],
  [500, 'CONTACT_POINT_UNREADABLE', 'errors.unreadable'],
  [503, 'ENCRYPTION_UNAVAILABLE', 'unavailable'],
] as const)('handles HTTP %s %s and keeps entered values', async (status, code, surface) => {
  reply(list())
  mount()
  await startCreate()
  reply({ code, error: 'Guard rejected this update', ...(code === 'field-errors' && { fieldErrors: { value: 'Invalid address' } }) }, status)
  await click('Save')
  if (surface === 'conflict') {
    await waitFor(() => expect(mockFormRejected).toHaveBeenCalledWith(expect.objectContaining({ status, body: expect.objectContaining({ code }) })))
    expect(surfaceRecordConflict).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalled()
  } else if (surface === 'flash') {
    await screen.findByText('Guard rejected this update')
    expect(mockFormRejected).toHaveBeenCalledWith(expect.objectContaining({ message: 'Guard rejected this update' }))
  } else if (status >= 500) {
    expect(await screen.findByRole('alert')).toHaveTextContent(surface)
  } else {
    await within(screen.getByRole('dialog')).findByText(surface)
    expect(mockFormRejected).toHaveBeenCalledTimes(1)
  }
  expect(screen.getByRole('textbox')).toHaveValue('new@example.com')
  expect(writes()).toHaveLength(1)
  expect(onParentVersionChanged).not.toHaveBeenCalled()
})
