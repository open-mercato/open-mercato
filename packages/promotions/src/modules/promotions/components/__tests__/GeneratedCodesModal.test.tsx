/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { GeneratedCodesModal } from '../GeneratedCodesModal'

const mockApiCall = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => '/backend/codes/test',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

const CODE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

describe('GeneratedCodesModal search and pagination', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('resets pagination to page 1 when searching and ignores stale responses', async () => {
    let resolveStale: ((value: unknown) => void) | null = null
    const page1Items = Array.from({ length: 10 }, (_, idx) => ({
      id: `id-p1-${idx}`,
      code: `H-PAGE1-${idx}`,
      active: true,
    }))
    const page2Items = [
      { id: 'id-p2-0', code: 'H-PAGE2-0', active: true },
      { id: 'id-p2-1', code: 'H-5SMED8JA', active: false },
    ]

    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        result: { items: page1Items, total: 12, page: 1, pageSize: 10 },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { items: page2Items, total: 12, page: 2, pageSize: 10 },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: {
          items: [{ id: 'id-p2-1', code: 'H-5SMED8JA', active: false }],
          total: 1,
          page: 1,
          pageSize: 10,
        },
      })

    renderWithProviders(<GeneratedCodesModal open onOpenChange={() => {}} codeId={CODE_ID} />)

    await waitFor(() => expect(screen.getByText('H-PAGE1-0')).toBeInTheDocument())
    expect(mockApiCall).toHaveBeenLastCalledWith(
      `/api/promotions/codes/${CODE_ID}/generated?page=1&pageSize=10`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      expect.anything(),
    )

    // Advance to page 2 first so we prove search resets page back to 1.
    const nextButton = screen.getByRole('button', { name: /next/i })
    fireEvent.click(nextButton)
    await waitFor(() => expect(screen.getByText('H-PAGE2-0')).toBeInTheDocument())
    expect(mockApiCall).toHaveBeenLastCalledWith(
      `/api/promotions/codes/${CODE_ID}/generated?page=2&pageSize=10`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      expect.anything(),
    )

    // First search triggers an in-flight (stale) request with page=1.
    const searchInput = screen.getByPlaceholderText('Search generated codes...')
    fireEvent.change(searchInput, { target: { value: 'H-5' } })
    act(() => {
      jest.advanceTimersByTime(1000)
    })
    await waitFor(() =>
      expect(mockApiCall).toHaveBeenCalledWith(
        `/api/promotions/codes/${CODE_ID}/generated?page=1&pageSize=10&search=H-5`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
        expect.anything(),
      ),
    )

    // Second search supersedes the first before it settles.
    fireEvent.change(searchInput, { target: { value: 'H-5SMED8JA' } })
    act(() => {
      jest.advanceTimersByTime(1000)
    })
    await waitFor(() => expect(screen.getByText('H-5SMED8JA')).toBeInTheDocument())
    expect(mockApiCall).toHaveBeenLastCalledWith(
      `/api/promotions/codes/${CODE_ID}/generated?page=1&pageSize=10&search=H-5SMED8JA`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      expect.anything(),
    )

    // Resolve the stale earlier request and verify it does NOT overwrite the newer result.
    act(() => {
      resolveStale?.({
        ok: true,
        result: { items: [{ id: 'stale-id', code: 'H-STALE', active: true }], total: 1, page: 1, pageSize: 10 },
      })
    })
    await waitFor(() => {
      expect(screen.getByText('H-5SMED8JA')).toBeInTheDocument()
      expect(screen.queryByText('H-STALE')).not.toBeInTheDocument()
    })
  })
})
