import { randomUUID } from 'node:crypto'
import { Cart, CartMergeLog } from '../../data/entities'
import { hashCartToken } from '../../lib/token'
import type { CartMergeInput, CartMergeResult } from '../merge'
import '../merge'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

/**
 * Spec §8.4 (D-R5-21), `TC-CART-BIND-05` under the cart locks: `cart.merge` checks the
 * `sourceToken` basket's owner before the cart locks and again on the row it re-reads under
 * them. A guest source that another buyer's login identifies while the merge waits for the
 * cart lock is refused with the source-cart `404`: no merge log, no line moved, no activity
 * stamped on either cart.
 *
 * The harness command context carries no HTTP request, so the requester has no customer
 * session and any identified source is another buyer's.
 */
describeWithPostgres('cart.merge sourceToken identity under the cart locks (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-merge-identity-binding')
  }, 120_000)

  afterEach(async () => {
    const unreached = await h().releaseAll()
    expect(unreached).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; target: SeededCart; source: SeededCart; sourceToken: string; targetTokenHash: string }

  async function seedMergePair(): Promise<Fixture> {
    const scope = h().newTenant()
    const targetProduct = await h().seedPricedProduct(scope)
    const sourceProduct = await h().seedPricedProduct(scope)
    const target = await h().seedBasketCart(scope, [targetProduct])
    const source = await h().seedBasketCart(scope, [sourceProduct])
    const sourceToken = `source-${randomUUID()}`
    await h().orm.em.fork().nativeUpdate(
      Cart,
      { id: source.cartId },
      { storeId: target.routeContext.storeId, tokenHash: hashCartToken(sourceToken) },
    )
    const targetTokenHash = (await h().readCart(target.cartId)).tokenHash
    return { scope, target, source, sourceToken, targetTokenHash }
  }

  function mergeInput(fixture: Fixture): CartMergeInput {
    return {
      targetCartId: fixture.target.cartId,
      ...fixture.scope,
      sourceToken: fixture.sourceToken,
      targetTokenHash: fixture.targetTokenHash,
      routeContext: fixture.target.routeContext,
    }
  }

  const runMerge = (fixture: Fixture) => h().run<CartMergeInput, CartMergeResult>('cart.merge', mergeInput(fixture), fixture.scope)

  function countMergeLogs(fixture: Fixture): Promise<number> {
    return h().orm.em.fork().count(CartMergeLog, { targetCartId: { $in: [fixture.target.cartId, fixture.source.cartId] } })
  }

  it('control: a guest source merges into the target', async () => {
    const fixture = await seedMergePair()

    const merged = expectFulfilled(await track(runMerge(fixture)).settled)

    expect(merged.mergeSummary.strategy).toBe('sum')
    expect(merged.mergeSummary.counts.merged).toBe(1)
    expect(await countMergeLogs(fixture)).toBe(1)
    expect((await h().readCart(fixture.source.cartId)).status).toBe('merged')
  })

  it('refuses a guest source that another buyer identified while the merge waited for the cart lock', async () => {
    const fixture = await seedMergePair()
    const sourceBefore = await h().readCart(fixture.source.cartId)
    const targetBefore = await h().readCart(fixture.target.cartId)

    const held = await h().holdCartLock(fixture.source.cartId)
    const attemptsWhileHeld = h().countLockAttempts(fixture.source.cartId)
    const merge = track(runMerge(fixture))
    await h().waitForLockAttempts(fixture.source.cartId, attemptsWhileHeld + 1, merge)
    expect(merge.isSettled()).toBe(false)
    const otherBuyer = randomUUID()
    await h().orm.em.fork().nativeUpdate(Cart, { id: fixture.source.cartId }, { customerUserId: otherBuyer })
    await held.release()

    const refusal = expectHttpRejection(await merge.settled)
    expect(refusal.status).toBe(404)
    expect(refusal.body).toEqual({ error: '[internal] source cart not found' })

    const source = await h().readCart(fixture.source.cartId)
    expect(source.status).toBe('active')
    expect(source.customerUserId).toBe(otherBuyer)
    expect(source.tokenHash).toBe(sourceBefore.tokenHash)
    expect(source.mergedIntoCartId ?? null).toBeNull()
    expect(source.lastActivityAt.getTime()).toBe(sourceBefore.lastActivityAt.getTime())
    const target = await h().readCart(fixture.target.cartId)
    expect(target.status).toBe('active')
    expect(target.tokenHash).toBe(targetBefore.tokenHash)
    expect(target.lastActivityAt.getTime()).toBe(targetBefore.lastActivityAt.getTime())
    expect(await h().readActiveLines(fixture.target.cartId)).toHaveLength(1)
    expect(await h().readActiveLines(fixture.source.cartId)).toHaveLength(1)
    expect(await countMergeLogs(fixture)).toBe(0)
  })

  it('refuses a source that is already identified before the merge starts (pre-lock check)', async () => {
    const fixture = await seedMergePair()
    await h().orm.em.fork().nativeUpdate(Cart, { id: fixture.source.cartId }, { customerUserId: randomUUID() })
    const attemptsBefore = h().countLockAttempts(fixture.source.cartId)

    const refusal = expectHttpRejection(await track(runMerge(fixture)).settled)

    expect(refusal.status).toBe(404)
    expect(refusal.body).toEqual({ error: '[internal] source cart not found' })
    expect(h().countLockAttempts(fixture.source.cartId)).toBe(attemptsBefore)
    expect(await countMergeLogs(fixture)).toBe(0)
  })
})
