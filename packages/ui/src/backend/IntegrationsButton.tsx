'use client'

import { ShellLink } from './ShellLink'
import { PlugZap } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '../primitives/icon-button'

export type IntegrationsButtonProps = {
  href?: string
}

export function IntegrationsButton({ href = '/backend/integrations' }: IntegrationsButtonProps) {
  const t = useT()
  const label = t('integrations.nav.title', 'Integrations')

  return (
    <IconButton
      asChild
      variant="ghost"
      size="sm"
      title={label}
      aria-label={label}
    >
      <ShellLink href={href}>
        <PlugZap className="size-4" />
      </ShellLink>
    </IconButton>
  )
}
