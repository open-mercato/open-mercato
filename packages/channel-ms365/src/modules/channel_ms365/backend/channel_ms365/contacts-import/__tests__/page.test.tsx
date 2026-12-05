/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { flexRender } from '@tanstack/react-table'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import ContactsImportPage from '../page'
import { ContactsImportApiError } from '../api'
import type { ContactCandidate, ContactsImportStatus } from '../types'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'

type ApiResponse = { ok: boolean; status: number; result: unknown }
type CellContext = { row: { original: unknown } }
type MockColumn = { id: string; header?: string | (() => React.ReactNode); cell: (ctx: CellContext) => React.ReactNode }

const mockApiCall = jest.fn<Promise<ApiResponse>, [string, RequestInit?]>()
const mockRunMutation = jest.fn()
const mockConfirm = jest.fn<Promise<boolean>, [unknown]>()
const mockRenderedColumns: MockColumn[][] = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, init?: RequestInit) => mockApiCall(path, init),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation, retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))

let mockScopeVersion = 0

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ columns, data }: { columns: MockColumn[]; data: Array<{ id: string }> }) => {
    mockRenderedColumns.push(columns)
    return (
      <table>
        <thead>
          <tr>{columns.map((column) => <th key={column.id}>{flexRender(column.header, {})}</th>)}</tr>
        </thead>
        <tbody>
          {data.map((row) => (
            <tr key={row.id} data-testid={`row-${row.id}`}>
              {columns.map((column) => <td key={column.id}>{flexRender(column.cell, { row: { original: row } })}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
}))

type MockLiveProps = {
  progressJobId: string | null
  onRefetch: (reason: 'terminal' | 'stale' | 'disappeared') => void
  onJobChange: (job: unknown) => void
}
let mockLiveProps: MockLiveProps | null = null
jest.mock('../LiveImportProgress', () => ({
  LiveImportProgress: (props: MockLiveProps) => {
    mockLiveProps = props
    return null
  },
}))
jest.mock('../ChooseCompanyDialog', () => ({ ChooseCompanyDialog: () => null }))
jest.mock('../ContactsImportGate', () => ({
  ContactsImportGate: ({ gate }: { gate: { kind: string } }) => <div data-testid="gate">{gate.kind}</div>,
}))

function contact(overrides: Partial<ContactCandidate>): ContactCandidate {
  return {
    contactId: 'contact-new',
    displayName: 'Ada Lovelace',
    givenName: 'Ada',
    surname: 'Lovelace',
    emails: ['ada@acme.test'],
    phone: null,
    companyName: null,
    jobTitle: null,
    state: 'new',
    needsName: false,
    existingPeople: [],
    importedPersonEntityId: null,
    pendingLink: false,
    company: { type: 'none', reason: 'free_mail' },
    ...overrides,
  }
}

function status(overrides: Partial<ContactsImportStatus> = {}): ContactsImportStatus {
  return {
    channel: { id: 'channel-1', email: 'me@acme.test', status: 'connected' },
    contactsImportEnabled: true,
    scopeGranted: true,
    crmAvailable: true,
    canViewCrm: true,
    canImport: true,
    canCreateCompanies: true,
    canViewProgress: true,
    canConfigure: false,
    latestImport: null,
    gate: null,
    ...overrides,
  }
}

function ok(result: unknown): ApiResponse {
  return { ok: true, status: 200, result }
}

type Routes = {
  status: ContactsImportStatus
  pages?: Record<string, { items: ContactCandidate[]; hasMore: boolean; nextCursor: string | null }>
  importRecord?: unknown
}

function installRoutes(routes: Routes) {
  mockApiCall.mockImplementation(async (path: string) => {
    if (path === '/api/channel_ms365/contacts/status') return ok(routes.status)
    if (path.startsWith('/api/channel_ms365/contacts?')) {
      const cursor = new URL(path, 'http://localhost').searchParams.get('cursor') ?? 'first'
      const page = routes.pages?.[cursor] ?? { items: [], hasMore: false, nextCursor: null }
      return ok({ ...page, pageSize: 50 })
    }
    if (path.startsWith('/api/channel_ms365/contacts/imports/')) return ok(routes.importRecord)
    return { ok: false, status: 404, result: { error: 'not found' } }
  })
}

function runningImport(overrides: Record<string, unknown> = {}) {
  return {
    id: 'import-1',
    status: 'running',
    effectiveStatus: 'running',
    itemCount: 1,
    createdCount: 0,
    skippedCount: 0,
    failedCount: 0,
    errorCode: null,
    effectiveErrorCode: null,
    progressJobId: 'job-1',
    createdAt: null,
    updatedAt: null,
    completedAt: null,
    results: [],
    ...overrides,
  }
}

const RECENT = () => new Date(Date.now() - 60_000).toISOString()

function latest(overrides: Partial<NonNullable<ContactsImportStatus['latestImport']>> = {}): NonNullable<ContactsImportStatus['latestImport']> {
  return { id: 'import-1', progressJobId: 'job-1', effectiveStatus: 'running', updatedAt: RECENT(), ...overrides }
}

async function selectAndImport() {
  fireEvent.click(await screen.findByTestId('contacts-import-select-contact-new'))
  await waitFor(() => expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('1 selected'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Import 1 contacts/ })) })
}

function contactsCalls(): string[] {
  return mockApiCall.mock.calls
    .map(([path]) => path)
    .filter((path) => path.startsWith('/api/channel_ms365/contacts?'))
}

function importCalls(): string[] {
  return mockApiCall.mock.calls
    .map(([path]) => path)
    .filter((path) => path.startsWith('/api/channel_ms365/contacts/imports/'))
}

describe('ContactsImportPage', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockRunMutation.mockReset()
    mockConfirm.mockReset()
    mockConfirm.mockResolvedValue(true)
    mockRenderedColumns.length = 0
    jest.mocked(reportTelemetryError).mockClear()
    jest.mocked(flash).mockClear()
    mockScopeVersion = 0
    mockLiveProps = null
  })

  it('only lets importable rows be selected and unlocks unnamed contacts once a name is entered', async () => {
    installRoutes({
      status: status(),
      pages: {
        first: {
          items: [
            contact({ contactId: 'contact-new' }),
            contact({
              contactId: 'contact-existing',
              state: 'existing',
              existingPeople: [{ entityId: 'person-1', displayName: 'Ada', email: 'ada@acme.test' }],
            }),
            contact({ contactId: 'contact-unnamed', displayName: null, givenName: null, surname: null, needsName: true }),
          ],
          hasMore: false,
          nextCursor: null,
        },
      },
    })

    renderWithProviders(<ContactsImportPage />)

    const selectNew = await screen.findByTestId('contacts-import-select-contact-new')
    expect(selectNew).toBeEnabled()
    expect(screen.getByTestId('contacts-import-select-contact-existing')).toBeDisabled()
    const selectUnnamed = screen.getByTestId('contacts-import-select-contact-unnamed')
    expect(selectUnnamed).toBeDisabled()

    fireEvent.click(selectNew)
    await waitFor(() => expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('1 selected'))

    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Grace' } })
    expect(screen.getByTestId('contacts-import-select-contact-unnamed')).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Hopper' } })
    await waitFor(() => expect(screen.getByTestId('contacts-import-select-contact-unnamed')).toBeEnabled())
  })

  it('keeps focus in the name and company inputs while typing and keeps the columns stable', async () => {
    const user = userEvent.setup()
    installRoutes({
      status: status(),
      pages: {
        first: {
          items: [
            contact({
              contactId: 'contact-unnamed',
              displayName: null,
              givenName: null,
              surname: null,
              needsName: true,
              emails: ['grace@navy.test'],
              company: { type: 'new', domain: 'navy.test', suggestedName: 'Navy' },
            }),
          ],
          hasMore: false,
          nextCursor: null,
        },
      },
    })

    renderWithProviders(<ContactsImportPage />)

    const firstName = await screen.findByLabelText('First name')
    const columnsBeforeTyping = mockRenderedColumns.at(-1)
    await user.click(firstName)
    await user.keyboard('Grace')
    expect(screen.getByLabelText('First name')).toBe(firstName)
    expect(firstName).toHaveFocus()
    expect(firstName).toHaveValue('Grace')

    const companyName = screen.getByLabelText('Name of the new company for grace@navy.test')
    await user.clear(companyName)
    await user.type(companyName, 'Fleet')
    expect(companyName).toHaveFocus()
    expect(companyName).toHaveValue('Fleet')

    expect(mockRenderedColumns.at(-1)).toBe(columnsBeforeTyping)
  })

  it('updates the page checkbox without replacing the header', async () => {
    installRoutes({
      status: status(),
      pages: {
        first: {
          items: [contact({ contactId: 'contact-1' }), contact({ contactId: 'contact-2' })],
          hasMore: false,
          nextCursor: null,
        },
      },
    })

    renderWithProviders(<ContactsImportPage />)

    const pageCheckbox = await screen.findByRole('checkbox', { name: 'Select all importable contacts on this page' })
    await waitFor(() => expect(pageCheckbox).toBeEnabled())
    fireEvent.click(screen.getByTestId('contacts-import-select-contact-1'))
    await waitFor(() => expect(pageCheckbox).toHaveAttribute('data-state', 'indeterminate'))

    fireEvent.click(pageCheckbox)
    await waitFor(() => expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('2 selected'))
    expect(screen.getByRole('checkbox', { name: 'Select all importable contacts on this page' })).toBe(pageCheckbox)
    expect(pageCheckbox).toHaveAttribute('data-state', 'checked')
  })

  it('disables every row when the user cannot import', async () => {
    installRoutes({
      status: status({ canImport: false }),
      pages: { first: { items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null } },
    })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('contacts-import-select-contact-new')).toBeDisabled()
  })

  it('pages through contacts with the cursor returned by the API', async () => {
    installRoutes({
      status: status(),
      pages: {
        first: { items: [contact({ contactId: 'contact-1' })], hasMore: true, nextCursor: 'cursor-2' },
        'cursor-2': { items: [contact({ contactId: 'contact-2' })], hasMore: false, nextCursor: null },
      },
    })

    renderWithProviders(<ContactsImportPage />)

    await screen.findByTestId('row-contact-1')
    const next = screen.getByRole('button', { name: /Next/ })
    const previous = screen.getByRole('button', { name: /Previous/ })
    expect(previous).toBeDisabled()
    await waitFor(() => expect(next).toBeEnabled())

    fireEvent.click(next)
    await screen.findByTestId('row-contact-2')
    expect(screen.getByTestId('contacts-import-page-number')).toHaveTextContent('Page 2')
    expect(contactsCalls().at(-1)).toContain('cursor=cursor-2')
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
    await screen.findByTestId('row-contact-1')
    expect(screen.getByTestId('contacts-import-page-number')).toHaveTextContent('Page 1')
    expect(contactsCalls().at(-1)).not.toContain('cursor=')
  })

  it('re-fetches the active import on mount and when the tab becomes visible again', async () => {
    installRoutes({
      status: status({
        canViewProgress: false,
        latestImport: latest(),
      }),
      importRecord: runningImport({ itemCount: 2 }),
    })

    renderWithProviders(<ContactsImportPage />)

    await waitFor(() => expect(importCalls()).toEqual(['/api/channel_ms365/contacts/imports/import-1']))
    expect(await screen.findByText('Import in progress')).toBeInTheDocument()

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(importCalls()).toHaveLength(2))
  })

  it('drops the tracked import of the previous organization when the organization changes', async () => {
    const activeImport = runningImport({ itemCount: 2 })
    installRoutes({
      status: status({
        canViewProgress: false,
        latestImport: latest(),
      }),
      importRecord: activeImport,
    })

    const { rerender } = renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('contacts-import-active')).toBeInTheDocument()

    installRoutes({ status: status({ latestImport: null }), importRecord: activeImport })
    mockScopeVersion = 1
    rerender(<ContactsImportPage />)

    await waitFor(() => expect(screen.queryByTestId('contacts-import-active')).not.toBeInTheDocument())
    expect(screen.queryByTestId('contacts-import-result')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel import' })).not.toBeInTheDocument()
    expect(importCalls()).toEqual(['/api/channel_ms365/contacts/imports/import-1'])
  })

  describe('starting an import', () => {
    const newContactPage = { first: { items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null } }

    it('reports an unexpected submit failure and shows the generic error', async () => {
      installRoutes({ status: status(), pages: newContactPage })
      const failure = new TypeError('Failed to fetch')
      mockRunMutation.mockRejectedValue(failure)

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      await waitFor(() => expect(flash).toHaveBeenCalledWith('Something went wrong. Try again.', 'error'))
      expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
        module: 'channel_ms365',
        code: 'channel_ms365.contacts_import_ui_failed',
        attributes: { operation: 'import_start' },
      })
    })

    it('shows the mutation-guard block message without reporting it', async () => {
      installRoutes({ status: status(), pages: newContactPage })
      mockRunMutation.mockRejectedValue(new Error('Blocked by the record lock'))

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      await waitFor(() => expect(flash).toHaveBeenCalledWith('Blocked by the record lock', 'error'))
      expect(reportTelemetryError).not.toHaveBeenCalled()
    })

    it('shows the forbidden label when the server answers 403', async () => {
      installRoutes({ status: status(), pages: newContactPage })
      mockRunMutation.mockRejectedValue(new ForbiddenError())

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      await waitFor(() => expect(flash).toHaveBeenCalledWith('You do not have permission to do this.', 'error'))
      expect(reportTelemetryError).not.toHaveBeenCalled()
    })

    it('attaches to the already running import on import_in_progress and keeps the selection', async () => {
      const routes: Routes = { status: status(), pages: newContactPage, importRecord: runningImport() }
      installRoutes(routes)
      mockRunMutation.mockImplementation(async () => {
        routes.status = status({ latestImport: latest() })
        throw new ContactsImportApiError(409, { error: 'conflict', code: 'import_in_progress' })
      })

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      expect(await screen.findByTestId('contacts-import-active')).toBeInTheDocument()
      expect(flash).toHaveBeenCalledWith('You already have an import in progress. Wait for it to finish or cancel it.', 'error')
      expect(importCalls()).toEqual(['/api/channel_ms365/contacts/imports/import-1'])
      expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('1 selected')
      expect(reportTelemetryError).not.toHaveBeenCalled()
    })

    it('forgets the items of its own earlier import when import_in_progress attaches another import', async () => {
      const duplicateResult = { index: 0, outcome: 'failed', code: 'possible_duplicate' }
      const records: Record<string, unknown> = {
        'import-1': runningImport({ status: 'completed', effectiveStatus: 'completed', progressJobId: null, createdCount: 1, results: [{ index: 0, outcome: 'created', personEntityId: 'person-1' }] }),
        'import-2': runningImport({ id: 'import-2', status: 'completed', effectiveStatus: 'completed', progressJobId: null, failedCount: 1, results: [duplicateResult] }),
      }
      let currentStatus = status({ canViewProgress: false })
      mockApiCall.mockImplementation(async (path: string) => {
        if (path === '/api/channel_ms365/contacts/status') return ok(currentStatus)
        if (path.startsWith('/api/channel_ms365/contacts?')) return ok({ ...newContactPage.first, pageSize: 50 })
        const importId = path.split('/').at(-1) ?? ''
        return ok(records[importId])
      })
      mockRunMutation.mockResolvedValueOnce({ importId: 'import-1', progressJobId: null })
      mockRunMutation.mockImplementationOnce(async () => {
        currentStatus = status({ canViewProgress: false, latestImport: latest({ id: 'import-2', progressJobId: null }) })
        throw new ContactsImportApiError(409, { error: 'conflict', code: 'import_in_progress' })
      })

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Refresh status/ })) })
      expect(await screen.findByTestId('contacts-import-result')).toHaveTextContent('Ada Lovelace')

      await selectAndImport()

      await waitFor(() => expect(importCalls()).toContain('/api/channel_ms365/contacts/imports/import-2'))
      const result = await screen.findByTestId('contacts-import-result')
      await waitFor(() => expect(result).toHaveTextContent('Contact 1'))
      expect(result).not.toHaveTextContent('Ada Lovelace')
      expect(screen.queryByRole('button', { name: /Import anyway/ })).not.toBeInTheDocument()
    })

    it('does not submit when the organization changed while the confirmation was open', async () => {
      installRoutes({ status: status(), pages: newContactPage })
      let resolveConfirm: (value: boolean) => void = () => {}
      mockConfirm.mockImplementation(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve }))

      const { rerender } = renderWithProviders(<ContactsImportPage />)
      await selectAndImport()
      await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))

      mockScopeVersion = 1
      rerender(<ContactsImportPage />)
      await act(async () => { resolveConfirm(true) })

      expect(mockRunMutation).not.toHaveBeenCalled()
    })

    it('does not attach an import whose request finished after the organization changed', async () => {
      installRoutes({ status: status(), pages: newContactPage, importRecord: runningImport() })
      let resolveCreated: (value: { importId: string; progressJobId: string }) => void = () => {}
      mockRunMutation.mockImplementation(() => new Promise((resolve) => { resolveCreated = resolve }))

      const { rerender } = renderWithProviders(<ContactsImportPage />)
      await selectAndImport()
      await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))

      mockScopeVersion = 1
      rerender(<ContactsImportPage />)
      await screen.findByTestId('contacts-import-select-contact-new')
      await act(async () => { resolveCreated({ importId: 'import-1', progressJobId: 'job-1' }) })

      expect(screen.queryByTestId('contacts-import-active')).not.toBeInTheDocument()
      expect(flash).not.toHaveBeenCalledWith('Import started for 1 contacts.', 'info')
    })
  })

  it('keeps a completed import when an older running response arrives late', async () => {
    const pending: Array<(response: ApiResponse) => void> = []
    mockApiCall.mockImplementation((path: string) => {
      if (path === '/api/channel_ms365/contacts/status') {
        return Promise.resolve(ok(status({
          canViewProgress: false,
          latestImport: latest({ progressJobId: null }),
        })))
      }
      if (path.startsWith('/api/channel_ms365/contacts?')) return Promise.resolve(ok({ items: [], hasMore: false, nextCursor: null, pageSize: 50 }))
      return new Promise<ApiResponse>((resolve) => { pending.push(resolve) })
    })

    renderWithProviders(<ContactsImportPage />)
    await waitFor(() => expect(pending).toHaveLength(1))

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(pending).toHaveLength(2))

    await act(async () => { pending[1](ok(runningImport({ status: 'completed', effectiveStatus: 'completed', createdCount: 1 }))) })
    expect(await screen.findByTestId('contacts-import-result')).toBeInTheDocument()
    expect(flash).toHaveBeenCalledWith('Completed: 1 imported, 0 skipped, 0 failed', 'success')

    await act(async () => { pending[0](ok(runningImport())) })

    expect(screen.getByTestId('contacts-import-result')).toBeInTheDocument()
    expect(screen.queryByTestId('contacts-import-active')).not.toBeInTheDocument()
  })

  describe('a lost progress job', () => {
    afterEach(() => { jest.useRealTimers() })

    it('re-reads once after the server\'s recheckAfterMs when the job disappears and the import is still running', async () => {
      installRoutes({
        status: status({ latestImport: latest() }),
        importRecord: runningImport({ recheckAfterMs: 42_000 }),
      })
      renderWithProviders(<ContactsImportPage />)
      await waitFor(() => expect(importCalls()).toHaveLength(1))
      await waitFor(() => expect(mockLiveProps).not.toBeNull())
      expect(screen.queryByRole('button', { name: /Refresh status/ })).not.toBeInTheDocument()

      jest.useFakeTimers()
      await act(async () => { mockLiveProps?.onRefetch('disappeared') })
      await waitFor(() => expect(importCalls()).toHaveLength(2))
      expect(await screen.findByRole('button', { name: /Refresh status/ })).toBeInTheDocument()

      await act(async () => { jest.advanceTimersByTime(41_999) })
      expect(importCalls()).toHaveLength(2)
      await act(async () => { jest.advanceTimersByTime(1) })
      await waitFor(() => expect(importCalls()).toHaveLength(3))

      await act(async () => { mockLiveProps?.onRefetch('stale') })
      await waitFor(() => expect(importCalls()).toHaveLength(4))
      await act(async () => { jest.advanceTimersByTime(10 * 60 * 1000) })
      expect(importCalls()).toHaveLength(4)
    })

    it('schedules no re-read when the read shows the import finished', async () => {
      const routes = {
        status: status({ latestImport: latest() }),
        importRecord: runningImport({ recheckAfterMs: 1_000 }) as unknown,
      }
      installRoutes(routes)
      renderWithProviders(<ContactsImportPage />)
      await waitFor(() => expect(mockLiveProps).not.toBeNull())
      routes.importRecord = runningImport({ status: 'completed', effectiveStatus: 'completed', createdCount: 1 })
      jest.useFakeTimers()
      await act(async () => { mockLiveProps?.onRefetch('disappeared') })
      await waitFor(() => expect(importCalls()).toHaveLength(2))
      await act(async () => { jest.advanceTimersByTime(60_000) })
      expect(importCalls()).toHaveLength(2)
    })
  })

  describe('the queued Alert', () => {
    it('follows the import row status, not the progress job meta', async () => {
      installRoutes({
        status: status({ latestImport: latest({ effectiveStatus: 'queued' }) }),
        importRecord: runningImport({ status: 'queued', effectiveStatus: 'queued' }),
      })
      renderWithProviders(<ContactsImportPage />)
      expect(await screen.findByText('Import queued')).toBeInTheDocument()

      await act(async () => {
        mockLiveProps?.onJobChange({ id: 'job-1', status: 'pending', meta: { phase: 'importing' } })
      })
      expect(screen.getByText('Import queued')).toBeInTheDocument()

      await act(async () => {
        mockLiveProps?.onJobChange({ id: 'job-1', status: 'failed', errorMessage: 'Job stale: never started', meta: {} })
      })
      expect(screen.getByText('Import queued')).toBeInTheDocument()

      await act(async () => {
        mockLiveProps?.onJobChange({ id: 'job-1', status: 'running', meta: { phase: 'queued' } })
      })
      expect(await screen.findByText('Import in progress')).toBeInTheDocument()
    })

    it('does not show Import queued for a running import whose job still carries phase queued', async () => {
      installRoutes({
        status: status({ latestImport: latest() }),
        importRecord: runningImport(),
      })
      renderWithProviders(<ContactsImportPage />)
      await waitFor(() => expect(mockLiveProps).not.toBeNull())
      await act(async () => {
        mockLiveProps?.onJobChange({ id: 'job-1', status: 'pending', meta: { phase: 'queued' } })
      })
      expect(await screen.findByText('Import in progress')).toBeInTheDocument()
      expect(screen.queryByText('Import queued')).not.toBeInTheDocument()
    })
  })

  it('offers a manual status refresh when the active import has no progress job', async () => {
    installRoutes({
      status: status({
        canViewProgress: true,
        latestImport: latest({ progressJobId: null }),
      }),
      importRecord: runningImport({ progressJobId: null }),
    })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByRole('button', { name: /Refresh status/ })).toBeInTheDocument()
  })

  it('renders the status gate instead of the table', async () => {
    installRoutes({ status: status({ channel: null, gate: { code: 'channel_not_connected' } }) })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('gate')).toHaveTextContent('channel_not_connected')
    expect(contactsCalls()).toHaveLength(0)
  })
  describe('re-attaching through latestImport', () => {
    const finishedImport = (overrides: Record<string, unknown> = {}) => runningImport({
      status: 'completed',
      effectiveStatus: 'completed',
      progressJobId: null,
      createdCount: 1,
      results: [{ index: 0, outcome: 'created', personEntityId: 'person-1' }],
      ...overrides,
    })

    it('opens the result panel of a recent finished import without a completion flash', async () => {
      installRoutes({
        status: status({ latestImport: latest({ effectiveStatus: 'completed', progressJobId: null }) }),
        importRecord: finishedImport(),
      })

      renderWithProviders(<ContactsImportPage />)

      const result = await screen.findByTestId('contacts-import-result')
      expect(result).toHaveTextContent('Contact 1')
      expect(importCalls()).toEqual(['/api/channel_ms365/contacts/imports/import-1'])
      expect(flash).not.toHaveBeenCalled()
      expect(screen.queryByTestId('contacts-import-last-import')).not.toBeInTheDocument()
    })

    it('shows only a Last import link for a finished import older than 24 hours', async () => {
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      installRoutes({
        status: status({ latestImport: latest({ effectiveStatus: 'cancelled', progressJobId: null, updatedAt: old }) }),
        importRecord: finishedImport({ status: 'cancelled', effectiveStatus: 'cancelled' }),
      })

      renderWithProviders(<ContactsImportPage />)

      const link = await screen.findByTestId('contacts-import-last-import')
      expect(link).toHaveTextContent('Last import: Cancelled')
      expect(importCalls()).toEqual([])
      expect(screen.queryByTestId('contacts-import-result')).not.toBeInTheDocument()

      await act(async () => { fireEvent.click(link) })

      expect(await screen.findByTestId('contacts-import-result')).toBeInTheDocument()
      expect(screen.queryByTestId('contacts-import-last-import')).not.toBeInTheDocument()
      expect(flash).not.toHaveBeenCalled()
    })

    it('never reads or writes an importId URL parameter', async () => {
      window.history.replaceState(null, '', '/?importId=11111111-2222-4333-8444-555555555555')
      const replaceState = jest.spyOn(window.history, 'replaceState')
      installRoutes({
        status: status(),
        pages: { first: { items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null } },
        importRecord: runningImport(),
      })
      mockRunMutation.mockResolvedValue({ importId: 'import-1', progressJobId: 'job-1' })

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      expect(await screen.findByTestId('contacts-import-active')).toBeInTheDocument()
      expect(importCalls()).toEqual([])
      expect(replaceState).not.toHaveBeenCalled()
      replaceState.mockRestore()
      window.history.replaceState(null, '', '/')
    })
  })

  describe('pendingLink rows', () => {
    const pendingContact = contact({
      contactId: 'contact-pending',
      state: 'existing',
      pendingLink: true,
      existingPeople: [{ entityId: 'person-1', displayName: 'Ada', email: 'ada@acme.test' }],
    })

    it('lets an existing pendingLink row be imported anyway with confirmNoDuplicate', async () => {
      installRoutes({
        status: status(),
        pages: { first: { items: [pendingContact], hasMore: false, nextCursor: null } },
        importRecord: runningImport(),
      })
      mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
      mockApiCall.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/api/channel_ms365/contacts/status') return ok(status())
        if (path.startsWith('/api/channel_ms365/contacts?')) return ok({ items: [pendingContact], hasMore: false, nextCursor: null, pageSize: 50 })
        if (path === '/api/channel_ms365/contacts/imports' && init?.method === 'POST') return { ok: true, status: 202, result: { importId: 'import-1', progressJobId: 'job-1' } }
        return ok(runningImport())
      })

      renderWithProviders(<ContactsImportPage />)

      const select = await screen.findByTestId('contacts-import-select-contact-pending')
      expect(select).toBeEnabled()
      fireEvent.click(screen.getByTestId('contacts-import-anyway-contact-pending'))
      fireEvent.click(select)
      await waitFor(() => expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('1 selected'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Import 1 contacts/ })) })

      expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ variant: 'warning' }))
      const post = mockApiCall.mock.calls.find(([path, init]) => path === '/api/channel_ms365/contacts/imports' && init?.method === 'POST')
      expect(JSON.parse(String(post?.[1]?.body))).toEqual({
        items: [{ contactId: 'contact-pending', company: { action: 'none' }, confirmNoDuplicate: true }],
      })
    })

    it('imports a pendingLink row without confirmNoDuplicate while Import anyway is off', async () => {
      installRoutes({ status: status(), pages: { first: { items: [pendingContact], hasMore: false, nextCursor: null } } })
      mockRunMutation.mockResolvedValue({ importId: 'import-1', progressJobId: 'job-1' })

      renderWithProviders(<ContactsImportPage />)
      fireEvent.click(await screen.findByTestId('contacts-import-select-contact-pending'))
      await waitFor(() => expect(screen.getByTestId('contacts-import-selected-count')).toHaveTextContent('1 selected'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Import 1 contacts/ })) })

      expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ variant: 'default' }))
      expect(mockRunMutation).toHaveBeenCalledTimes(1)
    })
  })

  describe('company decisions', () => {
    it('sends the reviewed domain with a create decision and shows the returned field error on the row', async () => {
      const companyContact = contact({ contactId: 'contact-new', company: { type: 'new', domain: 'acme.test', suggestedName: 'Acme' } })
      let body: unknown = null
      mockApiCall.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/api/channel_ms365/contacts/status') return ok(status())
        if (path.startsWith('/api/channel_ms365/contacts?')) return ok({ items: [companyContact], hasMore: false, nextCursor: null, pageSize: 50 })
        if (path === '/api/channel_ms365/contacts/imports' && init?.method === 'POST') {
          body = JSON.parse(String(init.body))
          return { ok: false, status: 400, result: { error: 'invalid', code: 'validation_failed', fieldErrors: { 'items.0.company.domain': 'invalid_domain' } } }
        }
        return { ok: false, status: 404, result: null }
      })
      mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      expect(body).toEqual({ items: [{ contactId: 'contact-new', company: { action: 'create', name: 'Acme', domain: 'acme.test' } }] })
      expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining('Acme (acme.test)'),
      }))
      expect(await screen.findByText('The domain of the new company is not valid.')).toBeInTheDocument()
      expect(flash).toHaveBeenCalledWith('Some selected contacts could not be imported. Review the selection and try again.', 'error')

      fireEvent.change(screen.getByLabelText('Name of the new company for Ada Lovelace'), { target: { value: 'Acme Inc' } })
      await waitFor(() => expect(screen.queryByText('The domain of the new company is not valid.')).not.toBeInTheDocument())
    })
  })

  describe('load errors', () => {
    it('shows a Retry alert for a 429, disabled until the retry hint passes', async () => {
      jest.useFakeTimers()
      try {
        let failures = 1
        mockApiCall.mockImplementation(async (path: string) => {
          if (path === '/api/channel_ms365/contacts/status') return ok(status())
          if (path.startsWith('/api/channel_ms365/contacts?')) {
            if (failures > 0) {
              failures -= 1
              return { ok: false, status: 429, result: { error: 'Too many requests', retryAfterMs: 2_000 } }
            }
            return ok({ items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null, pageSize: 50 })
          }
          return { ok: false, status: 404, result: null }
        })

        renderWithProviders(<ContactsImportPage />)

        const alert = await screen.findByTestId('contacts-import-retry')
        expect(alert).toHaveTextContent('Too many requests. Wait a moment and try again.')
        const retry = screen.getByRole('button', { name: /Try again/ })
        expect(retry).toBeDisabled()
        act(() => { jest.advanceTimersByTime(2_100) })
        expect(retry).toBeEnabled()
        fireEvent.click(retry)
        expect(await screen.findByTestId('row-contact-new')).toBeInTheDocument()
        expect(screen.queryByTestId('contacts-import-retry')).not.toBeInTheDocument()
      } finally {
        jest.useRealTimers()
      }
    })

    it('renders the organization gate for organization_scope_required and stops loading', async () => {
      mockApiCall.mockImplementation(async (path: string) => {
        if (path === '/api/channel_ms365/contacts/status') {
          return { ok: false, status: 400, result: { error: 'Select an organization to access this resource', code: 'organization_scope_required' } }
        }
        return { ok: false, status: 404, result: null }
      })

      renderWithProviders(<ContactsImportPage />)

      expect(await screen.findByTestId('gate')).toHaveTextContent('organization_scope_required')
      expect(contactsCalls()).toHaveLength(0)
    })
  })

  it('renders the server gate, including channel_without_organization', async () => {
    installRoutes({ status: status({ channel: null, gate: { code: 'channel_without_organization' } }) })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('gate')).toHaveTextContent('channel_without_organization')
    expect(contactsCalls()).toHaveLength(0)
  })
})
