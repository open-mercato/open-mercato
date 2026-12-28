import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import { SiteFooter } from '@/components/site-footer'
import { SiteHeader, toNavItems } from '@/components/site-header'
import type { StorefrontCategoryNode } from '@/lib/types'
import { buildContext } from '@/test-support/fixtures'

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('next/form', () => ({ __esModule: true, default: ({ children, action, ...props }: React.ComponentProps<'form'>) => <form action={typeof action === 'string' ? action : undefined} {...props}>{children}</form> }))

function buildNode(index: number, slug: string | null = `category-${index}`): StorefrontCategoryNode {
  return { id: `c${index}`, name: `Category ${index}`, slug, description: null, depth: 0, parentId: null, productCount: 4, hasChildren: false, children: [] }
}

describe('site chrome', () => {
  it('caps the header navigation at six categories and skips categories without a slug', () => {
    const tree = [buildNode(0, null), ...Array.from({ length: 8 }, (_, index) => buildNode(index + 1))]
    const items = toNavItems(tree)
    expect(items).toHaveLength(6)
    expect(items[0]).toEqual({ id: 'c1', label: 'Category 1', href: '/categories/category-1' })
  })

  it('renders the store name, the categories and the search entry points', () => {
    render(<SiteHeader context={buildContext()} tree={[buildNode(1), buildNode(2)]} />)
    const banner = screen.getByRole('banner')
    expect(within(banner).getByRole('link', { name: 'Ziarno' })).toHaveAttribute('href', '/')
    const nav = within(banner).getByRole('navigation', { name: 'Main' })
    expect(within(nav).getAllByRole('link')).toHaveLength(2)
    expect(within(banner).getByRole('search')).toBeInTheDocument()
    expect(within(banner).getByRole('link', { name: 'Search' })).toHaveAttribute('href', '/search')
  })

  it('leads a guest to sign-in and a signed-in buyer to the account', () => {
    const { unmount } = render(<SiteHeader context={buildContext()} tree={[buildNode(1)]} />)
    screen.getAllByRole('link', { name: 'Sign in' }).forEach((link) => expect(link).toHaveAttribute('href', '/login'))
    unmount()
    const context = buildContext()
    render(<SiteHeader context={{ ...context, buyer: { ...context.buyer, isAuthenticated: true } }} tree={[buildNode(1)]} />)
    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('href', '/account')
  })

  it('sits on the hero photo without a background of its own in the overlay tone', () => {
    render(<SiteHeader context={buildContext()} tree={[buildNode(1)]} tone="overlay" />)
    expect(screen.getByRole('banner')).toHaveClass('absolute')
    expect(screen.getByRole('combobox', { name: 'Search products' })).toHaveAttribute('name', 'q')
  })

  it('drops search when the store turns it off', () => {
    render(<SiteHeader context={buildContext({ display: { enableSearch: false } })} tree={[buildNode(1)]} />)
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Search' })).not.toBeInTheDocument()
  })

  it('shows contact details in the footer without repeating the category links', () => {
    render(<SiteFooter context={buildContext()} />)
    const footer = screen.getByRole('contentinfo')
    expect(within(footer).getByRole('link', { name: 'hello@ziarno.test' })).toHaveAttribute('href', 'mailto:hello@ziarno.test')
    expect(within(footer).getByText('Kraków')).toBeInTheDocument()
    expect(within(footer).getByText('EN, PLN')).toBeInTheDocument()
    expect(within(footer).queryByText('Shop')).not.toBeInTheDocument()
  })

  it('links the shop\'s static pages from the footer once the shop has any', () => {
    const { rerender } = render(<SiteFooter context={buildContext()} />)
    expect(screen.queryByRole('navigation', { name: 'Information' })).not.toBeInTheDocument()
    rerender(<SiteFooter context={buildContext()} pages={[{ href: '/pages/privacy', title: 'Privacy policy' }, { href: '/pages/terms', title: 'Terms of sale' }]} />)
    const pages = screen.getByRole('navigation', { name: 'Information' })
    expect(within(pages).getByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', '/pages/privacy')
    expect(within(pages).getAllByRole('link')).toHaveLength(2)
  })

  it('keeps the footer to the copyright line when the store has no contact details', () => {
    render(<SiteFooter context={buildContext({ contact: {} })} />)
    expect(screen.queryByText('Contact')).not.toBeInTheDocument()
    expect(screen.getByText(/© \d{4} Ziarno/)).toBeInTheDocument()
  })
})
