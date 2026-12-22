"use client"

import { useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import {
  ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
  ENTERPRISE_PRICING_URL,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'

const COOKIE_MAX_AGE_DAYS = 365
const COOKIE_NOTICE_BODY_ATTRIBUTE = 'data-om-cookie-notice'

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null
  const match = document.cookie
    .split(';')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(`${name}=`))
  return match ? match.split('=').slice(1).join('=') : null
}

function setAckCookie(name: string, value: string, days = COOKIE_MAX_AGE_DAYS) {
  if (typeof document === 'undefined') return
  const maxAge = days * 24 * 60 * 60
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${name}=${value}; path=/; max-age=${maxAge}; SameSite=Lax${secure}`
}

export type EnterpriseGdprNoticeProps = {
  initialAcknowledged?: boolean
}

export function EnterpriseGdprNotice({ initialAcknowledged = false }: EnterpriseGdprNoticeProps) {
  const optionalT = useOptionalT()
  const t = (key: string, fallback: string) => (optionalT ? optionalT(key, fallback) : fallback)
  const [visible, setVisible] = useState(false)
  const [cookieNoticeVisible, setCookieNoticeVisible] = useState(false)

  useEffect(() => {
    if (initialAcknowledged) return
    if (!getCookie(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)) {
      setVisible(true)
    }
  }, [initialAcknowledged])

  useEffect(() => {
    if (!visible || typeof document === 'undefined') return
    const checkCookieNotice = () => {
      setCookieNoticeVisible(document.body.getAttribute(COOKIE_NOTICE_BODY_ATTRIBUTE) === 'visible')
    }
    checkCookieNotice()
    const observer = new MutationObserver(checkCookieNotice)
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: [COOKIE_NOTICE_BODY_ATTRIBUTE],
    })
    return () => observer.disconnect()
  }, [visible])

  if (!visible) return null

  const handleAcknowledge = () => {
    setAckCookie(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, 'ack')
    setVisible(false)
  }

  return (
    <div
      className={
        cookieNoticeVisible
          ? 'pointer-events-none fixed inset-x-4 bottom-20 z-banner flex justify-start sm:right-auto sm:max-w-sm xl:bottom-4'
          : 'pointer-events-none fixed inset-x-4 bottom-4 z-banner flex justify-start sm:right-auto sm:max-w-sm'
      }
    >
      <div
        role="region"
        aria-label={t('notices.enterpriseGdpr.regionLabel', 'Enterprise GDPR notice')}
        data-testid="enterprise-gdpr-notice"
        className="pointer-events-auto w-full"
      >
        <Alert
          status="warning"
          size="default"
          dismissible
          onDismiss={handleAcknowledge}
          dismissAriaLabel={t('notices.enterpriseGdpr.dismiss', 'Dismiss')}
          className="border border-status-warning-border bg-background/95 shadow-lg backdrop-blur"
          footer={(
            <>
              <Button asChild size="sm" variant="outline">
                <a
                  href={ENTERPRISE_PRICING_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t('notices.enterpriseGdpr.cta', 'View Enterprise pricing')}
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
              </Button>
              <Button type="button" size="sm" variant="default" onClick={handleAcknowledge}>
                {t('notices.enterpriseGdpr.acknowledge', 'Acknowledge')}
              </Button>
            </>
          )}
        >
          <AlertTitle>
            {t('notices.enterpriseGdpr.title', 'GDPR compliance features require Open Mercato Enterprise')}
          </AlertTitle>
          <AlertDescription className="text-muted-foreground">
            {t(
              'notices.enterpriseGdpr.description',
              "Open Mercato's GDPR compliance features require Open Mercato Enterprise. Enabling Enterprise adds compliance tooling and does not by itself guarantee legal compliance.",
            )}
          </AlertDescription>
        </Alert>
      </div>
    </div>
  )
}
