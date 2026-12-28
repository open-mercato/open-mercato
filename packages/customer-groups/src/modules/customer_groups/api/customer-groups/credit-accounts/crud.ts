import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, badRequest } from '@open-mercato/shared/lib/crud/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  fitsCurrencyPrecision,
  moneySnapshotSchema,
  resolveMoney,
  restoreMoney,
  serializeMoney,
  snapshotMoney,
  type Money,
  type MoneyInput,
  type MoneySnapshot,
} from '@open-mercato/shared/lib/money'
import { E } from '#generated/entities.ids.generated'
import { CustomerCreditAccount } from '../../../data/entities'
import {
  creditAccountHoldReasonRequiredWhenOnHold,
  creditLimitInputSchema,
  customerCreditAccountCreateRequestBaseSchema,
  customerCreditAccountListQuerySchema,
  type CustomerCreditAccountListQuery,
} from '../../../data/validators'
import { findCustomerInScope } from '../../../lib/customerScope'
import { clearCreateConflictRecheck, registerCreateConflictRecheck } from '../../../lib/createConflictRecheck'
import { CREDIT_ACCOUNT_UPDATE_COMMAND_ID, invalidAmountError } from '../../../commands/creditAccounts'
import type { CustomerCreditService } from '../../../services/customerCreditService'

// Staff credit-account admin surface (spec §9). Same module convention as `../crud.ts`
// and `memberships/crud.ts`: one shared `makeCrudRoute` instance, no `[id]` segment — the
// id travels in the query string (list/detail) or the body (PUT). There is no delete
// route (§9); limit and hold changes run the audited `customer_groups.credit_account.update`
// command (D-R5-CG6). Every amount on the wire is a `MoneyInput` (RL-13, §5.5).

export const CREDIT_ACCOUNT_EXISTS_CODE = 'credit_account_exists'
export const CREDIT_CURRENCY_UNSUPPORTED_CODE = 'credit_currency_unsupported'
const CREDIT_ACCOUNT_DECIMAL_PLACES = 2

export const customerCreditAccountRouteMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.credit.view'] },
  POST: { requireAuth: true, requireFeatures: ['customer_groups.credit.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customer_groups.credit.manage'] },
}

// The factory parses the body with this schema before any hook runs, so the limit is
// accepted as an opaque value here and validated by `beforeCreate`, which can then answer
// `400 invalid_amount` instead of a generic validation error. Every other field keeps the
// strict request schema from `data/validators.ts`.
const customerCreditAccountCreateTransportSchema = customerCreditAccountCreateRequestBaseSchema
  .extend({
    creditLimit: z.unknown().refine((value) => value !== undefined, { message: 'creditLimit is required' }),
  })
  .strict()
  .refine(creditAccountHoldReasonRequiredWhenOnHold, {
    message: 'holdReason is required when isOnHold is true',
    path: ['holdReason'],
  })

type CustomerCreditAccountCreateTransport = z.infer<typeof customerCreditAccountCreateTransportSchema>

const customerCreditAccountUpdateTransportSchema = z.object({ id: z.string().uuid() }).passthrough()

type CustomerCreditAccountUpdateTransport = z.infer<typeof customerCreditAccountUpdateTransportSchema>

type Translate = (key: string, fallback?: string) => string

const uuidSchema = z.string().uuid()
function actorUserIdFromContext(ctx: CrudCtx): string | null {
  const auth = ctx.auth
  if (!auth || auth.isApiKey) return null
  return uuidSchema.safeParse(auth.sub).success ? auth.sub : null
}

function creditAccountExistsError(translate: Translate): CrudHttpError {
  return new CrudHttpError(409, {
    error: translate(
      'customer_groups.errors.credit_account_exists',
      'A credit account already exists for this customer and currency.',
    ),
    code: CREDIT_ACCOUNT_EXISTS_CODE,
  })
}

function creditCurrencyUnsupportedError(translate: Translate): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate(
      'customer_groups.errors.credit_currency_unsupported',
      'Credit accounts need an active currency with two decimal places.',
    ),
    code: CREDIT_CURRENCY_UNSUPPORTED_CODE,
  })
}

function isCurrencyNotResolvedError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'CurrencyNotResolvedError'
}

// The organization `makeCrudRoute` writes onto the new row (`orm.orgField`): the
// caller's selected organization, falling back to their home organization only when
// allowed by the resolved organization scope.
function createTargetOrganizationId(ctx: CrudCtx): string | null {
  if (ctx.organizationScope) {
    return resolveSingleOrganizationIdOrDeny(
      {
        ...ctx.organizationScope,
        selectedId: ctx.organizationScope.selectedId ?? ctx.selectedOrganizationId ?? null,
      },
      ctx.auth,
    )
  }
  return ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
}

// §5.4: the account's organization is the customer's organization. The factory writes the
// caller's target organization, so the customer must live in exactly that organization;
// one outside it reads as "does not exist", so nothing leaks across organizations.
async function assertCreditAccountCustomerInTargetOrganization(
  em: EntityManager,
  ctx: CrudCtx,
  customerId: string,
  translate: Translate,
): Promise<{ tenantId: string; organizationId: string }> {
  const tenantId = ctx.auth?.tenantId ?? null
  const organizationId = createTargetOrganizationId(ctx)
  const customer = tenantId && organizationId
    ? await findCustomerInScope(em, customerId, { tenantId, organizationIds: [organizationId] })
    : null
  if (customer && tenantId && organizationId) return { tenantId, organizationId }
  throw badRequest(
    translate(
      'customer_groups.errors.creditAccountCustomerNotFound',
      'The selected customer does not exist in this organization.',
    ),
  )
}

// The partial unique index is the real guard; this pre-check turns the sequential duplicate
// into a translated `409 credit_account_exists`, and `withCreateConflictRecheck` in
// `route.ts` re-runs it when a concurrent insert lost the race and the factory answered 500.
async function assertCreditAccountUnique(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  customerId: string,
  currencyCode: string,
  translate: Translate,
): Promise<void> {
  const existing = await em.count(CustomerCreditAccount, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    customerId,
    currencyCode,
    deletedAt: null,
  })
  if (existing > 0) throw creditAccountExistsError(translate)
}

// §5.5 staff-route boundary rule for account create: the request `MoneyInput` is resolved in
// the target organization, which proves the currency is active (D-R5-CG5). Client input is
// refused, never rounded.
export async function resolveCreditLimitForCreate(
  ctx: CrudCtx,
  scope: { tenantId: string; organizationId: string },
  rawLimit: unknown,
  translate: Translate,
): Promise<Money> {
  const limitInput = creditLimitInputSchema.safeParse(rawLimit)
  if (!limitInput.success) throw invalidAmountError(translate)
  let limit: Money
  try {
    limit = await resolveMoney(ctx.container, scope, limitInput.data)
  } catch (err) {
    if (isCurrencyNotResolvedError(err)) throw creditCurrencyUnsupportedError(translate)
    throw err
  }
  if (limit.currency.decimalPlaces !== CREDIT_ACCOUNT_DECIMAL_PLACES) throw creditCurrencyUnsupportedError(translate)
  if (!fitsCurrencyPrecision(limit)) throw invalidAmountError(translate)
  return limit
}

function resolvedCreditLimit(input: CustomerCreditAccountCreateTransport): Money {
  const snapshot = moneySnapshotSchema.safeParse(input.creditLimit)
  if (!snapshot.success) throw new Error('[internal] credit limit was not resolved before create')
  return restoreMoney(snapshot.data)
}

export function toCustomerCreditAccountEntityData(
  input: CustomerCreditAccountCreateTransport,
  actorUserId: string | null,
): Record<string, unknown> {
  const creditLimit = resolvedCreditLimit(input)
  const isOnHold = input.isOnHold ?? false
  return {
    customerId: input.customerId,
    currencyCode: creditLimit.currency.code,
    creditLimit: moneyToColumns(creditLimit),
    isOnHold,
    holdReason: isOnHold ? input.holdReason ?? null : null,
    updatedByUserId: actorUserId,
  }
}

export function serializeCreatedCreditAccount(entity: CustomerCreditAccount) {
  return {
    id: entity.id,
    organizationId: entity.organizationId,
    customerId: entity.customerId,
    currencyCode: entity.currencyCode,
    creditLimit: serializeMoney(moneyFromColumns(entity.creditLimit)),
    isOnHold: entity.isOnHold,
    updatedAt: entity.updatedAt instanceof Date ? entity.updatedAt.toISOString() : null,
  }
}

function readCreditLimitColumns(row: Record<string, unknown>): MoneyInput | null {
  const decimalPlaces = Number(row.credit_limit_currency_decimal_places)
  const snapshot = moneySnapshotSchema.safeParse({
    amount: row.credit_limit_amount === null || row.credit_limit_amount === undefined ? undefined : String(row.credit_limit_amount),
    currencyCode: row.credit_limit_currency_code,
    currencyDecimalPlaces: Number.isInteger(decimalPlaces) ? decimalPlaces : undefined,
  })
  return snapshot.success ? serializeMoney(restoreMoney(snapshot.data)) : null
}

// List and detail rows keep the module's snake_case stored columns and replace the three
// raw `credit_limit_*` columns with the `creditLimit` MoneyInput (§9 "Money on the wire").
export function transformCreditAccountListItem(item: Record<string, unknown>): Record<string, unknown> {
  const {
    credit_limit_amount: _amount,
    credit_limit_currency_code: _currencyCode,
    credit_limit_currency_decimal_places: _decimalPlaces,
    ...rest
  } = item
  return { ...rest, creditLimit: readCreditLimitColumns(item) }
}

// Exposure and available are never stored (§5.5). They come from the account's own ledger
// through `getAccountExposures`, never from `checkCredit`, which answers `not_permitted` when
// the group's current terms disallow purchase on account. One call per distinct organization
// on the page, no per-row ledger scan. Rows the scope cannot see get `null`; values are never
// clamped (D-R5-CG3: exposure may be negative and available may exceed the limit).
export async function attachCreditAccountExposures(
  items: unknown[],
  tenantId: string,
  creditService: CustomerCreditService,
): Promise<void> {
  const byOrganization = new Map<string, Array<{ row: Record<string, unknown>; creditAccountId: string }>>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    row.exposure = null
    row.available = null
    const creditAccountId = typeof row.id === 'string' ? row.id : null
    const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
    if (!creditAccountId || !organizationId) continue
    const bucket = byOrganization.get(organizationId) ?? []
    bucket.push({ row, creditAccountId })
    byOrganization.set(organizationId, bucket)
  }
  for (const [organizationId, entries] of byOrganization) {
    const exposures = await creditService.getAccountExposures({
      scope: { tenantId, organizationId },
      creditAccountIds: entries.map((entry) => entry.creditAccountId),
    })
    for (const { row, creditAccountId } of entries) {
      const view = exposures.get(creditAccountId)
      row.exposure = view ? serializeMoney(view.exposure) : null
      row.available = view?.available ? serializeMoney(view.available) : null
    }
  }
}

const customerCreditAccountListFields = [
  'id',
  'organization_id',
  'tenant_id',
  'customer_id',
  'currency_code',
  'credit_limit_amount',
  'credit_limit_currency_code',
  'credit_limit_currency_decimal_places',
  'is_on_hold',
  'hold_reason',
  'updated_by_user_id',
  'created_at',
  'updated_at',
]

export const customerCreditAccountCrud = makeCrudRoute<
  CustomerCreditAccountCreateTransport,
  CustomerCreditAccountUpdateTransport,
  CustomerCreditAccountListQuery
>({
  metadata: customerCreditAccountRouteMetadata,
  orm: {
    entity: CustomerCreditAccount,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.customer_groups.customer_credit_account },
  list: {
    schema: customerCreditAccountListQuerySchema,
    // `hold_reason` is encrypted; the query engine decrypts listed rows when `entityId` is set.
    entityId: E.customer_groups.customer_credit_account,
    fields: customerCreditAccountListFields,
    sortFieldMap: {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      creditLimit: 'credit_limit_amount',
      currencyCode: 'currency_code',
    },
    buildFilters: (query) => {
      const filters: Record<string, unknown> = {}
      if (query.id) filters.id = { $eq: query.id }
      if (query.customerId) filters.customer_id = { $eq: query.customerId }
      if (query.currencyCode) filters.currency_code = { $eq: query.currencyCode }
      const isOnHold = parseBooleanToken(query.isOnHold)
      if (isOnHold !== null) filters.is_on_hold = { $eq: isOnHold }
      return filters
    },
    transformItem: (item: Record<string, unknown>) => transformCreditAccountListItem(item),
  },
  create: {
    schema: customerCreditAccountCreateTransportSchema,
    mapToEntity: (input, ctx) => toCustomerCreditAccountEntityData(input, actorUserIdFromContext(ctx)),
    response: (entity) => serializeCreatedCreditAccount(entity as CustomerCreditAccount),
  },
  actions: {
    update: {
      commandId: CREDIT_ACCOUNT_UPDATE_COMMAND_ID,
      schema: customerCreditAccountUpdateTransportSchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    beforeCreate: async (parsed, ctx) => {
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const { translate } = await resolveTranslations()
      const scope = await assertCreditAccountCustomerInTargetOrganization(em, ctx, parsed.customerId, translate)
      const creditLimit = await resolveCreditLimitForCreate(ctx, scope, parsed.creditLimit, translate)
      const currencyCode = creditLimit.currency.code
      await assertCreditAccountUnique(em, scope, parsed.customerId, currencyCode, translate)
      registerCreateConflictRecheck(ctx.request, () =>
        assertCreditAccountUnique(
          (ctx.container.resolve('em') as EntityManager).fork(),
          scope,
          parsed.customerId,
          currencyCode,
          translate,
        ),
      )
      const resolvedLimit: MoneySnapshot = snapshotMoney(creditLimit)
      return { ...parsed, creditLimit: resolvedLimit }
    },
    afterCreate: async (_entity, ctx) => {
      clearCreateConflictRecheck(ctx.request)
    },
    afterList: async (res, ctx) => {
      const payload = res as { items?: unknown[] }
      const items = Array.isArray(payload.items) ? payload.items : []
      if (!items.length) return
      const tenantId = ctx.auth?.tenantId ?? null
      if (!tenantId) return
      const creditService = ctx.container.resolve('customerCreditService') as CustomerCreditService
      await attachCreditAccountExposures(items, tenantId, creditService)
    },
  },
})
