'use client'

import Link from 'next/link'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@open-mercato/ui/primitives/dropdown-menu'

const fallbackTranslator = createTranslator({})

export function ContentProfileLabel() {
  const translate = useOptionalT() ?? fallbackTranslator
  return translate('content.legal.profile', 'Profile')
}

export function ContentAccountMenu({ labels }: {
  labels?: { account?: string; profile?: string; settings?: string; logout?: string }
}) {
  const translate = useOptionalT() ?? fallbackTranslator
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm">{labels?.account ?? translate('content.legal.account', 'Account')}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem asChild>
          <Link href="/backend/profile">{labels?.profile ?? <ContentProfileLabel />}</Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/backend/settings">{labels?.settings ?? translate('content.legal.settings', 'Settings')}</Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <form action="/api/auth/logout" method="POST">
          <DropdownMenuItem asChild onSelect={(event) => event.preventDefault()}>
            <Button type="submit" variant="ghost" className="w-full justify-start">{labels?.logout ?? translate('content.legal.logout', 'Logout')}</Button>
          </DropdownMenuItem>
        </form>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
