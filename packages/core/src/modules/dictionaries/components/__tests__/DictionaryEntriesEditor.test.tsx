/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import type { DictionaryEntryRecord } from '../hooks/useDictionaryEntries'

const entryVersion = '2026-11-16T18:00:00.000Z'
const mockFullEntries: DictionaryEntryRecord[] = [
  { id: 'entry-1', value: 'both', label: 'Both', color: '#16a34a', icon: 'lucide:check', createdAt: null, updatedAt: entryVersion },
  { id: 'entry-2', value: 'color', label: 'Colour only', color: '#2563eb', icon: null, createdAt: null, updatedAt: null },
  { id: 'entry-3', value: 'none', label: 'Neither', color: null, icon: null, createdAt: null, updatedAt: null },
]

jest.mock('../hooks/useDictionaryEntries', () => ({
  useDictionaryEntries: () => ({
    data: { entries: mockFullEntries, map: {}, fullEntries: mockFullEntries },
    isLoading: false,
    isError: false,
  }),
  invalidateDictionaryEntries: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/core/modules/translations/components/TranslationManager', () => ({
  TranslationManager: () => null,
}))

const mockFetch = jest.fn()
const originalFetch = globalThis.fetch

beforeAll(() => {
  globalThis.fetch = mockFetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

const mockFlash = jest.fn()
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }),
}))

import { DictionaryEntriesEditor } from '../DictionaryEntriesEditor'

function appearanceCell(rowLabel: string): HTMLElement {
  const row = screen.getByRole('cell', { name: rowLabel }).closest('tr') as HTMLElement
  return within(row).getAllByRole('cell')[2]
}

function rejectWrite(status: number, body: Record<string, unknown>) {
  mockFetch.mockResolvedValue(new Response(JSON.stringify(body), { status }))
}

describe('DictionaryEntriesEditor appearance column', () => {
  it('shows the icon and the colour of an entry instead of repeating its label', () => {
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    const both = appearanceCell('Both')
    expect(both.querySelector('svg')).not.toBeNull()
    expect(both.querySelector('span[style*="background-color"]')).toHaveStyle({ backgroundColor: '#16a34a' })
    expect(both).not.toHaveTextContent('Both')

    const colourOnly = appearanceCell('Colour only')
    expect(colourOnly.querySelector('svg')).toBeNull()
    expect(colourOnly.querySelector('span[style*="background-color"]')).toHaveStyle({ backgroundColor: '#2563eb' })
  })

  it('reads None when an entry has neither an icon nor a colour', () => {
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    expect(appearanceCell('Neither')).toHaveTextContent('None')
  })
})

describe('DictionaryEntriesEditor delete feedback', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    mockFlash.mockReset()
  })

  function clickDelete(rowLabel: string) {
    fireEvent.click(screen.getByRole('button', { name: `Delete ${rowLabel}` }))
  }

  it.each([403, 422])('shows the message for a rejected delete with HTTP %i', async (status) => {
    rejectWrite(status, { error: 'This entry is still used by 3 records.' })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    clickDelete('Both')

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('This entry is still used by 3 records.', 'error')
    })
    expect(mockFetch).toHaveBeenCalledWith('/api/dictionaries/dictionary-1/entries/entry-1', expect.objectContaining({
      method: 'DELETE',
      headers: expect.objectContaining({ [OPTIMISTIC_LOCK_HEADER_NAME]: entryVersion }),
    }))
  })

  it('keeps the standard access warning when the response carries permission hints', async () => {
    rejectWrite(403, { error: 'Forbidden', requiredFeatures: ['dictionaries.manage'] })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    clickDelete('Both')

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith(expect.stringContaining('dictionaries.manage'), 'warning')
      expect(mockFlash).toHaveBeenCalledWith('Failed to delete dictionary entry.', 'error')
    })
  })

  it('keeps the generic fallback for an HTTP 500 even when the response body has a different status', async () => {
    rejectWrite(500, { status: 422, error: 'Failed to delete dictionary entry' })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    clickDelete('Both')

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Failed to delete dictionary entry.', 'error')
    })
  })

  it('keeps the generic message for an input error with zod details', async () => {
    rejectWrite(400, { error: 'Invalid input', details: [{ path: ['id'], message: 'Required' }] })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    clickDelete('Both')

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Failed to delete dictionary entry.', 'error')
    })
  })
})

describe('DictionaryEntriesEditor create feedback', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    mockFlash.mockReset()
  })

  it('shows the message a rejected create returns', async () => {
    rejectWrite(422, { error: 'Entries of this dictionary are managed by an integration.' })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    fireEvent.click(screen.getByRole('button', { name: 'Add entry' }))
    fireEvent.change(screen.getByLabelText(/^Value/), { target: { value: 'new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith(
        'Entries of this dictionary are managed by an integration.',
        'error',
      )
    })
  })
})

describe('DictionaryEntriesEditor update feedback', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    mockFlash.mockReset()
  })

  afterEach(dismissRecordConflict)

  it('shows a duplicate-value rejection and retains the edited value', async () => {
    rejectWrite(409, { error: 'An entry with this value already exists.' })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit Both' }))
    fireEvent.change(screen.getByLabelText(/^Value/), { target: { value: 'color' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('An entry with this value already exists.', 'error')
    })
    expect(screen.getByLabelText(/^Value/)).toHaveValue('color')
    expect(mockFetch).toHaveBeenCalledWith('/api/dictionaries/dictionary-1/entries/entry-1', expect.objectContaining({
      method: 'PATCH',
      headers: expect.objectContaining({ [OPTIMISTIC_LOCK_HEADER_NAME]: entryVersion }),
    }))
  })

  it('keeps stale updates on the shared record-conflict surface', async () => {
    const currentUpdatedAt = '2026-11-16T18:01:00.000Z'
    rejectWrite(409, {
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      error: 'record_modified',
      currentUpdatedAt,
      expectedUpdatedAt: entryVersion,
    })
    renderWithProviders(<DictionaryEntriesEditor dictionaryId="dictionary-1" dictionaryName="Statuses" />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit Both' }))
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Edited label' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(getRecordConflictForTest()).toMatchObject({ currentUpdatedAt })
    })
    expect(mockFlash).not.toHaveBeenCalled()
    expect(screen.getByLabelText(/^Label/)).toHaveValue('Edited label')
  })
})
