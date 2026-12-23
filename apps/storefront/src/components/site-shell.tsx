import type { ReactNode } from 'react'
import { SkipLink } from '@open-mercato/storefront-ui/primitives/skip-link'
import { getCategoryTree, getContentPages, getStorefrontContext } from '@/lib/api'
import { toPageLinks } from '@/lib/content-pages'
import { readCart } from '@/lib/cart'
import { createTranslator } from '@/i18n'
import { SiteFooter } from './site-footer'
import { SiteHeader, type HeaderTone } from './site-header'

export async function SiteShell({ headerTone = 'plain', children }: { headerTone?: HeaderTone; children: ReactNode }) {
  const context = await getStorefrontContext()
  const [tree, cart, pages] = await Promise.all([getCategoryTree().then((result) => result.tree, () => []), readCart(), getContentPages()])
  const t = createTranslator(context.effectiveLocale)
  return (
    <>
      <SkipLink>{t('a11y.skipToContent')}</SkipLink>
      <SiteHeader context={context} tree={tree} cartItemCount={cart?.cart.itemCount ?? 0} tone={headerTone} />
      <main id="main" tabIndex={-1} className="flex-1 outline-none">{children}</main>
      <SiteFooter context={context} pages={toPageLinks(pages)} />
    </>
  )
}
