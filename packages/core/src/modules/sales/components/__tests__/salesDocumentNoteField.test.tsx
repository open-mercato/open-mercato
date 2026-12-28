/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

let mockMarkdownMode: 'normal' | 'parse-error' | 'throw' = 'normal'
const mockMarkdownMounts = jest.fn()

jest.mock('@open-mercato/ui/backend/inputs/MarkdownField', () => ({
  __esModule: true,
  default: function MockMarkdownField({
    id,
    ariaLabelledBy,
    value,
    onChange,
  }: {
    id?: string
    ariaLabelledBy?: string
    value?: string
    onChange: (markdown: string) => void
  }) {
    mockMarkdownMounts()
    if (mockMarkdownMode === 'throw') {
      throw new Error('Cannot parse markdown')
    }
    if (mockMarkdownMode === 'parse-error') {
      return (
        <div>
          <div role="alert" data-testid="mdx-parse-error-banner">
            Unexpected closing tag
          </div>
          <textarea
            id={id}
            aria-labelledby={ariaLabelledBy}
            data-testid="markdown-field"
            value=""
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      )
    }
    return (
      <textarea
        id={id}
        aria-labelledby={ariaLabelledBy}
        data-testid="markdown-field"
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  },
}))

import { SalesDocumentNoteField } from '../documents/SalesDocumentNoteField'

const t = (_key: string, fallback?: string) => fallback ?? _key

describe('SalesDocumentNoteField (inbox prefill source mode & fallback)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMarkdownMode = 'normal'
  })

  it('opens in source mode before mounting MarkdownField and preserves untouched prefill', () => {
    const setValue = jest.fn()
    render(
      <div>
        <label id="note-label">Document note</label>
        <SalesDocumentNoteField
          id="comments"
          labelId="note-label"
          value="Urgent: deliver before 10:00"
          setValue={setValue}
          t={t}
        />
      </div>,
    )

    const textarea = screen.getByRole('textbox', { name: 'Document note' })
    expect(textarea).toHaveValue('Urgent: deliver before 10:00')
    expect(mockMarkdownMounts).not.toHaveBeenCalled()
    expect(setValue).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Formatted editor' })).toBeInTheDocument()
  })

  it('allows editing in source mode and switching between formatted and source modes', () => {
    const setValue = jest.fn()
    render(
      <div>
        <label id="note-label">Document note</label>
        <SalesDocumentNoteField
          id="comments"
          labelId="note-label"
          value="Initial prefill"
          setValue={setValue}
          t={t}
        />
      </div>,
    )

    fireEvent.change(screen.getByRole('textbox', { name: 'Document note' }), {
      target: { value: 'Edited prefill' },
    })
    expect(setValue).toHaveBeenCalledWith('Edited prefill')

    fireEvent.click(screen.getByRole('button', { name: 'Formatted editor' }))
    expect(mockMarkdownMounts).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('markdown-field')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Source text' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Source text' }))
    expect(screen.queryByTestId('markdown-field')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Document note' })).toBeInTheDocument()
  })

  it('falls back to source mode without blanking the value when MDXEditor reports a parse error', async () => {
    mockMarkdownMode = 'parse-error'
    const setValue = jest.fn()
    const rawPrefill = 'Customer sent <InvalidTag attr={broken'

    render(
      <div>
        <label id="note-label">Document note</label>
        <SalesDocumentNoteField
          id="comments"
          labelId="note-label"
          value={rawPrefill}
          setValue={setValue}
          t={t}
        />
      </div>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Formatted editor' }))

    await waitFor(() => {
      expect(screen.getByTestId('sales-document-note-import-fallback')).toBeInTheDocument()
    })
    expect(screen.getByRole('textbox', { name: 'Document note' })).toHaveValue(rawPrefill)
    expect(setValue).not.toHaveBeenCalled()
  })

  it('catches editor render errors and falls back to source mode with the original text intact', async () => {
    mockMarkdownMode = 'throw'
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const setValue = jest.fn()
    const rawPrefill = 'Line 1\n<BrokenComponent>'

    try {
      render(
        <div>
          <label id="note-label">Document note</label>
          <SalesDocumentNoteField
            id="comments"
            labelId="note-label"
            value={rawPrefill}
            setValue={setValue}
            t={t}
          />
        </div>,
      )

      fireEvent.click(screen.getByRole('button', { name: 'Formatted editor' }))

      await waitFor(() => {
        expect(screen.getByTestId('sales-document-note-import-fallback')).toBeInTheDocument()
      })
      expect(screen.getByRole('textbox', { name: 'Document note' })).toHaveValue(rawPrefill)
      expect(setValue).not.toHaveBeenCalled()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})
