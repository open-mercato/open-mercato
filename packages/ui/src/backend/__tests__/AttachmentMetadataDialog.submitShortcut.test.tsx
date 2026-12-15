/** @jest-environment jsdom */

import * as React from 'react'
import { createPortal } from 'react-dom'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { AttachmentMetadataDialog, type AttachmentItem } from '../detail/AttachmentMetadataDialog'
import { TagsInput } from '../inputs/TagsInput'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

const submitSpy = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/core/generated-shims/entities.ids.generated', () => ({
  E: { attachments: { attachment: 'attachments.attachment' } },
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: () => {
    const [tags, setTags] = React.useState<string[]>([])
    return (
      <form
        data-testid="mock-crud-form"
        onSubmit={(event) => {
          event.preventDefault()
          submitSpy(tags)
        }}
      >
        <input aria-label="title-field" defaultValue="" />
        <TagsInput value={tags} onChange={setTags} placeholder="Add tags" />
        {createPortal(<input aria-label="portaled-field" defaultValue="" />, document.body)}
      </form>
    )
  },
}))

jest.mock('@open-mercato/core/modules/attachments/components/AttachmentContentPreview', () => ({
  AttachmentContentPreview: () => <div data-testid="attachment-content-preview" />,
}))

jest.mock('../detail/DocumentStructurePanel', () => ({
  DocumentStructurePanel: () => <div data-testid="document-structure-panel-mock" />,
}))

describe('AttachmentMetadataDialog Cmd/Ctrl+Enter submit shortcut', () => {
  const item: AttachmentItem = {
    id: 'attachment-1',
    fileName: 'photo.png',
    fileSize: 2048,
    mimeType: 'image/png',
    partitionCode: 'default',
    partitionTitle: 'Default',
    tags: [],
    assignments: [],
  }

  beforeAll(() => {
    if (typeof HTMLFormElement.prototype.requestSubmit !== 'function') {
      HTMLFormElement.prototype.requestSubmit = function requestSubmit(this: HTMLFormElement) {
        this.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      }
    }
  })

  beforeEach(() => {
    submitSpy.mockReset()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      response: { status: 200 },
      result: { item: { id: item.id, tags: [], assignments: [], customFields: {}, content: null } },
    })
  })

  const renderDialog = async () => {
    renderWithProviders(
      <AttachmentMetadataDialog open item={item} availableTags={[]} onOpenChange={jest.fn()} onSave={jest.fn()} />,
    )
    return screen.findByTestId('mock-crud-form')
  }

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Meta', { metaKey: true }],
  ])('submits the form on %s+Enter from the Tags input without turning the text into a chip', async (_label, modifier) => {
    await renderDialog()
    const tagsInput = screen.getByPlaceholderText('Add tags')
    fireEvent.change(tagsInput, { target: { value: 'confirm-f01-tag' } })
    fireEvent.keyDown(tagsInput, { key: 'Enter', ...modifier })

    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy).toHaveBeenCalledWith([])
  })

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Meta', { metaKey: true }],
  ])('submits the form on %s+Enter from a plain text field', async (_label, modifier) => {
    await renderDialog()
    fireEvent.keyDown(screen.getByLabelText('title-field'), { key: 'Enter', ...modifier })
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps plain Enter in the Tags input committing a tag without submitting', async () => {
    await renderDialog()
    const tagsInput = screen.getByPlaceholderText('Add tags')
    fireEvent.change(tagsInput, { target: { value: 'plain-tag' } })
    fireEvent.keyDown(tagsInput, { key: 'Enter' })
    expect(submitSpy).not.toHaveBeenCalled()
    expect(screen.getByText('plain-tag')).toBeInTheDocument()
  })

  it('ignores Ctrl+Enter raised inside a portaled descendant such as a nested dialog', async () => {
    await renderDialog()
    fireEvent.keyDown(screen.getByLabelText('portaled-field'), { key: 'Enter', ctrlKey: true })
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it('does not submit on Ctrl+Enter while an IME composition is active', async () => {
    await renderDialog()
    fireEvent.keyDown(screen.getByLabelText('title-field'), { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(submitSpy).not.toHaveBeenCalled()
  })
})
