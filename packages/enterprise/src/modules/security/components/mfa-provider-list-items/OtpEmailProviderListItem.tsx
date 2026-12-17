'use client'

import * as React from 'react'
import { Mail } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ProviderListComponentProps } from '../mfa-ui-registry'
import MfaProviderListRow from './MfaProviderListRow'
import MfaProviderStatus from './MfaProviderStatus'

export default function OtpEmailProviderListItem({
  provider,
  configuredCount,
  onClick,
}: ProviderListComponentProps) {
  const t = useT()

  return (
    <MfaProviderListRow
      title={t('security.profile.mfa.providers.otpEmail.title', provider.label)}
      icon={<Mail className="size-4" />}
      badge={<MfaProviderStatus configured={configuredCount > 0} />}
      onClick={onClick}
    />
  )
}
