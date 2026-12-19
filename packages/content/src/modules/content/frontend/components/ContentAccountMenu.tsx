'use client'

import Link from 'next/link'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { Button } from '@open-mercato/ui/primitives/button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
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
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="sm">{labels?.account ?? translate('content.legal.account', 'Account')}</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex flex-col gap-3">
          <Link href="/backend/profile">{labels?.profile ?? <ContentProfileLabel />}</Link>
          <Link href="/backend/settings">{labels?.settings ?? translate('content.legal.settings', 'Settings')}</Link>
        <form action="/api/auth/logout" method="POST">
            <Button type="submit" variant="ghost" className="w-full justify-start">{labels?.logout ?? translate('content.legal.logout', 'Logout')}</Button>
        </form>
      </PopoverContent>
    </Popover>
  )
}
