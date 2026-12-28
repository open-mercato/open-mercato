import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { dealLineFieldError } from './dealLineErrors'

export const DEAL_PRODUCT_SOURCES_DI_KEY = 'customersDealProductSources'

export type DealProductReference = {
  source: string | null
  productId: string | null
  variantId: string | null
}

type DealProductSourceScope = { tenantId: string; organizationId: string; userId: string | null }

export type DealProductSources = {
  resolve(
    input: { source: string; productId: string; variantId: string | null; quantity: string; currency: string },
    scope: DealProductSourceScope,
  ): Promise<{ source: string; productId: string; variantId: string | null } | null>
}

export async function requireDealProductSource(
  container: AwilixContainer,
  translate: TranslateWithFallbackFn,
  reference: DealProductReference,
  context: { quantity: string; currency: string },
  scope: DealProductSourceScope,
): Promise<void> {
  const { source, productId, variantId } = reference
  if (!source && !productId && !variantId) return
  const sources = tryResolve<DealProductSources>(container, DEAL_PRODUCT_SOURCES_DI_KEY)
  if (!sources || !source || !productId) {
    throw dealLineFieldError(translate, 'sourceUnavailable', source ? 'productId' : 'source')
  }
  const resolved = await sources.resolve({ source, productId, variantId, ...context }, scope)
  if (resolved?.source !== source || resolved.productId !== productId || resolved.variantId !== variantId) {
    throw dealLineFieldError(translate, 'sourceNotFound', 'productId')
  }
}
