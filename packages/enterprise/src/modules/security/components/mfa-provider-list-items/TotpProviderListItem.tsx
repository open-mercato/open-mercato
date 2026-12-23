'use client'

import * as React from 'react'
import { Smartphone } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ProviderListComponentProps } from '../mfa-ui-registry'
import MfaProviderListRow from './MfaProviderListRow'
import MfaProviderStatus from './MfaProviderStatus'

export default function TotpProviderListItem({
  provider,
  configuredCount,
  onClick,
}: ProviderListComponentProps) {
  const t = useT()

  return (
    <MfaProviderListRow
      title={t('security.profile.mfa.providers.totp.title', provider.label)}
      icon={<Smartphone className="size-4" />}
      badge={<MfaProviderStatus configured={configuredCount > 0} />}
      onClick={onClick}
    />
  )
}
