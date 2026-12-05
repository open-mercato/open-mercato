/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CompletePutawayTaskDialog } from '../CompletePutawayTaskDialog'

const mockApiCall = jest.fn()
const mockRunMutation = jest.fn()
const mockInvalidateQueries = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => mockRunMutation(...args),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
}))

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}))

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
  }: {
    placeholder: string
    value: string
    onChange: (v: string) => void
  }) => (
    <input
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      data-testid={`combobox-${placeholder}`}
    />
  ),
}))

jest.mock('../inventoryMutationLoaders', () => ({
  loadBinLocationOptions: jest.fn(async () => [{ value: 'loc-1', label: 'BIN-1' }]),
  resolveLocationLabel: jest.fn(async () => 'BIN-1'),
}))

const access = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canManagePutaway: true,
} as any

const task = {
  id: '11111111-1111-4111-8111-111111111111',
  warehouseId: '22222222-2222-4222-8222-222222222222',
  quantity: 5,
  targetLocationId: '33333333-3333-4333-8333-333333333333',
  updatedAt: '2026-08-22T10:00:00.000Z',
}

describe('CompletePutawayTaskDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) =>
      operation(),
    )
  })

  it('renders the complete putaway dialog', () => {
    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={task}
      />,
    )

    expect(screen.getByTestId('complete-putaway-submit')).toBeTruthy()
    expect(screen.getByTestId('complete-putaway-qty')).toBeTruthy()
  })

  it('shows a translatable error instead of the raw zod message when the target location is empty', async () => {
    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={{ ...task, targetLocationId: null }}
      />,
    )

    fireEvent.click(screen.getByTestId('complete-putaway-submit'))

    expect(await screen.findByText('wms.backend.putaway.complete.errors.targetRequired')).toBeTruthy()
    expect(screen.queryByText('Invalid UUID')).toBeNull()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('shows a translatable error instead of the raw zod message when the confirmed quantity is not positive', async () => {
    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={task}
      />,
    )

    const quantityInput = screen.getByTestId('complete-putaway-qty')
    fireEvent.change(quantityInput, { target: { value: '0' } })
    fireEvent.submit(quantityInput.closest('form') as HTMLFormElement)

    expect(await screen.findByText('wms.backend.putaway.complete.errors.quantityPositive')).toBeTruthy()
    expect(screen.queryByText(/Too small/)).toBeNull()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('rejects quantities above the task and submits the corrected fractional boundary', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: true } })
    render(
      <CompletePutawayTaskDialog open onOpenChange={jest.fn()} access={access} task={{ ...task, quantity: 1.234567 }} />,
    )
    const input = screen.getByTestId('complete-putaway-qty')
    fireEvent.change(input, { target: { value: '1.234569' } })
    fireEvent.click(screen.getByTestId('complete-putaway-submit'))
    expect(mockApiCall).not.toHaveBeenCalled()
    expect(screen.getByText('Confirmed quantity cannot exceed the task quantity.')).toBeTruthy()

    fireEvent.change(input, { target: { value: '1.234567' } })
    fireEvent.click(screen.getByTestId('complete-putaway-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body).confirmedQuantity).toBe(1.234567)
  })

  it('refreshes the optimistic-lock token from a 409 so retry sends a fresh If-Match', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    mockApiCall
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: {
          error: 'record_modified',
          code: 'optimistic_lock_conflict',
          expectedUpdatedAt: task.updatedAt,
          currentUpdatedAt: freshUpdatedAt,
        },
        response: new Response(null, { status: 409 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { ok: true },
        response: new Response(null, { status: 200 }),
      })

    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={task}
      />,
    )

    fireEvent.click(screen.getByTestId('complete-putaway-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(task.updatedAt)

    fireEvent.click(screen.getByTestId('complete-putaway-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
    expect(mockApiCall.mock.calls[1][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
  })

  it('retryLastMutation reuses the closed operation with a fresh If-Match from the lock ref', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    let capturedOperation: (() => Promise<unknown>) | null = null
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => {
      capturedOperation = operation
      return operation()
    })
    mockApiCall
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: {
          error: 'record_modified',
          code: 'optimistic_lock_conflict',
          expectedUpdatedAt: task.updatedAt,
          currentUpdatedAt: freshUpdatedAt,
        },
        response: new Response(null, { status: 409 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { ok: true },
        response: new Response(null, { status: 200 }),
      })

    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={task}
      />,
    )

    fireEvent.click(screen.getByTestId('complete-putaway-submit'))
    await waitFor(() => expect(capturedOperation).toBeTruthy())
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(task.updatedAt)

    await capturedOperation!()
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(mockApiCall.mock.calls[1][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
  })

  it('translates a server-side quantity rejection for a stale task view and marks the confirmed quantity field', async () => {
    const { flash } = jest.requireMock('@open-mercato/ui/backend/FlashMessages') as { flash: jest.Mock }
    const { raiseCrudError } = jest.requireMock('@open-mercato/ui/backend/utils/serverErrors') as {
      raiseCrudError: jest.Mock
    }
    raiseCrudError.mockRejectedValueOnce(
      Object.assign(new Error('putaway_quantity_exceeds_task'), {
        status: 422,
        error: 'putaway_quantity_exceeds_task',
      }),
    )
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 422,
      result: { error: 'putaway_quantity_exceeds_task' },
      response: new Response(null, { status: 422 }),
    })
    const expectedMessage = 'The confirmed quantity exceeds the open quantity of this putaway task.'

    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={task}
      />,
    )

    const quantityInput = screen.getByTestId('complete-putaway-qty')
    fireEvent.change(quantityInput, { target: { value: '4' } })
    fireEvent.click(screen.getByTestId('complete-putaway-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(expectedMessage, 'error'))
    expect(flash).not.toHaveBeenCalledWith('putaway_quantity_exceeds_task', 'error')
    expect(await screen.findByText(expectedMessage)).toBeTruthy()
    expect(quantityInput).toHaveAttribute('aria-invalid', 'true')
  })

  it('completes only when the scanned serial matches the selected task', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: true },
      response: new Response(null, { status: 200 }),
    })
    render(
      <CompletePutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={{ ...task, quantity: 1, serialNumber: 'S1' }}
      />,
    )

    expect(screen.getByTestId('complete-putaway-qty')).toHaveAttribute('readonly')
    const serialInput = screen.getByRole('textbox', { name: 'Confirm serial' })
    expect(serialInput).toBe(screen.getByTestId('complete-putaway-serial'))
    expect(serialInput).toHaveAttribute('aria-required', 'true')
    expect(screen.getByText('Confirm serial').closest('label')).toHaveAttribute('for', serialInput.id)
    expect(screen.getByTestId('complete-putaway-expected-serial').textContent).toContain('S1')

    fireEvent.change(serialInput, { target: { value: 'S2' } })
    fireEvent.click(screen.getByTestId('complete-putaway-submit'))
    expect(await screen.findByText('The scanned serial does not match this task.')).toBeTruthy()
    expect(serialInput).toHaveAttribute('aria-invalid', 'true')
    expect(serialInput).toHaveAccessibleDescription('The scanned serial does not match this task.')
    expect(mockApiCall).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId('complete-putaway-serial'), { target: { value: ' S1 ' } })
    fireEvent.click(screen.getByTestId('complete-putaway-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(String(mockApiCall.mock.calls[0][0])).toContain(task.id)
  })
})
