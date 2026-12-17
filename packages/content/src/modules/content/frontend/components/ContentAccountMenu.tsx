'use client'

import Link from 'next/link'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@open-mercato/ui/primitives/dropdown-menu'

export function ContentAccountMenu({ labels }: {
  labels: { account: string; profile: string; settings: string; logout: string }
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm">{labels.account}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem asChild>
          <Link href="/backend/profile">{labels.profile}</Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/backend/settings">{labels.settings}</Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <form action="/api/auth/logout" method="POST">
          <DropdownMenuItem asChild onSelect={(event) => event.preventDefault()}>
            <Button type="submit" variant="ghost" className="w-full justify-start">{labels.logout}</Button>
          </DropdownMenuItem>
        </form>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
