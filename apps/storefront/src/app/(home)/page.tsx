import { VisuallyHidden } from '@open-mercato/storefront-ui/primitives/visually-hidden'
import { HomeHero } from '@/components/home-hero'
import { PAGE_WIDTH } from '@/components/page-container'
import { ProductGrid, SectionHeader } from '@/components/product-tile'
import { getStorefrontContext } from '@/lib/api'
import { loadHome } from '@/lib/home'
import { createTranslator } from '@/i18n'

export default async function HomePage() {
  const [context, home] = await Promise.all([getStorefrontContext(), loadHome()])
  const t = createTranslator(context.effectiveLocale)
  const empty = !home.hero && !home.newest.length && !home.sections.length
  return (
    <div className="pb-12">
      <VisuallyHidden asChild><h1>{context.store.name}</h1></VisuallyHidden>
      {home.hero ? <HomeHero product={home.hero} t={t} /> : null}
      <div className={PAGE_WIDTH}>
        {empty ? (
          <section className="px-sf-gutter-sm py-16 sm:px-sf-gutter-md">
            <h2 className="text-sf-title">{t('listing.empty.titleCatalogue')}</h2>
          </section>
        ) : null}
        {home.newest.length ? (
          <section aria-label={t('home.newest')}>
            <SectionHeader title={t('home.newest')} link={{ href: '/products?sort=newest', label: t('home.seeAll'), name: t('home.seeAllIn', { title: t('home.newest') }) }} />
            <ProductGrid products={home.newest} label={t('home.newest')} t={t} />
          </section>
        ) : null}
        {home.sections.map((section) => (
          <section key={section.id} aria-label={section.title}>
            <SectionHeader title={section.title} link={{ href: section.href, label: t('home.seeAll'), name: t('home.seeAllIn', { title: section.title }) }} />
            <ProductGrid products={section.products} label={section.title} t={t} idPrefix={`section-${section.id}`} />
          </section>
        ))}
      </div>
    </div>
  )
}
