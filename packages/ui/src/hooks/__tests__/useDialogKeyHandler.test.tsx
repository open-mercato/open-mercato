/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { Dialog, DialogContent, DialogTitle } from '../../primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select'
import { useDialogKeyHandler } from '../useDialogKeyHandler'

function makeEvent(
  key: string,
  options: {
    metaKey?: boolean
    ctrlKey?: boolean
    repeat?: boolean
    defaultPrevented?: boolean
    nativeDefaultPrevented?: boolean
    isComposing?: boolean
    currentTarget?: EventTarget
    target?: EventTarget
  } = {},
): React.KeyboardEvent {
  return {
    key,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    repeat: options.repeat ?? false,
    defaultPrevented: options.defaultPrevented ?? false,
    nativeEvent: {
      defaultPrevented: options.nativeDefaultPrevented ?? false,
      isComposing: options.isComposing ?? false,
    },
    currentTarget: options.currentTarget,
    target: options.target,
    preventDefault: jest.fn(),
  } as unknown as React.KeyboardEvent
}

describe('useDialogKeyHandler', () => {
  it('calls onCancel and prevents default on Escape', () => {
    const onCancel = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
    const event = makeEvent('Escape')
    result.current(event)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('calls onConfirm and prevents default on Cmd+Enter', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
    const event = makeEvent('Enter', { metaKey: true })
    result.current(event)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('calls onConfirm and prevents default on Ctrl+Enter', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
    const event = makeEvent('Enter', { ctrlKey: true })
    result.current(event)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('does not intercept at all when disabled — no preventDefault, no callback', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm, disabled: true }))
    const event = makeEvent('Enter', { metaKey: true })
    result.current(event)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('does not prevent default on Escape when onCancel is omitted', () => {
    const { result } = renderHook(() => useDialogKeyHandler({}))
    const event = makeEvent('Escape')
    result.current(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('does not prevent default on Cmd+Enter when onConfirm is omitted', () => {
    const { result } = renderHook(() => useDialogKeyHandler({}))
    const event = makeEvent('Enter', { metaKey: true })
    result.current(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('does not call onConfirm on plain Enter without modifier', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
    result.current(makeEvent('Enter'))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('does not call onCancel on other keys', () => {
    const onCancel = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
    result.current(makeEvent('Tab'))
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('ignores Escape when defaultPrevented is already true', () => {
    const onCancel = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
    const event = makeEvent('Escape', { defaultPrevented: true })
    result.current(event)
    expect(onCancel).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('ignores Escape when nativeEvent.defaultPrevented is true', () => {
    const onCancel = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
    const event = makeEvent('Escape', { nativeDefaultPrevented: true })
    result.current(event)
    expect(onCancel).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('still cancels on Escape when defaultPrevented came from a closing Radix popper still finishing its exit animation', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const trigger = document.createElement('button')
    trigger.setAttribute('role', 'combobox')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.setAttribute('data-state', 'closed')
    dialog.appendChild(trigger)
    document.body.appendChild(dialog)

    const closingWrapper = document.createElement('div')
    closingWrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const closingContent = document.createElement('div')
    closingContent.setAttribute('data-state', 'closed')
    closingWrapper.appendChild(closingContent)
    document.body.appendChild(closingWrapper)

    try {
      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const event = makeEvent('Escape', {
        defaultPrevented: true,
        nativeDefaultPrevented: true,
        currentTarget: dialog,
        target: trigger,
      })
      result.current(event)
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
    } finally {
      dialog.remove()
      closingWrapper.remove()
    }
  })

  it('cancels on Escape when focus is still on an option inside an already-closed exiting Radix Select popper', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    document.body.appendChild(dialog)

    const closingWrapper = document.createElement('div')
    closingWrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const closingListbox = document.createElement('div')
    closingListbox.setAttribute('role', 'listbox')
    closingListbox.setAttribute('data-state', 'closed')
    const option = document.createElement('div')
    option.setAttribute('role', 'option')
    closingListbox.appendChild(option)
    closingWrapper.appendChild(closingListbox)
    document.body.appendChild(closingWrapper)

    const onDocumentCapture = (nativeEvent: KeyboardEvent) => {
      if (nativeEvent.key === 'Escape') {
        nativeEvent.preventDefault()
      }
    }
    document.addEventListener('keydown', onDocumentCapture, { capture: true })

    try {
      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      option.dispatchEvent(nativeEvent)
      const event = {
        key: 'Escape',
        metaKey: false,
        ctrlKey: false,
        repeat: false,
        defaultPrevented: nativeEvent.defaultPrevented,
        nativeEvent,
        currentTarget: dialog,
        target: option,
        preventDefault: jest.fn(),
      } as unknown as React.KeyboardEvent
      result.current(event)
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener('keydown', onDocumentCapture, { capture: true })
      dialog.remove()
      closingWrapper.remove()
    }
  })

  it('ignores Escape when a Radix Select popper was open at capture phase and synchronously flipped to closed during the same Escape', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    document.body.appendChild(dialog)

    const popperWrapper = document.createElement('div')
    popperWrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const listbox = document.createElement('div')
    listbox.setAttribute('role', 'listbox')
    listbox.setAttribute('data-state', 'open')
    const option = document.createElement('div')
    option.setAttribute('role', 'option')
    listbox.appendChild(option)
    popperWrapper.appendChild(listbox)
    document.body.appendChild(popperWrapper)

    const onDocumentCapture = (nativeEvent: KeyboardEvent) => {
      if (nativeEvent.key === 'Escape') {
        listbox.setAttribute('data-state', 'closed')
        nativeEvent.preventDefault()
      }
    }
    document.addEventListener('keydown', onDocumentCapture, { capture: true })

    try {
      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      option.dispatchEvent(nativeEvent)
      expect(listbox.getAttribute('data-state')).toBe('closed')
      const event = {
        key: 'Escape',
        metaKey: false,
        ctrlKey: false,
        repeat: false,
        defaultPrevented: nativeEvent.defaultPrevented,
        nativeEvent,
        currentTarget: dialog,
        target: option,
        preventDefault: jest.fn(),
      } as unknown as React.KeyboardEvent
      result.current(event)
      expect(onCancel).not.toHaveBeenCalled()
      expect(event.preventDefault).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', onDocumentCapture, { capture: true })
      dialog.remove()
      popperWrapper.remove()
    }
  })

  it('ignores Escape and Cmd+Enter during IME composition', () => {
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel, onConfirm }))

    const escEvent = makeEvent('Escape', { isComposing: true })
    result.current(escEvent)
    expect(onCancel).not.toHaveBeenCalled()
    expect(escEvent.preventDefault).not.toHaveBeenCalled()

    const enterEvent = makeEvent('Enter', { metaKey: true, isComposing: true })
    result.current(enterEvent)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(enterEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('ignores Escape and Cmd+Enter bubbling from a portaled element outside currentTarget', () => {
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    const dialog = document.createElement('div')
    const portaledOption = document.createElement('div')
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel, onConfirm }))

    const escEvent = makeEvent('Escape', { currentTarget: dialog, target: portaledOption })
    result.current(escEvent)
    expect(onCancel).not.toHaveBeenCalled()
    expect(escEvent.preventDefault).not.toHaveBeenCalled()

    const enterEvent = makeEvent('Enter', { metaKey: true, currentTarget: dialog, target: portaledOption })
    result.current(enterEvent)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(enterEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('ignores Escape when target is inside a nested popper layer within currentTarget', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const popper = document.createElement('div')
    popper.setAttribute('data-radix-popper-content-wrapper', '')
    const option = document.createElement('button')
    popper.appendChild(option)
    dialog.appendChild(popper)
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))

    const event = makeEvent('Escape', { currentTarget: dialog, target: option })
    result.current(event)
    expect(onCancel).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('still cancels on Escape when currentTarget itself is hosted inside a popper wrapper', () => {
    const onCancel = jest.fn()
    const outerPopper = document.createElement('div')
    outerPopper.setAttribute('data-radix-popper-content-wrapper', '')
    const surface = document.createElement('div')
    const input = document.createElement('input')
    surface.appendChild(input)
    outerPopper.appendChild(surface)
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))

    const event = makeEvent('Escape', { currentTarget: surface, target: input })
    result.current(event)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Radix select combobox', { role: 'combobox', 'aria-expanded': 'true', 'data-state': 'open' }],
    ['menu trigger', { 'aria-haspopup': 'menu', 'aria-expanded': 'true' }],
    ['dialog trigger', { 'aria-haspopup': 'dialog', 'aria-expanded': 'true' }],
  ])('ignores Escape while an inner %s is expanded', (_label, attrs) => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const trigger = document.createElement('button')
    for (const [attrName, attrValue] of Object.entries(attrs)) {
      trigger.setAttribute(attrName, attrValue)
    }
    dialog.appendChild(trigger)
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))

    const event = makeEvent('Escape', { currentTarget: dialog, target: trigger })
    result.current(event)
    expect(onCancel).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('still cancels on Escape when an inline LookupSelect-style combobox is expanded without popup semantics', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const inlineCombobox = document.createElement('input')
    inlineCombobox.setAttribute('role', 'combobox')
    inlineCombobox.setAttribute('aria-expanded', 'true')
    dialog.appendChild(inlineCombobox)
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))

    const event = makeEvent('Escape', { currentTarget: dialog, target: inlineCombobox })
    result.current(event)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('still cancels on Escape when an expanded accordion or aria-haspopup="false" disclosure is inside currentTarget', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const accordionTrigger = document.createElement('button')
    accordionTrigger.setAttribute('aria-expanded', 'true')
    const disclosureTrigger = document.createElement('button')
    disclosureTrigger.setAttribute('aria-haspopup', 'false')
    disclosureTrigger.setAttribute('aria-expanded', 'true')
    dialog.appendChild(accordionTrigger)
    dialog.appendChild(disclosureTrigger)
    const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))

    const event = makeEvent('Escape', { currentTarget: dialog, target: accordionTrigger })
    result.current(event)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('ignores Cmd+Enter when defaultPrevented is already true on non-select controls', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
    const event = makeEvent('Enter', { metaKey: true, defaultPrevented: true })
    result.current(event)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('ignores repeated Cmd+Enter keydown events', () => {
    const onConfirm = jest.fn()
    const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
    const event = makeEvent('Enter', { metaKey: true, repeat: true })
    result.current(event)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('still submits on Cmd+Enter when focus is on a closed Radix SelectTrigger inside a non-CrudForm Dialog', () => {
    const onConfirm = jest.fn()

    function TestSelectConfirmDialog() {
      const [value, setValue] = React.useState('monthly')
      const handleKeyDown = useDialogKeyHandler({ onConfirm })

      return (
        <I18nProvider locale="en" dict={{}}>
          <Dialog open>
            <DialogContent onKeyDown={handleKeyDown}>
              <DialogTitle>Move document</DialogTitle>
              <Select value={value} onValueChange={setValue}>
                <SelectTrigger aria-label="Folder">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="yearly">Yearly</SelectItem>
                </SelectContent>
              </Select>
            </DialogContent>
          </Dialog>
        </I18nProvider>
      )
    }

    render(<TestSelectConfirmDialog />)
    const trigger = screen.getByRole('combobox', { name: 'Folder' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter', metaKey: true })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('closes only an open Radix Select on first Escape while preserving edits, and closes the Dialog on second Escape', async () => {
    const pointerCaptureTarget = Element.prototype as Element & {
      hasPointerCapture?: (pointerId: number) => boolean
      releasePointerCapture?: (pointerId: number) => void
      scrollIntoView?: () => void
    }
    pointerCaptureTarget.hasPointerCapture ??= () => false
    pointerCaptureTarget.releasePointerCapture ??= () => undefined
    pointerCaptureTarget.scrollIntoView ??= () => undefined

    function TestDialogWithSelect() {
      const [open, setOpen] = React.useState(true)
      const [periods, setPeriods] = React.useState('6')
      const [frequency, setFrequency] = React.useState('monthly')
      const handleKeyDown = useDialogKeyHandler({
        onCancel: () => setOpen(false),
      })

      return (
        <I18nProvider locale="en" dict={{}}>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent onKeyDown={handleKeyDown}>
              <DialogTitle>Recurring schedule</DialogTitle>
              <label htmlFor="test-periods">Number of periods</label>
              <input
                id="test-periods"
                value={periods}
                onChange={(event) => setPeriods(event.target.value)}
              />
              <Select value={frequency} onValueChange={setFrequency}>
                <SelectTrigger aria-label="Frequency">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="weekly">Weekly</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="yearly">Yearly</SelectItem>
                </SelectContent>
              </Select>
            </DialogContent>
          </Dialog>
        </I18nProvider>
      )
    }

    render(<TestDialogWithSelect />)

    const periodsInput = screen.getByLabelText('Number of periods') as HTMLInputElement
    fireEvent.change(periodsInput, { target: { value: '9' } })
    expect(periodsInput.value).toBe('9')

    const frequencyTrigger = screen.getByRole('combobox', { name: 'Frequency' })
    fireEvent.pointerDown(frequencyTrigger, { button: 0, ctrlKey: false })
    fireEvent.click(frequencyTrigger)

    const option = await screen.findByRole('option', { name: 'Monthly' })
    expect(screen.getByRole('listbox')).toBeInTheDocument()

    // First Escape: closes only the open Select popup, keeps Dialog open and edits intact.
    fireEvent.keyDown(option, { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect((screen.getByLabelText('Number of periods') as HTMLInputElement).value).toBe('9')

    // Second Escape: closes the Dialog.
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Frequency' }), { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })
})
