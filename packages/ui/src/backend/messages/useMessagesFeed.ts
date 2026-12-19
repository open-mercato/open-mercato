"use client"

import * as React from 'react'
import { apiCall } from '../utils/apiCall'

export type MessagePollItem = {
  id: string
  type: string
  subject: string
  bodyPreview: string
  senderUserId: string
  senderName?: string | null
  senderEmail?: string | null
  priority: string
  status: string
  hasObjects: boolean
  objectCount: number
  hasAttachments: boolean
  attachmentCount: number
  hasActions: boolean
  actionTaken?: string | null
  sentAt?: string | null
  readAt?: string | null
  threadId?: string | null
}

export type UseMessagesFeedResult = {
  messages: MessagePollItem[]
  unreadCount: number
  hasNew: boolean
  isLoading: boolean
  error: string | null
  refresh: () => Promise<void>
}

const PULSE_DURATION_MS = 3000

const MESSAGES_REQUEST_INIT = {
  headers: {
    'x-om-forbidden-redirect': '0',
  },
}

export function useMessagesFeed(): UseMessagesFeedResult {
  const [messages, setMessages] = React.useState<MessagePollItem[]>([])
  const [unreadCount, setUnreadCount] = React.useState(0)
  const [hasNew, setHasNew] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const lastMessageIdRef = React.useRef<string | null>(null)
  const pulseTimeoutRef = React.useRef<number | null>(null)
  const fetchSeqRef = React.useRef(0)
  const mountedRef = React.useRef(true)

  const clearPulseTimeout = React.useCallback(() => {
    if (pulseTimeoutRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(pulseTimeoutRef.current)
      pulseTimeoutRef.current = null
    }
  }, [])

  const triggerPulse = React.useCallback(() => {
    setHasNew(true)
    if (typeof window === 'undefined') return
    clearPulseTimeout()
    pulseTimeoutRef.current = window.setTimeout(() => {
      setHasNew(false)
      pulseTimeoutRef.current = null
    }, PULSE_DURATION_MS)
  }, [clearPulseTimeout])

  const fetchMessages = React.useCallback(async () => {
    const seq = ++fetchSeqRef.current
    try {
      const [listResult, countResult] = await Promise.all([
        apiCall<{ items?: MessagePollItem[] }>('/api/messages?folder=inbox&page=1&pageSize=20', MESSAGES_REQUEST_INIT),
        apiCall<{ unreadCount?: number }>('/api/messages/unread-count', MESSAGES_REQUEST_INIT),
      ])

      if (!mountedRef.current || seq !== fetchSeqRef.current) return

      if (listResult.ok) {
        const nextMessages = Array.isArray(listResult.result?.items) ? listResult.result.items : []
        const firstId = nextMessages[0]?.id ?? null

        if (lastMessageIdRef.current && firstId && firstId !== lastMessageIdRef.current) {
          triggerPulse()
        }

        lastMessageIdRef.current = firstId
        setMessages(nextMessages)
      }

      if (countResult.ok) {
        const nextCount = Number(countResult.result?.unreadCount ?? 0)
        setUnreadCount(Number.isFinite(nextCount) ? Math.max(0, nextCount) : 0)
      }

      setError(null)
    } catch (err) {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return
      const message = err instanceof Error ? err.message : 'Failed to load messages'
      setError(message)
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setIsLoading(false)
      }
    }
  }, [triggerPulse])

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPulseTimeout()
    }
  }, [clearPulseTimeout])

  React.useEffect(() => {
    void fetchMessages()
  }, [fetchMessages])

  return {
    messages,
    unreadCount,
    hasNew,
    isLoading,
    error,
    refresh: fetchMessages,
  }
}
