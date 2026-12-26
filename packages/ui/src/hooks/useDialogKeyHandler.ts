'use client'

import * as React from 'react'

type Options = {
  onConfirm?: () => void
  onCancel?: () => void
  disabled?: boolean
}

const OPEN_POPUP_TRIGGER_SELECTOR =
  '[role="combobox"][aria-expanded="true"], [aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]'

const NESTED_POPUP_LAYER_SELECTOR = '[data-radix-popper-content-wrapper]'

function isFromPortaledDescendant(event: React.KeyboardEvent): boolean {
  if (typeof Node === 'undefined') return false
  return (
    event.currentTarget instanceof Node
    && event.target instanceof Node
    && !event.currentTarget.contains(event.target)
  )
}

function shouldIgnoreEscape(event: React.KeyboardEvent): boolean {
  if (event.defaultPrevented || event.nativeEvent?.defaultPrevented || event.nativeEvent?.isComposing) {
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
        if (event.defaultPrevented || event.nativeEvent?.defaultPrevented || event.nativeEvent?.isComposing) {
          return
        }
        if (isFromPortaledDescendant(event)) {
          return
        }
        event.preventDefault()
        onConfirm()
      }
    },
    [disabled, onConfirm, onCancel],
  )
}
