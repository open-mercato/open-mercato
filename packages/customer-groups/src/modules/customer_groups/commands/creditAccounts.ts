import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getTransactionLifetime, onTransactionLifetimeComplete, registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { canonicalizeResourceTag, invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLockWithGuards,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createMoney, fitsCurrencyPrecision, restoreMoney, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import { E } from '#generated/entities.ids.generated'
import { CustomerCreditAccount } from '../data/entities'
import { creditLimitInputSchema, customerCreditAccountUpdateRequestSchema } from '../data/validators'
import {
  creditAccountNotFound,
  creditAccountScopeFromContext,
  findCreditAccountInScope,
} from '../lib/creditAccountScope'

export const CREDIT_ACCOUNT_UPDATE_COMMAND_ID = 'customer_groups.credit_account.update'

export const CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND = 'customer_groups.credit_account'

// The resource kind `makeCrudRoute` derives from the update command id: the CRUD cache
// tags, the optimistic-lock resource and the record_locks guard all use it.
export const CREDIT_ACCOUNT_RESOURCE_KIND =
  canonicalizeResourceTag(CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND) ?? CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND

export const INVALID_AMOUNT_CODE = 'invalid_amount'

const creditAccountIndexer: CrudIndexerConfig<CustomerCreditAccount> = {
  entityType: E.customer_groups.customer_credit_account,
}

const creditAccountUpdateCommandSchema = customerCreditAccountUpdateRequestSchema.extend({
  creditLimit: z.unknown().optional(),
})

export type CreditAccountUpdateCommandInput = z.input<typeof creditAccountUpdateCommandSchema>

export type CreditAccountSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  customerId: string
  currencyCode: string
  creditLimit: MoneySnapshot
  isOnHold: boolean
  holdReason: string | null
  updatedByUserId: string | null
  updatedAt: string
}

type CreditAccountUndoPayload = {
  before?: CreditAccountSnapshot | null
  after?: CreditAccountSnapshot | null
}

type Translate = (key: string, fallback?: string) => string

const uuidSchema = z.string().uuid()

export function actorUserIdFromContext(ctx: CommandRuntimeContext): string | null {
  const auth = ctx.auth
  if (!auth || auth.isApiKey) return null
  return uuidSchema.safeParse(auth.sub).success ? auth.sub : null
}

function hasOwn(input: unknown, key: string): boolean {
  return !!input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, key)
}

export function invalidAmountError(translate: Translate): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate(
      'customer_groups.errors.invalid_amount',
      'Enter a valid amount in the account\'s currency, with no more decimal places than the currency allows. A credit limit cannot be negative and an adjustment cannot be zero.',
    ),
    code: INVALID_AMOUNT_CODE,
  })
}

function holdReasonRequiredError(translate: Translate): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate(
      'customer_groups.errors.creditHoldReasonRequired',
      'A hold reason is required while the account is on hold.',
    ),
  })
}

export function snapshotCreditAccount(account: CustomerCreditAccount): CreditAccountSnapshot {
  return {
    id: account.id,
    organizationId: account.organizationId,
    tenantId: account.tenantId,
    customerId: account.customerId,
    currencyCode: account.currencyCode,
    creditLimit: {
      amount: account.creditLimit.amount,
      currencyCode: account.creditLimit.currencyCode,
      currencyDecimalPlaces: account.creditLimit.currencyDecimalPlaces,
    },
    isOnHold: account.isOnHold,
    holdReason: account.holdReason ?? null,
    updatedByUserId: account.updatedByUserId ?? null,
    updatedAt: account.updatedAt.toISOString(),
  }
}

async function loadSnapshotInScope(
  ctx: CommandRuntimeContext,
  id: string,
): Promise<CreditAccountSnapshot | null> {
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
  const account = await findCreditAccountInScope(
    em, id, creditAccountScopeFromContext(ctx),
    ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
  )
  return account ? snapshotCreditAccount(account) : null
}

async function invalidateCreditAccountCache(
  ctx: CommandRuntimeContext,
  account: CustomerCreditAccount,
  reason: string,
): Promise<void> {
  await invalidateCrudCache(
    ctx.container,
    CREDIT_ACCOUNT_RESOURCE_KIND,
    { id: account.id, tenantId: account.tenantId, organizationId: account.organizationId },
    account.tenantId,
    reason,
  )
}

function markIndexed(ctx: CommandRuntimeContext, account: CustomerCreditAccount, undo: boolean): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  const args = {
    dataEngine,
    action: 'updated' as const,
    entity: account,
    identifiers: { id: account.id, organizationId: account.organizationId, tenantId: account.tenantId },
    indexer: creditAccountIndexer,
  }
  return undo ? emitCrudUndoSideEffects(args) : emitCrudSideEffects(args)
}

async function finishCreditAccountWrite(
  ctx: CommandRuntimeContext,
  account: CustomerCreditAccount,
  undo: boolean,
): Promise<void> {
  const publish = async () => {
    await markIndexed(ctx, account, undo)
    await invalidateCreditAccountCache(ctx, account, `command:${CREDIT_ACCOUNT_UPDATE_COMMAND_ID}:${undo ? 'undo' : 'execute'}`)
  }
  if (ctx.transactionalEm && getTransactionLifetime(ctx.transactionalEm)) {
    onTransactionLifetimeComplete(ctx.transactionalEm, async (outcome) => {
      if (outcome === 'committed') await publish()
    })
    return
  }
  await publish()
}

const updateCreditAccountCommand: CommandHandler<CreditAccountUpdateCommandInput, { creditAccountId: string }> = {
  id: CREDIT_ACCOUNT_UPDATE_COMMAND_ID,
  replayAuthorization: { features: ['customer_groups.credit.manage'] },
  atomicWrite: true,
  atomicReplay: true,
  async prepare(rawInput, ctx) {
    const parsed = creditAccountUpdateCommandSchema.parse(rawInput)
    const snapshot = await loadSnapshotInScope(ctx, parsed.id)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = creditAccountUpdateCommandSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    await ctx.beforeTransactionalWrite?.(em, parsed)
    const account = await findCreditAccountInScope(
      em, parsed.id, creditAccountScopeFromContext(ctx),
      ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
    )
    if (!account) throw creditAccountNotFound(translate)
    ensureTenantScope(ctx, account.tenantId)
    ensureOrganizationScope(ctx, account.organizationId)
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: CREDIT_ACCOUNT_RESOURCE_KIND,
      resourceId: account.id,
      current: account.updatedAt ?? null,
      request: ctx.request ?? null,
    })

    let nextCreditLimit = account.creditLimit
    if (parsed.creditLimit !== undefined) {
      const limitInput = creditLimitInputSchema.safeParse(parsed.creditLimit)
      if (!limitInput.success) throw invalidAmountError(translate)
      const accountCurrency = moneyFromColumns(account.creditLimit).currency
      if (limitInput.data.currencyCode !== accountCurrency.code) throw invalidAmountError(translate)
      const limit = createMoney(limitInput.data.amount, accountCurrency)
      if (!fitsCurrencyPrecision(limit)) throw invalidAmountError(translate)
      nextCreditLimit = moneyToColumns(limit)
    }

    const nextIsOnHold = parsed.isOnHold ?? account.isOnHold
    const requestedHoldReason = hasOwn(rawInput, 'holdReason') ? parsed.holdReason ?? null : account.holdReason ?? null
    const nextHoldReason = nextIsOnHold ? requestedHoldReason : null
    if (nextIsOnHold && !nextHoldReason) throw holdReasonRequiredError(translate)

    account.creditLimit = nextCreditLimit
    account.isOnHold = nextIsOnHold
    account.holdReason = nextHoldReason
    account.updatedByUserId = actorUserIdFromContext(ctx)
    await em.flush()

    await finishCreditAccountWrite(ctx, account, false)
    return { creditAccountId: account.id }
  },
  captureAfter: async (_input, result, ctx) => loadSnapshotInScope(ctx, result.creditAccountId),
  buildLog: async ({ snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CreditAccountSnapshot | undefined
    if (!before) return null
    const after = snapshots.after as CreditAccountSnapshot | undefined
    const changes = after
      ? buildChanges(
          before as unknown as Record<string, unknown>,
          after as unknown as Record<string, unknown>,
          ['creditLimit', 'isOnHold', 'holdReason', 'updatedAt'],
        )
      : {}
    return {
      actionLabel: translate('customer_groups.audit.creditAccount.update', 'Update credit account'),
      resourceKind: CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND,
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after ?? null,
      changes,
      payload: {
        undo: { before, after: after ?? null } satisfies CreditAccountUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CreditAccountUndoPayload>(logEntry)
    const before = payload?.before
    const after = payload?.after
    if (!before) return
    const { translate } = await resolveTranslations()
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const account = await findOneWithDecryption(
      em,
      CustomerCreditAccount,
      { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
      ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!account) throw creditAccountNotFound(translate)
    const currentVersion = account.updatedAt.toISOString()
    if (after && after.updatedAt !== currentVersion) {
      throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentVersion, after.updatedAt))
    }

    account.creditLimit = moneyToColumns(restoreMoney(before.creditLimit))
    account.isOnHold = before.isOnHold
    account.holdReason = before.holdReason
    account.updatedByUserId = actorUserIdFromContext(ctx)
    await em.flush()

    await finishCreditAccountWrite(ctx, account, true)
  },
}

registerCommand(updateCreditAccountCommand)

export { updateCreditAccountCommand }
