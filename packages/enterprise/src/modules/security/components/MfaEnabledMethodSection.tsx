'use client'

import * as React from 'react'
import { formatDistanceToNow, type Locale as DateFnsLocale } from 'date-fns'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { useDateFnsLocale } from '@open-mercato/ui/primitives/date-locale'
import type { MfaMethod } from '../types'

type MfaEnabledMethodSectionProps = {
  method: MfaMethod
  detail?: string | null
  disabled?: boolean
  onRemove?: (method: MfaMethod) => Promise<void> | void
}

export function formatMfaRelativeTime(value: string | null, fallback: string, locale?: DateFnsLocale): string {
  if (!value) return fallback
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return fallback
  return formatDistanceToNow(parsed, { addSuffix: true, locale })
}

export function formatMfaLastUsed(value: string | null, t: TranslateFn, locale?: DateFnsLocale): string {
  const neverUsed = t('security.profile.mfa.method.neverUsed', 'Never used')
  const relative = formatMfaRelativeTime(value, '', locale)
  return relative ? `${t('security.profile.mfa.method.lastUsed', 'Last used')}: ${relative}` : neverUsed
}

export default function MfaEnabledMethodSection({ method, detail, disabled = false, onRemove }: MfaEnabledMethodSectionProps) {
  const t = useT()
  const dateLocale = useDateFnsLocale()
  const registered = formatMfaRelativeTime(method.createdAt, t('security.profile.mfa.method.unknownTime', 'Unknown'), dateLocale)
  const lastUsed = formatMfaLastUsed(method.lastUsedAt, t, dateLocale)

  return (
    <Section
      title={t('security.profile.mfa.status.enabled', 'Enabled')}
      icon="shield-check"
      headerTrailing={onRemove ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="font-normal"
          disabled={disabled}
          onClick={() => {
            void onRemove(method)
          }}
        >
          {t('security.profile.mfa.method.remove', 'Remove')}
        </Button>
      ) : undefined}
    >
      <div className="flex flex-col pl-6 text-sm leading-5 text-muted-foreground">
        {detail ? <p className="truncate text-foreground">{detail}</p> : null}
        <p>{t('ui.table.registeredAt', 'Registered')}: {registered}</p>
        <p>{lastUsed}</p>
      </div>
    </Section>
  )
}
