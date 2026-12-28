'use server'

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { cartFetch, createCart, readCartToken } from '@/lib/cart'
import type { CartEnvelope, CartRejection } from '@/lib/types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_QUANTITY = 1_000_000
const MAX_CODE_LENGTH = 190

export type CartActionFailure =
  | 'invalid'
  | 'quantity_below_minimum'
  | 'quantity_invalid_increment'
  | 'product_not_priceable'
  | 'product_unavailable'
  | 'cart_locked'
  | 'cart_busy'
  | 'cart_changed'
  | 'cart_missing'
  | 'code_unavailable'
  | 'unknown'

export type CartActionResult =
  | { ok: true; itemCount: number }
  | { ok: false; reason: CartActionFailure; nearestValid?: string }

type CartErrorBody = Partial<CartEnvelope> & Partial<CartRejection> & { code?: string }

function isQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_QUANTITY
}

function toResult(status: number, body: CartErrorBody | null): CartActionResult {
  if ((status === 200 || status === 201) && body?.cart) {
    if (body.warnings?.some((warning) => warning.code === 'product_unavailable')) return { ok: false, reason: 'product_unavailable' }
    return { ok: true, itemCount: body.cart.itemCount }
  }
  if (status === 422 && body?.outcome) {
    const { reason, nearestValid } = body.outcome
    if (reason === 'quantity_below_minimum' || reason === 'quantity_invalid_increment' || reason === 'product_not_priceable') return { ok: false, reason, nearestValid }
    return { ok: false, reason: 'unknown' }
  }
  if (status === 404) return { ok: false, reason: 'cart_missing' }
  if (status === 423) return { ok: false, reason: 'cart_locked' }
  if (status === 503 && body?.code === 'cart_busy') return { ok: false, reason: 'cart_busy' }
  if (status === 409) {
    if (body?.code === 'optimistic_lock_conflict') return { ok: false, reason: 'cart_changed' }
    if (body?.code === 'code_reservation_unavailable') return { ok: false, reason: 'code_unavailable' }
  }
  return { ok: false, reason: 'unknown' }
}

function finish(result: CartActionResult): CartActionResult {
  revalidatePath('/', 'layout')
  return result
}

export async function addToCart(input: { productId: string; variantId: string | null; quantity: number }): Promise<CartActionResult> {
  if (!UUID.test(input.productId) || (input.variantId !== null && !UUID.test(input.variantId)) || !isQuantity(input.quantity)) {
    return { ok: false, reason: 'invalid' }
  }
  const body = { productId: input.productId, variantId: input.variantId, quantity: String(input.quantity) }
  const idempotencyKey = randomUUID()
  try {
    let cartToken = (await readCartToken()) ?? (await createCart())
    if (!cartToken) return { ok: false, reason: 'unknown' }
    let response = await cartFetch<CartErrorBody>('/lines', { method: 'POST', cartToken, body, idempotencyKey })
    if (response.status === 404) {
      cartToken = await createCart()
      if (!cartToken) return { ok: false, reason: 'unknown' }
      response = await cartFetch<CartErrorBody>('/lines', { method: 'POST', cartToken, body, idempotencyKey })
    }
    return finish(toResult(response.status, response.body))
  } catch (error) {
    console.error('[storefront] add to cart failed', error)
    return { ok: false, reason: 'unknown' }
  }
}

type CartMutation = { method: 'PATCH' | 'DELETE' | 'POST'; path: string; body?: unknown; expectedUpdatedAt: string | null }

async function mutateCart({ method, path, body, expectedUpdatedAt }: CartMutation): Promise<CartActionResult> {
  try {
    const cartToken = await readCartToken()
    if (!cartToken) return { ok: false, reason: 'cart_missing' }
    const response = await cartFetch<CartErrorBody>(path, { method, cartToken, body, expectedUpdatedAt })
    return finish(toResult(response.status, response.body))
  } catch (error) {
    console.error('[storefront] cart update failed', error)
    return { ok: false, reason: 'unknown' }
  }
}

export async function updateCartLine(input: { lineId: string; quantity: number; expectedUpdatedAt: string | null }): Promise<CartActionResult> {
  if (!UUID.test(input.lineId) || !isQuantity(input.quantity)) return { ok: false, reason: 'invalid' }
  return mutateCart({ method: 'PATCH', path: `/lines/${input.lineId}`, body: { quantity: String(input.quantity) }, expectedUpdatedAt: input.expectedUpdatedAt })
}

export async function removeCartLine(input: { lineId: string; expectedUpdatedAt: string | null }): Promise<CartActionResult> {
  if (!UUID.test(input.lineId)) return { ok: false, reason: 'invalid' }
  return mutateCart({ method: 'DELETE', path: `/lines/${input.lineId}`, expectedUpdatedAt: input.expectedUpdatedAt })
}

export async function applyPromoCode(input: { code: string; expectedUpdatedAt: string | null }): Promise<CartActionResult> {
  const codeString = input.code.trim()
  if (!codeString || codeString.length > MAX_CODE_LENGTH) return { ok: false, reason: 'code_unavailable' }
  return mutateCart({ method: 'POST', path: '/promotions', body: { codeString }, expectedUpdatedAt: input.expectedUpdatedAt })
}

export async function removePromotion(input: { promotionId: string; expectedUpdatedAt: string | null }): Promise<CartActionResult> {
  if (!UUID.test(input.promotionId)) return { ok: false, reason: 'invalid' }
  return mutateCart({ method: 'DELETE', path: `/promotions/${input.promotionId}`, expectedUpdatedAt: input.expectedUpdatedAt })
}
