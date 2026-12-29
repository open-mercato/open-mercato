import Link from 'next/link'
import { Alert } from '@open-mercato/storefront-ui/primitives/alert'
import { Breadcrumbs } from '@open-mercato/storefront-ui/primitives/breadcrumbs'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { clearFilters, countActiveFilters, toListingHref, type ListingState } from '@/lib/listing'
import type { StorefrontProductList, StorefrontProductListItem, StorefrontSort } from '@/lib/types'
import { createTranslator, type MessageKey } from '@/i18n'
import { ListingApplied, ListingFilters, ListingMobileBar } from './listing-toolbar'
import { ListingPages } from './listing-pages'
import { ProductGrid, SectionHeader } from './product-tile'

export type ListingHeading = {
  title: string
  description?: string | null
  note?: string | null
  breadcrumb?: Array<{ label: string; href?: string }>
  subcategories?: Array<{ id: string; label: string; href: string; count: number | null }>
}

export type ListingViewProps = {
  locale: string
  audienceKey?: string
  pathname: string
  state: ListingState
  list: StorefrontProductList
  heading: ListingHeading
  categorySlug?: string | null
  requestedSort: StorefrontSort | null
  moreProducts?: StorefrontProductListItem[]
}

/** A breadcrumb holding only the home link repeats the logo, so it shows from the first real parent on. */
const BREADCRUMB_WITH_PARENT = 3

const TAB = 'flex h-10 shrink-0 items-center gap-1.5 border-b-2 text-sf-body-sm outline-none focus-visible:shadow-focus'

/** Title and count, then the subcategories as a row of light tabs that scrolls sideways on narrow screens. */
function ListingHeader({ heading, locale, count, pathname }: { heading: ListingHeading; locale: string; count: string | null; pathname: string }) {
  const t = createTranslator(locale)
  const subcategories = heading.subcategories ?? []
  const hasParents = (heading.breadcrumb?.length ?? 0) >= BREADCRUMB_WITH_PARENT
  return (
    <header className="flex flex-col">
      <div className="flex flex-col gap-1 px-sf-gutter-sm pb-3 pt-5 sm:px-sf-gutter-md lg:pt-6">
        {hasParents && heading.breadcrumb ? (
          <Breadcrumbs label={t('nav.breadcrumb')} backLabel={t('nav.backTo')} items={heading.breadcrumb} showCurrent={false} linkComponent={Link} />
        ) : null}
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="text-sf-display-s">{heading.title}</h1>
          {count ? <p aria-live="polite" className="text-sf-body text-muted-foreground">{count}</p> : null}
          {heading.note ? <p className="text-sf-body text-muted-foreground">{heading.note}</p> : null}
        </div>
      </div>
      {subcategories.length ? (
        <nav aria-label={t('listing.subcategories')} className="border-b border-border">
          <ul className="flex gap-6 overflow-x-auto px-sf-gutter-sm sm:px-sf-gutter-md">
            <li>
              <Link href={pathname} aria-current="page" className={`${TAB} border-foreground`}>{t('listing.all')}</Link>
            </li>
            {subcategories.map((entry) => (
              <li key={entry.id}>
                <Link href={entry.href} className={`${TAB} border-transparent text-muted-foreground hover:text-foreground`}>
                  {entry.label}
                  {entry.count === null ? null : <span className="text-sf-body-xs">{entry.count}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
    </header>
  )
}

export function ListingView({ locale, audienceKey = '', pathname, state, list, heading, categorySlug = null, requestedSort, moreProducts = [] }: ListingViewProps) {
  const t = createTranslator(locale)
  const hasFilters = countActiveFilters(state) > 0
  const showToolbar = list.total > 0 || hasFilters
  const count = list.total === 1 ? t('listing.resultsOne') : t('listing.results', { count: list.total })
  const exactTotal = state.availability === 'all'
  const resultCount = list.taxMode === 'net' ? `${count}, ${t('price.net')}` : count
  const appliedLabel = t(`sort.${list.appliedSort}` as MessageKey)
  const sortRefused = list.sortUnavailable && requestedSort !== null && requestedSort !== list.appliedSort
  const emptyTitle = hasFilters
    ? t('listing.empty.title')
    : state.search
      ? t('listing.empty.titleSearch', { query: state.search })
      : t('listing.empty.titleCatalogue')
  const searchEmpty = list.items.length === 0 && !hasFilters && Boolean(state.search)
  const toolbarProps = { state, facets: list.facets, availableSorts: list.availableSorts, appliedSort: list.appliedSort, categorySlug }

  return (
    <>
      <ListingHeader heading={searchEmpty ? { title: emptyTitle } : heading} locale={locale} count={list.total > 0 && exactTotal ? resultCount : null} pathname={pathname} />
      {showToolbar ? (
        <>
          <div className="sticky top-18 z-sticky hidden border-b border-border bg-background px-sf-gutter-md lg:block">
            <ListingFilters {...toolbarProps} />
          </div>
          <ListingApplied {...toolbarProps} />
        </>
      ) : null}
      {sortRefused || list.sortApproximate ? (
        <div className="flex flex-col gap-3 px-sf-gutter-sm pb-5 sm:px-sf-gutter-md">
          {sortRefused ? <Alert status="neutral">{t('sort.unavailable', { label: appliedLabel })}</Alert> : null}
          {list.sortApproximate ? <Alert status="neutral">{t('sort.approximate')}</Alert> : null}
        </div>
      ) : null}
      <ListingPages
        key={`${audienceKey}:${locale}:${list.currencyCode}:${list.taxMode}:${toListingHref(pathname, { ...state, page: 1 })}`}
        page={list.page}
        pageSize={list.pageSize}
        count={list.items.length}
        total={list.total}
        totalPages={list.totalPages}
        exactTotal={exactTotal}
        href={toListingHref(pathname, { ...state, page: list.page + 1 })}
        empty={(
          <>
            {searchEmpty ? null : (
              <section aria-labelledby="listing-empty" className="flex flex-col items-start gap-6 px-sf-gutter-sm py-10 sm:px-sf-gutter-md">
                <h2 id="listing-empty" className="text-sf-title">{emptyTitle}</h2>
                {hasFilters ? <Button asChild size="lg"><Link href={toListingHref(pathname, clearFilters(state))}>{t('filters.clear')}</Link></Button> : null}
              </section>
            )}
            {moreProducts.length ? (
              <section aria-label={t('listing.more')} className="pb-12">
                <SectionHeader title={t('listing.more')} />
                <ProductGrid products={moreProducts} label={t('listing.more')} t={t} idPrefix="suggested-product" />
              </section>
            ) : null}
          </>
        )}
      >
        {list.items.length ? <ProductGrid products={list.items} label={t('listing.products')} t={t} indexOffset={(list.page - 1) * list.pageSize} /> : null}
      </ListingPages>
      {heading.description && list.items.length ? <p className="max-w-140 px-sf-gutter-sm pb-12 text-sf-body text-muted-foreground sm:px-sf-gutter-md">{heading.description}</p> : null}
      {showToolbar ? <ListingMobileBar {...toolbarProps} /> : null}
    </>
  )
}
