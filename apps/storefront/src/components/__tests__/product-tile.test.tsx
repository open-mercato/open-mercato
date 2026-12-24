import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import { ProductGrid, ProductTile } from '@/components/product-tile'
import { createTranslator } from '@/i18n'
import { buildPrice, buildProduct } from '@/test-support/fixtures'

const t = createTranslator('en')

describe('ProductTile', () => {
  it('shows the name once as a link, the subtitle and the price', () => {
    render(<ProductTile product={buildProduct()} index={0} t={t} />)
    expect(screen.getByRole('link', { name: 'Guji Hambela' })).toHaveAttribute('href', '/products/guji-hambela')
    expect(screen.getByText('Ethiopia, jasmine and peach')).toBeInTheDocument()
    expect(screen.getByText('129,00 zł')).toBeInTheDocument()
    expect(screen.queryByText(/Lowest price/)).not.toBeInTheDocument()
  })

  it('announces a promotion with both prices, the discount badge and the lowest prior price', () => {
    const price = buildPrice({ amount: 99, formatted: '99,00 zł', isPromotion: true, originalAmount: 129, formattedOriginal: '129,00 zł', lowestPriorAmount: 119, formattedLowestPrior: '119,00 zł' })
    render(<ProductTile product={buildProduct({ price })} index={0} t={t} />)
    expect(screen.getByText('Sale price')).toBeInTheDocument()
    expect(screen.getByText('99,00 zł')).toBeInTheDocument()
    expect(screen.getByText('Original price')).toBeInTheDocument()
    expect(screen.getByText('129,00 zł')).toBeInTheDocument()
    expect(screen.getByText('−23%')).toBeInTheDocument()
    expect(screen.getByText('Lowest price in the last 30 days: 119,00 zł')).toBeInTheDocument()
  })

  it('shows a starting price for a range and a badge for a sold out product', () => {
    const product = buildProduct({
      priceRange: { min: 84, max: 320, formattedMin: '84,00 zł', formattedMax: '320,00 zł' },
      availability: { state: 'out_of_stock', canFulfil: false, leadTimeDays: null, releaseAt: null },
    })
    render(<ProductTile product={product} index={0} t={t} />)
    expect(screen.getByText('from 84,00 zł')).toBeInTheDocument()
    expect(screen.getByText('Sold out')).toBeInTheDocument()
  })

  it('renders without a price when the buyer may not see one', () => {
    render(<ProductTile product={buildProduct({ price: null })} index={0} t={t} />)
    expect(screen.getByRole('link', { name: 'Guji Hambela' })).toBeInTheDocument()
    expect(screen.queryByText(/zł/)).not.toBeInTheDocument()
  })

  it('loads the first row eagerly and the rest lazily', () => {
    const products = Array.from({ length: 5 }, (_, index) => buildProduct({ id: `product-${index}`, title: `Coffee ${index}` }))
    render(<ProductGrid products={products} label="Products" t={t} />)
    const items = within(screen.getByRole('list', { name: 'Products' })).getAllByRole('listitem')
    expect(items).toHaveLength(5)
    expect(items[0].querySelector('img')).toHaveAttribute('loading', 'eager')
    expect(items[4].querySelector('img')).toHaveAttribute('loading', 'lazy')
    expect(items[4]).toHaveAttribute('id', 'product-4')
  })
})
