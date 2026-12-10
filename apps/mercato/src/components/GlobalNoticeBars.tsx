"use client"

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, ChevronRight, Lock, Settings, X } from 'lucide-react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@open-mercato/ui/primitives/tooltip'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const DEMO_NOTICE_COOKIE = 'om_demo_notice_ack'
const COOKIE_NOTICE_COOKIE = 'om_cookie_notice_ack'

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

  useEffect(() => {
    if (demoModeEnabled && !getCookie(DEMO_NOTICE_COOKIE)) {
      setShowDemoNotice(true)
    }
    if (!getCookie(COOKIE_NOTICE_COOKIE)) {
      setShowCookieNotice(true)
    }
  }, [demoModeEnabled])

  const activeBars = [showDemoNotice, showCookieNotice].filter(Boolean).length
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

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-banner flex flex-col items-center gap-3 px-4">
      {showDemoNotice ? (
        <div className="pointer-events-auto w-full max-w-[calc(100vw-2rem)] sm:max-w-4xl rounded-lg border border-status-warning-border bg-status-warning-bg/90 p-4 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-status-warning-bg/80">
          <div className="flex items-start gap-3">
            <div className="flex-1 text-sm text-status-warning-text space-y-1">
              <p className="font-medium">{t('notices.demo.title', 'Demo Environment')}</p>
              <p>
                {t('notices.demo.description', 'This instance is provided for demo purposes only. Data may be reset at any time and is not retained for any guaranteed period.')}
              </p>
              <p>
                {t('notices.demo.superadminQuestion', 'Need persistent superadmin access?')}{' '}
                <a
                  href="https://github.com/open-mercato"
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-medium hover:text-status-warning-icon"
                >
                  {t('notices.demo.installLink', 'Install Open Mercato locally')}
                </a>
                . {t('notices.demo.reviewLinks', 'Review our')}{' '}
                <Link className="underline font-medium hover:text-status-warning-icon" href="/terms">
                  {t('common.terms')}
                </Link>{' '}
                {t('notices.demo.and', 'and')}{' '}
                <Link className="underline font-medium hover:text-status-warning-icon" href="/privacy">
                  {t('common.privacy')}
                </Link>
                .
              </p>
            </div>
            <IconButton
              type="button"
              variant="ghost"
              size="lg"
              onClick={handleDismissDemo}
              className="shrink-0 text-status-warning-text hover:text-status-warning-icon"
              aria-label={t('notices.demo.dismiss', 'Dismiss demo notice')}
            >
              <X className="size-4" />
            </IconButton>
          </div>
        </div>
      ) : null}

      {showCookieNotice ? (
        <TooltipProvider delayDuration={300}>
          <div
            role="region"
            aria-label={t('notices.cookies.settings', 'Cookie settings')}
            className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full border border-border bg-background/95 py-1.5 pl-5 pr-1.5 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/80"
          >
            <p className="mr-2 text-sm text-foreground">{t('notices.cookies.title', 'We use cookies.')}</p>
            <Popover>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <IconButton
                      type="button"
                      variant="ghost"
                      fullRadius
                      aria-label={t('notices.cookies.settings', 'Cookie settings')}
                    >
                      <Settings />
                    </IconButton>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent className="z-banner!">{t('notices.cookies.settings', 'Cookie settings')}</TooltipContent>
              </Tooltip>
              <PopoverContent side="top" align="center" sideOffset={12} collisionPadding={16} aria-labelledby="cookie-notice-settings-title" className="z-banner! w-80">
                <p id="cookie-notice-settings-title" className="px-4 pt-4 text-base text-foreground">{t('notices.cookies.settings', 'Cookie settings')}</p>
                <div className="flex items-center justify-between gap-4 px-4 pb-4 pt-3">
                  <div className="space-y-0.5">
                    <p id="cookie-notice-essential" className="text-sm text-foreground">{t('notices.cookies.essential', 'Essential')}</p>
                    <p className="text-xs text-muted-foreground">
                      {t('notices.cookies.essentialDescription', 'Sign-in, language and interface preferences.')}
                    </p>
                  </div>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                        <Lock className="size-3.5" aria-hidden />
                        <Switch checked disabled aria-labelledby="cookie-notice-essential" aria-describedby="cookie-notice-always-on" />
                        <span id="cookie-notice-always-on" className="sr-only">{t('notices.cookies.alwaysOn', 'Always on')}</span>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent className="z-banner!">{t('notices.cookies.alwaysOn', 'Always on')}</TooltipContent>
                  </Tooltip>
                </div>
                <Link
                  className="flex items-center justify-between gap-2 rounded-b-md border-t border-border px-4 py-3 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:shadow-focus"
                  href="/privacy"
                >
                  {t('common.privacy')}
                  <ChevronRight className="size-4" aria-hidden />
                </Link>
              </PopoverContent>
            </Popover>
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  type="button"
                  variant="ghost"
                  fullRadius
                  onClick={handleDismissCookies}
                  aria-label={t('notices.cookies.dismiss', 'Dismiss')}
                >
                  <X />
                </IconButton>
              </TooltipTrigger>
              <TooltipContent className="z-banner!">{t('notices.cookies.dismiss', 'Dismiss')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  type="button"
                  variant="ghost"
                  fullRadius
                  onClick={handleAcceptCookies}
                  aria-label={t('notices.cookies.accept', 'Accept cookies')}
                >
                  <Check />
                </IconButton>
              </TooltipTrigger>
              <TooltipContent className="z-banner!">{t('notices.cookies.accept', 'Accept cookies')}</TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      ) : null}
    </div>
  )
}
