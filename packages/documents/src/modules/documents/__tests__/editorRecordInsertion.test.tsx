/** @jest-environment jsdom */

import { act, renderHook } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { getDocumentEditorExtensions } from '../lib/editorConfig'
import { useEditorInsertions } from '../backend/documents/[id]/useEditorInsertions'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: () => false }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))

const pick = { type: 'deal', id: '11111111-1111-4111-8111-111111111111', label: 'New deal', href: '/backend/deals', values: {} } as const
const link = { id: 'new-link', updatedAt: '2026-07-14T12:00:00.000Z' }
const editors: Editor[] = []

function createEditor(ydoc?: Y.Doc) {
  const editor = new Editor({
    extensions: ydoc
      ? [...getDocumentEditorExtensions({ history: false }), Collaboration.configure({ document: ydoc })]
      : getDocumentEditorExtensions(),
  })
  editor.commands.setContent('<p>Hello @</p>')
  editor.commands.setTextSelection(8)
  editors.push(editor)
  return editor
}

function beginPick(editor: Editor, suggestionRange: { from: number; to: number } | null = { from: 7, to: 8 }) {
  let resolve!: (response: unknown) => void
  mockApiCall.mockImplementationOnce(() => new Promise((complete) => { resolve = complete }))
  const editorRef = { current: editor }
  const hook = renderHook(() => useEditorInsertions({
    documentId: 'doc', editorRef, disabled: false, suggestionRange, setSuggestionRange: jest.fn(),
  }))
  const pending = hook.result.current.handleEntityPick(pick)
  const finish = async (status = 201) => {
    await act(async () => {
      resolve({ status, result: link })
      await pending
    })
  }
  return { ...hook, editorRef, finish }
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
  jest.clearAllMocks()
})

it('replaces the mapped trigger in one transaction without moving an unrelated selection', async () => {
  const editor = createEditor()
  const { finish, result } = beginPick(editor)
  editor.view.dispatch(editor.state.tr.insertText('New ', 1))
  editor.commands.setTextSelection(2)
  const update = jest.fn()
  editor.on('update', update)
  await finish()
  expect(update).toHaveBeenCalledTimes(1)
  expect(editor.getJSON().content?.[0].content).toMatchObject([
    { type: 'text', text: 'New Hello ' },
    { type: 'entityRef', attrs: { entityId: pick.id } },
    { type: 'text', text: ' ' },
  ])
  expect(editor.state.selection.from).toBe(2)
  expect(result.current.recordFieldsLinkId).toBe(link.id)
})

it('replaces the original trigger when a Yjs peer edits the paragraph', async () => {
  const local = new Y.Doc()
  const peer = new Y.Doc()
  try {
    const editor = createEditor(local)
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(local))
    const { finish } = beginPick(editor)
    const paragraph = peer.getXmlFragment('default').get(0) as Y.XmlElement
    const text = paragraph.get(0) as Y.XmlText
    text.insert(0, 'New ')
    Y.applyUpdate(local, Y.encodeStateAsUpdate(peer))
    expect(editor.getText()).toBe('New Hello @')
    await finish()
    expect(editor.getJSON().content?.[0].content).toMatchObject([
      { type: 'text', text: 'New Hello ' },
      { type: 'entityRef' },
      { type: 'text', text: ' ' },
    ])
  } finally {
    local.destroy()
    peer.destroy()
  }
})

it.each([200, 201])('leaves the shared link intact after the trigger is removed (status %i)', async (status) => {
  const editor = createEditor()
  const { finish, result } = beginPick(editor)
  editor.view.dispatch(editor.state.tr.insertText('instead', 7, 8))
  await finish(status)
  expect(editor.getHTML()).toBe('<p>Hello instead</p>')
  expect(result.current.recordFieldsLinkId).toBeNull()
  expect(mockApiCall).toHaveBeenCalledTimes(1)
  expect(mockFlash).toHaveBeenCalledWith('documents.editor.error.linkWithoutChip', 'warning')
})

it('preserves the link when a collaborator reuses it before the creating request resolves', async () => {
  const first = createEditor()
  const creator = beginPick(first)
  expect(creator.result.current.hasPendingInsertions()).toBe(true)
  const second = beginPick(createEditor())
  await second.finish(200)
  expect(second.result.current.recordFieldsLinkId).toBe(link.id)
  first.view.dispatch(first.state.tr.delete(7, 8))
  await creator.finish(201)
  expect(creator.result.current.hasPendingInsertions()).toBe(false)
  expect(mockApiCall.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'POST'])
})

it('tracks an upload and ignores its late result after edit access changes', async () => {
  const editor = createEditor()
  const { result, rerender } = renderHook((disabled) => useEditorInsertions({
    documentId: 'doc', editorRef: { current: editor }, disabled, suggestionRange: null, setSuggestionRange: jest.fn(),
  }), { initialProps: false })
  let resolve!: (response: unknown) => void
  mockApiCall.mockImplementationOnce(() => new Promise((complete) => { resolve = complete }))
  const file = new File(['image'], 'example.png', { type: 'image/png' })
  let upload!: Promise<void>
  act(() => { upload = result.current.handleFiles({ item: () => file } as unknown as FileList) })
  expect(result.current.hasPendingInsertions()).toBe(true)
  rerender(true)
  await act(async () => {
    resolve({ result: { id: 'attachment' } })
    await upload
  })
  expect(result.current.hasPendingInsertions()).toBe(false)
  expect(editor.getHTML()).toBe('<p>Hello @</p>')
})

it.each(['unmount', 'remount', 'read-only'])('cancels insertion on editor %s', async (transition) => {
  const editor = createEditor()
  const { finish, unmount, editorRef } = beginPick(editor)
  if (transition === 'unmount') unmount()
  if (transition === 'remount') editorRef.current = createEditor()
  if (transition === 'read-only') editor.setEditable(false, false)
  await finish()
  expect(editor.getText()).toBe('Hello @')
  expect(editorRef.current.getText()).toBe('Hello @')
  expect(mockApiCall).toHaveBeenCalledTimes(1)
})

it('tracks toolbar insertion even when there was no trigger', async () => {
  const editor = createEditor()
  editor.commands.setTextSelection(6)
  const { finish } = beginPick(editor, null)
  editor.commands.setTextSelection({ from: 1, to: 5 })
  await finish()
  expect(editor.getJSON().content?.[0].content).toMatchObject([
    { type: 'text', text: 'Hello' },
    { type: 'entityRef' },
    { type: 'text', text: '  @' },
  ])
})
