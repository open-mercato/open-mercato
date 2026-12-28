/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { AssignPutawayTaskDialog } from '../AssignPutawayTaskDialog'
import { loadAssigneeOptions } from '../inventoryMutationLoaders'
import type { WmsInventoryMutationAccess } from '../useWmsInventoryMutationAccess'

const mockApiCall = jest.fn()
const mockRunMutation = jest.fn()
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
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

type ComboboxProps = { value: string; loadSuggestions?: (query: string) => Promise<unknown> }
const mockComboboxProps: ComboboxProps[] = []

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: (props: ComboboxProps) => {
    mockComboboxProps.push(props)
    return null
  },
}))

jest.mock('../inventoryMutationLoaders', () => ({
  loadAssigneeOptions: jest.fn(async () => ({ canListUsers: true, options: [] })),
  resolveAssigneeLabel: jest.fn(async (value: string) => value),
}))

const USER_ID = '99999999-9999-4999-8999-999999999999'
const OTHER_USER_ID = '88888888-8888-4888-8888-888888888888'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const UPDATED_AT = '2026-08-22T10:00:00.000Z'

const access = {
  loading: false,
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '11111111-1111-4111-8111-111111111111',
  userId: USER_ID,
  scopeReady: true,
} as unknown as WmsInventoryMutationAccess

describe('AssignPutawayTaskDialog', () => {
  const mockLoadAssigneeOptions = jest.mocked(loadAssigneeOptions)

  beforeEach(() => {
    jest.clearAllMocks()
    mockLoadAssigneeOptions.mockReset().mockResolvedValue({ canListUsers: true, options: [] })
    mockComboboxProps.length = 0
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) =>
      operation(),
    )
  })

  it('waits for directory access and submits only the current user when denied', async () => {
    let finishDirectoryCheck: (result: Awaited<ReturnType<typeof loadAssigneeOptions>>) => void = () => {}
    mockLoadAssigneeOptions.mockReturnValueOnce(new Promise((resolve) => {
      finishDirectoryCheck = resolve
    }))
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { ok: true } })

    render(
      <AssignPutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={{ id: TASK_ID, assignedTo: OTHER_USER_ID, updatedAt: UPDATED_AT }}
      />,
    )

    const dialog = screen.getByRole('dialog')
    const submit = screen.getByRole('button', { name: 'Assign' })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    expect(mockApiCall).not.toHaveBeenCalled()
    expect(mockComboboxProps).toHaveLength(0)

    await act(async () => finishDirectoryCheck({ canListUsers: false, options: [] }))
    expect(screen.getByText('Me')).toBeTruthy()
    expect(screen.getByText('Only the current user can be assigned without user-directory access.')).toBeTruthy()
    expect(dialog.textContent).not.toContain(OTHER_USER_ID)
    expect(mockComboboxProps).toHaveLength(0)
    expect(submit.hasAttribute('disabled')).toBe(false)

    fireEvent.click(submit)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body).assignedTo).toBe(USER_ID)
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(UPDATED_AT)
    expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('keeps assignment disabled when directory checking fails and there is no current user', async () => {
    mockLoadAssigneeOptions.mockRejectedValueOnce(new Error('[internal] Directory unavailable'))
    render(
      <AssignPutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={{ ...access, userId: null, scopeReady: false }}
        task={{ id: TASK_ID, assignedTo: OTHER_USER_ID }}
      />,
    )

    await screen.findByText('Only the current user can be assigned without user-directory access.')
    expect(screen.getByRole('button', { name: 'Assign' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('dialog').textContent).not.toContain(OTHER_USER_ID)
    expect(mockComboboxProps).toHaveLength(0)
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('keeps assignment disabled until organization scope is ready and submits once hydrated', async () => {
    mockLoadAssigneeOptions.mockResolvedValue({ canListUsers: false, options: [] })
    mockApiCall.mockResolvedValueOnce({ ok: true, result: { ok: true } })

    const { rerender } = render(
      <AssignPutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={{ ...access, organizationId: null, tenantId: null, scopeReady: false }}
        task={{ id: TASK_ID, assignedTo: OTHER_USER_ID, updatedAt: UPDATED_AT }}
      />,
    )

    await screen.findByText('Only the current user can be assigned without user-directory access.')
    const submit = screen.getByRole('button', { name: 'Assign' })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
    expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'error')
    expect(mockApiCall).not.toHaveBeenCalled()

    rerender(
      <AssignPutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={{ id: TASK_ID, assignedTo: OTHER_USER_ID, updatedAt: UPDATED_AT }}
      />,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Assign' }).hasAttribute('disabled')).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toMatchObject({
      organizationId: access.organizationId,
      tenantId: access.tenantId,
      assignedTo: USER_ID,
    })
  })

  it('keeps the dialog open on a 409 and retries with the refreshed token', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    const onOpenChange = jest.fn()
    const onSuccess = jest.fn()
    mockApiCall
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: {
          error: 'record_modified',
          code: 'optimistic_lock_conflict',
          expectedUpdatedAt: UPDATED_AT,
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
      <AssignPutawayTaskDialog
        open
        onOpenChange={onOpenChange}
        access={access}
        task={{ id: TASK_ID, assignedTo: USER_ID, updatedAt: UPDATED_AT }}
        onSuccess={onSuccess}
      />,
    )

    const submit = await screen.findByRole('button', { name: 'Assign' })
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
    fireEvent.click(submit)

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(UPDATED_AT)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByRole('button', { name: 'Assign' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
    expect(mockApiCall.mock.calls[1][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
  })

  it('keeps loadSuggestions stable after loading suggestions so the combobox does not reload in a loop', async () => {
    mockLoadAssigneeOptions.mockResolvedValue({
      canListUsers: true,
      options: [{ value: 'user-e', label: 'Eve' }],
    })

    render(
      <AssignPutawayTaskDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        task={{ id: TASK_ID, assignedTo: OTHER_USER_ID, updatedAt: UPDATED_AT }}
        onSuccess={jest.fn()}
      />,
    )

    await waitFor(() => expect(mockComboboxProps.length).toBeGreaterThan(0))
    expect(mockLoadAssigneeOptions).toHaveBeenCalledTimes(1)
    expect(mockComboboxProps[mockComboboxProps.length - 1].value).toBe(OTHER_USER_ID)
    const initialLoader = mockComboboxProps[mockComboboxProps.length - 1].loadSuggestions

    await act(async () => {
      await initialLoader?.('E')
    })
    await act(async () => {
      await mockComboboxProps[mockComboboxProps.length - 1].loadSuggestions?.('E')
    })

    const renderCountAfterLoads = mockComboboxProps.length
    await act(async () => {
      await mockComboboxProps[mockComboboxProps.length - 1].loadSuggestions?.('E')
    })

    expect(mockComboboxProps[mockComboboxProps.length - 1].loadSuggestions).toBe(initialLoader)
    expect(mockComboboxProps.length).toBe(renderCountAfterLoads)
  })
})
