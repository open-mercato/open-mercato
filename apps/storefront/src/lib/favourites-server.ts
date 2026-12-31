import { cookies } from 'next/headers'
import { FAVOURITES_COOKIE, parseFavourites } from './favourites'

/** Favourites have no API yet, so the list lives in a cookie on this device. */
export async function readFavourites(): Promise<string[]> {
  return parseFavourites((await cookies()).get(FAVOURITES_COOKIE)?.value)
}
