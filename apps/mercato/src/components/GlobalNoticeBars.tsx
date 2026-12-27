"use client"

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, ChevronRight, Lock, Settings, X } from 'lucide-react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@open-mercato/ui/primitives/tooltip'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const COOKIE_NOTICE_COOKIE = 'om_cookie_notice_ack'
const COOKIE_NOTICE_BODY_ATTRIBUTE = 'data-om-cookie-notice'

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

export function GlobalNoticeBars() {
  const t = useT()
  const [showCookieNotice, setShowCookieNotice] = useState(false)

  useEffect(() => {
    if (!getCookie(COOKIE_NOTICE_COOKIE)) {
      setShowCookieNotice(true)
    }
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined' || !showCookieNotice) return
    document.body.setAttribute(COOKIE_NOTICE_BODY_ATTRIBUTE, 'visible')
    return () => {
      document.body.removeAttribute(COOKIE_NOTICE_BODY_ATTRIBUTE)
    }
  }, [showCookieNotice])

  if (!showCookieNotice) return null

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
                <PopoverClose asChild>
                  <Link
                    className="flex items-center justify-between gap-2 rounded-b-md border-t border-border px-4 py-3 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:shadow-focus"
                    href="/privacy"
                    prefetch={false}
                  >
                    {t('common.privacy')}
                    <ChevronRight className="size-4" aria-hidden />
                  </Link>
                </PopoverClose>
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
