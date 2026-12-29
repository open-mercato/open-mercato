import { MAX_FAVOURITES, favouriteKey, favouritesCookie, parseFavourites, serialiseFavourites, toggleFavouriteKey } from '../favourites'

describe('favourites', () => {
  it('saves a product under its handle, or its id when it has none', () => {
    expect(favouriteKey({ id: 'p-1', handle: 'kawa-huila' })).toBe('kawa-huila')
    expect(favouriteKey({ id: 'p-1', handle: null })).toBe('p-1')
  })

  it('drops malformed and repeated keys from the cookie', () => {
    expect(parseFavourites('kawa-huila, kawa-huila,<script>,,../etc,p_2')).toEqual(['kawa-huila', 'p_2'])
    expect(parseFavourites(undefined)).toEqual([])
  })

  it('caps the list', () => {
    const keys = Array.from({ length: MAX_FAVOURITES + 5 }, (_, index) => `product-${index}`)
    expect(parseFavourites(keys.join(','))).toHaveLength(MAX_FAVOURITES)
    expect(serialiseFavourites(keys).split(',')).toHaveLength(MAX_FAVOURITES)
  })

  it('adds the newest first and removes on the second toggle', () => {
    const saved = toggleFavouriteKey(['a'], 'b')
    expect(saved).toEqual(['b', 'a'])
    expect(toggleFavouriteKey(saved, 'b')).toEqual(['a'])
    expect(toggleFavouriteKey(saved, 'not valid')).toEqual(saved)
  })

  it('writes a cookie the server reads back', () => {
    const cookie = favouritesCookie(['b', 'a'], false)
    expect(cookie).toMatch(/^storefront_favourites=b%2Ca; path=\/; max-age=\d+; samesite=lax$/)
    expect(parseFavourites(decodeURIComponent(cookie.split(';')[0].split('=')[1]))).toEqual(['b', 'a'])
    expect(favouritesCookie([], true)).toContain('; secure')
  })
})
