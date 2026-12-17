'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import MfaConfiguredBadge from './MfaConfiguredBadge'

export default function MfaProviderStatus({ configured }: { configured: boolean }) {
  const t = useT()
  return (
    <MfaConfiguredBadge
      configured={configured}
      label={configured
        ? t('security.profile.mfa.status.enabled', 'Enabled')
        : t('security.profile.mfa.status.notSetUp', 'Not set up')}
    />
  )
}
