'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { FAVOURITES_COOKIE, FAVOURITES_MAX_AGE_SECONDS, parseFavourites, serialiseFavourites } from '@/lib/favourites'

export type FavouriteResult = { keys: string[] }

/** Stores the list the browser already holds, so the cookie gets a server-set lifetime and the favourites page re-renders. */
export async function storeFavourites(keys: string[]): Promise<FavouriteResult> {
  const stored = parseFavourites(Array.isArray(keys) ? keys.filter((key) => typeof key === 'string').join(',') : '')
  const cookieStore = await cookies()
  cookieStore.set(FAVOURITES_COOKIE, serialiseFavourites(stored), {
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: FAVOURITES_MAX_AGE_SECONDS,
  })
  revalidatePath('/favourites')
  return { keys: stored }
}
