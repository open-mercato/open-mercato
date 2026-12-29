/** @jest-environment jsdom */

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'

const apiCallMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const runMutationMock = jest.fn()
const retryLastMutationMock = jest.fn()
const mockSearchParams = new URLSearchParams()

jest.mock('next/navigation', () => ({ useSearchParams: () => mockSearchParams }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: () => null,
  ErrorMessage: ({ label }: { label: string }) => <p>{label}</p>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  withScopedApiRequestHeaders: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: runMutationMock,
    retryLastMutation: retryLastMutationMock,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key === 'documents.users.unknown' ? 'Unknown user' : key
  return { useT: () => translate, useLocale: () => 'en' }
})

import { useDocumentComments } from '../backend/documents/[id]/useDocumentComments'
import { CommentsRail } from '../backend/documents/[id]/CommentsRail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

function comment(id: string, documentId: string) {
  return {
    id,
    documentId,
    parentCommentId: null,
    authorUserId: `author-${id}`,
    body: id,
    mentions: [],
    anchor: null,
    resolvedAt: null,
    resolvedByUserId: null,
    createdAt: '2026-07-14T10:00:00.000Z',
    updatedAt: '2026-07-14T10:00:00.000Z',
    canResolve: false,
    replies: [],
  }
}

function pagePayload(documentId: string, page: number, totalPages: number) {
  return {
    items: [comment(`${documentId}-page-${page}`, documentId)],
    userLabels: {},
    totalPages,
  }
}

async function flushPromises(iterations = 4): Promise<void> {
  for (let index = 0; index < iterations; index += 1) await Promise.resolve()
}

describe('comment notification destinations', () => {
  const documentId = 'document-one'
  const thread = comment('root', documentId)
  const reply = { ...comment('reply', documentId), parentCommentId: thread.id }
  const rail = () => <CommentsRail documentId={documentId} editor={null} canComment={false} />

  beforeEach(() => {
    jest.clearAllMocks()
    apiCallMock.mockReset()
    Element.prototype.scrollIntoView = jest.fn()
  })

  afterEach(() => { mockSearchParams.delete('commentId') })

  it('waits for the linked reply on an older page and focuses it once', async () => {
    mockSearchParams.set('commentId', reply.id)
    let finish!: (value: unknown) => void
    apiCallMock.mockResolvedValueOnce({ ok: true, result: pagePayload(documentId, 1, 2) })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const view = render(rail())
    await act(async () => { await flushPromises() })
    expect(flash).not.toHaveBeenCalled()
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
    await act(async () => finish({ ok: true, result: { items: [{ ...thread, replies: [reply] }] } }))
    expect(document.activeElement).toBe(screen.getByText('reply').closest('article'))
    view.rerender(rail())
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })

  it('refreshes for same-document links and reports a removed target without stealing focus', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [thread] } })
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...thread, replies: [reply] }] } })
      .mockResolvedValueOnce({ ok: true, result: { items: [comment('other', documentId)] } })
    const view = render(rail())
    await screen.findByText('root')
    mockSearchParams.set('commentId', reply.id)
    view.rerender(rail())
    const linked = await screen.findByText('reply')
    expect(document.activeElement).toBe(linked.closest('article'))
    expect(flash).not.toHaveBeenCalled()
    mockSearchParams.set('commentId', thread.id)
    view.rerender(rail())
    await screen.findByText('other')
    expect(flash).toHaveBeenCalledWith('documents.comments.notFound', 'info')
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(apiCallMock).toHaveBeenCalledTimes(3)
  })
})

describe('comment mention recipients', () => {
  const documentId = 'document-one'
  const users = [
    { id: 'one', label: 'Alex', secondary: 'first@example.com' },
    { id: 'two', label: 'Alex Smith', secondary: 'second@example.com' },
    { id: 'three', label: 'Alex', secondary: 'third@example.com' },
  ]

  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    apiCallMock.mockReset().mockImplementation(async (path: string) => {
      if (path.endsWith('/access-check')) return { ok: true, result: { withoutAccess: [] } }
      if (path.includes('/principals?')) return { ok: true, result: { items: users } }
      return { ok: true, result: pagePayload(documentId, 1, 1) }
    })
    apiCallOrThrowMock.mockReset().mockResolvedValue({ ok: true })
    runMutationMock.mockReset().mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
  })

  afterEach(() => jest.useRealTimers())

  async function pick(email: string) {
    fireEvent.click(screen.getByRole('button', { name: 'documents.comments.actions.mention' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Alex' } })
    await act(async () => { jest.advanceTimersByTime(250) })
    fireEvent.click(screen.getByText(email))
  }

  it.each([
    ['second@example.com', '@Alex Smith ', 0, 'two'],
    ['second@example.com', '@Alex Smith', 11, 'two'],
    ['third@example.com', '@Alex ', 0, 'three'],
    ['third@example.com', '@Alex ', 6, 'one'],
    ['first@example.com', '@Alex @Alex ', 12, 'one'],
  ] as const)('checks and submits only surviving recipients after selecting %s and editing to %s at %i', async (email, value, caret, recipient) => {
    render(<CommentsRail documentId={documentId} editor={null} canComment canShare />)
    await pick('first@example.com')
    await pick(email)
    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, { target: { value, selectionStart: caret } })
    fireEvent.change(textarea, { target: { value: `Review ${value}`, selectionStart: 7 } })
    fireEvent.change(textarea, { target: { value: `Review ${value.trim()}!` } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'documents.comments.actions.send' }))
    })
    const checks = apiCallMock.mock.calls.filter(([path]) => path.endsWith('/access-check'))
    expect(checks).toHaveLength(1)
    expect(JSON.parse(checks[0][1].body)).toEqual({ userIds: [recipient] })
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body)).toMatchObject({
      body: `Review ${value.trim()}!`,
      mentions: [{ userId: recipient }],
    })
  })
})

describe('document comments reload', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    apiCallMock.mockReset()
    apiCallOrThrowMock.mockReset()
    runMutationMock.mockReset()
    retryLastMutationMock.mockReset()
  })

  it('loads page one first, then fetches remaining pages concurrently in chronological order', async () => {
    const documentId = 'document-one'
    let resolveFirstPage: ((value: unknown) => void) | null = null
    apiCallMock.mockImplementation((path: string) => {
      const page = Number(new URL(path, 'http://localhost').searchParams.get('page'))
      if (page === 1) return new Promise((resolve) => { resolveFirstPage = resolve })
      return Promise.resolve({ ok: true, status: 200, result: pagePayload(documentId, page, 3) })
    })

    const { result } = renderHook(() => useDocumentComments({
      documentId,
      editor: null,
      canComment: true,
      canShare: true,
    }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(apiCallMock.mock.calls[0]?.[0]).toContain('page=1')

    await act(async () => {
      resolveFirstPage?.({ ok: true, status: 200, result: pagePayload(documentId, 1, 3) })
      await flushPromises()
    })

    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    expect(apiCallMock).toHaveBeenCalledTimes(3)
    expect(apiCallMock.mock.calls.slice(1).map(([path]) => path)).toEqual([
      expect.stringContaining('page=2'),
      expect.stringContaining('page=3'),
    ])
    expect(result.current.comments.map((entry) => entry.id)).toEqual([
      `${documentId}-page-3`,
      `${documentId}-page-2`,
      `${documentId}-page-1`,
    ])
  })

  it('aborts and ignores an obsolete document request', async () => {
    const firstDocumentId = 'document-one'
    const secondDocumentId = 'document-two'
    let resolveFirstDocument: ((value: unknown) => void) | null = null
    apiCallMock.mockImplementation((path: string) => {
      if (path.includes(firstDocumentId)) {
        return new Promise((resolve) => { resolveFirstDocument = resolve })
      }
      return Promise.resolve({ ok: true, status: 200, result: pagePayload(secondDocumentId, 1, 1) })
    })

    const { result, rerender } = renderHook(
      ({ documentId }: { documentId: string }) => useDocumentComments({
        documentId,
        editor: null,
        canComment: true,
        canShare: true,
      }),
      { initialProps: { documentId: firstDocumentId } },
    )

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    const firstSignal = (apiCallMock.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined)?.signal
    rerender({ documentId: secondDocumentId })

    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    expect(result.current.comments.map((entry) => entry.documentId)).toEqual([secondDocumentId])
    expect(firstSignal?.aborted).toBe(true)

    await act(async () => {
      resolveFirstDocument?.({ ok: true, status: 200, result: pagePayload(firstDocumentId, 1, 1) })
      await flushPromises()
    })
    expect(result.current.comments.map((entry) => entry.documentId)).toEqual([secondDocumentId])
  })

  it('cancels an open grant-access prompt when the document context changes', async () => {
    const firstDocumentId = 'document-one'
    const secondDocumentId = 'document-two'
    apiCallMock.mockImplementation((path: string) => {
      if (path.endsWith('/comments/access-check')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            shareableUserIds: ['mentioned-user'],
            withoutAccessUsers: [{ userId: 'mentioned-user', label: 'Mentioned user', secondary: null }],
          },
        })
      }
      const documentId = path.includes(secondDocumentId) ? secondDocumentId : firstDocumentId
      return Promise.resolve({ ok: true, status: 200, result: pagePayload(documentId, 1, 1) })
    })

    const { result, rerender } = renderHook(
      ({ documentId }: { documentId: string }) => useDocumentComments({
        documentId,
        editor: null,
        canComment: true,
        canShare: true,
      }),
      { initialProps: { documentId: firstDocumentId } },
    )

    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    act(() => {
      result.current.setBody('Hello @Mentioned user')
      result.current.setPendingMentions([{ userId: 'mentioned-user', name: 'Mentioned user' }])
    })

    let submitPromise: Promise<void> | undefined
    act(() => { submitPromise = result.current.submit() })
    await waitFor(() => expect(result.current.grantAccessNames).toEqual(['Mentioned user']))

    rerender({ documentId: secondDocumentId })
    await act(async () => { await submitPromise })

    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    expect(result.current.comments.map((entry) => entry.documentId)).toEqual([secondDocumentId])
    expect(result.current.grantAccessNames).toBeNull()
    expect(result.current.isSubmitting).toBe(false)
    expect(runMutationMock).not.toHaveBeenCalled()
  })

  it('cancels an open grant-access prompt when the comments rail unmounts', async () => {
    const documentId = 'document-one'
    apiCallMock.mockImplementation((path: string) => {
      if (path.endsWith('/comments/access-check')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            shareableUserIds: ['mentioned-user'],
            withoutAccessUsers: [{ userId: 'mentioned-user', label: 'Mentioned user', secondary: null }],
          },
        })
      }
      return Promise.resolve({ ok: true, status: 200, result: pagePayload(documentId, 1, 1) })
    })

    const { result, unmount } = renderHook(() => useDocumentComments({
      documentId,
      editor: null,
      canComment: true,
      canShare: true,
    }))

    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    act(() => {
      result.current.setBody('Hello @Mentioned user')
      result.current.setPendingMentions([{ userId: 'mentioned-user', name: 'Mentioned user' }])
    })

    let submitPromise: Promise<void> | undefined
    act(() => { submitPromise = result.current.submit() })
    await waitFor(() => expect(result.current.grantAccessNames).toEqual(['Mentioned user']))

    unmount()
    await act(async () => { await submitPromise })

    expect(runMutationMock).not.toHaveBeenCalled()
  })
})

describe('document mention notification feedback', () => {
  const deniedId = 'denied-user'
  const shareableId = 'shareable-user'

  beforeEach(() => {
    jest.clearAllMocks()
    apiCallOrThrowMock.mockReset().mockResolvedValue({ ok: true, result: { id: 'comment-one' } })
    runMutationMock.mockReset().mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
  })

  async function composer(withoutAccess: string[], shareableUserIds: string[] | undefined, canShare = true) {
    apiCallMock.mockReset().mockImplementation((path: string) => Promise.resolve({
      ok: true,
      status: 200,
      result: path.endsWith('/access-check')
        ? { withoutAccess, shareableUserIds }
        : pagePayload('document-one', 1, 1),
    }))
    const hook = renderHook(() => useDocumentComments({ documentId: 'document-one', editor: null, canComment: true, canShare }))
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'))
    act(() => {
      hook.result.current.setBody('Hello @Denied user and @Shareable user')
      hook.result.current.setPendingMentions([
        { userId: deniedId, name: 'Denied user' },
        { userId: shareableId, name: 'Shareable user' },
      ])
    })
    return hook
  }

  it.each([[], undefined])('posts without offering ineffective sharing and then warns (%j)', async (shareableUserIds) => {
    const { result } = await composer([deniedId], shareableUserIds)
    let submission: Promise<void> | undefined
    act(() => { submission = result.current.submit() })
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    await act(async () => { await submission })

    expect(result.current.grantAccessNames).toBeNull()
    const payload = JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body)
    expect(payload.grantAccessTo).toEqual([])
    expect(flash).toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
  })

  it('offers only eligible users in a mixed mention list and warns after sharing', async () => {
    const { result } = await composer([deniedId, shareableId], [shareableId, 'unrequested-user'])
    let submission: Promise<void> | undefined
    act(() => { submission = result.current.submit() })
    await waitFor(() => expect(result.current.grantAccessNames).toEqual(['Shareable user']))
    expect(flash).not.toHaveBeenCalled()
    await act(async () => { result.current.chooseGrantAccess(true); await submission })

    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body).grantAccessTo).toEqual([shareableId])
    expect(flash).toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
  })

  it.each([true, false])('only warns for skipped recipients after the sharing decision %s', async (share) => {
    const { result } = await composer([shareableId], [shareableId])
    let submission: Promise<void> | undefined
    act(() => { submission = result.current.submit() })
    await waitFor(() => expect(result.current.grantAccessNames).toEqual(['Shareable user']))
    await act(async () => { result.current.chooseGrantAccess(share); await submission })

    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body).grantAccessTo).toEqual(share ? [shareableId] : [])
    if (share) expect(flash).not.toHaveBeenCalled()
    else expect(flash).toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
  })

  it('does not show notification feedback before a failed save by an actor without sharing permission', async () => {
    const { result } = await composer([deniedId], [], false)
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('Save failed'))
    await act(async () => { await result.current.submit() })

    expect(flash).toHaveBeenCalledWith('Save failed', 'error')
    expect(flash).not.toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
    expect(result.current.body).toContain('@Denied user')
  })

  it('warns after a successful save when the actor cannot share', async () => {
    const { result } = await composer([shareableId], [shareableId], false)
    await act(async () => { await result.current.submit() })

    expect(result.current.grantAccessNames).toBeNull()
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body).grantAccessTo).toEqual([])
    expect(flash).toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
  })

  it('does not warn when all recipients already have access', async () => {
    const { result } = await composer([], [])
    await act(async () => { await result.current.submit() })

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(result.current.grantAccessNames).toBeNull()
    expect(flash).not.toHaveBeenCalled()
  })

  it('does not report unnotified users when a mutation guard blocks the save', async () => {
    const { result } = await composer([deniedId], [])
    runMutationMock.mockRejectedValueOnce(new Error('Blocked by guard'))
    await act(async () => { await result.current.submit() })

    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(flash).toHaveBeenCalledWith('Blocked by guard', 'error')
    expect(flash).not.toHaveBeenCalledWith('documents.comments.grant.noAccessInfo', 'info')
  })
})
