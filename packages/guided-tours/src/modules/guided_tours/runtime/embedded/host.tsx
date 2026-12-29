"use client"

import * as React from 'react'
import { TourRuntimeHost, type TourHighlightState } from '../core/runtime-host'
import type { TourPopoverLabels } from '../core/popover'

export type HighlightStore = {
  get: () => TourHighlightState | null
  set: (state: TourHighlightState | null) => void
  subscribe: (listener: () => void) => () => void
}

export function createHighlightStore(): HighlightStore {
  let state: TourHighlightState | null = null
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set: (next) => {
      state = next
      for (const listener of Array.from(listeners)) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type EmbeddedTourHostProps = {
  store: HighlightStore
  labels: TourPopoverLabels
  onDismiss: () => void
  container: Element
}

export function EmbeddedTourHost({ store, labels, onDismiss, container }: EmbeddedTourHostProps) {
  const highlight = React.useSyncExternalStore(store.subscribe, store.get, store.get)
  return <TourRuntimeHost highlight={highlight} onDismiss={onDismiss} labels={labels} container={container} />
}
