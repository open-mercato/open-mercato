import Link from 'next/link'
import { Search, ShoppingBag, User } from 'lucide-react'
import type { StorefrontCategoryNode, StorefrontContext } from '@/lib/types'
import { createTranslator } from '@/i18n'
import { FavouritesLink } from './favourites'
import { HeaderSearch } from './header-search'
import { MobileNav, type NavItem } from './mobile-nav'
import { PAGE_WIDTH } from './page-container'
import { StoreLogo } from './store-logo'

const MAX_NAV_ITEMS = 6

/** `overlay` sits on top of a full-bleed hero photo and takes no space of its own. */
export type HeaderTone = 'plain' | 'overlay'

export function toNavItems(tree: StorefrontCategoryNode[]): NavItem[] {
  return tree
    .filter((node) => node.slug)
    .slice(0, MAX_NAV_ITEMS)
    .map((node) => ({ id: node.id, label: node.name, href: `/categories/${node.slug}` }))
}

export function SiteHeader({ context, tree, cartItemCount = 0, tone = 'plain' }: { context: StorefrontContext; tree: StorefrontCategoryNode[]; cartItemCount?: number; tone?: HeaderTone }) {
  const overlay = tone === 'overlay'
  const t = createTranslator(context.effectiveLocale)
  const items = toNavItems(tree)
  const searchEnabled = context.store.settings.display?.enableSearch !== false
  const account = context.buyer.isAuthenticated ? { href: '/account', label: t('account.link') } : { href: '/login', label: t('account.signIn') }
  return (
    <header className={overlay ? 'absolute inset-x-0 top-0 z-sticky text-primary-foreground' : 'sticky top-0 z-sticky border-b border-border bg-background'}>
      <div className={`${PAGE_WIDTH} flex h-14 items-center gap-1 px-1.25 sm:px-7.25 lg:h-18 lg:gap-8 lg:px-sf-gutter-md`}>
        <MobileNav items={items} title={context.store.name} account={account} favouritesLabel={t('favourites.title')} />
        <StoreLogo store={context.store} className="max-lg:first:ml-2" />
        {items.length ? (
          <nav aria-label={t('nav.main')} className="hidden min-w-0 lg:block">
            <ul className="flex items-center gap-7 text-sf-body-sm">
              {items.map((item) => (
                <li key={item.id}>
                  <Link href={item.href} className="rounded-sf-badge outline-none hover:underline focus-visible:shadow-focus">{item.label}</Link>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
        <div className="ml-auto flex items-center lg:gap-2">
          {searchEnabled ? (
            <>
              <HeaderSearch tone={overlay ? 'inverse' : 'quiet'} className="hidden w-80 lg:block" />
              <Link href="/search" aria-label={t('search.title')} className="flex size-10 items-center justify-center rounded-sf-button outline-none focus-visible:shadow-focus lg:hidden">
                <Search aria-hidden="true" className="size-4.5" />
              </Link>
            </>
          ) : null}
          <FavouritesLink className={`hidden size-10 items-center justify-center rounded-sf-button outline-none focus-visible:shadow-focus lg:flex ${overlay ? 'bg-sf-primary-soft' : 'bg-sf-surface'}`} />
          <Link href={account.href} aria-label={account.label} className={`hidden size-10 items-center justify-center rounded-sf-button outline-none focus-visible:shadow-focus lg:flex ${overlay ? 'bg-sf-primary-soft' : 'bg-sf-surface'}`}>
            <User aria-hidden="true" className="size-4.5" />
          </Link>
          <Link
            href="/cart"
            aria-label={cartItemCount === 1 ? `${t('cart.link')}, ${t('cart.countOne')}` : `${t('cart.link')}, ${t('cart.count', { count: cartItemCount })}`}
            className={`relative flex h-10 items-center gap-2 rounded-sf-button outline-none focus-visible:shadow-focus max-lg:w-10 max-lg:justify-center lg:pl-3.5 lg:pr-3 ${overlay ? 'lg:bg-sf-primary-soft' : 'lg:bg-sf-surface'}`}
          >
            <ShoppingBag aria-hidden="true" className="size-4.5" />
            <span aria-hidden="true" className="hidden text-sf-body-sm lg:inline">{t('cart.link')}</span>
            {cartItemCount > 0 ? (
              <span aria-hidden="true" className={`flex size-5 items-center justify-center rounded-full text-sf-body-xs max-lg:absolute max-lg:right-0.5 max-lg:top-0.5 ${overlay ? 'bg-accent text-accent-foreground' : 'bg-primary text-primary-foreground'}`}>{cartItemCount > 99 ? '99' : cartItemCount}</span>
            ) : null}
          </Link>
        </div>
      </div>
    </header>
  )
}
