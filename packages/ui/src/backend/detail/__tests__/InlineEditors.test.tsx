/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { DetailReadOnly } from '../DetailReadOnly'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { z } from 'zod'
import { raiseCrudError } from '../../utils/serverErrors'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  InlineMultilineEditor,
  InlineSelectEditor,
  InlineTextEditor,
  resolveSafeInlineUrlHref,
} from '../InlineEditors'

describe('InlineTextEditor URL display', () => {
  it('renders allowed URL protocols as links', () => {
    renderWithProviders(
      <InlineTextEditor
        label="Website"
        value="https://example.com"
        emptyLabel="No website"
        type="url"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )

    expect(screen.getByRole('link', { name: 'https://example.com' })).toHaveAttribute('href', 'https://example.com')
  })

  it('renders javascript URLs as text instead of links', () => {
    const unsafeValue = "javascript:fetch('/api/auth/logout',{method:'POST'})"

    renderWithProviders(
      <InlineTextEditor
        label="Website"
        value={unsafeValue}
        emptyLabel="No website"
        type="url"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )

    expect(screen.getByText(unsafeValue)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: unsafeValue })).not.toBeInTheDocument()
  })
})

describe('InlineTextEditor date types — DS unification (no native date input)', () => {
  function activateEditor() {
    // Pencil/edit toggle is the trailing icon-only button on the InlineTextEditor,
    // reachable by its accessible name.
    const editToggle = screen.getByRole('button', { name: 'Edit' })
    act(() => {
      fireEvent.click(editToggle)
    })
  }

  it('inputType="date" renders the DatePicker primitive trigger when editing', () => {
    renderWithProviders(
      <InlineTextEditor
        label="Date"
        value="2026-05-09"
        emptyLabel="No date"
        type="date"
        inputType="date"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )
    activateEditor()
    expect(document.querySelector('[data-slot="date-picker-trigger"]')).toBeInTheDocument()
    expect(document.querySelector('input[type="date"]')).toBeNull()
  })

  it('inputType="datetime-local" renders the DatePicker primitive (with withTime) when editing', () => {
    renderWithProviders(
      <InlineTextEditor
        label="When"
        value="2026-05-09T10:30"
        emptyLabel="No value"
        type="text"
        inputType="datetime-local"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )
    activateEditor()
    expect(document.querySelector('[data-slot="date-picker-trigger"]')).toBeInTheDocument()
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull()
  })

  it('does not save a picked but unapplied day when the picker is dismissed by clicking away', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    renderWithProviders(
      <div>
        <InlineTextEditor
          label="Date"
          value="2026-05-09"
          emptyLabel="No date"
          type="date"
          inputType="date"
          onSave={onSave}
        />
        <button type="button">Elsewhere</button>
      </div>,
      { dict: {} },
    )
    activateEditor()
    const trigger = document.querySelector('[data-slot="date-picker-trigger"]') as HTMLElement
    await act(async () => {
      fireEvent.click(trigger)
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const dayButton = within(screen.getByRole('grid')).getByText('15').closest('button')
    if (!dayButton) throw new Error('Day 15 button not found')
    await act(async () => {
      fireEvent.click(dayButton)
    })
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    await act(async () => {
      fireEvent.pointerDown(elsewhere, { button: 0 })
      fireEvent.mouseDown(elsewhere, { button: 0 })
      elsewhere.focus()
      fireEvent.pointerUp(elsewhere, { button: 0 })
      fireEvent.mouseUp(elsewhere, { button: 0 })
      fireEvent.click(elsewhere, { button: 0 })
    })
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('non-date inputType still renders a raw input (regression: text editing path unchanged)', () => {
    renderWithProviders(
      <InlineTextEditor
        label="Title"
        value="Hello"
        emptyLabel="No title"
        type="text"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )
    activateEditor()
    expect(document.querySelector('input[type="text"]')).toBeInTheDocument()
    expect(document.querySelector('[data-slot="date-picker-trigger"]')).toBeNull()
  })

  it('date type hides the form Save/Cancel buttons (DatePicker provides Apply/Cancel in popover)', () => {
    renderWithProviders(
      <InlineTextEditor
        label="Date"
        value="2026-05-09"
        emptyLabel="No date"
        type="date"
        inputType="date"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )
    activateEditor()
    // Form Save (submit) button should not be rendered for date types
    expect(screen.queryByRole('button', { name: /Save|Zapisz|⌘/ })).not.toBeInTheDocument()
  })
})

describe('inline editor trigger accessibility and touch reachability (#5947)', () => {
  const editors = [
    {
      name: 'InlineTextEditor',
      render: () =>
        renderWithProviders(
          <InlineTextEditor label="Email" value="a@example.com" emptyLabel="No email" onSave={jest.fn()} />,
          { dict: {} },
        ),
    },
    {
      name: 'InlineMultilineEditor',
      render: () =>
        renderWithProviders(
          <InlineMultilineEditor label="Notes" value="Hello" emptyLabel="No notes" onSave={jest.fn()} />,
          { dict: {} },
        ),
    },
    {
      name: 'InlineSelectEditor',
      render: () =>
        renderWithProviders(
          <InlineSelectEditor
            label="Status"
            value="active"
            emptyLabel="No status"
            options={[{ value: 'active', label: 'Active' }]}
            onSave={jest.fn()}
          />,
          { dict: {} },
        ),
    },
  ]

  it.each(editors)('$name exposes an accessible name on its edit trigger', ({ render }) => {
    render()

    const trigger = screen.getByRole('button', { name: 'Edit' })
    expect(trigger).toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-label', 'Edit')
  })

  it.each(editors)('$name relabels the trigger to Cancel while editing', ({ render }) => {
    render()

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    })

    // The open form renders its own textual Cancel button with the same action, so match
    // the icon-only toggle by the aria-label this fix adds rather than by name alone.
    const labelledTriggers = screen
      .getAllByRole('button', { name: 'Cancel' })
      .filter((button) => button.getAttribute('aria-label') === 'Cancel')
    expect(labelledTriggers).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it.each(editors)('$name reveals the trigger on coarse-pointer devices that never hover', ({ render }) => {
    render()

    const trigger = screen.getByRole('button', { name: 'Edit' })
    // Without this variant the trigger stays at opacity-0 forever on touch, since no
    // hover event exists to satisfy group-hover: and it is not focused before the tap.
    expect(trigger.className).toContain('[@media(hover:none)]:opacity-100')
    expect(trigger.className).toContain('group-hover:opacity-100')
  })

  it('keeps a caller-supplied triggerClassName able to override the default reveal', () => {
    renderWithProviders(
      <InlineTextEditor
        label="Email"
        value="a@example.com"
        emptyLabel="No email"
        triggerClassName="opacity-100"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )

    // Substring matching would hold on the default constant alone, which already carries
    // group-hover:opacity-100 — tokenise the class list so the override is really pinned.
    const classNames = screen.getByRole('button', { name: 'Edit' }).className.split(/\s+/)
    expect(classNames).toContain('opacity-100')
    expect(classNames).not.toContain('opacity-0')
    expect(classNames).toContain('[@media(hover:none)]:opacity-100')
  })

  it('keeps the coarse-pointer reveal when a caller supplies its own hover-only reveal', () => {
    // The literal string CompanyHighlights, PersonHighlights and the sales document page
    // pass. For those fields the touch fix only reaches the browser because tailwind-merge
    // does not treat their unprefixed opacity-0 as conflicting with the arbitrary variant.
    renderWithProviders(
      <InlineTextEditor
        label="Email"
        value="a@example.com"
        emptyLabel="No email"
        triggerClassName="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 mt-1"
        onSave={jest.fn()}
      />,
      { dict: {} },
    )

    const classNames = screen.getByRole('button', { name: 'Edit' }).className.split(/\s+/)
    // mt-1 comes only from the caller, so it proves the override really reached the merge
    // rather than the assertions below passing on the default constant alone.
    expect(classNames).toContain('mt-1')
    expect(classNames).toContain('[@media(hover:none)]:opacity-100')
    expect(classNames).toContain('group-hover:opacity-100')
  })
})

describe('resolveSafeInlineUrlHref', () => {
  it.each(['http://example.com', 'https://example.com', 'mailto:user@example.com', 'tel:+48123456789'])(
    'allows %s',
    (value) => {
      expect(resolveSafeInlineUrlHref(value)).toBe(value)
    },
  )

  it.each(['javascript:alert(1)', 'data:text/html,<svg>', 'ftp://example.com', '/relative/path', 'example.com'])(
    'rejects %s',
    (value) => {
      expect(resolveSafeInlineUrlHref(value)).toBeNull()
    },
  )
})

describe('InlineTextEditor server validation errors are localized (#5925)', () => {
  const EMAIL_INVALID_KEY = 'customers.people.form.primaryEmail.invalid'
  const TRANSLATED = 'Wprowadź prawidłowy adres e-mail'

  function renderEditorRejectingWith(err: unknown, dict: Record<string, string>) {
    renderWithProviders(
      <InlineTextEditor
        label="Primary email"
        value="ada@example.com"
        emptyLabel="No email"
        type="email"
        onSave={jest.fn().mockRejectedValue(err)}
      />,
      { dict },
    )

    const buttons = document.querySelectorAll('[data-slot="button"]')
    const editToggle = buttons[buttons.length - 1] as HTMLButtonElement
    act(() => {
      fireEvent.click(editToggle)
    })
  }

  async function submit() {
    const saveButton = screen.getByRole('button', { name: /Save|⌘/ })
    await act(async () => {
      fireEvent.click(saveButton)
    })
  }

  it('renders the translation for a server field error carrying an i18n key', async () => {
    const err = Object.assign(new Error('Invalid input'), {
      details: [{ path: ['primaryEmail'], message: EMAIL_INVALID_KEY }],
    })
    renderEditorRejectingWith(err, { [EMAIL_INVALID_KEY]: TRANSLATED })
    await submit()

    expect(screen.getByText(TRANSLATED)).toBeInTheDocument()
    expect(screen.queryByText(EMAIL_INVALID_KEY)).not.toBeInTheDocument()
  })

  it.each([
    { code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-11-22T20:00:00Z', expectedUpdatedAt: '2026-11-22T19:00:00Z' },
    { code: 'record_lock_conflict' },
  ])('renders the conflict translation for a $code response', async (payload) => {
    const body = { ...payload, error: 'record_modified' }
    const response = { status: 409, text: async () => JSON.stringify(body) } as Response
    const conflict = await raiseCrudError(response).catch((err: unknown) => err)
    const translation = 'Ten rekord został zmieniony. Odśwież i spróbuj ponownie.'
    renderEditorRejectingWith(conflict, { 'ui.forms.flash.recordModified': translation })
    await submit()

    expect(screen.getByText(translation)).toBeInTheDocument()
    expect(screen.queryByText('record_modified')).not.toBeInTheDocument()
  })

  it('leaves an already-localized server message untouched', async () => {
    const err = Object.assign(new Error('Invalid input'), {
      details: [{ path: ['primaryEmail'], message: 'Enter a valid email address' }],
    })
    renderEditorRejectingWith(err, { [EMAIL_INVALID_KEY]: TRANSLATED })
    await submit()

    expect(screen.getByText('Enter a valid email address')).toBeInTheDocument()
  })
})

describe('inline editors localize default Zod errors (#7552)', () => {
  const dict = {
    'ui.forms.errors.tooBig': 'Wartość przekracza maksimum {{maximum}}.',
    'ui.forms.errors.tooSmall': 'Wartość jest poniżej minimum {{minimum}}.',
    'ui.forms.errors.invalidType': 'Nieprawidłowy typ wartości.',
  }

  async function rejectWithServerIssues(schema: z.ZodType, input: unknown): Promise<unknown> {
    const parsed = schema.safeParse(input)
    const body = { error: 'Invalid input', details: parsed.error?.issues }
    const response = { status: 400, text: async () => JSON.stringify(body) } as Response
    return raiseCrudError(response).catch((err: unknown) => err)
  }

  async function openAndSave() {
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save|⌘/ }))
    })
  }

  const editors = [
    {
      name: 'InlineTextEditor',
      render: (onSave: jest.Mock) => <InlineTextEditor label="Name" value="Ada" emptyLabel="No name" onSave={onSave} />,
    },
    {
      name: 'InlineMultilineEditor',
      render: (onSave: jest.Mock) => <InlineMultilineEditor label="Name" value="Ada" emptyLabel="No name" onSave={onSave} />,
    },
  ]

  it.each(editors)('$name shows the translated limit for a too long value', async ({ render }) => {
    const err = await rejectWithServerIssues(z.object({ displayName: z.string().max(200) }), { displayName: 'a'.repeat(201) })
    renderWithProviders(render(jest.fn().mockRejectedValue(err)), { dict })
    await openAndSave()

    expect(screen.getByText('Wartość przekracza maksimum 200.')).toBeInTheDocument()
    expect(screen.queryByText(/Too big/)).not.toBeInTheDocument()
  })

  it('shows the translated minimum for a too short value', async () => {
    const err = await rejectWithServerIssues(z.object({ firstName: z.string().min(1) }), { firstName: '' })
    renderWithProviders(editors[0].render(jest.fn().mockRejectedValue(err)), { dict })
    await openAndSave()

    expect(screen.getByText('Wartość jest poniżej minimum 1.')).toBeInTheDocument()
  })

  it('shows the translated type message for a value of the wrong type', async () => {
    const err = await rejectWithServerIssues(z.object({ displayName: z.string() }), { displayName: 5 })
    renderWithProviders(editors[0].render(jest.fn().mockRejectedValue(err)), { dict })
    await openAndSave()

    expect(screen.getByText('Nieprawidłowy typ wartości.')).toBeInTheDocument()
  })

  it('keeps the validator message key over the generic limit message', async () => {
    const err = await rejectWithServerIssues(
      z.object({ taxId: z.string().max(64, 'customers.companies.form.taxId.tooLong') }),
      { taxId: '1'.repeat(65) },
    )
    renderWithProviders(editors[0].render(jest.fn().mockRejectedValue(err)), {
      dict: { ...dict, 'customers.companies.form.taxId.tooLong': 'NIP jest za długi' },
    })
    await openAndSave()

    expect(screen.getByText('NIP jest za długi')).toBeInTheDocument()
  })
})

describe('InlineTextEditor stale draft on value refresh while editing (#8647)', () => {
  function getEditToggle() {
    return screen.getByRole('button', { name: 'Edit' })
  }

  it('pins the draft to the value at open time by default (unchanged behavior)', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineTextEditor label="Title" value="A" emptyLabel="No title" onSave={onSave} />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('A')

    rerender(<InlineTextEditor label="Title" value="B" emptyLabel="No title" onSave={onSave} />)
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('A')
  })

  it('follows a value refresh while the draft is untouched when followUntouchedDraft is set', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineTextEditor label="Title" value="A" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    rerender(
      <InlineTextEditor label="Title" value="B" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
    )
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('B')
  })

  it('keeps a user-typed draft when it has diverged from the seed, even with followUntouchedDraft set', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineTextEditor label="Title" value="A" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    const input = screen.getByRole('textbox') as HTMLInputElement
    act(() => {
      fireEvent.change(input, { target: { value: 'Typed by user' } })
    })
    rerender(
      <InlineTextEditor label="Title" value="B" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
    )
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Typed by user')
  })

  it('resumes following new values once the draft returns to matching the seed (A→X→A)', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineTextEditor label="Title" value="A" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    const input = screen.getByRole('textbox') as HTMLInputElement
    act(() => {
      fireEvent.change(input, { target: { value: 'X' } })
    })
    act(() => {
      fireEvent.change(input, { target: { value: 'A' } })
    })
    rerender(
      <InlineTextEditor label="Title" value="B" emptyLabel="No title" onSave={onSave} followUntouchedDraft />,
    )
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('B')
  })

  it('honors a custom draftEquals comparator', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const draftEquals = (draft: string, seed: string) => draft.trim().toLowerCase() === seed.trim().toLowerCase()
    const { rerender } = renderWithProviders(
      <InlineTextEditor
        label="Title"
        value="A"
        emptyLabel="No title"
        onSave={onSave}
        followUntouchedDraft
        draftEquals={draftEquals}
      />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    const input = screen.getByRole('textbox') as HTMLInputElement
    act(() => {
      // Still "equal" per the custom comparator (case/whitespace-insensitive).
      fireEvent.change(input, { target: { value: ' a ' } })
    })
    rerender(
      <InlineTextEditor
        label="Title"
        value="B"
        emptyLabel="No title"
        onSave={onSave}
        followUntouchedDraft
        draftEquals={draftEquals}
      />,
    )
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('B')
  })
})

describe('InlineMultilineEditor stale draft on value refresh while editing (#8647)', () => {
  function getEditToggle() {
    return screen.getByRole('button', { name: 'Edit' })
  }

  it('pins the draft to the value at open time by default (unchanged behavior)', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineMultilineEditor label="Notes" value="A" emptyLabel="No notes" onSave={onSave} />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    rerender(<InlineMultilineEditor label="Notes" value="B" emptyLabel="No notes" onSave={onSave} />)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('A')
  })

  it('follows a value refresh while the draft is untouched when followUntouchedDraft is set', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineMultilineEditor label="Notes" value="A" emptyLabel="No notes" onSave={onSave} followUntouchedDraft />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    rerender(
      <InlineMultilineEditor label="Notes" value="B" emptyLabel="No notes" onSave={onSave} followUntouchedDraft />,
    )
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('B')
  })

  it('keeps a user-typed draft when it has diverged from the seed, even with followUntouchedDraft set', () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineMultilineEditor label="Notes" value="A" emptyLabel="No notes" onSave={onSave} followUntouchedDraft />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(getEditToggle())
    })
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    act(() => {
      fireEvent.change(textarea, { target: { value: 'Typed by user' } })
    })
    rerender(
      <InlineMultilineEditor label="Notes" value="B" emptyLabel="No notes" onSave={onSave} followUntouchedDraft />,
    )
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Typed by user')
  })
})

describe('InlineSelectEditor stale draft on value refresh while editing (#8647)', () => {
  const statusOptions = [
    { value: 'draft', label: 'Draft' },
    { value: 'active', label: 'Active' },
  ]

  it('saves the value pinned at open time by default (unchanged behavior)', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineSelectEditor
        label="Status"
        value="draft"
        emptyLabel="No status"
        options={statusOptions}
        onSave={onSave}
      />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    })
    rerender(
      <InlineSelectEditor
        label="Status"
        value="active"
        emptyLabel="No status"
        options={statusOptions}
        onSave={onSave}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save|⌘/ }))
    })
    expect(onSave).toHaveBeenCalledWith('draft')
  })

  it('saves the refreshed value when the draft was untouched and followUntouchedDraft is set', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    const { rerender } = renderWithProviders(
      <InlineSelectEditor
        label="Status"
        value="draft"
        emptyLabel="No status"
        options={statusOptions}
        onSave={onSave}
        followUntouchedDraft
      />,
      { dict: {} },
    )
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    })
    rerender(
      <InlineSelectEditor
        label="Status"
        value="active"
        emptyLabel="No status"
        options={statusOptions}
        onSave={onSave}
        followUntouchedDraft
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save|⌘/ }))
    })
    expect(onSave).toHaveBeenCalledWith('active')
  })
})

describe('DetailReadOnly', () => {
  it('discards an open editor when access changes and prevents nested click and keyboard editing', () => {
    const onSave = jest.fn()
    const fields = (readOnly: boolean) => (
      <DetailReadOnly readOnly={readOnly}>
        <DetailReadOnly readOnly={false}>
          <InlineTextEditor label="Site" type="url" value="https://example.org" emptyLabel="None" activateOnClick onSave={onSave} />
          <InlineMultilineEditor label="Notes" value="Hello" emptyLabel="None" activateOnClick onSave={onSave} />
          <InlineSelectEditor label="State" value="open" options={[{ value: 'open', label: 'Open' }]} emptyLabel="None" activateOnClick onSave={onSave} />
        </DetailReadOnly>
      </DetailReadOnly>
    )
    const { rerender } = renderWithProviders(fields(false), { dict: {} })
    fireEvent.click(screen.getByText('Hello'))
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    rerender(fields(true))
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.org')
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    for (const value of ['Hello', 'Open']) {
      fireEvent.click(screen.getByText(value))
      fireEvent.keyDown(screen.getByText(value), { key: 'Enter' })
    }
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
  })
})
