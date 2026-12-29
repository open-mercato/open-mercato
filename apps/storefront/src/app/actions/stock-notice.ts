'use server'

import { readIncoming } from '@/lib/api'
import { buildStorefrontRequest, readEnvironment } from '@/lib/api-core'
import { EMAIL_MAX_LENGTH } from '@/lib/account-rules'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type StockNoticeFailure = 'invalid' | 'rateLimited' | 'unknown'
export type StockNoticeResult = { ok: true } | { ok: false; reason: StockNoticeFailure }

/** Asks the shop to write once when a sold-out product is back. Only offered when the shop says it can. */
export async function requestStockNotice(input: { productId: string; variantId: string | null; email: string }): Promise<StockNoticeResult> {
  const email = typeof input.email === 'string' ? input.email.trim() : ''
  if (!UUID.test(input.productId) || (input.variantId !== null && !UUID.test(input.variantId)) || email.length > EMAIL_MAX_LENGTH || !EMAIL.test(email)) {
    return { ok: false, reason: 'invalid' }
  }
  try {
    const { url, init } = buildStorefrontRequest('/stock-notifications', await readIncoming(), readEnvironment())
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...(init.headers as Record<string, string>), 'Content-Type': 'application/json' },
      body: JSON.stringify({ productId: input.productId, variantId: input.variantId, email }),
      cache: 'no-store',
    })
    if (response.ok) return { ok: true }
    if (response.status === 429) return { ok: false, reason: 'rateLimited' }
    if (response.status === 400 || response.status === 422) return { ok: false, reason: 'invalid' }
    return { ok: false, reason: 'unknown' }
  } catch (error) {
    console.error('[storefront] stock notice failed', error)
    return { ok: false, reason: 'unknown' }
  }
}
