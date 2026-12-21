/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { DOCUMENTS_REALTIME_SETUP_GUIDE_URL } from '../lib/constants'

const apiCallMock = jest.fn()
const mockUpload = jest.fn()
const flashMock = jest.fn()
const surfaceRecordConflictMock = jest.fn(() => false)
const translate = (key: string) => key

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => translate }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => mockUpload(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))
jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({ buildOptimisticLockHeader: () => ({}) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => false),
  }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => flashMock(...args) }))
jest.mock('@tiptap/react/menus', () => ({
  BubbleMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('../backend/documents/[id]/EditorToolbar', () => ({ EditorToolbar: () => null }))
jest.mock('../backend/documents/[id]/RecordFieldsDialog', () => ({ RecordFieldsDialog: () => null }))
jest.mock('../backend/documents/components/EntityPicker', () => ({ EntityPicker: () => null }))
jest.mock('../backend/documents/[id]/EditorStatusPresence', () => ({
  EditorStatusPresence: ({ mode, onModeChange }: {
    mode: 'edit' | 'preview'
    onModeChange: (mode: 'edit' | 'preview') => void
  }) => (
    <div>
      <span data-testid="editor-mode">{mode}</span>
      <button type="button" onClick={() => onModeChange(mode === 'edit' ? 'preview' : 'edit')}>
        toggle-mode
      </button>
    </div>
  ),
}))

import { DocumentEditorSurface } from '../backend/documents/[id]/DocumentEditorSurface'

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111'
const INITIAL_UPDATED_AT = '2026-07-15T08:00:00.000Z'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

function EditorHarness({ onEditorReady }: { onEditorReady: (editor: Editor | null) => void }) {
  const [mode, setMode] = React.useState<'edit' | 'preview'>('edit')
  return (
    <DocumentEditorSurface
      documentId={DOCUMENT_ID}
      title="Fallback document"
      initialContentHtml="<p>Saved body</p>"
      contentUpdatedAt={INITIAL_UPDATED_AT}
      documentUpdatedAt={INITIAL_UPDATED_AT}
      readOnly={false}
      transport="fallback"
      connectionStatus="offline"
      presenceUsers={[]}
      mode={mode}
      onModeChange={setMode}
      onEditorReady={onEditorReady}
    />
  )
}

describe('fallback editor mode transition', () => {
  const rangeClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  const rangeBoundingRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
  beforeAll(() => {
    // jsdom has no layout metrics. TipTap may scroll selection on a later frame.
    const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) } as DOMRect
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [rect] })
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => rect })
  })
  afterAll(() => {
    for (const [name, descriptor] of [
      ['getClientRects', rangeClientRects],
      ['getBoundingClientRect', rangeBoundingRect],
    ] as const) {
      if (descriptor) Object.defineProperty(Range.prototype, name, descriptor)
      else Reflect.deleteProperty(Range.prototype, name)
    }
  })
  beforeEach(() => {
    jest.clearAllMocks()
    surfaceRecordConflictMock.mockReturnValue(false)
  })

  it('makes no write on open, preview or return to edit until content changes', async () => {
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)
    await waitFor(() => expect(editor).not.toBeNull())
    const toggle = screen.getByRole('button', { name: 'toggle-mode' })
    await act(async () => { toggle.click() })
    expect(editor!.isEditable).toBe(false)
    await act(async () => { toggle.click() })
    expect(editor!.isEditable).toBe(true)
    await act(async () => { toggle.click() })
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('freezes the newest draft on conflict and keeps the recovery action visible', async () => {
    const pending = deferred<{ ok: boolean; status: number; result: unknown }>()
    apiCallMock.mockReturnValueOnce(pending.promise)
    surfaceRecordConflictMock.mockReturnValue(true)
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)
    await waitFor(() => expect(editor).not.toBeNull())
    act(() => { editor!.commands.setContent('<p>First edit</p>') })
    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    act(() => { editor!.commands.setContent('<p>Newest draft</p>') })
    await act(async () => { pending.resolve({ ok: false, status: 409, result: {} }) })
    expect(editor!.isEditable).toBe(false)
    expect(editor!.getText()).toBe('Newest draft')
    expect(screen.getByRole('button', { name: 'documents.editor.conflict.download' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the active editor while an image is uploading and saves it before preview', async () => {
    const upload = deferred<{ result: { id: string } }>()
    mockUpload.mockReturnValueOnce(upload.promise)
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { updatedAt: INITIAL_UPDATED_AT } })
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)
    await waitFor(() => expect(editor).not.toBeNull())
    const file = new File(['image'], 'photo.png', { type: 'image/png' })
    fireEvent.change(screen.getByLabelText('documents.editor.imageInput'), { target: { files: { item: () => file } } })
    const toggle = screen.getByRole('button', { name: 'toggle-mode' })
    fireEvent.click(toggle)
    expect(flashMock).toHaveBeenCalledWith('documents.editor.error.insertionPending', 'warning')
    expect(screen.getByTestId('editor-mode').textContent).toBe('edit')
    expect(apiCallMock).not.toHaveBeenCalled()
    await act(async () => { upload.resolve({ result: { id: 'photo' } }) })
    expect(editor!.getHTML()).toContain('/attachments/photo')
    await act(async () => { toggle.click() })
    expect(apiCallMock.mock.calls[0][1].body).toContain('/attachments/photo')
    expect(screen.getByTestId('editor-mode').textContent).toBe('preview')
  })

  it('rechecks pending insertions when the save before preview completes', async () => {
    const save = deferred<{ ok: boolean; status: number; result: { updatedAt: string } }>()
    const upload = deferred<{ result: { id: string } }>()
    apiCallMock.mockReturnValueOnce(save.promise)
    mockUpload.mockReturnValueOnce(upload.promise)
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)
    await waitFor(() => expect(editor).not.toBeNull())
    act(() => { editor!.commands.setContent('<p>Before upload</p>') })
    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    const file = new File(['image'], 'photo.png', { type: 'image/png' })
    fireEvent.change(screen.getByLabelText('documents.editor.imageInput'), { target: { files: { item: () => file } } })
    await act(async () => { save.resolve({ ok: true, status: 200, result: { updatedAt: INITIAL_UPDATED_AT } }) })
    expect(flashMock).toHaveBeenCalledWith('documents.editor.error.insertionPending', 'warning')
    expect(screen.getByTestId('editor-mode').textContent).toBe('edit')
    await act(async () => { upload.resolve({ result: { id: 'photo' } }) })
    expect(editor!.getHTML()).toContain('/attachments/photo')
  })

  it('explains how to enable realtime without replacing the editable fallback', async () => {
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)

    await waitFor(() => expect(editor).not.toBeNull())
    expect(screen.getByText('documents.editor.realtime.singleUserFallback')).toBeTruthy()
    expect(screen.getByText('documents.editor.realtime.setupHint')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'documents.editor.realtime.setupGuide' }).getAttribute('href')).toBe(
      DOCUMENTS_REALTIME_SETUP_GUIDE_URL,
    )
    expect(editor!.isEditable).toBe(true)
  })

  it('waits for persistence, keeps the editor instance, and saves the latest body after returning to edit', async () => {
    const firstSave = deferred<{ ok: boolean; status: number; result: { updatedAt: string } }>()
    apiCallMock
      .mockImplementationOnce(() => firstSave.promise)
      .mockResolvedValueOnce({ ok: true, status: 200, result: { updatedAt: '2026-07-15T08:00:02.000Z' } })
    let editor: Editor | null = null
    const onEditorReady = jest.fn((next: Editor | null) => { if (next) editor = next })
    const { container } = render(<EditorHarness onEditorReady={onEditorReady} />)

    await waitFor(() => expect(editor).not.toBeNull())
    const originalEditor = editor
    act(() => { originalEditor!.commands.setContent('<p>Latest fallback body</p>') })
    expect(container.querySelector('.ProseMirror')?.innerHTML).toContain('Latest fallback body')

    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('editor-mode').textContent).toBe('edit')
    expect(container.querySelector('.ProseMirror')?.innerHTML).toContain('Latest fallback body')

    await act(async () => {
      firstSave.resolve({ ok: true, status: 200, result: { updatedAt: '2026-07-15T08:00:01.000Z' } })
      await firstSave.promise
    })

    await waitFor(() => expect(screen.getByTestId('editor-mode').textContent).toBe('preview'))
    expect(editor).toBe(originalEditor)
    expect(container.querySelector('.ProseMirror')?.innerHTML).toContain('Latest fallback body')

    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))
    await waitFor(() => expect(screen.getByTestId('editor-mode').textContent).toBe('edit'))
    expect(editor).toBe(originalEditor)
    act(() => { originalEditor!.commands.setContent('<p>Newest fallback body</p>') })
    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))
    expect(apiCallMock).toHaveBeenLastCalledWith(
      `/api/documents/${DOCUMENT_ID}/content`,
      expect.objectContaining({
        body: JSON.stringify({ contentHtml: '<p>Newest fallback body</p>', contentText: 'Newest fallback body' }),
      }),
    )
    await waitFor(() => expect(screen.getByTestId('editor-mode').textContent).toBe('preview'))
    expect(editor).toBe(originalEditor)
    expect(container.querySelector('.ProseMirror')?.innerHTML).toContain('Newest fallback body')
  })

  it('stays in edit mode when the required fallback save fails', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 503, result: { error: 'unavailable' } })
    let editor: Editor | null = null
    render(<EditorHarness onEditorReady={(next) => { if (next) editor = next }} />)

    await waitFor(() => expect(editor).not.toBeNull())
    act(() => { editor!.commands.setContent('<p>Unsaved body</p>') })
    fireEvent.click(screen.getByRole('button', { name: 'toggle-mode' }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('editor-mode').textContent).toBe('edit')
    expect(editor!.getHTML()).toBe('<p>Unsaved body</p>')
  })
})
