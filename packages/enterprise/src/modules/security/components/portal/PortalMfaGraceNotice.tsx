'use client'

import Link from 'next/link'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { formatDisplayDate, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'

type PortalMfaGraceNoticeProps = {
  deadline: string
  securityHref?: string
}

export function formatPortalMfaDeadline(
  deadline: string,
  locale: string,
  settings?: DisplaySettings,
): string {
  return formatDisplayDate(deadline, locale || undefined, settings) ?? deadline
}

export default function PortalMfaGraceNotice({ deadline, securityHref }: PortalMfaGraceNoticeProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const date = formatPortalMfaDeadline(deadline, locale, dateLocaleSettings)

  return (
    <Alert
      status="warning"
      data-testid="portal-mfa-grace-notice"
      action={securityHref ? (
        <Link href={securityHref} className="text-sm font-medium underline underline-offset-4 hover:opacity-80">
          {t('security.portal.grace.action', 'Set up now')}
        </Link>
      ) : undefined}
    >
      <AlertTitle>{t('security.portal.grace.title', 'Two-step verification required from {date}', { date })}</AlertTitle>
      <AlertDescription>
        {t('security.portal.grace.description', 'Your organization requires two-step verification from {date}. Set it up now to avoid interruption.', { date })}
      </AlertDescription>
    </Alert>
  )
}
