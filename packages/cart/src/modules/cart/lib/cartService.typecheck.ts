// Compile-time-only guard for the `cartService.lock` result type (#12389). Never imported at
// runtime: `yarn typecheck` (`tsc --noEmit`) is the only gate that catches a regression here,
// because the Jest transform skips type diagnostics and `packages/cart/tsconfig.json` excludes
// `__tests__`. Same convention as `customer_groups/services/customerGroupsService.typecheck.ts`.
//
// What it protects: `cartService` is a STABLE DI key. Release 5 added `extended` to
// `CartLockResult`; a replacement written for the Release 4 result `{ cart, priceChanges }`
// must keep compiling unchanged (BACKWARD_COMPATIBILITY.md §§2/9), so the field stays optional.
// The checkout seam's reads (`getCheckoutView`, `resolveCheckoutCartByToken`) are optional
// members for the same reason: a Release 4 replacement without them still satisfies `CartService`.
// So are the `assisted_selling` reads (§3.1a): `cartServiceOptionalReads` stops compiling as soon
// as one of them becomes a required member.
import type { CartSummary } from '../commands/cart'
import type { CartLockInput, CartLockResult } from '../commands/lock'
import type { CartService, CartServiceCheckoutView } from './cartService'

type ReleaseFourLockResult = {
  cart: CartSummary
  priceChanges: CartLockResult['priceChanges']
}

type OptionalKeys<T> = { [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? K : never }[keyof T]

const cartServiceOptionalReads: Array<OptionalKeys<CartService>> = [
  'getForOrganizations',
  'resolveBasketByToken',
  'getProposalCartLines',
  'getProposalCartPricedLines',
  'getCheckoutPricingInput',
]

declare const releaseFourCart: CartSummary

async function releaseFourReplacementLock(_input: CartLockInput): Promise<ReleaseFourLockResult> {
  return { cart: releaseFourCart, priceChanges: [] }
}

const replacementLock: CartService['lock'] = releaseFourReplacementLock

async function releaseFiveConsumer(service: CartService, input: CartLockInput): Promise<boolean> {
  const result = await service.lock(input)
  return result.extended === true
}

const releaseFourReplacement: CartService = {
  lock: releaseFourReplacementLock,
  unlock: async () => ({ cart: releaseFourCart }),
  markConverted: async () => ({ cart: releaseFourCart }),
}

async function checkoutViewConsumer(service: CartService): Promise<CartServiceCheckoutView | null> {
  if (typeof service.getCheckoutView !== 'function') return null
  return service.getCheckoutView({ cartId: 'cart', tenantId: 'tenant', organizationId: 'organization' })
}

async function checkoutTokenConsumer(service: CartService): Promise<string | null> {
  if (typeof service.resolveCheckoutCartByToken !== 'function') return null
  const ref = await service.resolveCheckoutCartByToken({ token: 'token' })
  return ref?.cartId ?? null
}

async function salesSnapshotConsumer(service: CartService): Promise<number> {
  if (typeof service.getSalesSnapshot !== 'function') return 0
  const snapshot = await service.getSalesSnapshot({ cartId: 'cart', tenantId: 'tenant', organizationId: 'organization', checkoutSessionId: 'session', checkoutAttempt: 1 })
  return snapshot.appliedCodes.length
}

async function checkoutPricingInputConsumer(service: CartService): Promise<number> {
  if (typeof service.getCheckoutPricingInput !== 'function') return 0
  const input = await service.getCheckoutPricingInput({ cartId: 'cart', tenantId: 'tenant', organizationId: 'organization' })
  return input?.promotion.codes.length ?? 0
}

void replacementLock
void releaseFiveConsumer
void releaseFourReplacement
void checkoutViewConsumer
void checkoutTokenConsumer
void salesSnapshotConsumer
void checkoutPricingInputConsumer
void cartServiceOptionalReads
