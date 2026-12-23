'use client'

import * as React from 'react'
import { storeFavourites } from '@/app/actions/favourites'
import { favouritesCookie, toggleFavouriteKey } from '@/lib/favourites'
import { FavouritesContext } from './favourites'

/** Holds the saved products for the page: the heart and the cookie answer at once, the server confirms afterwards. */
export function FavouritesProvider({ initialKeys, children }: { initialKeys: string[]; children: React.ReactNode }) {
  const [keys, setKeys] = React.useState(initialKeys)
  const latest = React.useRef(initialKeys)
  const serialised = initialKeys.join(',')
  React.useEffect(() => {
    const next = serialised ? serialised.split(',') : []
    latest.current = next
    setKeys(next)
  }, [serialised])

  const toggle = React.useCallback((key: string) => {
    const next = toggleFavouriteKey(latest.current, key)
    latest.current = next
    setKeys(next)
    document.cookie = favouritesCookie(next, window.location.protocol === 'https:')
    void storeFavourites(next)
  }, [])

  const value = React.useMemo(() => ({ keys, toggle }), [keys, toggle])
  return <FavouritesContext.Provider value={value}>{children}</FavouritesContext.Provider>
}
