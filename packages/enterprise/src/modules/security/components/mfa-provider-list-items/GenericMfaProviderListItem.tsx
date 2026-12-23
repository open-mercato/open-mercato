'use client'

import * as React from 'react'
import { ShieldCheck } from 'lucide-react'
import type { ProviderListComponentProps } from '../mfa-ui-registry'
import MfaProviderListRow from './MfaProviderListRow'
import MfaProviderStatus from './MfaProviderStatus'

export default function GenericMfaProviderListItem({
  provider,
  configuredCount,
  onClick,
}: ProviderListComponentProps) {
  return (
    <MfaProviderListRow
      title={provider.label}
      icon={<ShieldCheck className="size-4" />}
      badge={<MfaProviderStatus configured={configuredCount > 0} />}
      onClick={onClick}
    />
  )
}
