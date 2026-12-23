'use client'

import { LifeBuoy } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import MfaProviderListRow from './MfaProviderListRow'

type RecoveryCodesListItemProps = {
  onClick: () => void
}

export default function RecoveryCodesListItem({ onClick }: RecoveryCodesListItemProps) {
  const t = useT()

  return (
    <MfaProviderListRow
      title={t('security.profile.mfa.providers.recovery.title', 'Recovery codes')}
      icon={<LifeBuoy className="size-4" />}
      onClick={onClick}
    />
  )
}
