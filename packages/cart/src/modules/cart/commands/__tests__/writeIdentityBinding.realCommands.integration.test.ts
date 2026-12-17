import { randomUUID } from 'node:crypto'
import { Cart } from '../../data/entities'
import type { CartLinesAddInput, CartLinesUpdateInput, CartLinesRemoveInput, CartLinesBulkAddInput } from '../lines'
import type { CartPromotionsApplyInput, CartPromotionsRemoveInput } from '../promotions'
import '../lines'
import '../promotions'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type SeededGiftPromotion,
  type SeededProduct,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

type Fixture = { scope: TenantScope; cart: SeededCart; product: SeededProduct; promotion: SeededGiftPromotion }
const operations = ['add', 'update', 'remove', 'bulkAdd', 'applyPromotion', 'removePromotion'] as const
type Operation = typeof operations[number]

describeWithPostgres('cart writes retain buyer ownership under contention (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function currentHarness(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-write-identity-binding')
  }, 120_000)

  afterEach(async () => {
    expect(await currentHarness().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  async function seedFixture(operation: Operation): Promise<Fixture> {
    const current = currentHarness()
    const scope = current.newTenant()
    const product = await current.seedPricedProduct(scope)
    const gift = await current.seedPricedProduct(scope)
    const cart = await current.seedBasketCart(scope, [product])
    const promotion = await current.seedGiftCodePromotion(scope, gift)
    const fixture = { scope, cart, product, promotion }
    if (operation === 'removePromotion') await runOperation('applyPromotion', fixture)
    return fixture
  }

  function runOperation(operation: Operation, fixture: Fixture): Promise<unknown> {
    const current = currentHarness()
    const { scope, cart, product, promotion } = fixture
    const input = { ...scope, cartId: cart.cartId, routeContext: cart.routeContext }
    switch (operation) {
      case 'add':
        return current.run<CartLinesAddInput, unknown>('cart.lines.add', { ...input, productId: product.productId, quantity: '1' }, scope)
      case 'update':
        return current.run<CartLinesUpdateInput, unknown>('cart.lines.update', { ...input, lineId: cart.lineIds[0], quantity: '2' }, scope)
      case 'remove':
        return current.run<CartLinesRemoveInput, unknown>('cart.lines.remove', { ...input, lineId: cart.lineIds[0] }, scope)
      case 'bulkAdd':
        return current.run<CartLinesBulkAddInput, unknown>('cart.lines.bulkAdd', { ...input, lines: [{ productId: product.productId, quantity: '1' }] }, scope)
      case 'applyPromotion':
        return current.run<CartPromotionsApplyInput, unknown>('cart.promotions.apply', { ...input, codeString: promotion.codeString }, scope)
      case 'removePromotion':
        return current.run<CartPromotionsRemoveInput, unknown>('cart.promotions.remove', { ...input, promotionId: promotion.promotionId }, scope)
    }
  }

  it.each(operations)('%s refuses a guest request when login identifies its cart before the write takes the lock', async (operation) => {
    const current = currentHarness()
    const fixture = await seedFixture(operation)
    const cartId = fixture.cart.cartId
    const before = await current.readCart(cartId)
    const linesBefore = await current.readActiveLines(cartId)
    const applicationsBefore = await current.countApplications(cartId)
    const reservationsBefore = await current.countReservations(cartId)
    const held = await current.holdCartLock(cartId)
    const attemptsBefore = current.countLockAttempts(cartId)
    const write = track(runOperation(operation, fixture))
    await current.waitForLockAttempts(cartId, attemptsBefore + 1, write)
    expect(write.isSettled()).toBe(false)
    const owner = randomUUID()
    await current.orm.em.fork().nativeUpdate(Cart, { id: cartId }, { customerUserId: owner })
    await held.release()

    const rejection = expectHttpRejection(await write.settled)
    expect(rejection).toEqual({ status: 404, body: { error: '[internal] cart not found' } })
    const after = await current.readCart(cartId)
    expect(after.customerUserId).toBe(owner)
    expect(after.lastActivityAt).toEqual(before.lastActivityAt)
    expect(after.updatedAt).toEqual(before.updatedAt)
    expect(after.totals).toEqual(before.totals)
    expect(await current.readActiveLines(cartId)).toEqual(linesBefore)
    expect(await current.countApplications(cartId)).toBe(applicationsBefore)
    expect(await current.countReservations(cartId)).toBe(reservationsBefore)
  })

  it.each(operations)('%s still permits the identified cart owner', async (operation) => {
    const current = currentHarness()
    const fixture = await seedFixture(operation)
    const owner = randomUUID()
    await current.orm.em.fork().nativeUpdate(Cart, { id: fixture.cart.cartId }, { customerUserId: owner })
    fixture.cart.routeContext.customerUserId = owner
    expectFulfilled(await track(runOperation(operation, fixture)).settled)
  })
})
