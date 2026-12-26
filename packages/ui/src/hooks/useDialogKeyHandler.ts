'use client'

import * as React from 'react'

type Options = {
  onConfirm?: () => void
  onCancel?: () => void
  disabled?: boolean
}

const OPEN_POPUP_TRIGGER_SELECTOR =
  '[role="combobox"][aria-expanded="true"][data-state="open"], [aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]'

const NESTED_POPUP_LAYER_SELECTOR = '[data-radix-popper-content-wrapper]'

const CLOSING_POPUP_LAYER_SELECTOR =
  '[data-radix-popper-content-wrapper] [data-state="closed"], [role="listbox"][data-state="closed"], [role="menu"][data-state="closed"]'

const SELECT_TRIGGER_SELECTOR = '[data-slot="select-trigger"]'

function isFromPortaledDescendant(event: React.KeyboardEvent): boolean {
  if (typeof Node === 'undefined') return false
  return (
    event.currentTarget instanceof Node
    && event.target instanceof Node
    && !event.currentTarget.contains(event.target)
  )
}

function isTargetInsideSelectTrigger(event: React.KeyboardEvent): boolean {
  if (typeof Element === 'undefined') return false
  return event.target instanceof Element && Boolean(event.target.closest(SELECT_TRIGGER_SELECTOR))
}

function hasClosingPopupLayer(currentTarget: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(currentTarget instanceof Element)) return false
  return Boolean(currentTarget.ownerDocument?.querySelector(CLOSING_POPUP_LAYER_SELECTOR))
}

function shouldIgnoreEscape(event: React.KeyboardEvent): boolean {
  if (event.nativeEvent?.isComposing) {
    return true
  }
  if (isFromPortaledDescendant(event)) {
    return true
  }
  if (typeof Element !== 'undefined') {
    const currentTarget = event.currentTarget
    const target = event.target
    if (target instanceof Element && currentTarget instanceof Node) {
      const nestedPopup = target.closest(NESTED_POPUP_LAYER_SELECTOR)
      if (nestedPopup && nestedPopup !== currentTarget && currentTarget.contains(nestedPopup)) {
        return true
      }
    }
    if (currentTarget instanceof Element && currentTarget.querySelector(OPEN_POPUP_TRIGGER_SELECTOR)) {
      return true
    }
  }
  if (event.defaultPrevented || event.nativeEvent?.defaultPrevented) {
    return !hasClosingPopupLayer(event.currentTarget)
  }
  return false
}

export function useDialogKeyHandler({ onConfirm, onCancel, disabled }: Options): (event: React.KeyboardEvent) => void {
  return React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (onCancel && !shouldIgnoreEscape(event)) {
          event.preventDefault()
          onCancel()
        }
        return
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onConfirm && !disabled) {
        if (event.repeat || event.nativeEvent?.isComposing) {
          return
        }
        if (isFromPortaledDescendant(event)) {
          return
        }
        if ((event.defaultPrevented || event.nativeEvent?.defaultPrevented) && !isTargetInsideSelectTrigger(event)) {
          return
        }
        event.preventDefault()
        onConfirm()
      }
    },
    [disabled, onConfirm, onCancel],
  )
}
