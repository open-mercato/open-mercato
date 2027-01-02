'use client'
import { ShellLink } from './ShellLink'
import { Settings } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '../primitives/icon-button'

export type SettingsButtonProps = {
  href?: string
}

export function SettingsButton({ href = '/backend/settings' }: SettingsButtonProps) {
  const t = useT()

  return (
    <IconButton
      asChild
      variant="ghost"
      size="sm" 
      title={t('backend.nav.settings', 'Settings')}
    >
      <ShellLink href={href}>
        <Settings className="size-4" />
      </ShellLink>
    </IconButton>
  )
}
