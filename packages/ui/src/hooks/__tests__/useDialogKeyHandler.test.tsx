/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { Dialog, DialogContent, DialogTitle } from '../../primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select'
import { useDialogKeyHandler } from '../useDialogKeyHandler'
import { markClosingPopupEscapeEvent, registerPopupLayerOwner } from '../closingPopupEscape'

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
    nativeEvent?: Event
  } = {},
): React.KeyboardEvent {
  const nativeEvent = options.nativeEvent ?? ({
    defaultPrevented: options.nativeDefaultPrevented ?? false,
    isComposing: options.isComposing ?? false,
  } as unknown as Event)
  return {
    key,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    repeat: options.repeat ?? false,
    defaultPrevented: options.defaultPrevented ?? false,
    nativeEvent,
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

  it('still cancels on Escape when defaultPrevented came from a closing popup owned by this dialog', () => {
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
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      markClosingPopupEscapeEvent(nativeEvent, closingContent, trigger)
      nativeEvent.preventDefault()

      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const event = makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent,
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

  it('still cancels on Escape when focus is still on an option inside an owned already-closed exiting Radix Select popper', () => {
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
    const closingListbox = document.createElement('div')
    closingListbox.setAttribute('role', 'listbox')
    closingListbox.setAttribute('data-state', 'closed')
    const option = document.createElement('div')
    option.setAttribute('role', 'option')
    closingListbox.appendChild(option)
    closingWrapper.appendChild(closingListbox)
    document.body.appendChild(closingWrapper)

    try {
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      markClosingPopupEscapeEvent(nativeEvent, closingListbox, trigger)
      nativeEvent.preventDefault()

      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const event = makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent,
        currentTarget: dialog,
        target: option,
      })
      result.current(event)
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
    } finally {
      dialog.remove()
      closingWrapper.remove()
    }
  })

  it('ignores Escape when an open Radix Select popper synchronously flips to closed during the same Escape', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const trigger = document.createElement('button')
    trigger.setAttribute('role', 'combobox')
    trigger.setAttribute('aria-expanded', 'true')
    trigger.setAttribute('data-state', 'open')
    dialog.appendChild(trigger)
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

    try {
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      // onEscapeKeyDown fires while listbox is still open, before onDismiss flips data-state to closed.
      markClosingPopupEscapeEvent(nativeEvent, listbox, trigger)
      listbox.setAttribute('data-state', 'closed')
      trigger.setAttribute('aria-expanded', 'false')
      trigger.setAttribute('data-state', 'closed')
      nativeEvent.preventDefault()

      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const event = makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent,
        currentTarget: dialog,
        target: option,
      })
      result.current(event)
      expect(onCancel).not.toHaveBeenCalled()
      expect(event.preventDefault).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
      popperWrapper.remove()
    }
  })

  it('ignores Escape consumed by a child inside the dialog even when an unrelated closed menu or popper exists in the document', () => {
    const onCancel = jest.fn()
    const unrelatedMenu = document.createElement('div')
    unrelatedMenu.setAttribute('role', 'menu')
    unrelatedMenu.setAttribute('data-state', 'closed')
    document.body.appendChild(unrelatedMenu)

    const unrelatedPopper = document.createElement('div')
    unrelatedPopper.setAttribute('data-radix-popper-content-wrapper', '')
    const unrelatedPopperContent = document.createElement('div')
    unrelatedPopperContent.setAttribute('data-state', 'closed')
    unrelatedPopper.appendChild(unrelatedPopperContent)
    document.body.appendChild(unrelatedPopper)

    function TestDialogWithConsumingChild() {
      const handleKeyDown = useDialogKeyHandler({ onCancel })
      return (
        <I18nProvider locale="en" dict={{}}>
          <Dialog open>
            <DialogContent onKeyDown={handleKeyDown}>
              <DialogTitle>Inline editor dialog</DialogTitle>
              <input
                aria-label="Inline editor"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                  }
                }}
              />
            </DialogContent>
          </Dialog>
        </I18nProvider>
      )
    }

    try {
      render(<TestDialogWithConsumingChild />)
      const editorInput = screen.getByLabelText('Inline editor')
      editorInput.focus()
      fireEvent.keyDown(editorInput, { key: 'Escape' })
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      unrelatedMenu.remove()
      unrelatedPopper.remove()
    }
  })

  it('ignores Escape when a closing popup belonged to an external trigger outside the dialog', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const input = document.createElement('input')
    dialog.appendChild(input)
    document.body.appendChild(dialog)

    const externalTrigger = document.createElement('button')
    document.body.appendChild(externalTrigger)

    const closingContent = document.createElement('div')
    closingContent.setAttribute('data-state', 'closed')
    document.body.appendChild(closingContent)

    try {
      const nativeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      markClosingPopupEscapeEvent(nativeEvent, closingContent, externalTrigger)
      nativeEvent.preventDefault()

      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      const event = makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent,
        currentTarget: dialog,
        target: input,
      })
      result.current(event)
      expect(onCancel).not.toHaveBeenCalled()
      expect(event.preventDefault).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
      externalTrigger.remove()
      closingContent.remove()
    }
  })

  it('does not mark an Escape event from an open popup or an already-prevented Escape event', () => {
    const onCancel = jest.fn()
    const dialog = document.createElement('div')
    const trigger = document.createElement('button')
    dialog.appendChild(trigger)
    document.body.appendChild(dialog)

    const openContent = document.createElement('div')
    openContent.setAttribute('data-state', 'open')
    document.body.appendChild(openContent)

    const closingContent = document.createElement('div')
    closingContent.setAttribute('data-state', 'closed')
    document.body.appendChild(closingContent)

    try {
      const openNativeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      markClosingPopupEscapeEvent(openNativeEvent, openContent, trigger)
      openNativeEvent.preventDefault()

      const prePreventedEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
      prePreventedEvent.preventDefault()
      markClosingPopupEscapeEvent(prePreventedEvent, closingContent, trigger)

      const { result } = renderHook(() => useDialogKeyHandler({ onCancel }))
      result.current(makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent: openNativeEvent,
        currentTarget: dialog,
        target: trigger,
      }))
      result.current(makeEvent('Escape', {
        defaultPrevented: true,
        nativeEvent: prePreventedEvent,
        currentTarget: dialog,
        target: trigger,
      }))
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
      openContent.remove()
      closingContent.remove()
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
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('submits on Ctrl+Enter while an owned Radix SelectContent is still mounted during its exit animation', async () => {
    const pointerCaptureTarget = Element.prototype as Element & {
      hasPointerCapture?: (pointerId: number) => boolean
      releasePointerCapture?: (pointerId: number) => void
      scrollIntoView?: () => void
    }
    pointerCaptureTarget.hasPointerCapture ??= () => false
    pointerCaptureTarget.releasePointerCapture ??= () => undefined
    pointerCaptureTarget.scrollIntoView ??= () => undefined

    const originalGetComputedStyle = window.getComputedStyle
    const getComputedStyleSpy = jest.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const baseStyle = originalGetComputedStyle.call(window, element, pseudo)
      if (element instanceof Element && element.getAttribute('role') === 'listbox') {
        return new Proxy(baseStyle, {
          get(target, prop) {
            if (prop === 'animationName') {
              return element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'
            }
            const value = Reflect.get(target, prop)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return baseStyle
    })

    const onConfirm = jest.fn()

    function TestReopenDealDialog() {
      const [stageId, setStageId] = React.useState('')
      const handleKeyDown = useDialogKeyHandler({
        onConfirm,
        disabled: stageId === '',
      })

      return (
        <I18nProvider locale="en" dict={{}}>
          <Dialog open>
            <DialogContent onKeyDown={handleKeyDown}>
              <DialogTitle>Reopen deal</DialogTitle>
              <Select value={stageId} onValueChange={setStageId}>
                <SelectTrigger aria-label="Open stage">
                  <SelectValue placeholder="Select a stage" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="qualification">Qualification</SelectItem>
                </SelectContent>
              </Select>
            </DialogContent>
          </Dialog>
        </I18nProvider>
      )
    }

    try {
      render(<TestReopenDealDialog />)
      const stageTrigger = screen.getByRole('combobox', { name: 'Open stage' })
      fireEvent.pointerDown(stageTrigger, { button: 0, ctrlKey: false })
      fireEvent.click(stageTrigger)

      const qualificationOption = await screen.findByRole('option', { name: 'Qualification' })
      fireEvent.pointerUp(qualificationOption)
      fireEvent.click(qualificationOption)

      await waitFor(() => {
        const listbox = document.querySelector('[role="listbox"]')
        expect(listbox).not.toBeNull()
        expect(listbox?.getAttribute('data-state')).toBe('closed')
      })

      fireEvent.keyDown(qualificationOption, { key: 'Enter', ctrlKey: true })
      expect(onConfirm).toHaveBeenCalledTimes(1)
    } finally {
      getComputedStyleSpy.mockRestore()
    }
  })

  it('ignores Ctrl+Enter from a closing popup owned outside the dialog or an open popup', () => {
    const onConfirm = jest.fn()
    const dialog = document.createElement('div')
    const ownedTrigger = document.createElement('button')
    dialog.appendChild(ownedTrigger)
    document.body.appendChild(dialog)

    const externalTrigger = document.createElement('button')
    document.body.appendChild(externalTrigger)

    const externalClosingLayer = document.createElement('div')
    externalClosingLayer.setAttribute('data-state', 'closed')
    const externalOption = document.createElement('div')
    externalClosingLayer.appendChild(externalOption)
    document.body.appendChild(externalClosingLayer)
    registerPopupLayerOwner(externalClosingLayer, externalTrigger)

    const ownedOpenLayer = document.createElement('div')
    ownedOpenLayer.setAttribute('data-state', 'open')
    const openOption = document.createElement('div')
    ownedOpenLayer.appendChild(openOption)
    document.body.appendChild(ownedOpenLayer)
    registerPopupLayerOwner(ownedOpenLayer, ownedTrigger)

    try {
      const { result } = renderHook(() => useDialogKeyHandler({ onConfirm }))
      result.current(makeEvent('Enter', { ctrlKey: true, currentTarget: dialog, target: externalOption }))
      result.current(makeEvent('Enter', { ctrlKey: true, currentTarget: dialog, target: openOption }))
      expect(onConfirm).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
      externalTrigger.remove()
      externalClosingLayer.remove()
      ownedOpenLayer.remove()
    }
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

  it('cancels the Dialog on Escape while an owned Radix SelectContent is still mounted during its exit animation', async () => {
    const pointerCaptureTarget = Element.prototype as Element & {
      hasPointerCapture?: (pointerId: number) => boolean
      releasePointerCapture?: (pointerId: number) => void
      scrollIntoView?: () => void
    }
    pointerCaptureTarget.hasPointerCapture ??= () => false
    pointerCaptureTarget.releasePointerCapture ??= () => undefined
    pointerCaptureTarget.scrollIntoView ??= () => undefined

    const originalGetComputedStyle = window.getComputedStyle
    const getComputedStyleSpy = jest.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const baseStyle = originalGetComputedStyle.call(window, element, pseudo)
      if (element instanceof Element && element.getAttribute('role') === 'listbox') {
        return new Proxy(baseStyle, {
          get(target, prop) {
            if (prop === 'animationName') {
              return element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'
            }
            const value = Reflect.get(target, prop)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return baseStyle
    })

    const onCancel = jest.fn()

    function TestDialogWithAnimatingSelect() {
      const [open, setOpen] = React.useState(true)
      const [frequency, setFrequency] = React.useState('monthly')
      const handleKeyDown = useDialogKeyHandler({
        onCancel: () => {
          onCancel()
          setOpen(false)
        },
      })

      return (
        <I18nProvider locale="en" dict={{}}>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent onKeyDown={handleKeyDown}>
              <DialogTitle>Animating select dialog</DialogTitle>
              <Select value={frequency} onValueChange={setFrequency}>
                <SelectTrigger aria-label="Frequency">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="weekly">Weekly</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                </SelectContent>
              </Select>
            </DialogContent>
          </Dialog>
        </I18nProvider>
      )
    }

    try {
      render(<TestDialogWithAnimatingSelect />)

      const frequencyTrigger = screen.getByRole('combobox', { name: 'Frequency' })
      fireEvent.pointerDown(frequencyTrigger, { button: 0, ctrlKey: false })
      fireEvent.click(frequencyTrigger)

      const weeklyOption = await screen.findByRole('option', { name: 'Weekly' })
      fireEvent.pointerUp(weeklyOption)
      fireEvent.click(weeklyOption)

      await waitFor(() => {
        const listbox = document.querySelector('[role="listbox"]')
        expect(listbox).not.toBeNull()
        expect(listbox?.getAttribute('data-state')).toBe('closed')
      })

      fireEvent.keyDown(frequencyTrigger, { key: 'Escape' })

      await waitFor(() => {
        expect(onCancel).toHaveBeenCalledTimes(1)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      })
    } finally {
      getComputedStyleSpy.mockRestore()
    }
  })
})
