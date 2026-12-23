import Link from 'next/link'
import type { PageLink } from '@/lib/content-pages'
import type { StorefrontContext } from '@/lib/types'
import { createTranslator } from '@/i18n'
import { PAGE_WIDTH } from './page-container'

const LINK = 'rounded-sf-badge outline-none hover:underline focus-visible:shadow-focus'
const HEADING = 'text-sf-body-xs text-primary-foreground/80'
const LIST = 'flex flex-col gap-2.5 text-sf-body lg:flex-row lg:flex-wrap lg:gap-x-8'

export function SiteFooter({ context, pages = [] }: { context: StorefrontContext; pages?: PageLink[] }) {
  const t = createTranslator(context.effectiveLocale)
  const { email, phone, address } = context.store.settings.contact ?? {}
  const hasContact = Boolean(email || phone || address)
  const language = context.effectiveLocale.split('-')[0].toUpperCase()
  return (
    <footer className="mt-auto bg-primary text-primary-foreground">
      <div className={`${PAGE_WIDTH} flex flex-col gap-8 px-sf-gutter-sm py-8 sm:px-sf-gutter-md lg:flex-row lg:items-end lg:justify-between lg:py-10`}>
        {hasContact ? (
          <section aria-labelledby="footer-contact" className="flex flex-col gap-2.5">
            <h2 id="footer-contact" className={HEADING}>{t('footer.contact')}</h2>
            <ul className={LIST}>
              {email ? <li><a href={`mailto:${email}`} className={LINK}>{email}</a></li> : null}
              {phone ? <li><a href={`tel:${phone}`} className={LINK}>{phone}</a></li> : null}
              {address ? <li className="whitespace-pre-line">{address}</li> : null}
            </ul>
          </section>
        ) : null}
        {pages.length ? (
          <nav aria-labelledby="footer-pages" className="flex flex-col gap-2.5">
            <h2 id="footer-pages" className={HEADING}>{t('footer.pages')}</h2>
            <ul className={LIST}>
              {pages.map((page) => <li key={page.href}><Link href={page.href} className={LINK}>{page.title}</Link></li>)}
            </ul>
          </nav>
        ) : null}
        <div className="flex items-center justify-between gap-6 text-sf-body-xs text-primary-foreground/80 lg:ml-auto">
          <p>{`© ${new Date().getFullYear()} ${context.store.name}`}</p>
          <p>{`${language}, ${context.currencyCode}`}</p>
        </div>
      </div>
    </footer>
  )
}
