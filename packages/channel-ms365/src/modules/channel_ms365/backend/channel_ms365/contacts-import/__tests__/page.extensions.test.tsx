/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { extensionPoints } from '../../../../extension-points'
import ContactsImportPage from '../page'
import type { ContactCandidate, ContactsImportStatus } from '../types'

type ApiResponse = { ok: boolean; status: number; result: unknown }
type InjectedRow = { contactId: string }

const mockApiCall = jest.fn<Promise<ApiResponse>, [string, RequestInit?]>()
const mockInjectionDataWidgets = jest.fn()
const mockRowActionSelected = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/channel_ms365/contacts-import',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, init?: RequestInit) => mockApiCall(path, init),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: (spotId: string) => mockInjectionDataWidgets(spotId),
}))

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: jest.fn(async () => []),
  loadInjectionDataWidgetsForSpot: jest.fn(async () => []),
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const TABLE_ID = extensionPoints.hosts.contactsImportTable.tableId

const contactCandidate: ContactCandidate = {
  contactId: 'contact-1',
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
}

const readyStatus: ContactsImportStatus = {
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
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <ContactsImportPage />
      </I18nProvider>
    </QueryClientProvider>,
  )
  return { ...view, cleanup: () => queryClient.clear() }
}

describe('contacts import DataTable extension host', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserverMock }).ResizeObserver = ResizeObserverMock
    mockRowActionSelected.mockReset()
    mockApiCall.mockReset()
    mockApiCall.mockImplementation(async (path: string) => {
      if (path === '/api/channel_ms365/contacts/status') return { ok: true, status: 200, result: readyStatus }
      if (path.startsWith('/api/channel_ms365/contacts?')) {
        return { ok: true, status: 200, result: { items: [contactCandidate], hasMore: false, nextCursor: null, pageSize: 50 } }
      }
      return { ok: false, status: 404, result: null }
    })
    mockInjectionDataWidgets.mockReset()
    mockInjectionDataWidgets.mockImplementation((spotId: string) => {
      if (spotId === `data-table:${TABLE_ID}:columns`) {
        return {
          widgets: [{
            metadata: { id: 'test.contacts-import-column' },
            columns: [{
              id: 'test_source',
              header: 'Injected source',
              accessorKey: 'contactId',
              cell: ({ row }: { row: { original: InjectedRow } }) => `source:${row.original.contactId}`,
            }],
          }],
          isLoading: false,
          error: null,
        }
      }
      if (spotId === `data-table:${TABLE_ID}:row-actions`) {
        return {
          widgets: [{
            metadata: { id: 'test.contacts-import-row-action' },
            rowActions: [{ id: 'test-inspect', label: 'Inspect contact', onSelect: (row: InjectedRow) => mockRowActionSelected(row.contactId) }],
          }],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })
  })

  it('renders an injected column and an injected row action on the real page', async () => {
    const view = renderPage()
    try {
      expect(await screen.findByText('source:contact-1')).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Injected source' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument()

      const requested = mockInjectionDataWidgets.mock.calls.map(([spotId]) => spotId as string)
      expect(requested).toEqual(expect.arrayContaining([
        `data-table:${TABLE_ID}:columns`,
        `data-table:${TABLE_ID}:row-actions`,
        `data-table:${TABLE_ID}:bulk-actions`,
        `data-table:${TABLE_ID}:filters`,
      ]))

      const row = screen.getByText('source:contact-1').closest('tr')
      expect(row).not.toBeNull()
      const trigger = within(row as HTMLElement).getAllByRole('button').at(-1)
      expect(trigger).toBeDefined()
      fireEvent.pointerDown(trigger as HTMLElement, { button: 0, pointerType: 'mouse' })
      fireEvent.click(trigger as HTMLElement)
      fireEvent.click(await screen.findByText('Inspect contact'))
      await waitFor(() => expect(mockRowActionSelected).toHaveBeenCalledWith('contact-1'))
    } finally {
      view.unmount()
      view.cleanup()
    }
  })
})
