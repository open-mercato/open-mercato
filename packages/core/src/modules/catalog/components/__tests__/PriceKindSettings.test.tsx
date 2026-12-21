/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PriceKindSettings } from '../PriceKindSettings'

// Radix Select uses pointer capture / scrollIntoView APIs that jsdom doesn't implement.
if (typeof window !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => undefined
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined
}

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockWithScopedApiRequestHeaders = jest.fn((_headers: Record<string, string>, run: () => Promise<unknown>) => run())
const mockRaiseCrudError = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (...args: [Record<string, string>, () => Promise<unknown>]) =>
    mockWithScopedApiRequestHeaders(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: (...args: unknown[]) => mockRaiseCrudError(...args),
}))

const mockSurfaceRecordConflict = jest.fn<boolean, [unknown, unknown, unknown?]>(() => false)
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: [unknown, unknown, unknown?]) => mockSurfaceRecordConflict(...args),
}))

const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const mockFlash = jest.fn()
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string, vars?: Record<string, unknown>) => {
    const base = (fallback ?? key) as string
    if (vars) return base.replace(/\{\{(\w+)\}\}/g, (_, token: string) => String(vars[token] ?? ''))
    return base
  }
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, asChild, ...props }: any) => (
    <button {...props} type={props.type || 'button'}>{children}</button>
  ),
}))
jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: ({ children, ...props }: any) => <input {...props}>{children}</input>,
}))
jest.mock('@open-mercato/ui/primitives/label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}))
jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children, open }: any) => (open ? <div data-testid="dialog">{children}</div> : null),
  DialogContent: ({ children }: any) => <div data-testid="dialog-content">{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h3 data-testid="dialog-title">{children}</h3>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogFooter: ({ children }: any) => <div data-testid="dialog-footer">{children}</div>,
}))

// Mock Radix-based Radio primitives — jsdom has gaps in pointer/focus APIs
jest.mock('@open-mercato/ui/primitives/radio', () => ({
  RadioGroup: ({ children, value, onValueChange, name }: any) => (
    <div role="radiogroup" data-testid="radio-group" data-value={value} data-name={name}>
      {React.Children.map(children, (child: any) =>
        React.cloneElement(child, { __groupValue: value, __onChange: onValueChange })
      )}
    </div>
  ),
  Radio: ({ value, __groupValue, __onChange, ...props }: any) => (
    <input
      type="radio"
      role="radio"
      value={value}
      checked={__groupValue === value}
      onChange={() => __onChange?.(value)}
      data-radio-value={value}
      {...props}
    />
  ),
}))

let capturedDataTablePerspective: { tableId?: string } | undefined
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data = [], actions, isLoading, emptyState, searchValue, onSearchChange, searchPlaceholder, rowActions, perspective }: any) => {
    capturedDataTablePerspective = perspective
    return (
    <div data-testid="data-table" data-table-id={perspective?.tableId ?? ''}>
      {actions && <div data-testid="table-actions">{actions}</div>}
      {searchPlaceholder && (
        <input
          data-testid="search-input"
          placeholder={searchPlaceholder}
          value={searchValue ?? ''}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => onSearchChange?.(e.target.value)}
        />
      )}
      {isLoading && <div data-testid="loading">Loading...</div>}
      <div data-testid="data-count">{Array.isArray(data) ? data.length : 0}</div>
      {Array.isArray(data) && data.length === 0 && !isLoading && emptyState}
      {Array.isArray(data) && data.map((item: any) => (
        <div key={item.id} data-testid={`row-${item.id}`}>
          <span>{item.code}</span>
          <span>{item.title}</span>
          {rowActions && <div data-testid={`row-actions-${item.id}`}>{rowActions(item)}</div>}
        </div>
      ))}
    </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items?: Array<{ id: string; label: string; onSelect?: () => void }> }) => (
    <div data-testid="row-actions">
      {items?.map((item) => (
        <button key={item.id} data-testid={`action-${item.id}`} type="button" onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

let capturedFetchOptions: (() => Promise<unknown>) | null = null
jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryEntrySelect: ({ value, onChange, fetchOptions }: any) => {
    capturedFetchOptions = fetchOptions
    return (
    <select
      data-testid="currency-select"
      value={value ?? ''}
      onChange={(e: React.ChangeEvent<HTMLSelectElement>) => onChange(e.target.value || undefined)}
    >
      <option value="">None</option>
      <option value="eur">EUR</option>
      <option value="usd">USD</option>
    </select>
    )
  },
}))

const sampleItems = [
  {
    id: 'pk-1',
    code: 'retail',
    title: 'Retail Price',
    displayMode: 'excluding-tax',
    currencyCode: 'eur',
    isPromotion: false,
    isActive: true,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  },
  {
    id: 'pk-2',
    code: 'promo',
    title: 'Promo Price',
    displayMode: 'including-tax',
    currencyCode: null,
    isPromotion: true,
    isActive: false,
    createdAt: '2026-01-02',
    updatedAt: '2026-01-02',
  },
]

async function openCreateDialog() {
  await act(async () => {
    fireEvent.click(screen.getByText('Add price kind'))
  })
  await screen.findByTestId('dialog')
}

async function openEditDialog(index = 0) {
  const editButtons = screen.getAllByTestId('action-edit')
  await act(async () => {
    fireEvent.click(editButtons[index])
  })
  await screen.findByTestId('dialog')
}

describe('PriceKindSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadApiResultOrThrow.mockResolvedValue({ items: sampleItems })
    mockSurfaceRecordConflict.mockReturnValue(false)
  })

  it('renders the section title and description', async () => {
    render(<PriceKindSettings />)
    expect(screen.getByText('Price kinds')).toBeInTheDocument()
    expect(screen.getByText('Configure reusable price kinds that control pricing columns and tax display.')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
  })

  it('loads and displays price kind items on mount', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(mockReadApiResultOrThrow).toHaveBeenCalledWith(
        '/api/catalog/price-kinds?pageSize=100',
        undefined,
        expect.objectContaining({ errorMessage: expect.any(String) }),
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
  })

  it('shows empty state when no items are loaded', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ items: [] })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByText('No price kinds yet.')).toBeInTheDocument()
    })
  })

  it('shows loading state while fetching', () => {
    mockReadApiResultOrThrow.mockReturnValue(new Promise(() => {}))
    render(<PriceKindSettings />)
    expect(screen.getByTestId('loading')).toBeInTheDocument()
  })

  it('opens create dialog when Add button is clicked', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    expect(screen.getByTestId('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('dialog-title')).toHaveTextContent('Create price kind')
  })

  it('opens edit dialog when Edit row action is clicked', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    expect(screen.getByTestId('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('dialog-title')).toHaveTextContent('Edit price kind')
  })

  it('disables code input in edit mode', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    const codeInput = await screen.findByPlaceholderText('e.g. regular')
    expect(codeInput).toBeDisabled()
  })

  it('populates form with entry values in edit mode', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    expect((await screen.findByPlaceholderText('e.g. regular') as HTMLInputElement).value).toBe('retail')
    expect((await screen.findByPlaceholderText('e.g. Regular price') as HTMLInputElement).value).toBe('Retail Price')
  })

  it('shows validation error when code or title is empty on submit', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    await act(async () => {
      fireEvent.click(screen.getByText('Create'))
    })
    await waitFor(() => {
      expect(screen.getByText('Code and title are required.')).toBeInTheDocument()
    })
  })

  it('submits create form with POST and reloads items', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. regular'), { target: { value: 'wholesale' } })
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Wholesale Price' } })
      fireEvent.click(screen.getByText('Create'))
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({ method: 'POST' }),
      )
    })
    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Price kind created.', 'success')
    })
  })

  it('submits edit form with PUT', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Updated Title' } })
      fireEvent.click(screen.getByText('Save changes'))
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({ method: 'PUT' }),
      )
    })
  })

  it('calls delete API after confirmation', async () => {
    mockConfirm.mockResolvedValue(true)
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    const deleteButtons = screen.getAllByTestId('action-delete')
    await act(async () => {
      fireEvent.click(deleteButtons[0])
    })
    await waitFor(() => {
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'destructive' }),
      )
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({
          method: 'DELETE',
          body: JSON.stringify({ id: 'pk-1' }),
        }),
      )
    })
    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Price kind deleted.', 'success')
    })
  })

  it('does not delete when confirmation is cancelled', async () => {
    mockConfirm.mockResolvedValue(false)
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    const deleteButtons = screen.getAllByTestId('action-delete')
    await act(async () => {
      fireEvent.click(deleteButtons[0])
    })
    await waitFor(() => {
      expect(mockConfirm).toHaveBeenCalled()
    })
    expect(mockApiCall).not.toHaveBeenCalledWith(
      '/api/catalog/price-kinds',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('handles Cmd+Enter keyboard shortcut to submit the form', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. regular'), { target: { value: 'special' } })
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Special Price' } })
    })
    const form = screen.getByTestId('dialog-content').querySelector('form')!
    await act(async () => {
      fireEvent.keyDown(form, { key: 'Enter', metaKey: true })
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })

  it('renders display mode radio buttons', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    expect(screen.getByText('Excluding tax')).toBeInTheDocument()
    expect(screen.getByText('Including tax')).toBeInTheDocument()
  })

  it('flashes error when API load fails', async () => {
    mockReadApiResultOrThrow.mockRejectedValue(new Error('Network error'))
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Failed to load price kinds.', 'error')
    })
  })

  it('sends the optimistic-lock header on update (PUT) via withScopedApiRequestHeaders', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Updated Title' } })
      fireEvent.click(screen.getByText('Save changes'))
    })
    await waitFor(() => {
      expect(mockWithScopedApiRequestHeaders).toHaveBeenCalledWith(
        { [OPTIMISTIC_LOCK_HEADER]: '2026-01-01' },
        expect.any(Function),
      )
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({ method: 'PUT' }),
      )
    })
  })

  it('omits the optimistic-lock header on create (POST)', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. regular'), { target: { value: 'wholesale' } })
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Wholesale Price' } })
      fireEvent.click(screen.getByText('Create'))
    })
    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/catalog/price-kinds',
        expect.objectContaining({ method: 'POST' }),
      )
    })
    // Create has no version, so the scoped-header wrapper is never engaged.
    expect(mockWithScopedApiRequestHeaders).not.toHaveBeenCalled()
  })

  it('routes a 409 conflict on update through surfaceRecordConflict', async () => {
    mockApiCall.mockResolvedValue({ ok: false, response: { status: 409 } })
    mockRaiseCrudError.mockImplementation(() => {
      const error = new Error('conflict') as Error & { status?: number; code?: string }
      error.status = 409
      error.code = 'optimistic_lock_conflict'
      throw error
    })
    mockSurfaceRecordConflict.mockReturnValue(true)
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openEditDialog()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('e.g. Regular price'), { target: { value: 'Racing the other tab' } })
      fireEvent.click(screen.getByText('Save changes'))
    })
    await waitFor(() => {
      expect(mockSurfaceRecordConflict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 409, code: 'optimistic_lock_conflict' }),
        expect.any(Function),
        expect.objectContaining({ onRefresh: expect.any(Function) }),
      )
    })
    // When the conflict surface owns the resolution, the editor closes and no
    // inline error duplicates the conflict messaging.
    await waitFor(() => {
      expect(screen.queryByTestId('dialog')).not.toBeInTheDocument()
    })
  })

  it('routes a 409 conflict on delete through surfaceRecordConflict', async () => {
    mockConfirm.mockResolvedValue(true)
    mockApiCall.mockResolvedValue({ ok: false, response: { status: 409 } })
    mockRaiseCrudError.mockImplementation(() => {
      const error = new Error('conflict') as Error & { status?: number; code?: string }
      error.status = 409
      error.code = 'optimistic_lock_conflict'
      throw error
    })
    mockSurfaceRecordConflict.mockReturnValue(true)
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    const deleteButtons = screen.getAllByTestId('action-delete')
    await act(async () => {
      fireEvent.click(deleteButtons[0])
    })
    await waitFor(() => {
      expect(mockSurfaceRecordConflict).toHaveBeenCalled()
    })
    // The conflict surface owns the messaging, so no error flash is raised.
    expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('loads currency options from the currencies module, not the customers dictionary', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()
    expect(capturedFetchOptions).toBeInstanceOf(Function)

    mockReadApiResultOrThrow.mockResolvedValueOnce({
      items: [
        { value: 'eur', label: 'EUR - Euro' },
        { value: 'USD', label: '' },
        { value: '', label: 'Broken' },
      ],
    })
    const options = await capturedFetchOptions!()

    expect(mockReadApiResultOrThrow).toHaveBeenLastCalledWith(
      '/api/currencies/currencies/options?limit=100',
      undefined,
      { errorMessage: 'Unable to load currencies.' },
    )
    const requestedUrls = mockReadApiResultOrThrow.mock.calls.map(([url]) => String(url))
    expect(requestedUrls.some((url) => url.includes('/api/customers/'))).toBe(false)
    expect(options).toEqual([
      { value: 'EUR', label: 'EUR - Euro', color: null, icon: null },
      { value: 'USD', label: 'USD', color: null, icon: null },
    ])
  })

  it('surfaces a failed currency lookup instead of returning a fallback list', async () => {
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-count')).toHaveTextContent('2')
    })
    await openCreateDialog()

    mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('Forbidden'))
    await expect(capturedFetchOptions!()).rejects.toThrow('Forbidden')
  })

  it('passes perspective.tableId so catalog.price-kinds.list DataTable extension spots resolve (#11671)', async () => {
    capturedDataTablePerspective = undefined
    render(<PriceKindSettings />)
    await waitFor(() => {
      expect(screen.getByTestId('data-table')).toHaveAttribute('data-table-id', 'catalog.price-kinds.list')
    })
    expect(capturedDataTablePerspective).toEqual({ tableId: 'catalog.price-kinds.list' })
  })
})
