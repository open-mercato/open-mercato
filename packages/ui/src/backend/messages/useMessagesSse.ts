"use client"

import * as React from 'react'
import { BRIDGE_RECONNECTED_EVENT_ID, useAppEvent } from '../injection/useAppEvent'
import { useMessagesFeed } from './useMessagesFeed'
import type { UseMessagesPollResult } from './useMessagesPoll'

export function useMessagesSse(): UseMessagesPollResult {
  const feed = useMessagesFeed()
  const { refresh } = feed

  React.useEffect(() => {
    const onFocus = () => {
      void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  useAppEvent(
    'messages.message.*',
    () => {
      void refresh()
    },
    [refresh],
  )

  useAppEvent(
    BRIDGE_RECONNECTED_EVENT_ID,
    () => {
      void refresh()
    },
    [refresh],
  )

  return feed
}
