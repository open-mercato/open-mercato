/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import StaffLeaveRequestDetailPage from '../page'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/i18n/context')
  return { ...actual, useT: () => mockTranslate }
})

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => `/backend/staff/leave-requests/${REQUEST_ID}`,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/messages', () => ({ SendObjectMessageDialog: () => null }))

jest.mock('@open-mercato/core/modules/staff/components/LeaveRequestForm', () => ({
  LeaveRequestForm: () => <div data-testid="leave-request-form" />,
  buildLeaveRequestPayload: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return { ...actual, apiCallOrThrow: jest.fn(), readApiResultOrThrow: jest.fn() }
})

const mockReadApiResultOrThrow = readApiResultOrThrow as jest.MockedFunction<typeof readApiResultOrThrow>
const mockApiCallOrThrow = apiCallOrThrow as jest.MockedFunction<typeof apiCallOrThrow>
const mockFlash = flash as jest.MockedFunction<typeof flash>

function buildRecord(status: string) {
  return {
    id: REQUEST_ID,
    status,
    start_date: '2025-03-03',
    end_date: '2025-03-04',
    updated_at: '2025-03-01T10:00:00.000Z',
  }
}

describe('StaffLeaveRequestDetailPage stale decision', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['accept', 'Approve', 'Leave request is already finalized.', 'approved'],
    ['reject', 'Reject', 'Leave request not found.', 'rejected'],
  ])('surfaces the API error and reloads the record when %s fails', async (_action, buttonLabel, apiError, currentStatus) => {
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({ items: [buildRecord('pending')] } as never)
      .mockResolvedValueOnce({ items: [buildRecord(currentStatus)] } as never)
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(new Error(apiError), { status: 400 }))

    render(<StaffLeaveRequestDetailPage params={{ id: REQUEST_ID }} />)

    fireEvent.click(await screen.findByRole('button', { name: buttonLabel }))

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(apiError, 'error'))
    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('button', { name: buttonLabel })).toBeNull())
    expect(mockFlash).not.toHaveBeenCalledWith(expect.any(String), 'success')
  })

  it('locks both buttons during the request and preserves the decision draft on conflict', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ items: [buildRecord('pending')] } as never)
    let reject!: (err: Error) => void
    mockApiCallOrThrow.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))

    render(<StaffLeaveRequestDetailPage params={{ id: REQUEST_ID }} />)
    const approve = await screen.findByRole('button', { name: 'Approve' }) as HTMLButtonElement
    const decline = screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement
    const comment = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(comment, { target: { value: 'Save this draft' } })
    fireEvent.click(approve)
    expect(approve.disabled).toBe(true)
    expect(decline.disabled).toBe(true)
    reject(Object.assign(new Error('Conflict'), { status: 409 }))
    await waitFor(() => expect(approve.disabled).toBe(false))
    expect(comment.value).toBe('Save this draft')
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
  })

  it('reloads the record after a successful decision', async () => {
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({ items: [buildRecord('pending')] } as never)
      .mockResolvedValueOnce({ items: [buildRecord('approved')] } as never)
    mockApiCallOrThrow.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } } as never)

    render(<StaffLeaveRequestDetailPage params={{ id: REQUEST_ID }} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Leave request approved.', 'success'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull())
  })
})
