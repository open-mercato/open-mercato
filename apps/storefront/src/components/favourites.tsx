'use client'

import * as React from 'react'
import Link from 'next/link'
import { Heart } from 'lucide-react'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { useT } from './translations'

export type FavouritesValue = { keys: string[]; toggle: (key: string) => void }

export const FavouritesContext = React.createContext<FavouritesValue>({ keys: [], toggle: () => {} })

export function FavouriteButton({ productKey, name, size = 'icon-sm', className }: { productKey: string; name: string; size?: 'icon-sm' | 'icon'; className?: string }) {
  const t = useT()
  const { keys, toggle } = React.useContext(FavouritesContext)
  const active = keys.includes(productKey)
  return (
    <Button type="button" variant="secondary" size={size} aria-pressed={active} aria-label={t('favourites.save', { name })} className={className} onClick={() => toggle(productKey)}>
      <Heart aria-hidden="true" className={active ? 'fill-current' : undefined} />
    </Button>
  )
}

export function FavouritesLink({ className }: { className?: string }) {
  const t = useT()
  const { keys } = React.useContext(FavouritesContext)
  const label = keys.length === 1 ? `${t('favourites.title')}, ${t('favourites.countOne')}` : `${t('favourites.title')}, ${t('favourites.count', { count: keys.length })}`
  return (
    <Link href="/favourites" aria-label={label} className={className}>
      <Heart aria-hidden="true" className={`size-4.5 ${keys.length ? 'fill-current' : ''}`} />
    </Link>
  )
}
