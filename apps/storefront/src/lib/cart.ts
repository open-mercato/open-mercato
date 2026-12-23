import { cookies } from 'next/headers'
import { buildCartRequest, readEnvironment, type CartRequestOptions } from './api-core'
import { readIncoming } from './api'
import type { CartEnvelope } from './types'

export const CART_COOKIE = 'storefront_cart_token'
const CART_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30

export type CartResponse<T> = { status: number; body: T | null }

export async function readCartToken(): Promise<string | null> {
  return (await cookies()).get(CART_COOKIE)?.value ?? null
}

export async function cartFetch<T>(path: string, options: CartRequestOptions): Promise<CartResponse<T>> {
  const { url, init } = buildCartRequest(path, await readIncoming(), readEnvironment(), options)
  const response = await fetch(url, init)
  let body: T | null = null
  try {
    body = (await response.json()) as T
  } catch {
    body = null
  }
  return { status: response.status, body }
}

/** Read-only: safe in a server component. An unknown or expired token reads as "no cart". */
export async function readCart(): Promise<CartEnvelope | null> {
  const cartToken = await readCartToken()
  if (!cartToken) return null
  try {
    const { status, body } = await cartFetch<CartEnvelope>('', { method: 'GET', cartToken })
    return status === 200 && body?.cart ? body : null
  } catch (error) {
    console.error('[storefront] cart read failed', error)
    return null
  }
}

/** Only callable where cookies may be written (server actions, route handlers). */
export async function createCart(): Promise<string | null> {
  const { status, body } = await cartFetch<CartEnvelope>('', { method: 'POST', cartToken: null, body: {} })
  const token = status === 201 ? body?.cart.token ?? null : null
  if (!token) return null
  ;(await cookies()).set(CART_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: CART_COOKIE_MAX_AGE_SECONDS,
  })
  return token
}
