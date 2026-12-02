'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import PortalMfaGraceNotice from '../../../components/portal/PortalMfaGraceNotice'
import {
  isPortalMfaGraceActive,
  portalMfaPath,
  type PortalMfaStatus,
} from '../../../components/portal/portalMfaClient'

function readOrgSlug(context: unknown): string {
  if (!context || typeof context !== 'object') return ''
  const value = (context as Record<string, unknown>).orgSlug
  return typeof value === 'string' ? value : ''
}

export default function PortalMfaGraceNoticeWidget({ context }: InjectionWidgetComponentProps) {
  const orgSlug = readOrgSlug(context)
  const [deadline, setDeadline] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    apiCall<PortalMfaStatus>(portalMfaPath('status'))
      .then((call) => {
        if (cancelled) return
        const status = call.ok ? call.result : null
        setDeadline(isPortalMfaGraceActive(status) && status?.deadline ? status.deadline : null)
      })
      .catch(() => {
        if (!cancelled) setDeadline(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!deadline) return null
  return <PortalMfaGraceNotice deadline={deadline} securityHref={orgSlug ? `/${orgSlug}/portal/security` : undefined} />
}
