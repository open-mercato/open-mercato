import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Cart, CartIdempotencyKey, CartLine, CartMergeLog, CartPromotionApplication } from '../../data/entities'
import { CartServiceImpl } from '../cartService'
import type { CartServiceContainer } from '../cartService'
import { hashCartToken } from '../token'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type Scope = { tenantId: string; organizationId: string; storeId: string }

describeWithPostgres('cartService reads for assisted selling on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'cart_test', POSTGRES_USER: 'cart_test', POSTGRES_PASSWORD: 'cart_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'cart_test',
      user: 'cart_test',
      password: 'cart_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [Cart, CartLine, CartPromotionApplication, CartIdempotencyKey, CartMergeLog],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  function service(): CartServiceImpl {
    const container: CartServiceContainer = {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return orm.em as T
        throw new Error(`[internal] not registered: ${name}`)
      },
    }
    return new CartServiceImpl(container)
  }

  function newScope(): Scope {
    return { tenantId: randomUUID(), organizationId: randomUUID(), storeId: randomUUID() }
  }

  function cartFields(scope: Scope) {
    const now = new Date()
    return {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      channel: 'storefront' as const,
      currencyCode: 'EUR',
      locale: 'en',
      taxMode: 'net' as const,
      buyerDigest: 'fixture',
      totals: {},
      totalsComputedAt: now,
      lastActivityAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    }
  }

  async function seedBasket(scope: Scope, overrides: { storeId?: string | null; customerId?: string | null; customerUserId?: string | null } = {}) {
    const em = orm.em.fork()
    const token = `token-${randomUUID()}`
    const basket = em.create(Cart, {
      ...cartFields(scope),
      tokenHash: hashCartToken(token),
      storeId: overrides.storeId === undefined ? scope.storeId : overrides.storeId,
      customerId: overrides.customerId ?? null,
      customerUserId: overrides.customerUserId ?? null,
    })
    await em.flush()
    return { id: basket.id, token }
  }

  async function seedProposal(scope: Scope, basketId: string) {
    const em = orm.em.fork()
    const token = `token-${randomUUID()}`
    const proposal = em.create(Cart, {
      ...cartFields(scope),
      tokenHash: hashCartToken(token),
      storeId: scope.storeId,
      kind: 'proposal',
      proposedToCartId: basketId,
    })
    await em.flush()
    return { id: proposal.id, token }
  }

  async function seedLine(scope: Scope, cartId: string, lineNumber: number, overrides: Record<string, unknown> = {}) {
    const em = orm.em.fork()
    const line = em.create(CartLine, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      cartId,
      lineNumber,
      productId: randomUUID(),
      name: `Line ${lineNumber}`,
      quantity: '1.0000',
      pricedAt: new Date(),
      lineTotals: {},
      addedByActorType: 'buyer',
      ...overrides,
    })
    await em.flush()
    return line
  }

  describe('getForOrganizations', () => {
    it('finds a basket only inside the tenant and the listed organizations', async () => {
      const scope = newScope()
      const otherOrganization = randomUUID()
      const basket = await seedBasket(scope)
      const reads = service()
      const read = (tenantId: string, organizationIds: string[] | null) =>
        reads.getForOrganizations({ tenantId, organizationIds, cartId: basket.id })

      expect(await read(scope.tenantId, [scope.organizationId])).toMatchObject({ id: basket.id, kind: 'basket' })
      expect(await read(scope.tenantId, [otherOrganization, scope.organizationId])).toMatchObject({ id: basket.id })
      expect(await read(scope.tenantId, null)).toMatchObject({ id: basket.id })
      expect(await read(scope.tenantId, [otherOrganization])).toBeNull()
      expect(await read(scope.tenantId, [])).toBeNull()
      expect(await read(randomUUID(), [scope.organizationId])).toBeNull()
      expect(await read(randomUUID(), null)).toBeNull()
      expect(await reads.getForOrganizations({ tenantId: scope.tenantId, organizationIds: null, cartId: 'not-a-uuid' })).toBeNull()
    })

    it('answers null for a proposal cart id', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const proposal = await seedProposal(scope, basket.id)

      expect(await service().getForOrganizations({ tenantId: scope.tenantId, organizationIds: null, cartId: proposal.id })).toBeNull()
    })
  })

  describe('resolveBasketByToken', () => {
    it('resolves the basket identity for its token and scope', async () => {
      const scope = newScope()
      const customerId = randomUUID()
      const customerUserId = randomUUID()
      const basket = await seedBasket(scope, { customerId, customerUserId })

      expect(await service().resolveBasketByToken({ token: basket.token, ...scope })).toEqual({
        id: basket.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        storeId: scope.storeId,
        status: 'active',
        customerId,
        customerUserId,
      })
    })

    it('answers null for the same token under another tenant, organization or store, or an unknown token', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const reads = service()

      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope, tenantId: randomUUID() })).toBeNull()
      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope, organizationId: randomUUID() })).toBeNull()
      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope, storeId: randomUUID() })).toBeNull()
      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope, storeId: null })).toBeNull()
      expect(await reads.resolveBasketByToken({ token: `token-${randomUUID()}`, ...scope })).toBeNull()
    })

    it('resolves a storeless basket only with a null store', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope, { storeId: null })
      const reads = service()

      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope, storeId: null })).toMatchObject({ id: basket.id, storeId: null })
      expect(await reads.resolveBasketByToken({ token: basket.token, ...scope })).toBeNull()
    })

    it("answers null for a proposal cart's token", async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const proposal = await seedProposal(scope, basket.id)

      expect(await service().resolveBasketByToken({ token: proposal.token, ...scope })).toBeNull()
    })
  })

  describe('getProposalCartLines', () => {
    it('returns the live lines of a proposal cart in line order', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const proposal = await seedProposal(scope, basket.id)
      const second = await seedLine(scope, proposal.id, 2, { quantity: '3.0000', configuration: { engraving: 'B' } })
      const first = await seedLine(scope, proposal.id, 1, { variantId: randomUUID() })
      await seedLine(scope, proposal.id, 3, { deletedAt: new Date() })

      const lines = await service().getProposalCartLines({ ...scope, proposalCartId: proposal.id })

      expect(lines).toEqual([
        { productId: first.productId, variantId: first.variantId, quantity: '1.0000', configuration: null },
        { productId: second.productId, variantId: null, quantity: '3.0000', configuration: { engraving: 'B' } },
      ])
    })

    it('answers [] for a basket id, another organization, another tenant or a malformed id', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      await seedLine(scope, basket.id, 1)
      const proposal = await seedProposal(scope, basket.id)
      await seedLine(scope, proposal.id, 1)
      const reads = service()

      expect(await reads.getProposalCartLines({ ...scope, proposalCartId: basket.id })).toEqual([])
      expect(await reads.getProposalCartLines({ ...scope, organizationId: randomUUID(), proposalCartId: proposal.id })).toEqual([])
      expect(await reads.getProposalCartLines({ ...scope, tenantId: randomUUID(), proposalCartId: proposal.id })).toEqual([])
      expect(await reads.getProposalCartLines({ ...scope, proposalCartId: 'not-a-uuid' })).toEqual([])
    })
  })

  describe('getProposalCartPricedLines', () => {
    it('returns the stored pricing columns exactly as written', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const proposal = await seedProposal(scope, basket.id)
      const priceRowId = randomUUID()
      const priceKindId = randomUUID()
      const line = await seedLine(scope, proposal.id, 1, {
        sku: 'SKU-1',
        quantity: '2.0000',
        unitPriceNet: '19.9900',
        unitPriceGross: '24.5877',
        taxRate: '23.0000',
        priceKindId,
        priceRowId,
        lineTotals: { netAmount: '39.9800', grossAmount: '49.1754' },
      })

      const detail = await service().getProposalCartPricedLines({ ...scope, proposalCartId: proposal.id })

      expect(detail).toMatchObject({ currencyCode: 'EUR', status: 'active' })
      expect(detail?.expiresAt).toBeInstanceOf(Date)
      expect(detail?.lines).toEqual([
        {
          id: line.id,
          productId: line.productId,
          variantId: null,
          sku: 'SKU-1',
          name: 'Line 1',
          quantity: '2.0000',
          unitPriceNet: '19.9900',
          unitPriceGross: '24.5877',
          taxRate: '23.0000',
          priceKindId,
          priceRowId,
          lineTotals: { netAmount: '39.9800', grossAmount: '49.1754' },
        },
      ])
    })

    it('answers null for a basket id, another organization, another tenant or a malformed id', async () => {
      const scope = newScope()
      const basket = await seedBasket(scope)
      const proposal = await seedProposal(scope, basket.id)
      const reads = service()

      expect(await reads.getProposalCartPricedLines({ ...scope, proposalCartId: basket.id })).toBeNull()
      expect(await reads.getProposalCartPricedLines({ ...scope, organizationId: randomUUID(), proposalCartId: proposal.id })).toBeNull()
      expect(await reads.getProposalCartPricedLines({ ...scope, tenantId: randomUUID(), proposalCartId: proposal.id })).toBeNull()
      expect(await reads.getProposalCartPricedLines({ ...scope, proposalCartId: 'not-a-uuid' })).toBeNull()
    })
  })
})
