/** @jest-environment jsdom */

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'

const apiCallMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const runMutationMock = jest.fn()
const flashMock = jest.fn()
const mockLockHeader = jest.fn()
const mockTranslate = (key: string) => key

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: (timestamp: string) => mockLockHeader(timestamp),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: runMutationMock, retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => flashMock(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: () => null,
  ErrorMessage: ({ label }: { label: string }) => <p>{label}</p>,
}))

import { ShareDialog } from '../backend/documents/components/ShareDialog'
import { PRINCIPAL_DEBOUNCE_MS } from '../backend/documents/components/principalPickerModel'
import { useShareDialog } from '../backend/documents/components/useShareDialog'

const documentId = '11111111-1111-4111-8111-111111111111'
const principalId = '22222222-2222-4222-8222-222222222222'
const share = {
  id: '33333333-3333-4333-8333-333333333333',
  principalType: 'user' as const,
  principalId,
  principalLabel: 'Ada Lovelace',
  principalSecondary: 'ada@example.com',
  resolved: true,
  permission: 'viewer' as const,
  updatedAt: '2026-07-10T10:00:00.000Z',
}

describe('useShareDialog mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    apiCallOrThrowMock.mockReset()
    apiCallMock.mockResolvedValue({ ok: true, result: { items: [] } })
    runMutationMock.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
  })

  it('updates and removes the 501st share using its fresh timestamp without losing earlier rows', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({ ...share, id: `share-${index}`, principalId: `user-${index}` }))
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: firstPage, truncated: true, nextCursor: 'time:id' } })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, result: { items: [share], truncated: false } })
    const updatedAt = '2026-07-11T10:00:00.000Z'
    apiCallOrThrowMock.mockResolvedValue({ ok: true, result: { updatedAt } })
    const { result } = renderHook(() => useShareDialog({ documentId, open: true, canManage: true }))
    await act(async () => { await Promise.resolve() })
    expect(result.current.truncated).toBe(true)
    await act(async () => { await result.current.loadMore?.() })
    expect(result.current.error).toBe('documents.share.dialog.error.load')
    expect(result.current.shares).toEqual(firstPage)
    await act(async () => { await result.current.loadMore?.() })
    expect(apiCallMock.mock.calls[2][0]).toBe(`/api/documents/${documentId}/shares?cursor=time%3Aid`)
    expect(result.current.truncated).toBe(false)
    expect(result.current.shares).toHaveLength(501)
    await act(async () => { await result.current.changePermission(result.current.shares[500]!, 'editor') })
    expect(result.current.shares[500]).toMatchObject({ ...share, permission: 'editor', updatedAt })
    await act(async () => { await result.current.removeShare(result.current.shares[500]!) })
    expect(mockLockHeader.mock.calls).toEqual([[share.updatedAt], [updatedAt]])
    expect(apiCallOrThrowMock.mock.calls.map(([, request]) => [request.method, JSON.parse(request.body)])).toEqual([
      ['PUT', { id: share.id, permission: 'editor' }],
      ['DELETE', { id: share.id }],
    ])
    expect(result.current.shares).toEqual(firstPage)
  })

  it('synchronously ignores a repeated add while the first request is in flight', async () => {
    let resolveAdd: ((value: unknown) => void) | undefined
    apiCallOrThrowMock.mockImplementation(() => new Promise((resolve) => { resolveAdd = resolve }))
    const { result } = renderHook(() => useShareDialog({ documentId, open: true, canManage: true }))

    await act(async () => { await Promise.resolve() })
    act(() => { result.current.setPrincipalId(principalId) })

    let first: Promise<void> | undefined
    let repeated: Promise<void> | undefined
    act(() => {
      first = result.current.addShare()
      repeated = result.current.addShare()
    })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(result.current.isSubmitting).toBe(true)

    await act(async () => {
      resolveAdd?.({ ok: true, result: {} })
      await Promise.all([first, repeated])
    })

    expect(runMutationMock).toHaveBeenCalledTimes(1)
    expect(flashMock).toHaveBeenCalledWith('documents.share.dialog.success.add', 'success')
    expect(result.current.isSubmitting).toBe(false)
  })

  it('synchronously ignores repeated and competing mutations for the same share', async () => {
    let resolveUpdate: ((value: unknown) => void) | undefined
    apiCallOrThrowMock.mockImplementation(() => new Promise((resolve) => { resolveUpdate = resolve }))
    const { result } = renderHook(() => useShareDialog({ documentId, open: true, canManage: true }))

    await act(async () => { await Promise.resolve() })

    let first: Promise<void> | undefined
    let repeated: Promise<void> | undefined
    let competing: Promise<void> | undefined
    act(() => {
      first = result.current.changePermission(share, 'editor')
      repeated = result.current.changePermission(share, 'editor')
      competing = result.current.removeShare(share)
    })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(runMutationMock).toHaveBeenCalledTimes(1)
    expect(result.current.pendingShareIds.has(share.id)).toBe(true)

    await act(async () => {
      resolveUpdate?.({ ok: true, result: {} })
      await Promise.all([first, repeated, competing])
    })

    expect(result.current.pendingShareIds.has(share.id)).toBe(false)
  })

  it('keeps the newest share list when loads resolve out of order', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    apiCallMock.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve) }))
    const { result } = renderHook(() => useShareDialog({ documentId, open: true, canManage: true }))

    let newerLoad: Promise<void> | undefined
    act(() => { newerLoad = result.current.reload() })
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolvers[1]?.({
        ok: true,
        result: { items: [{ ...share, id: '44444444-4444-4444-8444-444444444444', principalLabel: 'New value' }] },
      })
      await newerLoad
    })
    expect(result.current.shares.map((row) => row.principalLabel)).toEqual(['New value'])

    await act(async () => {
      resolvers[0]?.({ ok: true, result: { items: [{ ...share, principalLabel: 'Stale value' }] } })
      await Promise.resolve()
    })

    expect(result.current.shares.map((row) => row.principalLabel)).toEqual(['New value'])
    expect(result.current.isLoading).toBe(false)
  })

  it('does not let an older document mutation replace the active document shares', async () => {
    const nextDocumentId = '55555555-5555-4555-8555-555555555555'
    let resolveUpdate: ((value: unknown) => void) | undefined
    apiCallOrThrowMock.mockImplementation(() => new Promise((resolve) => { resolveUpdate = resolve }))
    apiCallMock.mockImplementation((path: string) => Promise.resolve({
      ok: true,
      result: {
        items: [{
          ...share,
          id: path.includes(nextDocumentId)
            ? '66666666-6666-4666-8666-666666666666'
            : share.id,
          principalLabel: path.includes(nextDocumentId) ? 'Document B' : 'Document A',
        }],
      },
    }))
    const { result, rerender } = renderHook(
      ({ activeDocumentId }) => useShareDialog({ documentId: activeDocumentId, open: true, canManage: true }),
      { initialProps: { activeDocumentId: documentId } },
    )

    await act(async () => { await Promise.resolve() })
    let mutation: Promise<void> | undefined
    act(() => { mutation = result.current.changePermission(share, 'editor') })

    rerender({ activeDocumentId: nextDocumentId })
    await act(async () => { await Promise.resolve() })
    expect(result.current.shares.map((row) => row.principalLabel)).toEqual(['Document B'])

    await act(async () => {
      resolveUpdate?.({ ok: true, result: {} })
      await mutation
    })

    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(result.current.shares.map((row) => row.principalLabel)).toEqual(['Document B'])
  })
})

describe('ShareDialog recipient selection', () => {
  const search = () => screen.getByRole('combobox', { name: 'documents.share.dialog.principalSearch' }) as HTMLInputElement
  const addButton = () => screen.getByRole('button', { name: 'documents.share.dialog.add' }) as HTMLButtonElement
  const selectRecipient = async () => {
    fireEvent.change(search(), { target: { value: 'Ada' } })
    await act(async () => { jest.advanceTimersByTime(PRINCIPAL_DEBOUNCE_MS) })
    fireEvent.click(screen.getByRole('option', { name: 'Ada Lovelace' }))
    expect(search().value).toBe('Ada Lovelace')
    expect(addButton().disabled).toBe(false)
  }
  const selectTier = async () => {
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'documents.share.dialog.permission' }), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { name: 'documents.permissions.editor' }))
  }

  beforeEach(() => {
    jest.useFakeTimers()
    Element.prototype.scrollIntoView = jest.fn()
    jest.clearAllMocks()
    apiCallMock.mockImplementation(async (path: string) => ({
      ok: true,
      result: { items: path.includes('/principals?') ? [{ id: principalId, label: 'Ada Lovelace' }] : [] },
    }))
    apiCallOrThrowMock.mockReset().mockResolvedValue({ ok: true, result: {} })
    runMutationMock.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
  })

  afterEach(() => jest.useRealTimers())

  it('shows incomplete access and appends the next page while retaining existing rows', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [share], truncated: true, nextCursor: 'another' } })
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...share, id: 'later', principalLabel: 'Grace Hopper' }], truncated: false } })
    render(<ShareDialog documentId={documentId} open onOpenChange={jest.fn()} />)
    await screen.findByText('documents.share.dialog.partial')
    fireEvent.click(screen.getByRole('button', { name: 'documents.share.picker.loadMore' }))
    await screen.findByText('Grace Hopper')
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.queryByText('documents.share.dialog.partial')).toBeNull()
    expect(screen.queryByText('documents.share.picker.loadMore')).toBeNull()
  })

  it.each(['close', 'escape', 'switch'])('requires a new visible choice after %s', async (action) => {
    const onOpenChange = jest.fn()
    const props = { documentId, open: true, onOpenChange }
    const view = render(<ShareDialog {...props} />)
    if (action === 'switch') {
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'documents.share.dialog.principalType' }), { key: 'ArrowDown' })
      fireEvent.click(await screen.findByRole('option', { name: 'documents.share.principalTypes.role' }))
    }
    await selectRecipient()
    await selectTier()
    expect(screen.getByRole('combobox', { name: 'documents.share.dialog.permission' }).textContent).toContain('editor')
    if (action === 'switch') {
      view.rerender(<ShareDialog {...props} documentId="other-document" />)
    } else {
      if (action === 'escape') fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      else fireEvent.click(screen.getByRole('button', { name: 'documents.actions.close' }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      view.rerender(<ShareDialog {...props} open={false} />)
      view.rerender(<ShareDialog {...props} />)
    }
    await act(async () => { await Promise.resolve() })
    expect(search().value).toBe('')
    expect(addButton().disabled).toBe(true)
    expect(screen.getByRole('combobox', { name: 'documents.share.dialog.principalType' }).textContent).toContain('user')
    expect(screen.getByRole('combobox', { name: 'documents.share.dialog.permission' }).textContent).toContain('viewer')
    fireEvent.keyDown(search(), { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(search(), { key: 'Enter', metaKey: true })
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('keeps the next selection when a previous submission finishes after reopening', async () => {
    let finish!: () => void
    apiCallOrThrowMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const props = { documentId, open: true, onOpenChange: jest.fn() }
    const view = render(<ShareDialog {...props} />)
    await selectRecipient()
    fireEvent.keyDown(search(), { key: 'Enter', metaKey: true })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    view.rerender(<ShareDialog {...props} open={false} />)
    view.rerender(<ShareDialog {...props} />)
    expect(search().value).toBe('')
    expect(addButton().disabled).toBe(true)
    await selectRecipient()
    await act(async () => finish())
    expect(flashMock).not.toHaveBeenCalled()
    expect(search().value).toBe('Ada Lovelace')
    expect(addButton().disabled).toBe(false)
  })
})
