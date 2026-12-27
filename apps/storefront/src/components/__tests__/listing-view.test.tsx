import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import { ListingView } from '@/components/listing-view'
import { EMPTY_LISTING } from '@/lib/listing'
import { buildProduct, buildProductList } from '@/test-support/fixtures'

jest.mock('@/components/listing-toolbar', () => ({
  ListingFilters: () => <div data-testid="filters" />,
  ListingApplied: () => <div data-testid="applied" />,
  ListingMobileBar: () => <div data-testid="mobile-bar" />,
}))
jest.mock('@/components/load-more', () => ({ LoadMore: () => <div data-testid="load-more" /> }))

const base = { locale: 'en', pathname: '/categories/coffee', state: EMPTY_LISTING, requestedSort: null }

describe('ListingView', () => {
  it('shows parents only in the breadcrumb, the title once and the subcategories with counts', () => {
    render(
      <ListingView
        {...base}
        list={buildProductList()}
        heading={{
          title: 'Single origin',
          description: 'Single origins for filter and espresso.',
          breadcrumb: [{ label: 'Home', href: '/' }, { label: 'Coffee', href: '/categories/coffee' }, { label: 'Single origin' }],
          subcategories: [{ id: 'c1', label: 'Ethiopia', href: '/categories/ethiopia', count: 12 }, { id: 'c2', label: 'Kenya', href: '/categories/kenya', count: null }],
        }}
      />,
    )
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(within(breadcrumb).getByRole('link', { name: 'Coffee' })).toBeInTheDocument()
    expect(within(breadcrumb).queryByText('Single origin')).not.toBeInTheDocument()
    expect(screen.getAllByText('Single origin')).toHaveLength(1)
    const subcategories = screen.getByRole('navigation', { name: 'Subcategories' })
    expect(within(subcategories).getByRole('link', { name: 'Ethiopia 12' })).toHaveAttribute('href', '/categories/ethiopia')
    expect(within(subcategories).getByRole('link', { name: 'Kenya' })).toBeInTheDocument()
  })

  it('leaves the breadcrumb out when the page has no parent', () => {
    render(<ListingView {...base} pathname="/" list={buildProductList()} heading={{ title: 'All products' }} />)
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).not.toBeInTheDocument()
  })

  it('states the tax mode once, next to the title and its count, for net price lists', () => {
    const { rerender } = render(<ListingView {...base} list={buildProductList({ taxMode: 'net' })} heading={{ title: 'Coffee' }} />)
    expect(screen.getByText('1 product, net prices')).toBeInTheDocument()
    rerender(<ListingView {...base} list={buildProductList()} heading={{ title: 'Coffee' }} />)
    expect(screen.getByText('1 product')).toBeInTheDocument()
    expect(screen.queryByText(/net prices/)).not.toBeInTheDocument()
  })

  it('offers to clear the filters when they match nothing, and keeps the filter controls', () => {
    const state = { ...EMPTY_LISTING, options: { origin: ['honduras'] } }
    render(
      <ListingView
        {...base}
        state={state}
        list={buildProductList({ items: [], total: 0 })}
        heading={{ title: 'Coffee' }}
        moreProducts={[buildProduct({ id: 'more-1', title: 'Nyeri AA' })]}
      />,
    )
    expect(screen.getByRole('heading', { level: 2, name: 'No products match these filters' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear all' })).toHaveAttribute('href', '/categories/coffee')
    expect(screen.getByTestId('filters')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bar')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'More to explore' })).getByRole('link', { name: 'Nyeri AA' })).toBeInTheDocument()
    expect(screen.queryByTestId('load-more')).not.toBeInTheDocument()
  })

  it('hides the filter controls for an empty catalogue', () => {
    render(<ListingView {...base} list={buildProductList({ items: [], total: 0 })} heading={{ title: 'Coffee' }} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Nothing here yet' })).toBeInTheDocument()
    expect(screen.queryByTestId('filters')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mobile-bar')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Clear all' })).not.toBeInTheDocument()
  })

  it('explains a refused sort order', () => {
    render(<ListingView {...base} requestedSort="price_asc" list={buildProductList({ sortUnavailable: true })} heading={{ title: 'Coffee' }} />)
    expect(screen.getByText('This sort order is not offered for this catalogue. Showing Recommended.')).toBeInTheDocument()
  })
  it('discards retained product pages when the buyer, store, locale or pricing context changes', () => {
    const first = buildProductList({ page: 40, total: 1020, totalPages: 43, items: [buildProduct({ id: 'old', title: 'Earlier buyer price' })] })
    const second = buildProductList({ page: 41, total: 1020, totalPages: 43, items: [buildProduct({ id: 'new', title: 'Current buyer price' })] })
    const props = { ...base, audienceKey: 'store-a:buyer-a', heading: { title: 'Coffee' } }
    const { rerender } = render(<ListingView {...props} list={first} />)
    rerender(<ListingView {...props} list={second} />)
    expect(screen.getByRole('link', { name: 'Earlier buyer price' })).toBeInTheDocument()
    rerender(<ListingView {...props} audienceKey="store-a:buyer-b" list={second} />)
    expect(screen.queryByRole('link', { name: 'Earlier buyer price' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Current buyer price' })).toBeInTheDocument()
    rerender(<ListingView {...props} list={first} />)
    rerender(<ListingView {...props} list={second} />)
    rerender(<ListingView {...props} locale="pl" list={{ ...second, currencyCode: 'PLN', taxMode: 'net' }} />)
    expect(screen.queryByRole('link', { name: 'Earlier buyer price' })).not.toBeInTheDocument()
  })

})
