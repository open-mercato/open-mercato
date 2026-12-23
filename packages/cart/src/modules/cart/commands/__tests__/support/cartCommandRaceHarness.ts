/**
 * Shared real-PostgreSQL harness for the cart real-command race suites (#9183; spec §8.1,
 * §14 `TC-CART-CONC-12`). A suite drives the REAL registered commands (`cart.lock`,
 * `cart.reprice`, `cart.promotions.apply`, `cart.promotions.remove`) through the REAL
 * `CommandBus`, each call on its own request-scoped container and forked `EntityManager`,
 * against a real database. Nothing here re-implements a lock key or a re-check: every
 * advisory lock and guarded update a test observes is taken by production code.
 *
 * Real, as production wires it:
 * - `em`: a fork of a real MikroORM `EntityManager` per request container, like
 *   `createRequestContainer()`; the cart, catalog and promotions tables come from the entity
 *   metadata;
 * - `commandBus`: `CommandBus` itself, subclassed only to add the `before:<id>`/`after:<id>`
 *   checkpoints described below;
 * - `catalogBuyerPricingService` (`DefaultCatalogBuyerPricingService` over
 *   `DefaultCatalogPricingService`), `catalogScopedProductService` and
 *   `salesCalculationService`, reading and pricing the seeded catalog rows.
 *
 * Stubbed or absent, and why that cannot hide a locking bug:
 * - `promotionsService`: a deterministic evaluator. `reserveCode`, `extendReservation` and
 *   `releaseCode` write and delete real `CodeReservation` rows on their own connection, as
 *   the promotions module does; `evaluate` grants one `ADD_FREE_ITEM` gift for every seeded
 *   gift code in its `codes` input, and one `CART_DISCOUNT` of the seeded percentage of the
 *   items' net and gross subtotals, rounded half up to cents, for every seeded order code. The rule-tree engine has its own tables and cache, and no
 *   cart lock depends on how it reaches its result: what the cart writes is decided by the
 *   `codes` the cart reads under its lock, which the stub records per call.
 * - `dataEngine`: a sink. It only receives CRUD/index side effects, which run after commit.
 * - `actionLogService`, `cache`, the event bus, `currencyPrecisionService`: unregistered.
 *   `CommandBus` skips audit logging and cache invalidation when they are absent,
 *   `emitCartEvent` logs instead of publishing, and the currency precision falls back to the
 *   ISO 4217 minor units. All but the last run after the write transaction commits.
 *
 * Checkpoints are the only orchestration. A test arms a named checkpoint; the next call that
 * reaches it signals `reached` and blocks until the test calls `release()`. They sit at real
 * call boundaries between production steps: around a command-bus dispatch, and on peer
 * service calls (`promotions.evaluate`, `promotions.reserveCode`). `promotions.evaluate`
 * runs inside every cart write transaction, after the cart lock is taken, which makes it
 * the in-transaction pause point.
 *
 * The cart lock is a try-lock (`pg_try_advisory_xact_lock`), so a contender never waits
 * inside PostgreSQL and never shows up in `pg_stat_activity`. Contention is observed from the
 * ORM query log instead: `waitForLockAttempts` counts the try-lock statements issued for a
 * cart's key. An attempt counted while another call holds the key is, by construction, an
 * attempt that was refused and is backing off.
 *
 * CA6 adds customer_groups and currencies: their entities are in the schema, and a context
 * opts into their real DI registrations with `customerGroups: true` (the production
 * lifetimes are what the approval-gate suites test); without it they stay unregistered.
 * CA9a adds acceptance helpers. CA2b adds optional per-context
 * registrations (`storeContextService`, `rbacService`, `actionLogService`; CA5 adds
 * `promotionCodeService`) and a trusted
 * `system` context built by `buildTrustedCommandContext`, for the `cart.create` trusted path.
 * CA8 registers the proposal commands and adds a trusted `user` context (`userContext`), a
 * product with variants, a second price kind and a feature-set `rbacService` stub.
 * CA7 registers `cart.approval.request` and adds the two foreign tables customer_groups reads
 * by SQL to judge a buyer (`customer_entities`, `customer_users`, minimal columns), a buyer
 * seed, a group's approval policy, and approval-row reads.
 *
 * Database: `OM_CART_PG_URL` names a throwaway database explicitly; otherwise, under
 * `OM_PG_INTEGRATION=1` (the `test:pg-integration` CI job), each suite starts its own
 * disposable Postgres container. The schema is refreshed on start, so never point
 * `OM_CART_PG_URL` at a development or shared database.
 */
import { randomUUID } from 'node:crypto'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  CommandBus,
  type CommandExecuteResult,
  type CommandExecutionOptions,
  type CommandLogMetadata,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CatalogOffer,
  CatalogOptionSchemaTemplate,
  CatalogPriceHistoryEntry,
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductPrice,
  CatalogProductTag,
  CatalogProductTagAssignment,
  CatalogProductUnitConversion,
  CatalogProductVariant,
  CatalogProductVariantRelation,
} from '@open-mercato/core/modules/catalog/data/entities'
import { DefaultCatalogPricingService } from '@open-mercato/core/modules/catalog/services/catalogPricingService'
import { DefaultCatalogBuyerPricingService } from '@open-mercato/core/modules/catalog/services/catalogBuyerPricingService'
import { DefaultCatalogScopedProductService } from '@open-mercato/core/modules/catalog/services/catalogScopedProductService'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import * as promotionEntities from '@open-mercato/promotions/modules/promotions/data/entities'
import type {
  CodeReservationResult,
  EvaluateInput,
  EvaluateResult,
  PromotionsService,
  ReserveCodeInput,
} from '@open-mercato/promotions/modules/promotions/lib/types'
import { Cart, CartIdempotencyKey, CartLine, CartMergeLog, CartPromotionApplication } from '../../../data/entities'
import type { ResolvedCartRouteContext } from '../../../lib/routeContext'
import { resolveCartLineMutationLockKeys } from '../../../lib/lineMutationLock'
import '../../cart'
import '../../lock'
import '../../promotions'
import '../../proposal'
import '../../approval'
// --- CA6: customer_groups + currencies (approval gate) ---------------------------------
import {
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
  CustomerPurchaseApproval,
} from '@open-mercato/customer-groups/modules/customer_groups/data/entities'
import type {
  CustomerGroupApprovalPolicy,
  CustomerPurchaseApprovalStatus,
} from '@open-mercato/customer-groups/modules/customer_groups/data/entities'
import { register as registerCustomerGroups } from '@open-mercato/customer-groups/modules/customer_groups/di'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { register as registerCurrencies } from '@open-mercato/core/modules/currencies/di'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
// --- end CA6 ----------------------------------------------------------------------------

const EXPLICIT_URL = process.env.OM_CART_PG_URL ?? ''

export const cartRacesRunAgainstPostgres = Boolean(EXPLICIT_URL) || process.env.OM_PG_INTEGRATION === '1'

export type TenantScope = { tenantId: string; organizationId: string }

export type CheckpointName = 'promotions.evaluate' | 'promotions.reserveCode' | `before:${string}` | `after:${string}`

export type ArmedCheckpoint = {
  /** Resolves once a call reaches the checkpoint (that call is now blocked). */
  reached: Promise<void>
  /** Lets the blocked call continue. */
  release: () => void
}

type PendingCheckpoint = { name: CheckpointName; signalReached: () => void; released: Promise<void>; release: () => void }

export class CheckpointRegistry {
  private readonly armed = new Map<CheckpointName, PendingCheckpoint[]>()
  private readonly issued: PendingCheckpoint[] = []

  arm(name: CheckpointName): ArmedCheckpoint {
    let signalReached: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending: PendingCheckpoint = { name, signalReached, released, release }
    const queue = this.armed.get(name) ?? []
    queue.push(pending)
    this.armed.set(name, queue)
    this.issued.push(pending)
    return { reached, release }
  }

  async pass(name: CheckpointName): Promise<void> {
    const next = this.armed.get(name)?.shift()
    if (!next) return
    next.signalReached()
    await next.released
  }

  /**
   * Teardown: releases every checkpoint this test armed (so a call a failed assertion left
   * blocked can finish and give its connection back) and returns the names of those that
   * were armed but never reached.
   */
  releaseAll(): CheckpointName[] {
    const unreached = Array.from(this.armed.values()).flatMap((queue) => queue.map((pending) => pending.name))
    for (const pending of this.issued) pending.release()
    this.issued.length = 0
    this.armed.clear()
    return unreached
  }
}

class CheckpointedCommandBus extends CommandBus {
  constructor(private readonly checkpoints: CheckpointRegistry) {
    super()
  }

  override async execute<TInput = unknown, TResult = unknown>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
  ): Promise<CommandExecuteResult<TResult>> {
    await this.checkpoints.pass(`before:${commandId}`)
    const outcome = await super.execute<TInput, TResult>(commandId, options)
    await this.checkpoints.pass(`after:${commandId}`)
    return outcome
  }
}

/** One `evaluate` call as the promotions stub saw it: the code ids it was given. */
export type RecordedEvaluation = { codeIds: string[] }

type SeededGiftCode = { codeId: string; promotionId: string; giftProductId: string; scope: TenantScope }

type SeededOrderCode = { codeId: string; promotionId: string; percent: number; scope: TenantScope }

type PromotionsStub = Pick<PromotionsService, 'evaluate' | 'reserveCode' | 'releaseCode' | 'extendReservation'>

const CODE_RESERVATION_TTL_MS = 30 * 60 * 1000

const dataEngineSink = {
  markOrmEntityChange: (): void => undefined,
  flushOrmEntityChanges: async (): Promise<void> => undefined,
  setCustomFields: async (): Promise<void> => undefined,
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

export type TrackedCall<T> = {
  isSettled: () => boolean
  settled: Promise<Settled<T>>
}

export function track<T>(promise: Promise<T>): TrackedCall<T> {
  let done = false
  const settled = promise.then(
    (value): Settled<T> => {
      done = true
      return { ok: true, value }
    },
    (error: unknown): Settled<T> => {
      done = true
      return { ok: false, error }
    },
  )
  return { isSettled: () => done, settled }
}

function describeOutcome(outcome: Settled<unknown>): string {
  if (outcome.ok) return 'succeeded'
  return isCrudHttpError(outcome.error)
    ? `failed with ${outcome.error.status} ${JSON.stringify(outcome.error.body)}`
    : `failed with ${String(outcome.error)}`
}

/** Waits for `checkpoint`, failing fast if `call` settles first (it can then never reach it). */
export async function reachedBy(checkpoint: ArmedCheckpoint, call: TrackedCall<unknown>): Promise<void> {
  const first = await Promise.race([checkpoint.reached.then(() => null), call.settled.then((outcome) => outcome)])
  if (first) throw new Error(`[internal] the call settled before reaching its checkpoint: it ${describeOutcome(first)}`)
}

export function expectFulfilled<T>(outcome: Settled<T>): T {
  if (!outcome.ok) throw new Error(`[internal] expected the command to succeed, it ${describeOutcome(outcome)}`)
  return outcome.value
}

export function expectHttpRejection(outcome: Settled<unknown>): { status: number; body: Record<string, unknown> } {
  if (outcome.ok) throw new Error('[internal] expected the command to be refused, it succeeded')
  if (!isCrudHttpError(outcome.error)) {
    throw new Error(`[internal] expected a CrudHttpError refusal, got: ${String(outcome.error)}`)
  }
  return { status: outcome.error.status, body: outcome.error.body ?? {} }
}

export type SeededProduct = {
  productId: string
  priceKindId: string
  /** min 1, max 4: net 10, gross 12, tax 20 %. */
  baseTierRowId: string
  /** min 5: net 9, gross 10.80, tax 20 %. */
  bulkTierRowId: string
}

/** A configurable product with `variantIds.length` active variants, each with its own price row. */
export type SeededVariantProduct = {
  productId: string
  priceKindId: string
  variantIds: string[]
  /** Per variant, in `variantIds` order: net `20 + index`, gross `(20 + index) * 1.2`. */
  variantPriceRowIds: string[]
}

/** A second price kind with one row for an existing product: net 8, gross 9.60, tax 20 %. */
export type SeededPriceKind = {
  priceKindId: string
  priceRowId: string
}

/** An `rbacService` stub granting the features in `features`, for every user and scope. */
export type FeatureSetRbacService = {
  service: { userHasAllFeatures: (subject: string, required: string[], scope: unknown) => Promise<boolean> }
  features: Set<string>
  calls: Array<{ subject: string; required: string[]; scope: unknown }>
}

export function createFeatureSetRbacService(features: string[] = []): FeatureSetRbacService {
  const granted = new Set(features)
  const calls: FeatureSetRbacService['calls'] = []
  return {
    features: granted,
    calls,
    service: {
      async userHasAllFeatures(subject: string, required: string[], scope: unknown) {
        calls.push({ subject, required, scope })
        return required.every((feature) => granted.has(feature))
      },
    },
  }
}

export type SeededCart = {
  cartId: string
  lineIds: string[]
  routeContext: ResolvedCartRouteContext
}

export type SeededGiftPromotion = {
  promotionId: string
  codeId: string
  codeString: string
  giftProductId: string
}

export type SeededOrderPromotion = {
  promotionId: string
  codeId: string
  codeString: string
}

function percentOfItems(items: EvaluateInput['items'], key: 'unitPriceNet' | 'unitPriceGross', percent: number): string {
  const base = items.reduce((sum, item) => sum + Number(item.quantity) * Number(item[key]), 0)
  const cents = Math.round((base * percent) / 100 * 100 + Number.EPSILON)
  return (-cents / 100).toFixed(2)
}

/** Optional per-context DI registrations; an omitted service stays unregistered. */
export type HarnessContextServices = {
  storeContextService?: unknown
  rbacService?: unknown
  actionLogService?: unknown
  promotionCodeService?: unknown
  /** CA6: registers the real customer_groups and currencies DI on this context's container. */
  customerGroups?: true
}

// --- CA6: approval-gate seed types --------------------------------------------------------
export type SeedGroupTermsInput = {
  approvalRequiredAbove: string | null
  termsCurrencyCode: string | null
  isDefault?: boolean
  customerIds?: string[]
  /** CA7: the group's approval policy; unset keeps the terms default. */
  approvalPolicy?: CustomerGroupApprovalPolicy
}

export type SeedApprovalInput = {
  cartId: string
  status: CustomerPurchaseApprovalStatus
  amount: string
  currencyCode: string
  customerId?: string
}
// --- end CA6 ----------------------------------------------------------------------------

// --- CA7: buyer identity seeds ------------------------------------------------------------
export type SeededBuyer = { customerId: string; customerIds: string[]; customerUserId: string; kind: 'company' | 'person' }
// --- end CA7 ----------------------------------------------------------------------------

export type TrustedHarnessContext = { ctx: CommandRuntimeContext; metadata: CommandLogMetadata }

/** One audit entry the command bus handed to `actionLogService.log`. */
export type RecordedActionLog = Record<string, unknown>

/** An `actionLogService` that records what the command bus logs and claims nothing. */
export function createRecordingActionLogService(): { service: unknown; entries: RecordedActionLog[] } {
  const entries: RecordedActionLog[] = []
  const service = {
    async log(input: RecordedActionLog) {
      const entry = { id: randomUUID(), ...input }
      entries.push(entry)
      return entry
    },
    async findByUndoToken() {
      return null
    },
    async findByOperationId() {
      return null
    },
    async claimForUndo() {
      return false
    },
    async releaseUndoClaim() {
      return false
    },
    async markUndone() {
      return null
    },
    async claimForRedo() {
      return false
    },
  }
  return { service, entries }
}

export type CartRaceHarness = {
  orm: MikroORM
  checkpoints: CheckpointRegistry
  /** Every `evaluate` call the promotions stub answered, in call order. */
  evaluations: RecordedEvaluation[]
  newTenant(): TenantScope
  requestContext(scope: TenantScope, services?: HarnessContextServices): CommandRuntimeContext
  /** A request-less `system` context (`buildTrustedCommandContext`) and its audit metadata. */
  systemContext(scope: TenantScope, reason: string, services?: HarnessContextServices): TrustedHarnessContext
  /** A request-less trusted `user` context (`buildTrustedCommandContext`); `userId` is a uuid. */
  userContext(scope: TenantScope, userId: string, services?: HarnessContextServices): TrustedHarnessContext
  run<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope): Promise<TResult>
  runInContext<TInput, TResult>(commandId: string, input: TInput, ctx: CommandRuntimeContext, metadata?: CommandLogMetadata): Promise<TResult>
  seedPricedProduct(scope: TenantScope): Promise<SeededProduct>
  /** A cart with one customer line per product, quantity 1, priced at the base tier. */
  seedBasketCart(scope: TenantScope, products: SeededProduct[], overrides?: Partial<Cart>): Promise<SeededCart>
  seedProductWithVariants(scope: TenantScope, count: number): Promise<SeededVariantProduct>
  seedSecondPriceKind(scope: TenantScope, product: SeededProduct): Promise<SeededPriceKind>
  /** A code-gated promotion whose benefit is one free unit of `giftProduct`. */
  seedGiftCodePromotion(scope: TenantScope, giftProduct: SeededProduct): Promise<SeededGiftPromotion>
  /** A code-gated promotion whose benefit is `percent` % off the whole cart (`CART_DISCOUNT`). */
  seedOrderPercentCodePromotion(scope: TenantScope, percent: number): Promise<SeededOrderPromotion>
  readCart(cartId: string): Promise<Cart>
  readActiveLines(cartId: string): Promise<CartLine[]>
  countApplications(cartId: string): Promise<number>
  countReservations(cartId: string): Promise<number>
  /** Try-lock statements issued so far for `cart:lines:<cartId>`, by every caller. */
  countLockAttempts(cartId: string): number
  /** Resolves once at least `atLeast` try-lock statements were issued for the cart's key, or once `unlessSettled` settles. */
  waitForLockAttempts(cartId: string, atLeast: number, unlessSettled: TrackedCall<unknown>): Promise<void>
  /** Holds `cart:lines:<cartId>` from a separate transaction until `release()`. */
  holdCartLock(cartId: string): Promise<{ release: () => Promise<void> }>
  // --- CA6: approval-gate seeds ------------------------------------------------------------
  /** A customer group with terms; members are `customerIds`, or it is the tenant default. */
  seedGroupTerms(scope: TenantScope, input: SeedGroupTermsInput): Promise<{ groupId: string }>
  /** The organization's base currency (D-R5-37 fallback of `termsCurrencyCode`). */
  seedBaseCurrency(scope: TenantScope, code: string): Promise<void>
  /** A `CustomerPurchaseApproval` row for the cart, written through its entity. */
  seedApproval(scope: TenantScope, input: SeedApprovalInput): Promise<string>
  setCartApprovalId(cartId: string, approvalId: string | null): Promise<void>
  // --- end CA6 ----------------------------------------------------------------------------
  // --- CA7: buyer identity and approval reads --------------------------------------------
  /** A live customer of `kind` and a customer user linked to it (a person buyer's user has no company). */
  seedBuyer(scope: TenantScope, kind?: 'company' | 'person'): Promise<SeededBuyer>
  /** Writes the buyer onto the cart row and its route context. */
  identifyCart(cart: SeededCart, buyer: SeededBuyer): Promise<void>
  readApproval(approvalId: string): Promise<CustomerPurchaseApproval | null>
  listApprovals(cartId: string): Promise<CustomerPurchaseApproval[]>
  // --- end CA7 ----------------------------------------------------------------------------
  /** Test teardown: releases armed checkpoints and held cart locks; returns never-reached checkpoints. */
  releaseAll(): Promise<CheckpointName[]>
  close(): Promise<void>
}

const CART_ENTITIES = [Cart, CartLine, CartPromotionApplication, CartIdempotencyKey, CartMergeLog]
const CATALOG_ENTITIES = [
  CatalogOptionSchemaTemplate,
  CatalogProduct,
  CatalogProductUnitConversion,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductTag,
  CatalogProductTagAssignment,
  CatalogOffer,
  CatalogProductVariant,
  CatalogProductVariantRelation,
  CatalogPriceKind,
  CatalogProductPrice,
  CatalogPriceHistoryEntry,
]

// --- CA6 ---------------------------------------------------------------------------------
const APPROVAL_GATE_ENTITIES = [
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
  CustomerPurchaseApproval,
  MoneyColumns,
  Currency,
]
// --- end CA6 ----------------------------------------------------------------------------

// --- CA7: the foreign tables customer_groups reads by SQL (creditIdentity.ts) --------------
async function createForeignBuyerTables(orm: MikroORM): Promise<void> {
  const em = orm.em.fork()
  await em.execute('drop table if exists customer_users')
  await em.execute('drop table if exists customer_entities')
  await em.execute(
    'create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text, deleted_at timestamptz null)',
  )
  await em.execute(
    'create table customer_users (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, customer_entity_id uuid null, deleted_at timestamptz null)',
  )
}
// --- end CA7 ----------------------------------------------------------------------------

const POLL_INTERVAL_MS = 10
const WAIT_TIMEOUT_MS = 10_000
const TRY_LOCK_STATEMENT = 'pg_try_advisory_xact_lock'

async function acquireDatabaseUrl(): Promise<{ url: string; release: () => Promise<void> }> {
  if (EXPLICIT_URL) return { url: EXPLICIT_URL, release: async () => undefined }
  const { GenericContainer, Wait } = await import('testcontainers')
  const container: StartedTestContainer = await new GenericContainer('postgres:16')
    .withEnvironment({ POSTGRES_USER: 'cart_race', POSTGRES_PASSWORD: 'cart_race', POSTGRES_DB: 'cart_race' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .withStartupTimeout(60_000)
    .start()
  return {
    url: `postgres://cart_race:cart_race@${container.getHost()}:${container.getMappedPort(5432)}/cart_race`,
    release: async () => {
      await container.stop()
    },
  }
}

export async function startCartRaceHarness(contextName: string): Promise<CartRaceHarness> {
  const database = await acquireDatabaseUrl()
  const queryLog: string[] = []
  const orm = await MikroORM.init({
    contextName,
    clientUrl: database.url,
    entities: [...CART_ENTITIES, ...CATALOG_ENTITIES, ...Object.values(promotionEntities), ...APPROVAL_GATE_ENTITIES],
    debug: ['query', 'query-params'],
    logger: (message: string) => {
      if (message.includes(TRY_LOCK_STATEMENT)) queryLog.push(message)
    },
    pool: { min: 0, max: 24 },
    driverOptions: { connectionTimeoutMillis: 5_000 },
  })
  await orm.schema.refresh()
  await createForeignBuyerTables(orm)

  const checkpoints = new CheckpointRegistry()
  const commandBus = new CheckpointedCommandBus(checkpoints)
  const pricing = new DefaultCatalogBuyerPricingService(new DefaultCatalogPricingService(null))
  const scopedProducts = new DefaultCatalogScopedProductService()
  const salesCalculation = new DefaultSalesCalculationService(null)
  const giftCodesByString = new Map<string, SeededGiftCode>()
  const giftCodesById = new Map<string, SeededGiftCode>()
  const orderCodesByString = new Map<string, SeededOrderCode>()
  const orderCodesById = new Map<string, SeededOrderCode>()
  const evaluations: RecordedEvaluation[] = []

  const promotions: PromotionsStub = {
    async reserveCode(input: ReserveCodeInput): Promise<CodeReservationResult> {
      await checkpoints.pass('promotions.reserveCode')
      const seeded = giftCodesByString.get(input.codeString) ?? orderCodesByString.get(input.codeString)
      if (!seeded) throw new Error('[internal] code_invalid')
      const em = orm.em.fork()
      const expiresAt = new Date(Date.now() + CODE_RESERVATION_TTL_MS)
      const existing = await em.findOne(promotionEntities.CodeReservation, { codeId: seeded.codeId, cartId: input.cartId })
      if (existing) {
        existing.expiresAt = expiresAt
      } else {
        em.persist(
          em.create(promotionEntities.CodeReservation, {
            ...seeded.scope,
            codeId: seeded.codeId,
            codeString: input.codeString,
            cartId: input.cartId,
            customerId: input.customerId,
            expiresAt,
          }),
        )
      }
      await em.flush()
      return { ok: true, codeId: seeded.codeId, type: 'static' }
    },
    async extendReservation(codeId: string, cartId: string): Promise<void> {
      await orm.em
        .fork()
        .nativeUpdate(promotionEntities.CodeReservation, { codeId, cartId }, { expiresAt: new Date(Date.now() + CODE_RESERVATION_TTL_MS) })
    },
    async releaseCode(codeId: string, cartId: string): Promise<void> {
      await orm.em.fork().nativeDelete(promotionEntities.CodeReservation, { codeId, cartId })
    },
    async evaluate(input: EvaluateInput): Promise<EvaluateResult> {
      const codeIds = (input.codes ?? []).map((code) => code.id)
      evaluations.push({ codeIds })
      await checkpoints.pass('promotions.evaluate')
      const orderDiscounts = codeIds
        .map((codeId) => orderCodesById.get(codeId))
        .filter((seeded): seeded is SeededOrderCode => !!seeded)
        .map((seeded) => ({
          promotionId: seeded.promotionId,
          promotionName: 'Order discount',
          effects: [
            {
              type: 'CART_DISCOUNT' as const,
              appliesTo: 'order' as const,
              currency: input.currency,
              label: { en: `${seeded.percent}% off` },
              amountNet: percentOfItems(input.items, 'unitPriceNet', seeded.percent),
              amountGross: percentOfItems(input.items, 'unitPriceGross', seeded.percent),
              basis: 'net' as const,
            },
          ],
        }))
      const gifts = codeIds
        .map((codeId) => giftCodesById.get(codeId))
        .filter((seeded): seeded is SeededGiftCode => !!seeded)
        .map((seeded) => ({
          promotionId: seeded.promotionId,
          promotionName: 'Free gift',
          effects: [
            {
              type: 'ADD_FREE_ITEM' as const,
              appliesTo: 'line' as const,
              currency: input.currency,
              label: { en: 'Free gift' },
              productId: seeded.giftProductId,
              variantId: null,
              quantity: 1,
              reason: 'FREE_PRODUCT' as const,
              promotionId: seeded.promotionId,
            },
          ],
        }))
      return { appliedPromotions: [...gifts, ...orderDiscounts] }
    },
  }

  function buildRequestContainer(services: HarnessContextServices = {}): AwilixContainer {
    const container = createContainer()
    container.register({
      em: asValue(orm.em.fork()),
      commandBus: asValue(commandBus),
      dataEngine: asValue(dataEngineSink),
      catalogBuyerPricingService: asValue(pricing),
      catalogScopedProductService: asValue(scopedProducts),
      salesCalculationService: asValue(salesCalculation),
      promotionsService: asValue(promotions),
    })
    if (services.storeContextService !== undefined) container.register({ storeContextService: asValue(services.storeContextService) })
    if (services.rbacService !== undefined) container.register({ rbacService: asValue(services.rbacService) })
    if (services.actionLogService !== undefined) container.register({ actionLogService: asValue(services.actionLogService) })
    if (services.promotionCodeService !== undefined) container.register({ promotionCodeService: asValue(services.promotionCodeService) })
    if (services.customerGroups) {
      registerCustomerGroups(container as Parameters<typeof registerCustomerGroups>[0])
      registerCurrencies(container as Parameters<typeof registerCurrencies>[0])
    }
    return container
  }

  function requestContext(scope: TenantScope, services?: HarnessContextServices): CommandRuntimeContext {
    return {
      container: buildRequestContainer(services),
      auth: { sub: 'cart-race-harness', tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    }
  }

  function systemContext(scope: TenantScope, reason: string, services?: HarnessContextServices): TrustedHarnessContext {
    const trusted = buildTrustedCommandContext({ ...scope, actorType: 'system', reason })
    return { ctx: { ...trusted.ctx, container: buildRequestContainer(services) }, metadata: trusted.auditMetadata }
  }

  function userContext(scope: TenantScope, userId: string, services?: HarnessContextServices): TrustedHarnessContext {
    const trusted = buildTrustedCommandContext({ ...scope, actorType: 'user', actorId: userId, reason: 'cart-race-harness.user' })
    return { ctx: { ...trusted.ctx, container: buildRequestContainer(services) }, metadata: trusted.auditMetadata }
  }

  const inFlightCalls = new Set<Promise<void>>()

  function run<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope): Promise<TResult> {
    return runInContext<TInput, TResult>(commandId, input, requestContext(scope))
  }

  function runInContext<TInput, TResult>(
    commandId: string,
    input: TInput,
    ctx: CommandRuntimeContext,
    metadata?: CommandLogMetadata,
  ): Promise<TResult> {
    const execution = commandBus
      .execute<TInput, TResult>(commandId, { input, ctx, ...(metadata ? { metadata } : {}) })
      .then(({ result }) => result)
    const settled = execution.then(
      () => undefined,
      () => undefined,
    )
    inFlightCalls.add(settled)
    void settled.then(() => inFlightCalls.delete(settled))
    return execution
  }

  // A failed assertion can leave a command mid-flight (a checkpoint or held lock is released
  // in teardown, and it then runs on). Closing the ORM under it would hang the pool, so
  // teardown waits for every call this harness started before it moves on. A call queued
  // behind a held cart lock can back off for up to its 15-second budget.
  async function drainInFlightCalls(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), 20_000)
    })
    const outcome = await Promise.race([Promise.all(Array.from(inFlightCalls)).then(() => 'drained' as const), deadline])
    if (timer) clearTimeout(timer)
    if (outcome === 'timed_out') {
      throw new Error(`[internal] ${inFlightCalls.size} cart command(s) still running after teardown released every checkpoint`)
    }
  }

  async function seedPricedProduct(scope: TenantScope): Promise<SeededProduct> {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const priceKind = em.create(CatalogPriceKind, {
      ...scope,
      code: `regular-${suffix}`,
      title: 'Regular',
      displayMode: 'including-tax',
      isPromotion: false,
      isActive: true,
    })
    const product = em.create(CatalogProduct, {
      ...scope,
      title: `Race product ${suffix}`,
      sku: `RACE-${suffix}`,
      productType: 'simple',
      isConfigurable: false,
      isActive: true,
    })
    em.persist([priceKind, product])
    await em.flush()
    const tier = (minQuantity: number, maxQuantity: number | null, net: string, gross: string) =>
      em.create(CatalogProductPrice, {
        ...scope,
        product,
        priceKind,
        kind: 'regular',
        currencyCode: 'USD',
        minQuantity,
        maxQuantity,
        unitPriceNet: net,
        unitPriceGross: gross,
        taxRate: '20.0000',
      })
    const baseTier = tier(1, 4, '10.0000', '12.0000')
    const bulkTier = tier(5, null, '9.0000', '10.8000')
    em.persist([baseTier, bulkTier])
    await em.flush()
    return { productId: product.id, priceKindId: priceKind.id, baseTierRowId: baseTier.id, bulkTierRowId: bulkTier.id }
  }

  function buildRouteContext(scope: TenantScope, storeId: string): ResolvedCartRouteContext {
    return {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      storeId,
      channel: 'storefront',
      assortmentScope: null,
      buyerDigest: 'cart-race-digest',
      customerId: null,
      customerIds: [],
      customerGroupIds: [],
      customerUserId: null,
      currencyCode: 'USD',
      locale: 'en-US',
      taxMode: 'gross',
      salesChannelId: null,
      priceKindId: null,
    }
  }

  async function seedProductWithVariants(scope: TenantScope, count: number): Promise<SeededVariantProduct> {
    const em = orm.em.fork()
    const suffix = randomUUID().slice(0, 8)
    const priceKind = em.create(CatalogPriceKind, {
      ...scope,
      code: `variant-regular-${suffix}`,
      title: 'Regular',
      displayMode: 'including-tax',
      isPromotion: false,
      isActive: true,
    })
    const product = em.create(CatalogProduct, {
      ...scope,
      title: `Variant product ${suffix}`,
      sku: `VAR-${suffix}`,
      productType: 'configurable',
      isConfigurable: true,
      isActive: true,
    })
    em.persist([priceKind, product])
    await em.flush()
    const variants = Array.from({ length: count }, (_, index) =>
      em.create(CatalogProductVariant, { ...scope, product, name: `Variant ${index + 1}`, sku: `VAR-${suffix}-${index + 1}`, isActive: true }),
    )
    em.persist(variants)
    await em.flush()
    const rows = variants.map((variant, index) =>
      em.create(CatalogProductPrice, {
        ...scope,
        product,
        variant,
        priceKind,
        kind: 'regular',
        currencyCode: 'USD',
        minQuantity: 1,
        maxQuantity: null,
        unitPriceNet: `${20 + index}.0000`,
        unitPriceGross: ((20 + index) * 1.2).toFixed(4),
        taxRate: '20.0000',
      }),
    )
    em.persist(rows)
    await em.flush()
    return {
      productId: product.id,
      priceKindId: priceKind.id,
      variantIds: variants.map((variant) => variant.id),
      variantPriceRowIds: rows.map((row) => row.id),
    }
  }

  async function seedSecondPriceKind(scope: TenantScope, seeded: SeededProduct): Promise<SeededPriceKind> {
    const em = orm.em.fork()
    const priceKind = em.create(CatalogPriceKind, {
      ...scope,
      code: `buyer-${randomUUID().slice(0, 8)}`,
      title: 'Buyer',
      displayMode: 'including-tax',
      isPromotion: false,
      isActive: true,
    })
    em.persist(priceKind)
    await em.flush()
    const row = em.create(CatalogProductPrice, {
      ...scope,
      product: em.getReference(CatalogProduct, seeded.productId),
      priceKind,
      kind: 'regular',
      currencyCode: 'USD',
      minQuantity: 1,
      maxQuantity: null,
      unitPriceNet: '8.0000',
      unitPriceGross: '9.6000',
      taxRate: '20.0000',
    })
    em.persist(row)
    await em.flush()
    return { priceKindId: priceKind.id, priceRowId: row.id }
  }

  async function seedBasketCart(scope: TenantScope, products: SeededProduct[], overrides: Partial<Cart> = {}): Promise<SeededCart> {
    const em = orm.em.fork()
    const now = new Date()
    const storeId = randomUUID()
    const cart = em.create(Cart, {
      ...scope,
      tokenHash: randomUUID(),
      storeId,
      kind: 'basket',
      channel: 'storefront',
      status: 'active',
      currencyCode: 'USD',
      locale: 'en-US',
      taxMode: 'gross',
      buyerDigest: 'cart-race-digest',
      totals: {},
      totalsComputedAt: now,
      lastActivityAt: now,
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      ...overrides,
    })
    em.persist(cart)
    await em.flush()
    const lines = products.map((product, index) =>
      em.create(CartLine, {
        ...scope,
        cartId: cart.id,
        lineNumber: index + 1,
        productId: product.productId,
        name: `Race product line ${index + 1}`,
        quantity: '1',
        unitPriceNet: '10.0000',
        unitPriceGross: '12.0000',
        taxRate: '20.0000',
        priceKindId: product.priceKindId,
        priceRowId: product.baseTierRowId,
        priceTierMinQuantity: 1,
        pricedAt: now,
        lineTotals: {},
        origin: 'customer',
        addedByActorType: 'buyer',
      }),
    )
    em.persist(lines)
    await em.flush()
    return { cartId: cart.id, lineIds: lines.map((line) => line.id), routeContext: buildRouteContext(scope, storeId) }
  }

  async function seedGiftCodePromotion(scope: TenantScope, giftProduct: SeededProduct): Promise<SeededGiftPromotion> {
    const em = orm.em.fork()
    const codeString = `GIFT-${randomUUID().slice(0, 8).toUpperCase()}`
    const promotion = em.create(promotionEntities.Promotion, { ...scope, name: `Gift ${codeString}`, order: 0, active: true })
    const code = em.create(promotionEntities.Code, {
      ...scope,
      name: codeString,
      type: 'static',
      code: codeString,
      usage: 'unlimited',
    })
    em.persist([promotion, code])
    await em.flush()
    const group = em.create(promotionEntities.RuleGroup, { ...scope, promotionId: promotion.id, operator: 'and' })
    em.persist(group)
    await em.flush()
    em.persist(
      em.create(promotionEntities.Rule, {
        ...scope,
        promotionId: promotion.id,
        ruleGroupId: group.id,
        ruleType: 'code',
        config: { codeId: code.id },
      }),
    )
    await em.flush()
    const seeded: SeededGiftCode = { codeId: code.id, promotionId: promotion.id, giftProductId: giftProduct.productId, scope }
    giftCodesByString.set(codeString, seeded)
    giftCodesById.set(code.id, seeded)
    return { promotionId: promotion.id, codeId: code.id, codeString, giftProductId: giftProduct.productId }
  }

  async function seedOrderPercentCodePromotion(scope: TenantScope, percent: number): Promise<SeededOrderPromotion> {
    const em = orm.em.fork()
    const codeString = `ORDER-${randomUUID().slice(0, 8).toUpperCase()}`
    const promotion = em.create(promotionEntities.Promotion, { ...scope, name: `Order ${codeString}`, order: 0, active: true })
    const code = em.create(promotionEntities.Code, { ...scope, name: codeString, type: 'static', code: codeString, usage: 'unlimited' })
    em.persist([promotion, code])
    await em.flush()
    const group = em.create(promotionEntities.RuleGroup, { ...scope, promotionId: promotion.id, operator: 'and' })
    em.persist(group)
    await em.flush()
    em.persist(
      em.create(promotionEntities.Rule, { ...scope, promotionId: promotion.id, ruleGroupId: group.id, ruleType: 'code', config: { codeId: code.id } }),
    )
    await em.flush()
    const seeded: SeededOrderCode = { codeId: code.id, promotionId: promotion.id, percent, scope }
    orderCodesByString.set(codeString, seeded)
    orderCodesById.set(code.id, seeded)
    return { promotionId: promotion.id, codeId: code.id, codeString }
  }

  // --- CA6: approval-gate seeds ------------------------------------------------------------
  let groupPriority = 0

  async function seedGroupTerms(scope: TenantScope, input: SeedGroupTermsInput): Promise<{ groupId: string }> {
    const em = orm.em.fork()
    groupPriority += 1
    const group = em.create(CustomerGroup, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      code: `group-${randomUUID().slice(0, 8)}`,
      name: 'Approval group',
      kind: 'b2b',
      priority: groupPriority,
      isDefault: input.isDefault ?? false,
      isActive: true,
    })
    em.persist(group)
    await em.flush()
    em.persist(
      em.create(CustomerGroupTerms, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        groupId: group.id,
        approvalRequiredAbove: input.approvalRequiredAbove,
        termsCurrencyCode: input.termsCurrencyCode,
        ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
      }),
    )
    for (const customerId of input.customerIds ?? []) {
      em.persist(
        em.create(CustomerGroupMembership, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          groupId: group.id,
          customerId,
          source: 'manual',
        }),
      )
    }
    await em.flush()
    return { groupId: group.id }
  }

  async function seedBaseCurrency(scope: TenantScope, code: string): Promise<void> {
    const em = orm.em.fork()
    em.persist(em.create(Currency, { ...scope, code, name: code, decimalPlaces: 2, isBase: true, isActive: true }))
    await em.flush()
  }

  async function seedApproval(scope: TenantScope, input: SeedApprovalInput): Promise<string> {
    const em = orm.em.fork()
    const buyerDecision = input.status === 'approved' || input.status === 'rejected' ? input.status : 'pending'
    const decided = buyerDecision !== 'pending'
    const approval = em.create(CustomerPurchaseApproval, {
      ...scope,
      customerId: input.customerId ?? randomUUID(),
      requestedByActorType: 'customer_user',
      requestedByActorId: randomUUID(),
      subjectType: 'cart',
      subjectId: input.cartId,
      amountGross: Object.assign(new MoneyColumns(), {
        amount: input.amount,
        currencyCode: input.currencyCode,
        currencyDecimalPlaces: 2,
      }),
      approvalPolicy: 'buyer',
      status: input.status,
      buyerDecision,
      merchantDecision: 'not_required',
      decidedAt: decided ? new Date() : null,
      expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    })
    em.persist(approval)
    await em.flush()
    return approval.id
  }

  async function setCartApprovalId(cartId: string, approvalId: string | null): Promise<void> {
    await orm.em.fork().nativeUpdate(Cart, { id: cartId }, { approvalId })
  }
  // --- end CA6 ----------------------------------------------------------------------------

  // --- CA7: buyer identity and approval reads --------------------------------------------
  async function seedBuyer(scope: TenantScope, kind: 'company' | 'person' = 'company'): Promise<SeededBuyer> {
    const customerId = randomUUID()
    const customerUserId = randomUUID()
    const em = orm.em.fork()
    await em.execute('insert into customer_entities (id, tenant_id, organization_id, kind) values (?, ?, ?, ?)', [
      customerId,
      scope.tenantId,
      scope.organizationId,
      kind,
    ])
    await em.execute('insert into customer_users (id, tenant_id, organization_id, customer_entity_id) values (?, ?, ?, ?)', [
      customerUserId,
      scope.tenantId,
      scope.organizationId,
      kind === 'company' ? customerId : null,
    ])
    return { customerId, customerIds: [customerId], customerUserId, kind }
  }

  async function identifyCart(cart: SeededCart, buyer: SeededBuyer): Promise<void> {
    const identity = { customerId: buyer.customerId, customerIds: buyer.customerIds, customerUserId: buyer.customerUserId }
    await orm.em.fork().nativeUpdate(Cart, { id: cart.cartId }, identity)
    cart.routeContext = { ...cart.routeContext, ...identity }
  }

  async function readApproval(approvalId: string): Promise<CustomerPurchaseApproval | null> {
    return orm.em.fork().findOne(CustomerPurchaseApproval, { id: approvalId })
  }

  async function listApprovals(cartId: string): Promise<CustomerPurchaseApproval[]> {
    return orm.em.fork().find(CustomerPurchaseApproval, { subjectType: 'cart', subjectId: cartId }, { orderBy: { createdAt: 'asc' } })
  }
  // --- end CA7 ----------------------------------------------------------------------------

  async function readCart(cartId: string): Promise<Cart> {
    return orm.em.fork().findOneOrFail(Cart, { id: cartId })
  }

  async function readActiveLines(cartId: string): Promise<CartLine[]> {
    return orm.em.fork().find(CartLine, { cartId, deletedAt: null }, { orderBy: { lineNumber: 'asc' } })
  }

  async function countApplications(cartId: string): Promise<number> {
    return orm.em.fork().count(CartPromotionApplication, { cartId })
  }

  async function countReservations(cartId: string): Promise<number> {
    return orm.em.fork().count(promotionEntities.CodeReservation, { cartId })
  }

  function countLockAttempts(cartId: string): number {
    const [key] = resolveCartLineMutationLockKeys(cartId)
    return queryLog.filter((message) => message.includes(key)).length
  }

  async function waitForLockAttempts(cartId: string, atLeast: number, unlessSettled: TrackedCall<unknown>): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (unlessSettled.isSettled()) return
      if (countLockAttempts(cartId) >= atLeast) return
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(`[internal] timed out waiting for ${atLeast} cart lock attempt(s) on ${cartId}`)
  }

  const heldCartLocks = new Set<() => Promise<void>>()

  async function holdCartLock(cartId: string): Promise<{ release: () => Promise<void> }> {
    const [key] = resolveCartLineMutationLockKeys(cartId)
    let signalAcquired: () => void = () => undefined
    let signalRelease: () => void = () => undefined
    const acquired = new Promise<void>((resolve) => {
      signalAcquired = resolve
    })
    const releaseRequested = new Promise<void>((resolve) => {
      signalRelease = resolve
    })
    const holding = orm.em.fork().transactional(async (trx) => {
      await trx.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [key])
      signalAcquired()
      await releaseRequested
    })
    await Promise.race([acquired, holding])
    const release = async (): Promise<void> => {
      heldCartLocks.delete(release)
      signalRelease()
      await holding
    }
    heldCartLocks.add(release)
    return { release }
  }

  async function releaseHeldCartLocks(): Promise<void> {
    for (const release of Array.from(heldCartLocks)) await release()
  }

  return {
    orm,
    checkpoints,
    evaluations,
    newTenant: () => ({ tenantId: randomUUID(), organizationId: randomUUID() }),
    requestContext,
    systemContext,
    userContext,
    run,
    runInContext,
    seedPricedProduct,
    seedBasketCart,
    seedProductWithVariants,
    seedSecondPriceKind,
    seedGiftCodePromotion,
    seedOrderPercentCodePromotion,
    readCart,
    readActiveLines,
    countApplications,
    countReservations,
    countLockAttempts,
    waitForLockAttempts,
    holdCartLock,
    seedGroupTerms,
    seedBaseCurrency,
    seedApproval,
    setCartApprovalId,
    seedBuyer,
    identifyCart,
    readApproval,
    listApprovals,
    releaseAll: async () => {
      const unreached = checkpoints.releaseAll()
      await releaseHeldCartLocks()
      await drainInFlightCalls()
      return unreached
    },
    close: async () => {
      try {
        checkpoints.releaseAll()
        await releaseHeldCartLocks()
        await drainInFlightCalls()
        await orm.close(true)
      } finally {
        await database.release()
      }
    },
  }
}
