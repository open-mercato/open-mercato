import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { Breadcrumbs } from '../primitives/breadcrumbs'

const items = [{ label: 'Home', href: '/' }, { label: 'Coffee' }]

describe('Breadcrumbs', () => {
  it('marks the last item as the current page', () => {
    render(<Breadcrumbs label="Breadcrumb" items={items} />)
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument()
    expect(screen.getByText('Coffee')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('Coffee')).toHaveClass('text-foreground')
  })

  it('switches to primary-foreground colours on a primary surface', () => {
    render(<Breadcrumbs label="Breadcrumb" items={items} tone="inverse" />)
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveClass('text-primary-foreground/80')
    expect(screen.getByText('Coffee')).toHaveClass('text-primary-foreground')
    expect(screen.getByText('Coffee')).not.toHaveClass('text-foreground')
  })

  it('shows only the parents when the title below would repeat the current page', () => {
    render(<Breadcrumbs label="Breadcrumb" items={items} showCurrent={false} />)
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByText('Coffee')).not.toBeInTheDocument()
  })

  it('keeps the trail on small screens when the parent has no link for the back control', () => {
    render(<Breadcrumbs label="Breadcrumb" backLabel="Back to" items={[{ label: 'Shop' }, { label: 'Coffee' }]} />)
    expect(screen.getByRole('list')).not.toHaveClass('hidden')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('swaps the trail for a back link on small screens when the parent is linked', () => {
    render(<Breadcrumbs label="Breadcrumb" backLabel="Back to" items={items} />)
    expect(screen.getByRole('list')).toHaveClass('hidden', 'sm:flex')
    expect(screen.getAllByRole('link', { name: /Home/ })).toHaveLength(2)
  })
})
