"use client"

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const DEMO_NOTICE_COOKIE = 'om_demo_notice_ack'
const COOKIE_NOTICE_COOKIE = 'om_cookie_notice_ack'
const DEMO_NOTICE_DETAILS_ID = 'om-demo-notice-details'

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null
  const match = document.cookie.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith(`${name}=`))
  return match ? match.split('=').slice(1).join('=') : null
}

function setCookie(name: string, value: string, days = 365) {
  if (typeof document === 'undefined') return
  const maxAge = days * 24 * 60 * 60
  document.cookie = `${name}=${value}; path=/; max-age=${maxAge}; SameSite=Lax`
}

export function GlobalNoticeBars({ demoModeEnabled }: { demoModeEnabled: boolean }) {
  const t = useT()
  const [showDemoNotice, setShowDemoNotice] = useState(false)
  const [showCookieNotice, setShowCookieNotice] = useState(false)
  const [demoExpanded, setDemoExpanded] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (demoModeEnabled && !getCookie(DEMO_NOTICE_COOKIE)) {
      setShowDemoNotice(true)
    }
    if (!getCookie(COOKIE_NOTICE_COOKIE)) {
      setShowCookieNotice(true)
    }
  }, [demoModeEnabled])

  const activeBars = [showDemoNotice, showCookieNotice].filter(Boolean).length

  useEffect(() => {
    if (typeof document === 'undefined' || activeBars === 0) return
    const node = containerRef.current
    if (!node) return

    const previousBodyPaddingBottom = document.body.style.paddingBottom
    const previousScrollPaddingBottom = document.documentElement.style.scrollPaddingBottom

    const applyReservedSpace = () => {
      const rect = node.getBoundingClientRect()
      const viewportGap = Math.max(0, Math.round(window.innerHeight - rect.bottom))
      const reservedPx = Math.ceil(rect.height + viewportGap + 16)
      document.body.style.paddingBottom = `${reservedPx}px`
      document.documentElement.style.scrollPaddingBottom = `${reservedPx}px`
    }

    applyReservedSpace()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(applyReservedSpace) : null
    observer?.observe(node)
    window.addEventListener('resize', applyReservedSpace)

    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', applyReservedSpace)
      document.body.style.paddingBottom = previousBodyPaddingBottom
      document.documentElement.style.scrollPaddingBottom = previousScrollPaddingBottom
    }
  }, [activeBars])

  if (activeBars === 0) return null

  const handleDismissDemo = () => {
    setCookie(DEMO_NOTICE_COOKIE, 'ack')
    setShowDemoNotice(false)
  }

  const handleDismissCookies = () => {
    setCookie(COOKIE_NOTICE_COOKIE, 'dismissed')
    setShowCookieNotice(false)
  }

  const handleAcceptCookies = () => {
    setCookie(COOKIE_NOTICE_COOKIE, 'ack')
    setShowCookieNotice(false)
  }

  const showBoth = showDemoNotice && showCookieNotice
  const inlineDesktop = showBoth && !demoExpanded

  return (
    <div ref={containerRef} className="pointer-events-none fixed inset-x-0 bottom-3 z-banner flex flex-col items-center px-4">
      <div
        className={`pointer-events-auto w-full overflow-hidden rounded-lg border shadow-lg backdrop-blur ${
          showBoth
            ? 'max-w-6xl border-border bg-background/95'
            : showDemoNotice
              ? 'sm:max-w-4xl border-status-warning-border bg-status-warning-bg/95'
              : 'sm:max-w-4xl border-border bg-background/95'
        }`}
      >
        <div className={inlineDesktop ? 'flex flex-col lg:flex-row lg:items-stretch' : 'flex flex-col'}>
          {showDemoNotice ? (
            <div
              className={`bg-status-warning-bg/95 px-3 py-2 text-sm text-status-warning-text ${
                showBoth
                  ? inlineDesktop
                    ? 'border-b border-status-warning-border lg:shrink-0 lg:border-b-0 lg:border-r'
                    : 'border-b border-status-warning-border'
                  : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="font-medium truncate">{t('notices.demo.title', 'Demo Environment')}</p>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="2xs"
                    onClick={() => setDemoExpanded((prev) => !prev)}
                    aria-expanded={demoExpanded}
                    aria-controls={DEMO_NOTICE_DETAILS_ID}
                    className="text-status-warning-text hover:bg-status-warning-border/20 hover:text-status-warning-icon"
                  >
                    {demoExpanded ? t('common.collapse', 'Collapse') : t('common.expand', 'Expand')}
                    {demoExpanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
                  </Button>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={handleDismissDemo}
                    className="text-status-warning-text hover:bg-status-warning-border/20 hover:text-status-warning-icon"
                    aria-label={t('notices.demo.dismiss', 'Dismiss demo notice')}
                  >
                    <X className="size-4" />
                  </IconButton>
                </div>
              </div>
              {demoExpanded ? (
                <div id={DEMO_NOTICE_DETAILS_ID} className="mt-2 space-y-1 text-sm">
                  <p>
                    {t('notices.demo.description', 'This instance is provided for demo purposes only. Data may be reset at any time and is not retained for any guaranteed period.')}
                  </p>
                  <p>
                    {t('notices.demo.superadminQuestion', 'Need persistent superadmin access?')}{' '}
                    <a
                      href="https://github.com/open-mercato"
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-sm underline font-medium transition-colors duration-150 hover:text-status-warning-icon focus-visible:outline-none focus-visible:shadow-focus"
                    >
                      {t('notices.demo.installLink', 'Install Open Mercato locally')}
                    </a>
                    . {t('notices.demo.reviewLinks', 'Review our')}{' '}
                    <Link
                      className="rounded-sm underline font-medium transition-colors duration-150 hover:text-status-warning-icon focus-visible:outline-none focus-visible:shadow-focus"
                      href="/terms"
                    >
                      {t('common.terms')}
                    </Link>{' '}
                    {t('notices.demo.and', 'and')}{' '}
                    <Link
                      className="rounded-sm underline font-medium transition-colors duration-150 hover:text-status-warning-icon focus-visible:outline-none focus-visible:shadow-focus"
                      href="/privacy"
                    >
                      {t('common.privacy')}
                    </Link>
                    .
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {showCookieNotice ? (
            <div className="flex min-w-0 flex-1 flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <div className="min-w-0 text-xs sm:text-sm text-muted-foreground">
                {t('notices.cookies.description', 'We use essential cookies to remember your preferences. Learn how we handle data in our')}{' '}
                <Link
                  className="rounded-sm underline font-medium transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:shadow-focus"
                  href="/privacy"
                >
                  {t('common.privacy')}
                </Link>.
              </div>
              <div className="flex shrink-0 items-center gap-2 self-end sm:self-auto">
                <Button type="button" variant="ghost" size="sm" onClick={handleDismissCookies}>
                  {t('notices.cookies.dismiss', 'Dismiss')}
                </Button>
                <Button type="button" size="sm" onClick={handleAcceptCookies}>
                  {t('notices.cookies.accept', 'Accept cookies')}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
