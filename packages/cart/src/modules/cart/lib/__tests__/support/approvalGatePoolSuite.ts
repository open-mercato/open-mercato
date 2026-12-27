/**
 * Pool-exhaustion proof for the approval-gate terms read (#8414, spec §9a.1 rev 10.18).
 *
 * N callers each hold `cart:lines:<id>` on their own transaction and compute
 * `requiresApproval` through `resolveCartRequiresApproval`, on a pool of exactly N connections:
 * the lock holder has no spare connection for a second query. `customerGroupsService` and
 * `baseCurrencyService` come from the REAL customer_groups and currencies DI registrations on a
 * request container whose `em` is a separate root fork, as `createRequestContainer()` builds it.
 * With the caller's `em` the child scope rebinds both reads to the lock's connection and every
 * caller completes; the control resolves from the request container and exhausts the pool.
 *
 * Database: `OM_CART_PG_URL` names a throwaway database; otherwise, under
 * `OM_PG_INTEGRATION=1`, the suite starts its own Postgres container.
 */
import { randomUUID } from 'node:crypto'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
  CustomerPurchaseApproval,
} from '@open-mercato/customer-groups/modules/customer_groups/data/entities'
import { register as registerCustomerGroups } from '@open-mercato/customer-groups/modules/customer_groups/di'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { register as registerCurrencies } from '@open-mercato/core/modules/currencies/di'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { resolveCartRequiresApproval, tryResolveTransactionBoundApprovalService } from '../../approvalGate'
import type { CartForApprovalGate } from '../../approvalGate'

const EXPLICIT_URL = process.env.OM_CART_PG_URL ?? ''
const runsAgainstPostgres = Boolean(EXPLICIT_URL) || process.env.OM_PG_INTEGRATION === '1'
const CONCURRENCY = 4

type SuiteOptions = {
  contextName: string
  /**
   * The group sets no `termsCurrencyCode`, so `resolveTerms` reads the organization's base
   * currency (D-R5-37) on the same connection. The goods gross is then below the threshold:
   * `false` proves the base-currency read succeeded, a failed or skipped read would leave the
   * currency `null` and answer `true`.
   */
  baseCurrencyFallback: boolean
}

async function acquireDatabaseUrl(): Promise<{ url: string; release: () => Promise<void> }> {
  if (EXPLICIT_URL) return { url: EXPLICIT_URL, release: async () => undefined }
  const { GenericContainer, Wait } = await import('testcontainers')
  const container: StartedTestContainer = await new GenericContainer('postgres:16')
    .withEnvironment({ POSTGRES_USER: 'cart_gate', POSTGRES_PASSWORD: 'cart_gate', POSTGRES_DB: 'cart_gate' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .withStartupTimeout(60_000)
    .start()
  return {
    url: `postgres://cart_gate:cart_gate@${container.getHost()}:${container.getMappedPort(5432)}/cart_gate`,
    release: async () => {
      await container.stop()
    },
  }
}

export function describeApprovalGatePoolSuite(title: string, options: SuiteOptions): void {
  const describeWithPostgres = runsAgainstPostgres ? describe : describe.skip

  describeWithPostgres(title, () => {
    let orm: MikroORM | undefined
    let releaseDatabase: (() => Promise<void>) | undefined

    function database(): MikroORM {
      if (!orm) throw new Error('[internal] approval-gate pool ORM is not initialized')
      return orm
    }

    beforeAll(async () => {
      const acquired = await acquireDatabaseUrl()
      releaseDatabase = acquired.release
      orm = await MikroORM.init({
        contextName: options.contextName,
        clientUrl: acquired.url,
        entities: [CustomerGroup, CustomerGroupMembership, CustomerGroupTerms, CustomerPurchaseApproval, MoneyColumns, Currency],
        pool: { min: 0, max: CONCURRENCY },
        driverOptions: { connectionTimeoutMillis: 1_500 },
      })
      await orm.schema.refresh()
    }, 120_000)

    afterAll(async () => {
      try {
        await orm?.close(true)
      } finally {
        await releaseDatabase?.()
      }
    }, 60_000)

    function buildRequestContainer(): AwilixContainer {
      const container = createContainer()
      container.register({ em: asValue(database().em.fork()) })
      registerCustomerGroups(container as Parameters<typeof registerCustomerGroups>[0])
      registerCurrencies(container as Parameters<typeof registerCurrencies>[0])
      return container
    }

    async function seedTenant(): Promise<CartForApprovalGate> {
      const cart: CartForApprovalGate = {
        tenantId: randomUUID(),
        organizationId: randomUUID(),
        customerId: null,
        customerIds: [],
        currencyCode: 'USD',
      }
      const em = database().em.fork()
      const group = em.create(CustomerGroup, {
        tenantId: cart.tenantId,
        organizationId: cart.organizationId,
        code: `default-${randomUUID().slice(0, 8)}`,
        name: 'Default',
        kind: 'b2c',
        priority: 0,
        isDefault: true,
        isActive: true,
      })
      em.persist(group)
      await em.flush()
      em.persist(
        em.create(CustomerGroupTerms, {
          tenantId: cart.tenantId,
          organizationId: cart.organizationId,
          groupId: group.id,
          approvalRequiredAbove: '100.00',
          termsCurrencyCode: options.baseCurrencyFallback ? null : 'USD',
        }),
      )
      if (options.baseCurrencyFallback) {
        em.persist(
          em.create(Currency, {
            tenantId: cart.tenantId,
            organizationId: cart.organizationId,
            code: 'USD',
            name: 'US Dollar',
            decimalPlaces: 2,
            isBase: true,
            isActive: true,
          }),
        )
      }
      await em.flush()
      return cart
    }

    const goodsGross = options.baseCurrencyFallback ? '50' : '150'
    const expected = !options.baseCurrencyFallback

    async function holdLockAndResolve(cart: CartForApprovalGate, lockKey: string, onLockConnection: boolean): Promise<boolean> {
      const container = buildRequestContainer()
      const em = database().em.fork()
      await em.begin()
      try {
        await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [lockKey])
        const requiresApproval = await resolveCartRequiresApproval(
          container,
          cart,
          goodsGross,
          onLockConnection ? { em } : {},
        )
        await em.commit()
        return requiresApproval
      } catch (error) {
        await em.rollback().catch(() => undefined)
        throw error
      } finally {
        await container.dispose()
      }
    }

    it('every lock holder computes requiresApproval on its own connection with no spare connection', async () => {
      const cart = await seedTenant()
      const lockKey = `cart:lines:${randomUUID()}`

      const results = await Promise.all(Array.from({ length: CONCURRENCY }, () => holdLockAndResolve(cart, lockKey, true)))

      expect(results).toEqual(Array.from({ length: CONCURRENCY }, () => expected))
    }, 30_000)

    if (!options.baseCurrencyFallback) {
      it('every lock holder reads the cart approval through the factory on its own connection', async () => {
        const cart = await seedTenant()
        const cartId = randomUUID()
        const seedEm = database().em.fork()
        const approval = seedEm.create(CustomerPurchaseApproval, {
          tenantId: cart.tenantId,
          organizationId: cart.organizationId,
          customerId: randomUUID(),
          requestedByActorType: 'customer_user',
          requestedByActorId: randomUUID(),
          subjectType: 'cart',
          subjectId: cartId,
          amountGross: Object.assign(new MoneyColumns(), { amount: '150.00', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
          approvalPolicy: 'buyer',
          status: 'approved',
          buyerDecision: 'approved',
          merchantDecision: 'not_required',
          decidedAt: new Date(),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        })
        seedEm.persist(approval)
        await seedEm.flush()
        const lockKey = `cart:lines:${cartId}`
        const scope = { tenantId: cart.tenantId, organizationId: cart.organizationId }

        const statuses = await Promise.all(
          Array.from({ length: CONCURRENCY }, async () => {
            const container = buildRequestContainer()
            const em = database().em.fork()
            await em.begin()
            try {
              await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [lockKey])
              const reader = tryResolveTransactionBoundApprovalService(container, em)
              const view = await reader?.getApproval({ scope, approvalId: approval.id })
              await em.commit()
              return view ? `${view.status}:${view.subjectId}` : null
            } catch (error) {
              await em.rollback().catch(() => undefined)
              throw error
            } finally {
              await container.dispose()
            }
          }),
        )

        expect(statuses).toEqual(Array.from({ length: CONCURRENCY }, () => `approved:${cartId}`))
      }, 30_000)
    }

    it('control: resolved from the request container, the lock holders exhaust the pool', async () => {
      const cart = await seedTenant()
      const lockKey = `cart:lines:${randomUUID()}`

      const outcomes = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, () => holdLockAndResolve(cart, lockKey, false)),
      )

      const failedOrWrong = outcomes.filter((outcome) => outcome.status === 'rejected' || outcome.value !== expected)
      expect(failedOrWrong.length).toBeGreaterThan(0)
    }, 30_000)
  })
}
