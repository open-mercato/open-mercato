import { notFound, redirect } from 'next/navigation'
import { isStorefrontApiError } from './api-core'

export function handleListingError(error: unknown, pathname: string): never {
  if (isStorefrontApiError(error)) {
    if (error.status === 404) notFound()
    if (error.status === 400) redirect(pathname)
  }
  throw error
}
