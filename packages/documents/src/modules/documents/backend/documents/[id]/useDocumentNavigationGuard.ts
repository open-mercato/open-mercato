"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { registerPopStateGuard } from '@open-mercato/ui/backend/unsavedNavigationGuard'

function documentLocation(url: URL): string {
  const query = new URLSearchParams(url.search)
  query.delete('mode')
  query.delete('commentId')
  return `${url.pathname}?${query}`
}

function resolveInternalNavigationTarget(target: string | URL | null, currentDocument: string): string | null {
  if (target == null) return null
  try {
    const url = target instanceof URL ? target : new URL(target, window.location.href)
    if (url.origin !== window.location.origin || documentLocation(url) === currentDocument) return null
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return null
  }
}

export function useDocumentNavigationGuard(
  enabled: boolean,
  hasUnsavedContent: () => boolean,
  beforeNavigate: () => Promise<boolean>,
) {
  const router = useRouter()
  const latest = React.useRef({ router, hasUnsavedContent, beforeNavigate })
  React.useLayoutEffect(() => {
    latest.current = { router, hasUnsavedContent, beforeNavigate }
  }, [router, hasUnsavedContent, beforeNavigate])

  React.useEffect(() => {
    if (!enabled) return
    // By the time popstate fires the address bar already shows the destination.
    const currentDocument = documentLocation(new URL(window.location.href))
    let active = true
    let navigationPending = false
    let approvedPush: string | null = null
    const flushBeforeNavigation = (navigate: () => void | Promise<void>) => {
      if (navigationPending) return
      navigationPending = true
      void latest.current.beforeNavigate()
        .then((approved) => {
          if (active && approved) return navigate()
        })
        .finally(() => {
          navigationPending = false
        })
    }
    const beforeUnloadHandler = (event: BeforeUnloadEvent) => {
      if (!latest.current.hasUnsavedContent()) return
      event.preventDefault()
      event.returnValue = ''
    }
    const clickHandler = (event: MouseEvent) => {
      approvedPush = null
      if (event.defaultPrevented || !latest.current.hasUnsavedContent()) return
      const anchor = (event.target as HTMLElement)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return
      if (anchor.target === '_blank' || anchor.hasAttribute('download') || event.metaKey || event.ctrlKey || event.shiftKey) return
      const target = resolveInternalNavigationTarget(href, currentDocument)
      if (!target) return
      event.preventDefault()
      event.stopPropagation()
      flushBeforeNavigation(() => {
        // Only the matching router history write can consume this approval.
        approvedPush = target
        latest.current.router.push(target)
      })
    }
    const originalPushState = window.history.pushState
    const originalReplaceState = window.history.replaceState
    const createHistoryInterceptor = (original: History['pushState']): History['pushState'] => (
      (data: unknown, unused: string, url?: string | URL | null) => {
        const target = resolveInternalNavigationTarget(url ?? null, currentDocument)
        const approved = target === approvedPush
        approvedPush = null
        const commit = () => original.call(window.history, data, unused, url)
        if (!target || approved || !latest.current.hasUnsavedContent()) return commit()
        flushBeforeNavigation(commit)
        return undefined
      }
    ) as History['pushState']
    // Like CrudForm, use the browser's traversal distance for Forward and
    // multi-entry jumps. Older browsers expose only popstate, so assume Back.
    const navigation = (window as Window & {
      navigation?: EventTarget & { currentEntry?: { index: number } }
    }).navigation
    let traversalDelta = -1
    let finishRollback: (() => void) | null = null
    let approvedTraversal: string | null = null
    const onNavigate = (event: Event) => {
      const { navigationType, destination } = event as Event & {
        navigationType?: string
        destination?: { index: number; sameDocument: boolean }
      }
      const source = navigation?.currentEntry?.index
      traversalDelta = navigationType === 'traverse' && destination?.sameDocument
        && source !== undefined && source >= 0 && destination.index >= 0
        ? destination.index - source
        : -1
    }
    const popStateHandler = () => {
      approvedPush = null
      const delta = traversalDelta
      traversalDelta = -1
      if (finishRollback) {
        finishRollback()
        finishRollback = null
        return true
      }
      const target = resolveInternalNavigationTarget(window.location.href, currentDocument)
      const approved = target === approvedTraversal
      approvedTraversal = null
      if (!target || approved || !delta || !latest.current.hasUnsavedContent()) return false
      const rollback = new Promise<void>((resolve) => { finishRollback = resolve })
      window.history.go(-delta)
      flushBeforeNavigation(async () => {
        await rollback
        if (!active) return
        approvedTraversal = target
        window.history.go(delta)
      })
      return true
    }

    window.addEventListener('beforeunload', beforeUnloadHandler)
    document.addEventListener('click', clickHandler, true)
    window.history.pushState = createHistoryInterceptor(originalPushState)
    window.history.replaceState = createHistoryInterceptor(originalReplaceState)
    navigation?.addEventListener('navigate', onNavigate)
    const unregisterPopStateGuard = registerPopStateGuard(popStateHandler)
    return () => {
      active = false
      window.removeEventListener('beforeunload', beforeUnloadHandler)
      document.removeEventListener('click', clickHandler, true)
      unregisterPopStateGuard()
      navigation?.removeEventListener('navigate', onNavigate)
      window.history.pushState = originalPushState
      window.history.replaceState = originalReplaceState
    }
  }, [enabled])
}
