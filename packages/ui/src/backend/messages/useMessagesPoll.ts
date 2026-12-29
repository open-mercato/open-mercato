"use client"

import * as React from 'react'
import { useMessagesFeed, type MessagePollItem, type UseMessagesFeedResult } from './useMessagesFeed'

export type { MessagePollItem }
export type UseMessagesPollResult = UseMessagesFeedResult

const POLL_INTERVAL = 5000

export function useMessagesPoll(): UseMessagesPollResult {
  const feed = useMessagesFeed()
  const { refresh } = feed

  React.useEffect(() => {
    const interval = window.setInterval(() => {
      void refresh()
    }, POLL_INTERVAL)

    return () => {
      window.clearInterval(interval)
    }
  }, [refresh])

  return feed
}
