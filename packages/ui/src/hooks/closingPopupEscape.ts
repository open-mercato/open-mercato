'use client'

import * as React from 'react'

type ClosingPopupEscapeRecord = {
  owner: Node | null
  layer: Element
}

const closingPopupEscapeRecords = new WeakMap<Event, ClosingPopupEscapeRecord>()
const popupLayerOwnerRefs = new WeakMap<Element, { current: Node | null }>()

const PopupOwnerRefContext = React.createContext<React.MutableRefObject<HTMLElement | null> | null>(null)

export function PopupOwnerProvider({ children }: { children: React.ReactNode }) {
  const triggerRef = React.useRef<HTMLElement | null>(null)
  return React.createElement(PopupOwnerRefContext.Provider, { value: triggerRef }, children)
}

export function usePopupOwnerRef(): React.MutableRefObject<HTMLElement | null> | null {
  return React.useContext(PopupOwnerRefContext)
}

export function useMergedRef<T extends HTMLElement>(
  forwardedRef: React.Ref<T> | undefined,
  localRef: React.MutableRefObject<HTMLElement | null> | null | undefined,
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => {
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef && typeof forwardedRef === 'object') {
        ;(forwardedRef as React.MutableRefObject<T | null>).current = node
      }
      if (localRef) {
        localRef.current = node
      }
    },
    [forwardedRef, localRef],
  )
}

export function usePopupLayerRef<T extends HTMLElement>(
  forwardedRef: React.Ref<T> | undefined,
  contentRef: React.MutableRefObject<HTMLElement | null>,
  ownerRef: React.MutableRefObject<HTMLElement | null> | null | undefined,
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => {
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef && typeof forwardedRef === 'object') {
        ;(forwardedRef as React.MutableRefObject<T | null>).current = node
      }
      contentRef.current = node
      if (node && ownerRef) {
        popupLayerOwnerRefs.set(node, ownerRef)
      }
    },
    [forwardedRef, contentRef, ownerRef],
  )
}

export function registerPopupLayerOwner(layer: Element, owner: Node | null): void {
  popupLayerOwnerRefs.set(layer, { current: owner })
}

export function markClosingPopupEscapeEvent(
  event: Event,
  layer: Element | null,
  owner?: Node | null,
): void {
  if (!layer || layer.getAttribute('data-state') !== 'closed') {
    return
  }
  if (event.defaultPrevented) {
    return
  }
  closingPopupEscapeRecords.set(event, {
    owner: owner ?? null,
    layer,
  })
}

export function isClosingPopupEscapeForContainer(
  nativeEvent: Event | null | undefined,
  currentTarget: EventTarget | null,
  eventTarget: EventTarget | null,
): boolean {
  if (!nativeEvent || typeof Node === 'undefined' || !(currentTarget instanceof Node)) {
    return false
  }
  const record = closingPopupEscapeRecords.get(nativeEvent)
  if (!record) {
    return false
  }
  const ownedByContainer = record.owner
    ? currentTarget.contains(record.owner)
    : currentTarget.contains(record.layer)
  if (!ownedByContainer) {
    return false
  }
  if (eventTarget instanceof Node && !currentTarget.contains(eventTarget)) {
    return record.layer.contains(eventTarget)
  }
  return true
}

export function isTargetInsideOwnedClosingPopup(
  eventTarget: EventTarget | null,
  currentTarget: EventTarget | null,
): boolean {
  if (typeof Element === 'undefined' || typeof Node === 'undefined') {
    return false
  }
  if (!(eventTarget instanceof Element) || !(currentTarget instanceof Node)) {
    return false
  }
  let cursor: Element | null = eventTarget
  while (cursor) {
    const ownerRef = popupLayerOwnerRefs.get(cursor)
    if (ownerRef) {
      if (cursor.getAttribute('data-state') !== 'closed') {
        return false
      }
      const ownerNode = ownerRef.current
      return ownerNode ? currentTarget.contains(ownerNode) : currentTarget.contains(cursor)
    }
    cursor = cursor.parentElement
  }
  return false
}
