/** @jest-environment jsdom */

import * as React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { getSchema, type Editor } from '@tiptap/core'
import * as Y from 'yjs'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import { getDocumentEditorExtensions, COLLAB_FRAGMENT_FIELD } from '../lib/editorConfig'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockApiCall = jest.fn()
const mockHeaders = jest.fn()
const mockFlash = jest.fn()
const mockConfirm = jest.fn()
const mockDownload = jest.fn()
const mockPush = jest.fn()
const mockTranslate = (key: string) => key
const mockProviders: Array<{
  url: string
  document: Y.Doc
  awareness: Awareness
  token: () => Promise<string>
  emit: (event: string, payload?: unknown) => void
  destroy: jest.Mock
}> = []

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('../backend/documents/[id]/downloadDocumentDraft', () => ({
  downloadDocumentDraft: (...args: unknown[]) => mockDownload(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (headers: unknown, operation: () => unknown) => {
    mockHeaders(headers)
    return operation()
  },
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: (error: { status?: number }) => error.status === 409 }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('@tiptap/react/menus', () => ({ BubbleMenu: () => null }))
jest.mock('../backend/documents/[id]/EditorToolbar', () => ({ EditorToolbar: () => null }))
jest.mock('../backend/documents/[id]/RecordFieldsDialog', () => ({ RecordFieldsDialog: () => null }))
jest.mock('../backend/documents/components/EntityPicker', () => ({ EntityPicker: () => null }))
jest.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: jest.fn().mockImplementation((configuration: { url: string; document: Y.Doc; token: () => Promise<string> }) => {
    const handlers = new Map<string, Array<(payload?: unknown) => void>>()
    const awareness = new Awareness(configuration.document)
    const provider = {
      url: configuration.url,
      document: configuration.document,
      token: configuration.token,
      awareness,
      configuration: {
        websocketProvider: {
          status: 'connected',
          webSocket: { close: jest.fn() },
          connect: jest.fn(),
          disconnect: jest.fn(),
        },
      },
      on: (event: string, handler: (payload?: unknown) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
      off: (event: string, handler: (payload?: unknown) => void) => {
        handlers.set(event, (handlers.get(event) ?? []).filter((registered) => registered !== handler))
      },
      emit: (event: string, payload?: unknown) => {
        for (const handler of handlers.get(event) ?? []) handler(payload)
      },
      destroy: jest.fn(() => awareness.destroy()),
    }
    mockProviders.push(provider)
    return provider
  }),
}))

import DocumentEditorIsland from '../backend/documents/[id]/DocumentEditorIsland'
import {
  COLLABORATION_INITIAL_TIMEOUT_MS,
  COLLABORATION_OFFLINE_AFTER_MS,
} from '../backend/documents/[id]/useDocumentCollaboration'
import { FALLBACK_AUTOSAVE_DELAY_MS } from '../backend/documents/[id]/useFallbackContentPersistence'

const DOCUMENT_ID = '22222222-2222-4222-8222-222222222222'
const UPDATED_AT = '2026-10-26T00:00:00.000Z'
const NEXT_REVISION = '2026-10-26T00:00:02.000Z'
const RETRY = 'documents.editor.realtime.retry'
const refreshed = { ok: true, status: 200, result: { contentHtml: '<p>Fresh body</p>', updatedAt: NEXT_REVISION } }

async function advance(ms: number) {
  await act(async () => { await jest.advanceTimersByTimeAsync(ms) })
  await act(async () => { await jest.advanceTimersByTimeAsync(0) })
}

async function retry() {
  await act(async () => { screen.getByRole('button', { name: RETRY }).click() })
}

async function openFallback() {
  const session = await openDocument()
  await advance(COLLABORATION_INITIAL_TIMEOUT_MS)
  expect(screen.getByText('documents.editor.realtime.unreachable')).toBeTruthy()
  return session
}

function appendEdit(editor: Editor, text = ' edit') {
  act(() => editor.view.dispatch(editor.state.tr.insertText(text, editor.state.doc.content.size - 1)))
}

async function openDocument(readOnly = false, documentId = DOCUMENT_ID) {
  const onEditorReady = jest.fn<void, [Editor | null]>()
  render(<DocumentEditorIsland
    documentId={documentId}
    title="Initial sync"
    initialContentHtml="<p>Saved body</p>"
    contentUpdatedAt={UPDATED_AT}
    readOnly={readOnly}
    onEditorReady={onEditorReady}
  />)
  await act(async () => { await jest.advanceTimersByTimeAsync(0) })
  return {
    provider: mockProviders.at(-1)!,
    onEditorReady,
    editor: () => {
      const editor = onEditorReady.mock.calls.map(([value]) => value).findLast((value) => value !== null)
      if (!editor) throw new Error('Expected a mounted editor')
      return editor
    },
  }
}

function syncDocument(provider: typeof mockProviders[number]) {
  const schema = getSchema(getDocumentEditorExtensions())
  prosemirrorJSONToYXmlFragment(schema, {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synced body' }] }],
  }, provider.document.getXmlFragment(COLLAB_FRAGMENT_FIELD))
  provider.emit('synced', { state: true })
}

describe('document editor initial collaboration sync', () => {
  let generation = 1
  let userId = ''
  let tokenOverrides: Record<string, unknown> = {}
  beforeEach(() => {
    jest.useFakeTimers()
    sessionStorage.clear()
    generation = 1
    userId = '11111111-1111-4111-8111-111111111111'
    mockConfirm.mockReset().mockResolvedValue(false)
    mockDownload.mockClear()
    mockPush.mockClear()
    mockHeaders.mockClear()
    mockFlash.mockClear()
    tokenOverrides = {}
    mockProviders.length = 0
    mockApiCall.mockReset()
    mockApiCall.mockImplementation(async (path: string) => ({
      ok: true,
      status: 200,
      result: path.endsWith('/collab-token') ? {
        token: 'test-token',
        url: `ws://localhost:4101?collaborationGeneration=${generation}`,
        documentId: path.split('/')[3],
        tier: 'editor',
        expiresInSec: 60,
        canEdit: true,
        readOnly: false,
        user: { id: userId, name: 'Test editor', color: '#123456' },
        ...tokenOverrides,
      } : { updatedAt: UPDATED_AT },
    }))
  })

  afterEach(() => {
    cleanup()
    sessionStorage.clear()
    jest.useRealTimers()
  })

  function unloadBlocked() {
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  }

  async function openOfflineDraft() {
    const session = await openDocument()
    act(() => syncDocument(session.provider))
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    act(() => session.provider.emit('disconnect'))
    await act(async () => { await jest.advanceTimersByTimeAsync(COLLABORATION_OFFLINE_AFTER_MS) })
    expect(unloadBlocked()).toBe(false)
    const editor = session.editor()
    act(() => editor.view.dispatch(editor.state.tr.insertText(' unsent', 12)))
    expect(unloadBlocked()).toBe(true)
    return session
  }

  it('lets preview and thread links keep the draft mounted without approving a later exit', async () => {
    const originalUrl = window.location.href
    const path = `/backend/documents/${DOCUMENT_ID}`
    window.history.replaceState(null, '', path)
    const link = document.createElement('a')
    document.body.appendChild(link)
    // Simulate a client-side link handler, avoiding jsdom's full navigation.
    link.addEventListener('click', (event) => {
      event.preventDefault()
      window.history.pushState(null, '', link.href)
    })
    try {
      await openOfflineDraft()
      mockConfirm.mockResolvedValueOnce(true)
      for (const search of ['?mode=preview', '?commentId=thread']) {
        link.href = search
        await act(async () => { link.click() })
        expect(window.location.search).toBe(search)
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(unloadBlocked()).toBe(true)
      }

      // Approval applies only to this link's router write. A cancelled
      // transition that leaves the editor mounted must not disable the guard.
      mockPush.mockImplementationOnce((target: string) => window.history.pushState(null, '', target))
      link.href = '/backend/documents'
      await act(async () => { link.click() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(mockPush).toHaveBeenCalledWith('/backend/documents')
      expect(window.location.pathname).toBe('/backend/documents')
      window.history.replaceState(null, '', path)
      expect(unloadBlocked()).toBe(true)
      await act(async () => { link.click() })
      expect(mockConfirm).toHaveBeenCalledTimes(2)
      expect(mockPush).toHaveBeenCalledTimes(1)
      expect(unloadBlocked()).toBe(true)
    } finally {
      link.remove()
      cleanup()
      window.history.replaceState(null, '', originalUrl)
    }
  })

  it.each([-1, 2])('rolls back and replays a confirmed history traversal of %i entries only once', async (delta) => {
    const originalUrl = window.location.href
    const originalNavigation = Object.getOwnPropertyDescriptor(window, 'navigation')
    const navigation = Object.assign(new EventTarget(), { currentEntry: { index: 3 } })
    Object.defineProperty(window, 'navigation', { configurable: true, value: navigation })
    const go = jest.spyOn(window.history, 'go').mockImplementation(() => undefined)
    const setUrl = window.history.replaceState.bind(window.history)
    const path = `/backend/documents/${DOCUMENT_ID}`
    const traverse = (url: string, index: number) => {
      navigation.dispatchEvent(Object.assign(new Event('navigate'), {
        navigationType: 'traverse', destination: { index, sameDocument: true },
      }))
      navigation.currentEntry.index = index
      setUrl(null, '', url)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
    try {
      setUrl(null, '', path)
      await openOfflineDraft()
      mockConfirm.mockResolvedValueOnce(true)
      await act(async () => { traverse(`${path}?mode=preview`, 4) })
      expect(go).not.toHaveBeenCalled()
      expect(mockConfirm).not.toHaveBeenCalled()
      await act(async () => { traverse('/backend/documents', 4 + delta) })
      expect(go.mock.calls).toEqual([[-delta]])
      await act(async () => { traverse(`${path}?mode=preview`, 4) })
      expect(go.mock.calls).toEqual([[-delta], [delta]])
      await act(async () => { traverse('/backend/documents', 4 + delta) })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(go).toHaveBeenCalledTimes(2)
      expect(unloadBlocked()).toBe(true)
    } finally {
      cleanup()
      go.mockRestore()
      setUrl(null, '', originalUrl)
      if (originalNavigation) Object.defineProperty(window, 'navigation', originalNavigation)
      else Reflect.deleteProperty(window, 'navigation')
    }
  })

  it('guards offline edits until the retained document receives its own acknowledgements', async () => {
    const session = await openOfflineDraft()
    await act(async () => { await jest.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText('documents.editor.realtime.unsent')).toBeTruthy()
    screen.getByText('documents.editor.conflict.download').click()
    expect(mockDownload).toHaveBeenCalledWith(DOCUMENT_ID, 'Synced body unsent')
    const link = document.createElement('a')
    link.href = '/backend/documents'
    document.body.appendChild(link)
    try {
      await act(async () => { link.click() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(mockPush).not.toHaveBeenCalled()
    } finally { link.remove() }

    await act(async () => { await expect(session.provider.token()).resolves.toBe('test-token') })
    act(() => session.provider.emit('synced', { state: true }))
    expect(mockProviders).toHaveLength(1)
    expect(unloadBlocked()).toBe(true)
    act(() => session.provider.emit('unsyncedChanges', { number: 0 }))
    expect(unloadBlocked()).toBe(false)
    expect(screen.queryByText('documents.editor.realtime.unsent')).toBeNull()
    cleanup()
    expect(sessionStorage.length).toBe(0)
  })

  it('refuses a refreshed token after a missed reset and offers the old draft without merging it', async () => {
    const session = await openOfflineDraft()
    generation = 2
    await act(async () => { await expect(session.provider.token()).rejects.toThrow('session changed') })
    expect(session.provider.destroy).toHaveBeenCalledTimes(1)
    const fresh = mockProviders[1]!
    expect(fresh.document).not.toBe(session.provider.document)
    act(() => syncDocument(fresh))
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    expect(session.editor().getText()).toBe('Synced body')
    expect(unloadBlocked()).toBe(false)
    expect(screen.getByText('documents.editor.realtime.recovery')).toBeTruthy()
    screen.getByText('documents.editor.conflict.download').click()
    expect(mockDownload).toHaveBeenCalledWith(DOCUMENT_ID, 'Synced body unsent')
  })

  it('offers text on remount only in the same user, document and generation and never submits it', async () => {
    await openOfflineDraft()
    cleanup()
    const originalUser = userId
    for (const [user, id, version, visible] of [
      ['33333333-3333-4333-8333-333333333333', DOCUMENT_ID, 1, false],
      [originalUser, '44444444-4444-4444-8444-444444444444', 1, false],
      [originalUser, DOCUMENT_ID, 2, false],
      [originalUser, DOCUMENT_ID, 1, true],
    ] as const) {
      userId = user
      generation = version
      const session = await openDocument(false, id)
      act(() => syncDocument(session.provider))
      await act(async () => { await jest.advanceTimersByTimeAsync(0) })
      expect(Boolean(screen.queryByText('documents.editor.realtime.recovery'))).toBe(visible)
      expect(session.editor().getText()).toBe('Synced body')
      cleanup()
    }
    expect(mockApiCall.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('keeps recovery available when the token route works but the socket cannot reconnect', async () => {
    await openOfflineDraft()
    cleanup()
    const reopened = await openDocument()
    await act(async () => { await jest.advanceTimersByTimeAsync(COLLABORATION_INITIAL_TIMEOUT_MS) })
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    expect(reopened.editor().getText()).toBe('Saved body')
    screen.getByText('documents.editor.conflict.download').click()
    expect(mockDownload).toHaveBeenCalledWith(DOCUMENT_ID, 'Synced body unsent')
  })

  it('initializes local awareness without a parent render update and displays a remote user', async () => {
    const errors = jest.spyOn(console, 'error')
    const remoteDoc = new Y.Doc()
    const remote = new Awareness(remoteDoc)
    try {
      const session = await openDocument()
      act(() => syncDocument(session.provider))
      await act(async () => { await jest.advanceTimersByTimeAsync(0) })
      expect(errors.mock.calls.flat().join(' ')).not.toContain('Cannot update a component')
      remote.setLocalStateField('user', { id: 'other', name: 'Remote editor', color: '#345678' })
      act(() => applyAwarenessUpdate(session.provider.awareness, encodeAwarenessUpdate(remote, [remoteDoc.clientID]), null))
      await act(async () => { await jest.advanceTimersByTimeAsync(0) })
      expect(screen.getByLabelText('documents.editor.realtime.presenceLabel')).toBeTruthy()
      expect(unloadBlocked()).toBe(false)
    } finally {
      remote.destroy()
      remoteDoc.destroy()
      errors.mockRestore()
    }
  })

  it('withholds editing before initial sync and opens the saved fallback after the timeout', async () => {
    const session = await openDocument()
    act(() => session.provider.emit('status', { status: 'connected' }))
    act(() => session.provider.emit('synced', { state: false }))
    act(() => session.provider.emit('synced'))
    await act(async () => { await jest.advanceTimersByTimeAsync(COLLABORATION_INITIAL_TIMEOUT_MS - 1) })

    expect(screen.queryAllByRole('textbox')).toHaveLength(0)
    expect(session.onEditorReady).not.toHaveBeenCalled()
    expect(screen.getByText('documents.editor.loading')).toBeTruthy()

    await act(async () => { await jest.advanceTimersByTimeAsync(1) })
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    expect(session.provider.destroy).toHaveBeenCalledTimes(1)
    expect(screen.getByText('documents.editor.realtime.unsynchronized')).toBeTruthy()
    expect(session.editor().getText()).toBe('Saved body')
    expect(screen.getByRole('textbox', { name: 'documents.editor.content.ariaLabel' }).getAttribute('contenteditable')).toBe('true')

    act(() => session.editor().view.dispatch(session.editor().state.tr.insertText(' after timeout', 11)))
    await act(async () => { await jest.advanceTimersByTimeAsync(FALLBACK_AUTOSAVE_DELAY_MS) })
    expect(mockApiCall).toHaveBeenCalledWith(`/api/documents/${DOCUMENT_ID}/content`, expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ contentHtml: '<p>Saved body after timeout</p>', contentText: 'Saved body after timeout' }),
    }))
    act(() => session.provider.emit('synced', { state: true }))
    expect(session.editor().getText()).toBe('Saved body after timeout')
  })

  it.each(['disabled', 'misconfigured'])('explains a %s service without opening a socket', async (collaborationStatus) => {
    tokenOverrides = { url: null, token: '', collaborationStatus }
    const session = await openDocument()
    await advance(0)
    expect(session.editor().isEditable).toBe(true)
    expect(mockProviders).toHaveLength(0)
    expect(screen.getByText(`documents.editor.realtime.${collaborationStatus}`)).toBeTruthy()
    expect(Boolean(screen.queryByText(RETRY))).toBe(collaborationStatus === 'misconfigured')
  })

  it('drains a debounced edit, reads the current revision and retries in a fresh generation without copying HTML', async () => {
    const session = await openFallback()
    appendEdit(session.editor())
    let resolveSave!: (value: unknown) => void
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve }))
      .mockResolvedValueOnce(refreshed)
    await retry()
    expect(mockApiCall.mock.calls[1][1]).toMatchObject({
      method: 'PUT', body: JSON.stringify({ contentHtml: '<p>Saved body edit</p>', contentText: 'Saved body edit' }),
    })
    expect((screen.getByText(RETRY) as HTMLButtonElement).disabled).toBe(true)
    await retry()
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(unloadBlocked()).toBe(true)
    generation = 2
    await act(async () => { resolveSave({ ok: true, result: { updatedAt: NEXT_REVISION } }) })
    expect(mockApiCall.mock.calls[2]).toEqual([`/api/documents/${DOCUMENT_ID}/content`, expect.objectContaining({ cache: 'no-store' })])
    expect(mockApiCall.mock.calls[3][0]).toBe(`/api/documents/${DOCUMENT_ID}/collab-token`)
    const fresh = mockProviders[1]!
    expect(fresh.url).toContain('collaborationGeneration=2')
    expect(fresh.document).not.toBe(session.provider.document)
    expect(fresh.document.getXmlFragment(COLLAB_FRAGMENT_FIELD).length).toBe(0)
    act(() => session.provider.emit('synced', { state: true }))
    expect(screen.getByText('documents.editor.loading')).toBeTruthy()
    act(() => syncDocument(fresh))
    await advance(0)
    expect(screen.getByText('documents.editor.realtime.connected')).toBeTruthy()
    expect(session.editor().getText()).toBe('Synced body')
    expect(screen.queryByText(RETRY)).toBeNull()
  })

  it('waits for autosave and uses authoritative content and its matching lock after a second timeout', async () => {
    const session = await openFallback()
    appendEdit(session.editor())
    let resolveSave!: (value: unknown) => void
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve }))
      .mockResolvedValueOnce(refreshed)
    await advance(FALLBACK_AUTOSAVE_DELAY_MS)
    await retry()
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    await act(async () => { resolveSave({ ok: true, result: { updatedAt: '2026-10-26T00:00:01.000Z' } }) })
    await advance(COLLABORATION_INITIAL_TIMEOUT_MS)
    expect(session.editor().getText()).toBe('Fresh body')
    appendEdit(session.editor())
    await advance(FALLBACK_AUTOSAVE_DELAY_MS)
    expect(mockHeaders.mock.calls).toEqual([[{ [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT }], [{ [OPTIMISTIC_LOCK_HEADER_NAME]: NEXT_REVISION }]])
  })

  it.each([409, 503])('retains the unsaved draft and stops retry on a %i save failure', async (status) => {
    const session = await openFallback()
    appendEdit(session.editor())
    mockApiCall.mockResolvedValueOnce({ ok: false, status, result: {} })
    await retry()
    await advance(FALLBACK_AUTOSAVE_DELAY_MS)
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(mockProviders).toHaveLength(1)
    expect(session.editor().getText()).toBe('Saved body edit')
    expect(unloadBlocked()).toBe(true)
    if (status === 409) {
      expect(screen.queryByText(RETRY)).toBeNull()
      screen.getByText('documents.editor.conflict.download').click()
      expect(mockDownload).toHaveBeenCalledWith(DOCUMENT_ID, 'Saved body edit')
    } else {
      expect(screen.getByText(RETRY)).toBeTruthy()
      expect(session.editor().isEditable).toBe(true)
    }
  })

  it.each(['save', 'reload'])('cancels the switch if the user edits during %s', async (phase) => {
    const session = await openFallback()
    const editor = session.editor()
    if (phase === 'save') appendEdit(editor)
    let finish!: (value: unknown) => void
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await retry()
    appendEdit(editor, ' newer')
    await act(async () => { finish(refreshed) })
    await advance(FALLBACK_AUTOSAVE_DELAY_MS)
    expect(mockProviders).toHaveLength(1)
    expect(session.editor()).toBe(editor)
    expect(editor.getText()).toMatch(/ newer$/)
    expect(mockApiCall.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'PUT', body: expect.stringContaining(' newer') })
    expect((screen.getByText(RETRY) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps the editor on a failed or incomplete reload and ignores late responses after unmount', async () => {
    const session = await openFallback()
    const editor = session.editor()
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true, result: { contentHtml: '' } })
    await retry()
    await retry()
    expect(mockFlash).toHaveBeenCalledTimes(2)
    expect(session.editor()).toBe(editor)
    let finish!: (value: unknown) => void
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await retry()
    cleanup()
    expect(mockApiCall.mock.calls.at(-1)?.[1].signal.aborted).toBe(true)
    await act(async () => { finish(refreshed) })
    expect(mockProviders).toHaveLength(1)
  })

  it('keeps a downgraded user read-only even when the new provider times out', async () => {
    const session = await openFallback()
    mockApiCall.mockResolvedValueOnce(refreshed)
    tokenOverrides = { canEdit: false, readOnly: true }
    await retry()
    await advance(COLLABORATION_INITIAL_TIMEOUT_MS)
    expect(session.editor().isEditable).toBe(false)
    expect(session.editor().getText()).toBe('Fresh body')
    mockApiCall.mockResolvedValueOnce(refreshed).mockResolvedValue({ ok: false, status: 503 })
    await retry()
    await advance(COLLABORATION_INITIAL_TIMEOUT_MS)
    expect(session.editor().isEditable).toBe(false)
  })

  it('lets navigation drain the same save without starting another session', async () => {
    const session = await openFallback()
    appendEdit(session.editor())
    let finish!: (value: unknown) => void
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await retry()
    const link = document.createElement('a')
    link.href = '/backend/documents'
    document.body.appendChild(link)
    try {
      act(() => link.click())
      await act(async () => { finish({ ok: true, result: { updatedAt: NEXT_REVISION } }) })
      expect(mockPush).toHaveBeenCalledWith('/backend/documents')
      expect(mockApiCall).toHaveBeenCalledTimes(2)
      expect(mockProviders).toHaveLength(1)
    } finally { link.remove() }
  })

  it('keeps reset fallback read-only and retains a separate offline draft', async () => {
    const session = await openOfflineDraft()
    generation = 2
    await act(async () => { session.provider.emit('close', { event: { reason: 'documents:content-reset' } }) })
    await advance(COLLABORATION_INITIAL_TIMEOUT_MS)
    expect(session.editor().isEditable).toBe(false)
    expect(screen.queryByText(RETRY)).toBeNull()
    screen.getByText('documents.editor.conflict.download').click()
    expect(mockDownload).toHaveBeenCalledWith(DOCUMENT_ID, 'Synced body unsent')
  })

  it('refuses to restart as a different user', async () => {
    const session = await openFallback()
    userId = '33333333-3333-4333-8333-333333333333'
    mockApiCall.mockResolvedValueOnce(refreshed)
    await retry()
    await advance(0)
    expect(mockProviders).toHaveLength(1)
    expect(screen.getByText('documents.editor.realtime.denied')).toBeTruthy()
    expect(session.editor().isEditable).toBe(false)
    expect(screen.queryByText(RETRY)).toBeNull()
  })

  it('retires a revoked session without accepting a late sync or offering retry', async () => {
    const session = await openOfflineDraft()
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 403 })
    await act(async () => { await expect(session.provider.token()).rejects.toThrow('fatal') })
    act(() => session.provider.emit('synced', { state: true }))
    await advance(0)
    expect(session.provider.destroy).toHaveBeenCalledTimes(1)
    expect(session.editor().isEditable).toBe(false)
    expect(screen.getByText('documents.editor.realtime.denied')).toBeTruthy()
    expect(screen.queryByText(RETRY)).toBeNull()
    expect(screen.queryByText('documents.editor.realtime.recovery')).toBeNull()
  })

  it('opens the synced content and retains the editor and local edits during later outages', async () => {
    const session = await openDocument()
    act(() => syncDocument(session.provider))
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    const editor = session.editor()
    expect(editor.getText()).toBe('Synced body')
    expect(editor.isEditable).toBe(true)

    act(() => editor.view.dispatch(editor.state.tr.insertText(' local edit', 12)))
    act(() => session.provider.emit('disconnect'))
    await act(async () => { await jest.advanceTimersByTimeAsync(COLLABORATION_OFFLINE_AFTER_MS) })

    expect(session.editor()).toBe(editor)
    expect(editor.getText()).toBe('Synced body local edit')
    expect(editor.isEditable).toBe(true)
    expect(session.provider.destroy).not.toHaveBeenCalled()
    expect(screen.queryByText('documents.editor.loading')).toBeNull()
    expect(screen.queryByText(RETRY)).toBeNull()
    act(() => session.provider.emit('synced', { state: false }))
    expect(screen.getByText('documents.editor.realtime.offline')).toBeTruthy()
    act(() => session.provider.emit('synced', { state: true }))
    expect(session.editor()).toBe(editor)
  })

  it('preserves read-only access after initial sync', async () => {
    const session = await openDocument(true)
    act(() => syncDocument(session.provider))
    await act(async () => { await jest.advanceTimersByTimeAsync(0) })
    expect(session.editor().getText()).toBe('Synced body')
    expect(session.editor().isEditable).toBe(false)
  })
})
