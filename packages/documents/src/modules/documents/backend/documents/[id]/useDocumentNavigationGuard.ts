"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'

function resolveInternalNavigationTarget(target: string | URL | null | undefined): string | null {
  if (typeof window === 'undefined' || target == null) return null
  try {
    const url = target instanceof URL ? target : new URL(target, window.location.href)
    if (url.origin !== window.location.origin) return null
    const currentPath = `${window.location.pathname}${window.location.search}`
    const nextPath = `${url.pathname}${url.search}`
    if (nextPath === currentPath) return null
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
  const navigationPendingRef = React.useRef(false)
  const popStateRollbackRef = React.useRef(false)

  React.useEffect(() => {
    if (!enabled) return
    const flushBeforeNavigation = (navigate: () => void) => {
      if (navigationPendingRef.current) return
      navigationPendingRef.current = true
      void beforeNavigate()
        .then((saved) => {
          if (saved) navigate()
        })
        .finally(() => {
          navigationPendingRef.current = false
        })
    }
    const beforeUnloadHandler = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedContent()) return
      event.preventDefault()
      event.returnValue = ''
    }
    const clickHandler = (event: MouseEvent) => {
      if (event.defaultPrevented || !hasUnsavedContent()) return
      const anchor = (event.target as HTMLElement)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return
      if (anchor.target === '_blank' || anchor.hasAttribute('download') || event.metaKey || event.ctrlKey || event.shiftKey) return
      const target = resolveInternalNavigationTarget(href)
      if (!target) return
      event.preventDefault()
      event.stopPropagation()
      flushBeforeNavigation(() => router.push(target))
    }
    const originalPushState = window.history.pushState.bind(window.history)
    const originalReplaceState = window.history.replaceState.bind(window.history)
    const createHistoryInterceptor = (original: History['pushState']): History['pushState'] => (
      (data: unknown, unused: string, url?: string | URL | null) => {
        const target = resolveInternalNavigationTarget(url ?? null)
        if (!target || !hasUnsavedContent()) return original(data, unused, url)
        flushBeforeNavigation(() => original(data, unused, url))
        return undefined
      }
    ) as History['pushState']
    const popStateHandler = () => {
      if (popStateRollbackRef.current) {
        popStateRollbackRef.current = false
        return
      }
      if (!hasUnsavedContent()) return
      popStateRollbackRef.current = true
      window.history.go(1)
      flushBeforeNavigation(() => window.history.back())
    }

    window.addEventListener('beforeunload', beforeUnloadHandler)
    document.addEventListener('click', clickHandler, true)
    window.history.pushState = createHistoryInterceptor(originalPushState)
    window.history.replaceState = createHistoryInterceptor(originalReplaceState)
    window.addEventListener('popstate', popStateHandler)
    return () => {
      window.removeEventListener('beforeunload', beforeUnloadHandler)
      document.removeEventListener('click', clickHandler, true)
      window.removeEventListener('popstate', popStateHandler)
      window.history.pushState = originalPushState
      window.history.replaceState = originalReplaceState
    }
  }, [beforeNavigate, enabled, hasUnsavedContent, router])
}
