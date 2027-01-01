/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { useMessageCompose } from '../useMessageCompose'
import { apiCall } from '../../utils/apiCall'

jest.mock('../../utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../../FlashMessages', () => ({
  flash: jest.fn(),
}))

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        {/* @ts-expect-error shared provider accepts a loose dict shape */}
        <I18nProvider locale="en" dict={{}}>
          {children}
        </I18nProvider>
      </QueryClientProvider>
    )
  }
}

describe('useMessageCompose recipient suggestions', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [] },
      response: { status: 200 },
    })
  })

  it('scopes recipient suggestions to the composer active organization and excludes deactivated accounts (#14968)', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: 'active-1', email: 'active@example.com', name: 'Active Staff', isConfirmed: true },
          { id: 'inactive-1', email: 'former@example.com', name: 'Former Staff', isConfirmed: false },
          { id: 'legacy-1', email: 'legacy@example.com', name: 'Legacy Payload' },
        ],
      },
      response: { status: 200 },
    })

    const { result } = renderHook(() => useMessageCompose({ variant: 'compose' }), {
      wrapper: createWrapper(),
    })

    let suggestions: Awaited<ReturnType<typeof result.current.loadRecipientSuggestions>> = []
    await act(async () => {
      suggestions = await result.current.loadRecipientSuggestions()
    })

    const authUsersCall = (apiCall as jest.Mock).mock.calls.find(
      ([url]) => typeof url === 'string' && url.startsWith('/api/auth/users'),
    )
    expect(authUsersCall).toBeDefined()

    const requestedUrl = new URL(`http://localhost${authUsersCall[0]}`)
    expect(requestedUrl.searchParams.get('scopeToActiveOrganization')).toBe('1')
    expect(requestedUrl.searchParams.get('isConfirmed')).toBe('true')
    expect(suggestions.map((option) => option.value)).toEqual(['active-1', 'legacy-1'])
  })

  it('hydrates recipient labels immediately from defaultValues.recipientOptions without fetching /api/auth/users (#15023)', async () => {
    const recipientId = '73e275c2-c263-4e52-a297-03d4334074e4'
    const { result } = renderHook(
      () => useMessageCompose({
        variant: 'compose',
        open: true,
        messageId: 'draft-1',
        defaultValues: {
          recipients: [recipientId],
          recipientOptions: [{ value: recipientId, label: 'employee@acme.com', description: 'Employee' }],
        },
      }),
      { wrapper: createWrapper() },
    )

    await waitFor(() => {
      expect(result.current.resolveRecipientLabel(recipientId)).toBe('employee@acme.com')
    })
    expect(result.current.selectedRecipientOptions).toEqual([
      { value: recipientId, label: 'employee@acme.com', description: 'Employee' },
    ])
    const authUsersCalls = (apiCall as jest.Mock).mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/auth/users'),
    )
    expect(authUsersCalls).toHaveLength(0)
  })

  it('auto-hydrates unresolved defaultValues.recipients via /api/auth/users once on open (#15023)', async () => {
    const recipientId = '73e275c2-c263-4e52-a297-03d4334074e4'
    ;(apiCall as jest.Mock).mockImplementation(async (url: string) => {
      if (url.startsWith('/api/auth/users')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [{ id: recipientId, email: 'employee@acme.com', name: 'Employee' }],
          },
          response: { status: 200 },
        }
      }
      return {
        ok: true,
        status: 200,
        result: { items: [] },
        response: { status: 200 },
      }
    })

    const { result } = renderHook(
      () => useMessageCompose({
        variant: 'compose',
        open: true,
        messageId: 'scheduled-1',
        defaultValues: {
          recipients: [recipientId],
          scheduledAt: '2030-01-01T10:00:00.000Z',
        },
      }),
      { wrapper: createWrapper() },
    )

    await waitFor(() => {
      expect(result.current.resolveRecipientLabel(recipientId)).toBe('employee@acme.com')
    })
    expect(result.current.selectedRecipientOptions).toEqual([
      { value: recipientId, label: 'employee@acme.com', description: 'Employee' },
    ])
    const authUsersCalls = (apiCall as jest.Mock).mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/api/auth/users'),
    )
    expect(authUsersCalls).toHaveLength(1)
  })

  it('ignores a stale in-flight recipient suggestions response after the composer closes', async () => {
    const recipientId = '73e275c2-c263-4e52-a297-03d4334074e4'
    let resolveUsers: ((value: unknown) => void) | null = null
    ;(apiCall as jest.Mock).mockImplementation((url: string) => {
      if (url.startsWith('/api/auth/users')) {
        return new Promise((resolve) => {
          resolveUsers = resolve
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        result: { items: [] },
        response: { status: 200 },
      })
    })

    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) => useMessageCompose({
        variant: 'compose',
        open,
        messageId: 'draft-stale',
        defaultValues: { recipients: [recipientId] },
      }),
      { initialProps: { open: true }, wrapper: createWrapper() },
    )

    await waitFor(() => {
      expect(resolveUsers).not.toBeNull()
    })

    rerender({ open: false })

    await act(async () => {
      resolveUsers?.({
        ok: true,
        status: 200,
        result: { items: [{ id: recipientId, email: 'stale@acme.com', name: 'Stale' }] },
        response: { status: 200 },
      })
    })

    expect(result.current.resolveRecipientLabel(recipientId)).toBe(recipientId)
  })
})

describe('useMessageCompose Escape handling', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [] },
      response: { status: 200 },
    })
  })

  function buildEscapeEvent(options: { defaultPrevented?: boolean, targetInsideComposer?: boolean }) {
    const composer = document.createElement('div')
    const insideField = document.createElement('input')
    composer.appendChild(insideField)
    const portaledContent = document.createElement('div')
    const preventDefault = jest.fn()
    const event = {
      key: 'Escape',
      metaKey: false,
      ctrlKey: false,
      defaultPrevented: options.defaultPrevented ?? false,
      currentTarget: composer,
      target: options.targetInsideComposer === false ? portaledContent : insideField,
      preventDefault,
    } as unknown as React.KeyboardEvent<HTMLDivElement>
    return { event, preventDefault }
  }

  function renderInlineCompose(onCancel: jest.Mock) {
    return renderHook(() => useMessageCompose({ variant: 'compose', inline: true, onCancel }), {
      wrapper: createWrapper(),
    })
  }

  it('cancels on a plain Escape from inside the composer', () => {
    const onCancel = jest.fn()
    const { result } = renderInlineCompose(onCancel)
    const { event, preventDefault } = buildEscapeEvent({})

    result.current.handleKeyDown(event)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('ignores an Escape a nested layer already handled', () => {
    const onCancel = jest.fn()
    const { result } = renderInlineCompose(onCancel)
    const { event, preventDefault } = buildEscapeEvent({ defaultPrevented: true })

    result.current.handleKeyDown(event)

    expect(preventDefault).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('ignores an Escape bubbling from portaled content outside the composer', () => {
    const onCancel = jest.fn()
    const { result } = renderInlineCompose(onCancel)
    const { event, preventDefault } = buildEscapeEvent({ targetInsideComposer: false })

    result.current.handleKeyDown(event)

    expect(preventDefault).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe('useMessageCompose draft attachment ids', () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  it('pages through every draft attachment so a save never drops attachments past the first page (#3816)', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: `att-${index}` }))
    ;(apiCall as jest.Mock).mockImplementation(async (url: string) => {
      const requested = new URL(`http://localhost${url}`)
      const page = requested.searchParams.get('page')
      if (!page) {
        return { ok: true, status: 200, result: { items: firstPage }, response: { status: 200 } }
      }
      const items = page === '1' ? firstPage : page === '2' ? [{ id: 'att-100' }] : []
      return {
        ok: true,
        status: 200,
        result: { items, total: 101, page: Number(page), pageSize: 100, totalPages: 2 },
        response: { status: 200 },
      }
    })

    const { result } = renderHook(() => useMessageCompose({ variant: 'compose', messageId: 'message-1' }), {
      wrapper: createWrapper(),
    })

    let loadedIds: string[] = []
    await act(async () => {
      loadedIds = await result.current.loadAttachmentIds()
    })

    expect(loadedIds).toHaveLength(101)
    expect(loadedIds).toContain('att-100')
    const attachmentCalls = (apiCall as jest.Mock).mock.calls
      .map(([url]) => new URL(`http://localhost${url}`))
      .filter((url) => url.pathname === '/api/attachments')
    expect(attachmentCalls).toHaveLength(2)
    for (const url of attachmentCalls) {
      expect(url.searchParams.get('entityId')).toBe('messages:message')
      expect(url.searchParams.get('recordId')).toBe('message-1')
      expect(url.searchParams.get('pageSize')).toBe('100')
    }
    expect(attachmentCalls.map((url) => url.searchParams.get('page'))).toEqual(['1', '2'])
  })

  function mockAttachmentPages(pages: Record<string, { ok?: boolean; items: Array<{ id: string }>; total?: number; totalPages?: number }>) {
    ;(apiCall as jest.Mock).mockImplementation(async (url: string) => {
      const requested = new URL(`http://localhost${url}`)
      const entry = pages[requested.searchParams.get('page') ?? ''] ?? { items: [] }
      const ok = entry.ok ?? true
      return {
        ok,
        status: ok ? 200 : 500,
        result: ok ? { items: entry.items, total: entry.total, totalPages: entry.totalPages } : { error: 'boom' },
        response: { status: ok ? 200 : 500 },
      }
    })
  }

  function renderDraftCompose() {
    return renderHook(() => useMessageCompose({ variant: 'compose', messageId: 'message-1' }), {
      wrapper: createWrapper(),
    })
  }

  it('allows a draft attachment refresh when the optional list route is absent', async () => {
    jest.mocked(apiCall).mockResolvedValue({
      ok: false,
      status: 404,
      result: { error: 'Not found' },
      response: new Response(null, { status: 404 }),
      cacheStatus: null,
    })
    const { result } = renderDraftCompose()

    await act(async () => {
      await expect(result.current.loadAttachmentIds()).resolves.toEqual([])
    })
  })

  it('refuses to return a partial id list when the pages hold fewer ids than the reported total (#3816)', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: `att-${index}` }))
    mockAttachmentPages({
      '1': { items: firstPage, total: 102, totalPages: 2 },
      '2': { items: [{ id: 'att-99' }, { id: 'att-100' }], total: 102, totalPages: 2 },
    })
    const { result } = renderDraftCompose()

    await act(async () => {
      await expect(result.current.loadAttachmentIds()).rejects.toThrow('Failed to load attachments.')
    })
  })

  it('stops after one page when the response carries no paging totals', async () => {
    mockAttachmentPages({ '1': { items: [{ id: 'att-a' }, { id: 'att-b' }] } })
    const { result } = renderDraftCompose()

    let loadedIds: string[] = []
    await act(async () => {
      loadedIds = await result.current.loadAttachmentIds()
    })

    expect(loadedIds).toEqual(['att-a', 'att-b'])
    expect((apiCall as jest.Mock).mock.calls).toHaveLength(1)
  })

  it('fails instead of returning the first page when a later page errors', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: `att-${index}` }))
    mockAttachmentPages({
      '1': { items: firstPage, total: 150, totalPages: 2 },
      '2': { ok: false, items: [] },
    })
    const { result } = renderDraftCompose()

    await act(async () => {
      await expect(result.current.loadAttachmentIds()).rejects.toThrow('boom')
    })
  })
})
