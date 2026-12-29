'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export function useCredentialDialog(open: boolean, clear: () => void) {
  const t = useT()
  const request = React.useRef<AbortController | null>(null)
  const busy = React.useRef(false)
  const timers = React.useRef(new Map<(copied: boolean) => void, ReturnType<typeof setTimeout>>())
  const [error, setError] = React.useState<string | null>(null)
  const [isGenerating, setIsGenerating] = React.useState(false)

  const cancel = React.useCallback(() => {
    request.current?.abort()
    request.current = null
    busy.current = false
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
  }, [])

  const reset = React.useCallback(() => {
    cancel()
    setError(null)
    setIsGenerating(false)
    clear()
  }, [cancel, clear])

  React.useEffect(() => {
    if (!open) reset()
    return cancel
  }, [open, cancel, reset])

  const generate = React.useCallback(async (
    load: (signal: AbortSignal) => Promise<(() => void) | null>,
    failed: string,
  ) => {
    if (!open || busy.current) return
    reset()
    const controller = new AbortController()
    busy.current = true
    request.current = controller
    setIsGenerating(true)
    try {
      const apply = await load(controller.signal)
      if (controller.signal.aborted) return
      if (apply) apply()
      else setError(failed)
    } catch {
      if (!controller.signal.aborted) setError(failed)
    } finally {
      if (!controller.signal.aborted) {
        busy.current = false
        setIsGenerating(false)
      }
    }
  }, [open, reset])

  const copy = async (value: string | null, setCopied: (copied: boolean) => void) => {
    if (!open || !value) return
    // Copy Config also works before generation. Reset cancels either operation.
    const controller = request.current ?? new AbortController()
    request.current = controller
    try {
      await navigator.clipboard.writeText(value)
      if (controller.signal.aborted) return
      setError(null)
      setCopied(true)
      clearTimeout(timers.current.get(setCopied))
      timers.current.set(setCopied, setTimeout(() => {
        timers.current.delete(setCopied)
        setCopied(false)
      }, 2000))
    } catch {
      if (!controller.signal.aborted) setError(t('ai_assistant.credentials.copyFailed'))
    }
  }

  return { generate, reset, copy, error, isGenerating }
}
