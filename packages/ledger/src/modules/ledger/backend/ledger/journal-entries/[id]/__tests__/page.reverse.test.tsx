/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
let grantedFeatures: string[] = []
let currentOrganization: { id: string } | null = null

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures, currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}))

import JournalEntryDetailPage from '../page'

type EntryOverrides = { type?: string; referenceType?: string | null; referenceId?: string | null }

function mockEntry(overrides: EntryOverrides = {}, reversal: { id: string; sequenceNumber: number } | null = null) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/journal-entries?id=e1')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [{
            id: 'e1', organizationId: 'org-a', sequenceNumber: 7, postedAt: '2026-09-25T10:00:00.000Z', operationDate: '2026-09-25',
            documentType: null, documentNumber: null, documentDate: null, postedBy: null, description: 'Entry',
            type: 'NORMAL', currencyId: 'pln', referenceType: null, referenceId: null, lines: [], ...overrides,
          }],
        },
      }
    }
    if (url.startsWith('/api/ledger/journal-entries?id=orig')) {
      return { ok: true, status: 200, result: { items: [{ id: 'orig', sequenceNumber: 3 }] } }
    }
    if (url.startsWith('/api/ledger/journal-entries?type=REVERSAL')) {
      return { ok: true, status: 200, result: { items: reversal ? [reversal] : [] } }
    }
    return { ok: false, status: 404, result: null }
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  grantedFeatures = ['ledger.entries.view', 'ledger.entries.post']
  currentOrganization = { id: 'org-a' }
})

it('shows an enabled Reverse button with ledger.entries.post and ledger.entries.view', async () => {
  mockEntry()
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  const button = await screen.findByTestId('journal-entry-reverse-button')
  expect(button).not.toBeDisabled()
  expect(screen.queryByTestId('journal-entry-reverse-hint')).toBeNull()
})

it('hides the Reverse button without ledger.entries.post', async () => {
  grantedFeatures = ['ledger.entries.view']
  mockEntry()
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  expect(await screen.findByRole('heading', { name: 'Journal entry #7' })).toBeTruthy()
  expect(screen.queryByTestId('journal-entry-reverse-button')).toBeNull()
})

it('disables the button with a hint when the entry has a reversal', async () => {
  mockEntry({}, { id: 'rev', sequenceNumber: 8 })
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  expect(await screen.findByTestId('journal-entry-reverse-button')).toBeDisabled()
  expect(screen.getByTestId('journal-entry-reverse-hint')).toHaveTextContent('Already reversed by entry #8.')
})

it('disables the button with a hint on a reversal entry', async () => {
  mockEntry({ type: 'REVERSAL', referenceType: 'journal_entry', referenceId: 'orig' })
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  expect(await screen.findByTestId('journal-entry-reverse-button')).toBeDisabled()
  expect(screen.getByTestId('journal-entry-reverse-hint')).toHaveTextContent(/cannot be reversed/i)
})

it('disables the button under "All organizations"', async () => {
  currentOrganization = null
  mockEntry()
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  expect(await screen.findByTestId('journal-entry-reverse-button')).toBeDisabled()
  expect(screen.getByTestId('journal-entry-reverse-hint')).toHaveTextContent(/Select one organization/i)
})
