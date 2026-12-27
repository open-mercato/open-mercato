/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Editor } from '@tiptap/core'

const mockRequest = jest.fn()
const mockConfirm = jest.fn()
const mockFlash = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => mockRequest(...args),
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string) => ({
    'documents.actions.export': 'Export',
    'documents.export.docx': 'Word document',
    'documents.export.pdf': 'PDF document',
  })[key] ?? key,
}))

import { ExportMenu } from '../backend/documents/[id]/ExportMenu'

describe('Document ExportMenu pointer interactions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRequest.mockRejectedValue(new Error('Stop after request'))
  })

  it.each([
    ['PDF document', 'pdf', 'GET'],
    ['Word document', 'docx', 'GET'],
    ['Word document', 'docx', 'POST'],
  ])('waits for persistence before %s (%s %s)', async (name, format, method) => {
    const root = document.createElement('div')
    root.innerHTML = method === 'POST' ? '<div data-document-page-break></div>' : '<p>Draft</p>'
    const editor = { view: { dom: root } } as unknown as Editor
    let finish!: (saved: boolean) => void
    const save = jest.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    render(<ExportMenu documentId="doc" editor={editor} onBeforeExport={save} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name }))
    expect(save).toHaveBeenCalledTimes(1)
    expect(mockRequest).not.toHaveBeenCalled()
    root.append('Final paragraph')
    await act(async () => { finish(true) })
    expect(mockRequest).toHaveBeenCalledWith(
      `/api/documents/doc/export?format=${format}`,
      expect.objectContaining({ method }),
      expect.anything(),
    )
    if (method === 'POST') expect(mockRequest.mock.calls[0][1].body).toContain('Final paragraph')
  })

  it('uses the server copy when an editor becomes a viewer with local page breaks', async () => {
    const root = document.createElement('div')
    root.innerHTML = '<div data-document-page-break></div><p>Unsent text</p>'
    const editor = { view: { dom: root } } as unknown as Editor
    render(<ExportMenu documentId="doc" editor={editor} onBeforeExport={async () => 'stored' as const} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Word document' }))
    await waitFor(() => expect(mockRequest).toHaveBeenCalledTimes(1))
    expect(mockRequest.mock.calls[0][1].method).toBe('GET')
    expect(mockRequest.mock.calls[0][1].body).toBeUndefined()
  })

  it('cancels the download on a failed save', async () => {
    render(<ExportMenu documentId="doc" editor={null} onBeforeExport={async () => false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'PDF document' }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('documents.editor.error.save', 'error'))
    expect(mockRequest).not.toHaveBeenCalled()
  })

  it('warns about uploaded images and allows a viewer to cancel or continue without saving', async () => {
    mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<ExportMenu documentId="doc" editor={null} savedContentHtml={'<img src="/api/attachments/file/1">'} />)
    const open = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(open)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'PDF document' }))
    await waitFor(() => expect(open.hasAttribute('disabled')).toBe(false))
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.export.omittedImages' }))
    expect(mockRequest).not.toHaveBeenCalled()
    fireEvent.click(open)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'PDF document' }))
    await waitFor(() => expect(mockRequest).toHaveBeenCalledTimes(1))
  })

  it('stays open when a mouse enters the trigger before clicking it', async () => {
    render(<ExportMenu documentId="11111111-1111-4111-8111-111111111111" editor={null} />)

    const trigger = screen.getByRole('button', { name: 'Export' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    fireEvent.mouseEnter(trigger)
    fireEvent.click(trigger)

    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Word document' })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: 'PDF document' })).toBeTruthy()
  })
})
