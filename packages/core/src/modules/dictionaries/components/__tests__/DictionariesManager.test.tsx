/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { DictionariesManager } from '../DictionariesManager'

const apiCall = jest.fn()
const flash = jest.fn()
const surfaceRecordConflict = jest.fn(() => false)

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/backend/dictionaries',
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCall(...args),
  withScopedApiRequestHeaders: (_header: unknown, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flash(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => false), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: unknown) =>
    typeof fallback === 'string' ? fallback : key
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/primitives/empty-state', () => ({
  EmptyState: ({ title }: { title?: React.ReactNode }) => <div>{title}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}))

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => <span data-testid="spinner" />,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: () => null,
}))

jest.mock('../DictionaryEntriesEditor', () => ({
  DictionaryEntriesEditor: ({ dictionaryId }: { dictionaryId: string }) => (
    <div data-testid="entries-editor">{dictionaryId}</div>
  ),
}))

const dictionaries = [
  {
    id: 'dict-colors',
    key: 'colors',
    name: 'Colors',
    description: null,
    isSystem: false,
    isActive: true,
    entrySortMode: 'label_asc',
    organizationId: 'org-1',
    isInherited: false,
    managerVisibility: 'default',
    updatedAt: '2026-06-18T00:00:00.000Z',
  },
  {
    id: 'dict-sizes',
    key: 'sizes',
    name: 'Sizes',
    description: null,
    isSystem: false,
    isActive: true,
    entrySortMode: 'label_asc',
    organizationId: 'org-1',
    isInherited: false,
    managerVisibility: 'default',
    updatedAt: '2026-06-18T00:00:00.000Z',
  },
]

function listFetchCount() {
  return apiCall.mock.calls.filter(([url]) => url === '/api/dictionaries').length
}

describe('DictionariesManager', () => {
  beforeEach(() => {
    apiCall.mockReset()
    flash.mockReset()
    surfaceRecordConflict.mockReset()
    surfaceRecordConflict.mockReturnValue(false)
    apiCall.mockImplementation(async (url: string) => {
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })
  })

  it('does not refetch the dictionaries list when the selection changes', async () => {
    render(<DictionariesManager />)

    // Initial load auto-selects the first dictionary and fetches the list exactly once.
    await waitFor(() => expect(screen.getByTestId('entries-editor')).toHaveTextContent('dict-colors'))
    expect(listFetchCount()).toBe(1)

    // Selecting another dictionary must update the editor without refetching the list.
    fireEvent.click(screen.getByText('Sizes'))
    await waitFor(() => expect(screen.getByTestId('entries-editor')).toHaveTextContent('dict-sizes'))
    expect(listFetchCount()).toBe(1)
  })

  function createRequests() {
    return apiCall.mock.calls.filter(
      ([url, init]) => url === '/api/dictionaries' && (init as RequestInit | undefined)?.method === 'POST',
    )
  }

  async function openCreateDialogWithValues() {
    render(<DictionariesManager />)
    await waitFor(() => expect(screen.getByTestId('entries-editor')).toHaveTextContent('dict-colors'))
    fireEvent.click(screen.getByText('New dictionary'))
    fireEvent.change(screen.getByPlaceholderText('slug_name'), { target: { value: 'qa.test.dictionary' } })
    const nameInput = screen.getByPlaceholderText('Display name')
    fireEvent.change(nameInput, { target: { value: 'QA test' } })
    return nameInput
  }

  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Cmd+Enter', { metaKey: true }],
  ])('creates the dictionary when %s is pressed inside the dialog', async (_label, modifier) => {
    const nameInput = await openCreateDialogWithValues()

    fireEvent.keyDown(nameInput, { key: 'Enter', ...modifier })

    await waitFor(() => expect(createRequests()).toHaveLength(1))
    expect(JSON.parse(String((createRequests()[0][1] as RequestInit).body))).toMatchObject({
      key: 'qa.test.dictionary',
      name: 'QA test',
    })
  })

  it('does not submit the dialog on a plain Enter', async () => {
    const nameInput = await openCreateDialogWithValues()

    fireEvent.keyDown(nameInput, { key: 'Enter' })

    expect(createRequests()).toHaveLength(0)
  })

  it('shows the server duplicate-key 409 error under the Key field, focuses Key, and clears it on edit', async () => {
    apiCall.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/dictionaries' && init?.method === 'POST') {
        return {
          ok: false,
          status: 409,
          result: { error: 'Słownik o tym kluczu już istnieje' },
        }
      }
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })

    await openCreateDialogWithValues()
    const keyInput = screen.getByPlaceholderText('slug_name')

    fireEvent.click(screen.getByText('Save'))

    await waitFor(() => expect(keyInput).toHaveAttribute('aria-invalid', 'true'))
    expect(screen.getByText('Słownik o tym kluczu już istnieje')).toHaveClass('text-destructive')
    expect(document.activeElement).toBe(keyInput)
    expect(flash).toHaveBeenCalledWith('Słownik o tym kluczu już istnieje', 'error')
    expect(flash).not.toHaveBeenCalledWith('Failed to save dictionary.', 'error')
    expect(keyInput).toHaveValue('qa.test.dictionary')
    expect(screen.getByPlaceholderText('Display name')).toHaveValue('QA test')

    fireEvent.change(keyInput, { target: { value: 'qa.test.dictionary.2' } })
    expect(keyInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText('Słownik o tym kluczu już istnieje')).not.toBeInTheDocument()
  })

  it('falls back to the localized duplicate-key message when a 409 response has no error text', async () => {
    apiCall.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/dictionaries' && init?.method === 'POST') {
        return { ok: false, status: 409, result: {} }
      }
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })

    await openCreateDialogWithValues()
    fireEvent.click(screen.getByText('Save'))

    const keyInput = screen.getByPlaceholderText('slug_name')
    await waitFor(() => expect(keyInput).toHaveAttribute('aria-invalid', 'true'))
    expect(screen.getByText('A dictionary with this key already exists')).toHaveClass('text-destructive')
    expect(flash).toHaveBeenCalledWith('A dictionary with this key already exists', 'error')
  })

  it.each([true, false])('sends an explicit null only when clearing a description (clear=%s)', async (clear) => {
    apiCall.mockResolvedValueOnce({ ok: true, status: 200, result: { items: [
      { ...dictionaries[0], description: 'Existing description' },
    ] } })
    render(<DictionariesManager />)
    await waitFor(() => expect(screen.getByTestId('entries-editor')).toHaveTextContent('dict-colors'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit {{name}}' })[0])
    fireEvent.change(screen.getByPlaceholderText('Display name'), { target: { value: 'New name' } })
    if (clear) fireEvent.change(screen.getByDisplayValue('Existing description'), { target: { value: '' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(apiCall).toHaveBeenCalledWith(
      '/api/dictionaries/dict-colors', expect.objectContaining({ method: 'PATCH' }),
    ))
    const body = JSON.parse(apiCall.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1].body)
    expect(body.name).toBe('New name')
    if (clear) expect(body.description).toBeNull()
    else expect(body).not.toHaveProperty('description')
  })

  it('routes an optimistic-lock 409 on edit to surfaceRecordConflict without flagging the Key field', async () => {
    surfaceRecordConflict.mockReturnValue(true)
    apiCall.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/dictionaries/dict-colors' && init?.method === 'PATCH') {
        return {
          ok: false,
          status: 409,
          result: {
            error: 'record_modified',
            code: 'optimistic_lock_conflict',
            currentUpdatedAt: '2026-06-19T00:00:00.000Z',
            expectedUpdatedAt: '2026-06-18T00:00:00.000Z',
          },
        }
      }
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })

    render(<DictionariesManager />)
    await waitFor(() => expect(screen.getByTestId('entries-editor')).toHaveTextContent('dict-colors'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit {{name}}' })[0])
    fireEvent.click(screen.getByText('Save'))

    await waitFor(() => expect(surfaceRecordConflict).toHaveBeenCalled())
    expect(surfaceRecordConflict.mock.calls[0][0]).toMatchObject({
      status: 409,
      code: 'optimistic_lock_conflict',
    })
    expect(screen.getByPlaceholderText('slug_name')).toHaveAttribute('aria-invalid', 'false')
    expect(flash).not.toHaveBeenCalled()
  })

  it('does not treat a coded 409 conflict as a duplicate-key error even if surfaceRecordConflict declines it', async () => {
    surfaceRecordConflict.mockReturnValue(false)
    apiCall.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/dictionaries' && init?.method === 'POST') {
        return {
          ok: false,
          status: 409,
          result: { error: 'record_modified', code: 'optimistic_lock_conflict' },
        }
      }
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })

    await openCreateDialogWithValues()
    fireEvent.click(screen.getByText('Save'))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Failed to save dictionary.', 'error'))
    expect(screen.getByPlaceholderText('slug_name')).toHaveAttribute('aria-invalid', 'false')
  })

  it('keeps the generic save error flash without marking Key invalid on a 500 failure', async () => {
    apiCall.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/dictionaries' && init?.method === 'POST') {
        return { ok: false, status: 500, result: { error: 'Failed to create dictionary' } }
      }
      if (url === '/api/dictionaries') {
        return { ok: true, status: 200, result: { items: dictionaries } }
      }
      return { ok: true, status: 200, result: {} }
    })

    await openCreateDialogWithValues()
    fireEvent.click(screen.getByText('Save'))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Failed to save dictionary.', 'error'))
    expect(screen.getByPlaceholderText('slug_name')).toHaveAttribute('aria-invalid', 'false')
  })
})
