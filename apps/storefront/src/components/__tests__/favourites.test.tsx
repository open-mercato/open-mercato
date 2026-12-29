import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { FavouriteButton, FavouritesContext, FavouritesLink } from '@/components/favourites'

function renderWith(keys: string[], toggle = jest.fn()) {
  render(
    <FavouritesContext.Provider value={{ keys, toggle }}>
      <FavouriteButton productKey="kawa-huila" name="Huila Pink Bourbon" />
      <FavouritesLink />
    </FavouritesContext.Provider>,
  )
  return toggle
}

describe('favourites controls', () => {
  it('names the product and reports that it is not saved', () => {
    renderWith([])
    expect(screen.getByRole('button', { name: 'Save Huila Pink Bourbon to favourites' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('link', { name: 'Favourites, 0 products' })).toHaveAttribute('href', '/favourites')
  })

  it('reports a saved product and counts it in the header link', () => {
    renderWith(['kawa-huila'])
    expect(screen.getByRole('button', { name: 'Save Huila Pink Bourbon to favourites' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('link', { name: 'Favourites, 1 product' })).toBeInTheDocument()
  })

  it('toggles the product it belongs to', () => {
    const toggle = renderWith([])
    fireEvent.click(screen.getByRole('button', { name: 'Save Huila Pink Bourbon to favourites' }))
    expect(toggle).toHaveBeenCalledWith('kawa-huila')
  })
})
