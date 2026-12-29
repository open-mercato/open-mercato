import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'
import { BuyBox } from '@/components/buy-box'
import { addToCart } from '@/app/actions/cart'
import { requestStockNotice } from '@/app/actions/stock-notice'
import { buildPrice, buildProductDetail, buildVariant } from '@/test-support/fixtures'

jest.mock('@/app/actions/cart', () => ({ addToCart: jest.fn() }))
jest.mock('@/app/actions/stock-notice', () => ({ requestStockNotice: jest.fn() }))
const push = jest.fn()
const refresh = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }))

const addToCartMock = jest.mocked(addToCart)
const requestStockNoticeMock = jest.mocked(requestStockNotice)
const breadcrumb = [{ label: 'Home', href: '/' }, { label: 'Coffee', href: '/categories/coffee' }, { label: 'Guji Hambela' }]

function renderBuyBox(product = buildProductDetail()) {
  return render(<Toast.Provider dismissLabel="Dismiss"><BuyBox product={product} breadcrumb={breadcrumb} /></Toast.Provider>)
}

beforeEach(() => {
  addToCartMock.mockReset()
  requestStockNoticeMock.mockReset()
  push.mockReset()
  refresh.mockReset()
})

describe('BuyBox', () => {
  it('starts on the selected variant and follows the price when another one is chosen', async () => {
    const user = userEvent.setup()
    renderBuyBox()
    expect(screen.getByRole('heading', { level: 1, name: 'Guji Hambela' })).toBeInTheDocument()
    expect(screen.getByText('129,00 zł')).toBeInTheDocument()
    await user.click(within(screen.getByRole('radiogroup', { name: 'Size' })).getByRole('radio', { name: '1 kg' }))
    expect(screen.getByText('420,00 zł')).toBeInTheDocument()
    expect(screen.queryByText('129,00 zł')).not.toBeInTheDocument()
  })

  it('refuses a choice that no fulfillable variant has', async () => {
    const user = userEvent.setup()
    renderBuyBox()
    const espresso = within(screen.getByRole('radiogroup', { name: 'Grind' })).getByRole('radio', { name: 'Espresso' })
    expect(espresso).toHaveAttribute('aria-disabled', 'true')
    await user.click(espresso)
    expect(within(screen.getByRole('radiogroup', { name: 'Grind' })).getByRole('radio', { name: 'Whole bean' })).toBeChecked()
  })

  it('sends the chosen variant and quantity, then confirms and refreshes the cart count', async () => {
    const user = userEvent.setup()
    addToCartMock.mockResolvedValue({ ok: true, itemCount: 2 })
    renderBuyBox()
    expect(screen.getByRole('button', { name: 'Add to cart' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Increase quantity' }))
    const addWithTotal = screen.getByRole('button', { name: /^Add to cart.*\d/ })
    await user.click(addWithTotal)
    await waitFor(() => expect(addToCartMock).toHaveBeenCalledWith({ productId: '6f1b1f58-52a8-4b57-9d0e-000000000101', variantId: '6f1b1f58-52a8-4b57-9d0e-000000000a01', quantity: 2 }))
    expect(await screen.findByText('Guji Hambela added to your cart')).toBeInTheDocument()
    expect(refresh).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'View cart' }))
    expect(push).toHaveBeenCalledWith('/cart')
  })

  it('moves to the nearest allowed quantity when the cart rejects the amount', async () => {
    const user = userEvent.setup()
    addToCartMock.mockResolvedValue({ ok: false, reason: 'quantity_invalid_increment', nearestValid: '6' })
    renderBuyBox()
    await user.click(screen.getByRole('button', { name: 'Add to cart' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That quantity is not allowed. We set the nearest one.')
    expect(screen.getByRole('spinbutton', { name: 'Quantity' })).toHaveValue(6)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('shows tier prices, the quantity rule and the net note for a business buyer', () => {
    const price = buildPrice({ displayMode: 'net', amount: 84, formatted: '84,00 zł' })
    const tiers = [
      { minQuantity: 1, maxQuantity: 5, amount: 84, formatted: '84,00 zł' },
      { minQuantity: 6, maxQuantity: 11, amount: 79, formatted: '79,00 zł' },
      { minQuantity: 12, maxQuantity: null, amount: 74, formatted: '74,00 zł' },
    ]
    renderBuyBox(buildProductDetail({
      optionSchema: null,
      variants: [],
      selectedVariantId: null,
      price,
      priceTiers: tiers,
      quantityRules: { minOrderQuantity: 6, maxOrderQuantity: 240, quantityIncrement: 6 },
    }))
    expect(screen.getByText('excl. VAT')).toBeInTheDocument()
    const table = screen.getByRole('table', { name: 'Buy more, pay less' })
    expect(within(table).getByRole('rowheader', { name: '12 or more' })).toBeInTheDocument()
    expect(within(within(table).getByRole('row', { name: /6 to 11/ })).getByText('Your tier')).toBeInTheDocument()
    expect(screen.getByText('Sold in multiples of 6.')).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Quantity' })).toHaveValue(6)
  })

  it('replaces the purchase row with a notice when the product cannot be fulfilled', () => {
    const soldOut = { state: 'out_of_stock' as const, canFulfil: false, leadTimeDays: null, releaseAt: null }
    renderBuyBox(buildProductDetail({ variants: [], optionSchema: null, selectedVariantId: null, availability: soldOut }))
    expect(screen.getByText('This product is unavailable right now')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to cart' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Notify me when available' })).not.toBeInTheDocument()
  })

  it('takes an address for a sold-out product when the shop can write back', async () => {
    const user = userEvent.setup()
    const soldOut = { state: 'out_of_stock' as const, canFulfil: false, leadTimeDays: null, releaseAt: null }
    const product = buildProductDetail({ variants: [], optionSchema: null, selectedVariantId: null, availability: soldOut })
    requestStockNoticeMock.mockResolvedValueOnce({ ok: false, reason: 'invalid' }).mockResolvedValueOnce({ ok: true })
    render(<Toast.Provider dismissLabel="Dismiss"><BuyBox product={product} breadcrumb={breadcrumb} canNotifyAboutStock /></Toast.Provider>)

    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'ola@')
    await user.click(screen.getByRole('button', { name: 'Notify me when available' }))
    expect(await screen.findByText('Enter a valid email address')).toBeInTheDocument()

    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'example.test')
    await user.click(screen.getByRole('button', { name: 'Notify me when available' }))
    expect(await screen.findByText('We will write to ola@example.test when it is back.')).toBeInTheDocument()
    expect(requestStockNoticeMock).toHaveBeenLastCalledWith({ productId: product.id, variantId: null, email: 'ola@example.test' })
    expect(screen.queryByRole('textbox', { name: 'Email' })).not.toBeInTheDocument()
  })

  it('lets a sold-out variant be chosen when the shop can write back, and asks about that variant', async () => {
    const user = userEvent.setup()
    const product = buildProductDetail()
    requestStockNoticeMock.mockResolvedValue({ ok: true })
    render(
      <Toast.Provider dismissLabel="Dismiss">
        <BuyBox product={product} breadcrumb={breadcrumb} canNotifyAboutStock privacyPage={{ href: '/pages/privacy', title: 'Privacy policy' }} />
      </Toast.Provider>,
    )
    const espresso = within(screen.getByRole('radiogroup', { name: 'Grind' })).getByRole('radio', { name: 'Espresso' })
    expect(espresso).not.toHaveAttribute('aria-disabled')
    expect(espresso).toHaveAccessibleDescription('Out of stock')
    expect(screen.queryByRole('link', { name: 'Privacy policy' })).not.toBeInTheDocument()

    await user.click(espresso)
    expect(espresso).toBeChecked()
    expect(screen.getByText('This variant is unavailable right now')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to cart' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', '/pages/privacy')

    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'ola@example.test')
    await user.click(screen.getByRole('button', { name: 'Notify me when available' }))
    await waitFor(() => expect(requestStockNoticeMock).toHaveBeenLastCalledWith({ productId: product.id, variantId: '6f1b1f58-52a8-4b57-9d0e-000000000a02', email: 'ola@example.test' }))

    await user.click(within(screen.getByRole('radiogroup', { name: 'Grind' })).getByRole('radio', { name: 'Whole bean' }))
    expect(screen.getByRole('button', { name: 'Add to cart' })).toBeInTheDocument()
  })

  it('shows both reductions of a promotion: against the regular price and against the 30-day low', () => {
    const price = buildPrice({ amount: 99, formatted: '99,00 zł', isPromotion: true, originalAmount: 129, formattedOriginal: '129,00 zł', lowestPriorAmount: 119, formattedLowestPrior: '119,00 zł' })
    renderBuyBox(buildProductDetail({ variants: [], optionSchema: null, selectedVariantId: null, price }))
    expect(screen.getByText('23% off')).toBeInTheDocument()
    expect(screen.getByText('17% off')).toBeInTheDocument()
  })

  it('leaves brand, rating, reviews and safety out until the shop serves them', () => {
    renderBuyBox()
    expect(screen.queryByRole('img', { name: /Rated/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Reviews/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Manufacturer and safety' })).not.toBeInTheDocument()
  })

  it('shows the brand and rating, and opens the reviews from the rating', async () => {
    const user = userEvent.setup()
    Element.prototype.scrollIntoView = jest.fn()
    renderBuyBox(buildProductDetail({
      brand: { name: 'Ziarno Roasters' },
      rating: { average: 4.7, count: 2 },
      reviews: [
        { id: 'r1', author: 'Marta', rating: 5, createdAt: '2026-11-18', body: 'Sweet and clean.' },
        { id: 'r2', author: 'Ania', rating: 4, createdAt: '2026-10-21', body: 'Very good.' },
      ],
      attributes: [{ code: 'origin', label: 'Origin', value: 'Ethiopia' }],
      safety: { manufacturer: { name: 'Hario Co., Ltd.', address: 'Tokyo', contact: 'support@hario.test' } },
    }))
    expect(screen.getByText('Ziarno Roasters')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Rated 4.7 out of 5' })).toBeInTheDocument()
    expect(screen.queryByText('Sweet and clean.')).not.toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'Reviews (2)' })[0])
    expect(await screen.findByText('Sweet and clean.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manufacturer and safety' })).toBeInTheDocument()
  })
})
