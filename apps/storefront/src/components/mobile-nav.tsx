'use client'

import Link from 'next/link'
import { ChevronRight, Menu } from 'lucide-react'
import { Sheet } from '@open-mercato/storefront-ui/primitives/sheet'
import { useT } from './translations'

export type NavItem = { id: string; label: string; href: string }

export function MobileNav({ items, title, account, favouritesLabel }: { items: NavItem[]; title: string; account: { href: string; label: string }; favouritesLabel: string }) {
  const t = useT()
  return (
    <Sheet>
      <Sheet.Trigger asChild>
        <button type="button" aria-label={t('nav.openMenu')} className="flex size-10 cursor-pointer items-center justify-center rounded-sf-button outline-none focus-visible:shadow-focus lg:hidden">
          <Menu aria-hidden="true" className="size-4.5" />
        </button>
      </Sheet.Trigger>
      <Sheet.Content side="left" closeLabel={t('nav.close')}>
        <Sheet.Header>
          <Sheet.Title>{title}</Sheet.Title>
        </Sheet.Header>
        <Sheet.Body className="gap-2">
          <nav aria-label={t('nav.main')}>
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  <Sheet.Close asChild>
                    <Link href={item.href} className="flex h-13 items-center justify-between rounded-sf-button text-sf-title-sm outline-none focus-visible:shadow-focus">
                      {item.label}
                      <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
                    </Link>
                  </Sheet.Close>
                </li>
              ))}
            </ul>
          </nav>
          {items.length ? <hr className="border-border" /> : null}
          <Sheet.Close asChild>
            <Link href="/favourites" className="flex h-12 items-center justify-between rounded-sf-button text-sf-body outline-none focus-visible:shadow-focus">
              {favouritesLabel}
              <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
            </Link>
          </Sheet.Close>
          <Sheet.Close asChild>
            <Link href={account.href} className="flex h-12 items-center justify-between rounded-sf-button text-sf-body outline-none focus-visible:shadow-focus">
              {account.label}
              <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
            </Link>
          </Sheet.Close>
        </Sheet.Body>
      </Sheet.Content>
    </Sheet>
  )
}
