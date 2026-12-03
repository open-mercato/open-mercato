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

jest.mock('../LiveImportProgress', () => ({ LiveImportProgress: () => null }))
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
    activeImport: null,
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
    progressJobId: 'job-1',
    createdAt: null,
    completedAt: null,
    results: [],
    ...overrides,
  }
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
        activeImport: { id: 'import-1', progressJobId: 'job-1', effectiveStatus: 'running' },
      }),
      importRecord: {
        id: 'import-1',
        status: 'running',
        effectiveStatus: 'running',
        itemCount: 2,
        createdCount: 0,
        skippedCount: 0,
        failedCount: 0,
        errorCode: null,
        progressJobId: 'job-1',
        createdAt: null,
        completedAt: null,
        results: [],
      },
    })

    renderWithProviders(<ContactsImportPage />)

    await waitFor(() => expect(importCalls()).toEqual(['/api/channel_ms365/contacts/imports/import-1']))
    expect(await screen.findByText('Import in progress')).toBeInTheDocument()

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(importCalls()).toHaveLength(2))
  })

  it('drops the tracked import of the previous organization when the organization changes', async () => {
    const runningImport = {
      id: 'import-1',
      status: 'running',
      effectiveStatus: 'running',
      itemCount: 2,
      createdCount: 0,
      skippedCount: 0,
      failedCount: 0,
      errorCode: null,
      progressJobId: 'job-1',
      createdAt: null,
      completedAt: null,
      results: [],
    }
    installRoutes({
      status: status({
        canViewProgress: false,
        activeImport: { id: 'import-1', progressJobId: 'job-1', effectiveStatus: 'running' },
      }),
      importRecord: runningImport,
    })

    const { rerender } = renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('contacts-import-active')).toBeInTheDocument()

    installRoutes({ status: status({ activeImport: null }), importRecord: runningImport })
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
        routes.status = status({ activeImport: { id: 'import-1', progressJobId: 'job-1', effectiveStatus: 'running' } })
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
      const duplicateResult = { index: 0, contactId: 'contact-new', outcome: 'failed', code: 'possible_duplicate' }
      const records: Record<string, unknown> = {
        'import-1': runningImport({ status: 'completed', effectiveStatus: 'completed', progressJobId: null, createdCount: 1, results: [{ index: 0, contactId: 'contact-new', outcome: 'created', personEntityId: 'person-1' }] }),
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
        currentStatus = status({ canViewProgress: false, activeImport: { id: 'import-2', progressJobId: null, effectiveStatus: 'running' } })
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
          activeImport: { id: 'import-1', progressJobId: null, effectiveStatus: 'running' },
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

  it('offers a manual status refresh when the active import has no progress job', async () => {
    installRoutes({
      status: status({
        canViewProgress: true,
        activeImport: { id: 'import-1', progressJobId: null, effectiveStatus: 'running' },
      }),
      importRecord: runningImport({ progressJobId: null }),
    })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByRole('button', { name: /Refresh status/ })).toBeInTheDocument()
  })

  it('renders the status gate instead of the table', async () => {
    installRoutes({ status: status({ channel: null }) })

    renderWithProviders(<ContactsImportPage />)

    expect(await screen.findByTestId('gate')).toHaveTextContent('channel_not_connected')
    expect(contactsCalls()).toHaveLength(0)
  })
  describe('keeping the finished import reachable', () => {
    const FINISHED_ID = '11111111-2222-4333-8444-555555555555'
    const finishedImport = () => runningImport({
      id: FINISHED_ID,
      status: 'completed',
      effectiveStatus: 'completed',
      progressJobId: null,
      createdCount: 1,
      results: [{ index: 0, contactId: 'contact-new', outcome: 'created', personEntityId: 'person-1' }],
    })

    afterEach(() => {
      window.history.replaceState(null, '', '/')
    })

    it('restores the result panel from the importId URL parameter without a completion flash', async () => {
      window.history.replaceState(null, '', `/?importId=${FINISHED_ID}`)
      installRoutes({ status: status(), importRecord: finishedImport() })

      renderWithProviders(<ContactsImportPage />)

      expect(await screen.findByTestId('contacts-import-result')).toBeInTheDocument()
      expect(importCalls()).toEqual([`/api/channel_ms365/contacts/imports/${FINISHED_ID}`])
      expect(new URLSearchParams(window.location.search).get('importId')).toBe(FINISHED_ID)
      expect(flash).not.toHaveBeenCalled()
    })

    it('ignores a malformed importId parameter', async () => {
      window.history.replaceState(null, '', '/?importId=not-a-uuid')
      installRoutes({ status: status(), importRecord: finishedImport() })

      renderWithProviders(<ContactsImportPage />)

      await waitFor(() => expect(contactsCalls().length).toBeGreaterThan(0))
      expect(importCalls()).toEqual([])
      expect(screen.queryByTestId('contacts-import-result')).not.toBeInTheDocument()
    })

    it('does not restore an import that is not finished', async () => {
      window.history.replaceState(null, '', `/?importId=${FINISHED_ID}`)
      installRoutes({ status: status(), importRecord: runningImport({ id: FINISHED_ID }) })

      renderWithProviders(<ContactsImportPage />)

      await waitFor(() => expect(importCalls()).toEqual([`/api/channel_ms365/contacts/imports/${FINISHED_ID}`]))
      expect(screen.queryByTestId('contacts-import-result')).not.toBeInTheDocument()
      expect(screen.queryByTestId('contacts-import-active')).not.toBeInTheDocument()
      expect(new URLSearchParams(window.location.search).get('importId')).toBeNull()
    })

    it('does not touch the URL during mount when the status shows a gate', async () => {
      window.history.replaceState(null, '', `/?importId=${FINISHED_ID}`)
      const replaceState = jest.spyOn(window.history, 'replaceState')
      installRoutes({ status: status({ channel: null }) })

      renderWithProviders(<ContactsImportPage />)

      expect(await screen.findByTestId('gate')).toBeInTheDocument()
      expect(replaceState).not.toHaveBeenCalled()
      expect(importCalls()).toEqual([])
      replaceState.mockRestore()
    })

    it('drops the importId parameter once the import cannot be found', async () => {
      window.history.replaceState(null, '', `/?importId=${FINISHED_ID}`)
      installRoutes({ status: status() })
      const routed = mockApiCall.getMockImplementation()
      mockApiCall.mockImplementation(async (path: string, ...rest: unknown[]) => {
        if (path.startsWith('/api/channel_ms365/contacts/imports/')) {
          return { ok: false, status: 404, result: { error: 'Not found', code: 'import_not_found' } }
        }
        return routed?.(path, ...rest)
      })

      renderWithProviders(<ContactsImportPage />)

      await waitFor(() => expect(importCalls()).toEqual([`/api/channel_ms365/contacts/imports/${FINISHED_ID}`]))
      await waitFor(() => expect(new URLSearchParams(window.location.search).get('importId')).toBeNull())
      expect(screen.queryByTestId('contacts-import-result')).not.toBeInTheDocument()
      expect(reportTelemetryError).not.toHaveBeenCalled()
    })

    it('keeps the importId parameter when the restore fails unexpectedly', async () => {
      window.history.replaceState(null, '', `/?importId=${FINISHED_ID}`)
      installRoutes({ status: status() })
      const routed = mockApiCall.getMockImplementation()
      mockApiCall.mockImplementation(async (path: string, ...rest: unknown[]) => {
        if (path.startsWith('/api/channel_ms365/contacts/imports/')) {
          return { ok: false, status: 503, result: { error: 'Unavailable' } }
        }
        return routed?.(path, ...rest)
      })

      renderWithProviders(<ContactsImportPage />)

      await waitFor(() => expect(reportTelemetryError).toHaveBeenCalled())
      expect(new URLSearchParams(window.location.search).get('importId')).toBe(FINISHED_ID)
    })

    it('does not write the URL after the page unmounts', async () => {
      installRoutes({
        status: status(),
        pages: { first: { items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null } },
        importRecord: runningImport({ id: FINISHED_ID }),
      })
      let resolveCreated: (value: unknown) => void = () => undefined
      mockRunMutation.mockImplementation(() => new Promise((resolve) => { resolveCreated = resolve }))

      const view = renderWithProviders(<ContactsImportPage />)
      await selectAndImport()
      view.unmount()
      await act(async () => { resolveCreated({ importId: FINISHED_ID, progressJobId: 'job-1' }) })

      expect(new URLSearchParams(window.location.search).get('importId')).toBeNull()
    })

    it('records the started import in the URL', async () => {
      installRoutes({
        status: status(),
        pages: { first: { items: [contact({ contactId: 'contact-new' })], hasMore: false, nextCursor: null } },
        importRecord: runningImport({ id: FINISHED_ID }),
      })
      mockRunMutation.mockResolvedValue({ importId: FINISHED_ID, progressJobId: 'job-1' })

      renderWithProviders(<ContactsImportPage />)
      await selectAndImport()

      await waitFor(() => expect(new URLSearchParams(window.location.search).get('importId')).toBe(FINISHED_ID))
    })
  })
})
