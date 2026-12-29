import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { ListingPages } from '../listing-pages'

jest.mock('../load-more', () => ({
  LoadMore: ({ shown, hasMore, exactTotal }: { shown: number; hasMore: boolean; exactTotal: boolean }) => (
    <div data-testid="continuation" data-more={hasMore} data-exact={exactTotal}>{shown}</div>
  ),
}))

const defaults = { total: 1020, totalPages: 43, href: '/products?page=41', exactTotal: true, pageSize: 24, empty: <p>Empty</p> }

function pageChunk(page: number, count = 24, filter = 'all') {
  return <ListingPages key={filter} {...defaults} page={page} count={count}>{count ? <p>Page {page}</p> : null}</ListingPages>
}

describe('listing page continuation', () => {
  it('appends beyond page forty and truncates cached later pages on back navigation', () => {
    const { rerender } = render(pageChunk(40))
    rerender(pageChunk(41))
    expect(screen.getByText('Page 40')).toBeInTheDocument()
    expect(screen.getByText('Page 41')).toBeInTheDocument()
    expect(screen.getByTestId('continuation')).toHaveTextContent('48')
    rerender(pageChunk(40))
    expect(screen.getByText('Page 40')).toBeInTheDocument()
    expect(screen.queryByText('Page 41')).not.toBeInTheDocument()
    expect(screen.getByTestId('continuation')).toHaveTextContent('24')
  })

  it('resets retained pages when filters change and supports a deep-link reload', () => {
    const { rerender, unmount } = render(pageChunk(40))
    rerender(pageChunk(41))
    rerender(pageChunk(1, 24, 'in-stock'))
    expect(screen.queryByText('Page 40')).not.toBeInTheDocument()
    expect(screen.queryByText('Page 41')).not.toBeInTheDocument()
    expect(screen.getByText('Page 1')).toBeInTheDocument()
    unmount()
    render(pageChunk(41))
    expect(screen.getByText('Page 41')).toBeInTheDocument()
    expect(screen.queryByText('Page 40')).not.toBeInTheDocument()
  })

  it('keeps continuation through an empty filtered page and stops only at the API last page', () => {
    const { rerender } = render(<ListingPages {...defaults} exactTotal={false} page={1} totalPages={2} count={0}>{null}</ListingPages>)
    expect(screen.getByTestId('continuation')).toHaveAttribute('data-more', 'true')
    expect(screen.getByTestId('continuation')).toHaveAttribute('data-exact', 'false')
    rerender(<ListingPages {...defaults} exactTotal={false} page={2} totalPages={2} count={1}><p>Match</p></ListingPages>)
    expect(screen.queryByText('Empty')).not.toBeInTheDocument()
    expect(screen.getByText('Match')).toBeInTheDocument()
    expect(screen.getByTestId('continuation')).toHaveAttribute('data-more', 'false')
  })
})
