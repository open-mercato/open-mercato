import { randomUUID } from 'crypto'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getTransactionLifetime, onTransactionLifetimeComplete, registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  createMoney,
  fitsCurrencyPrecision,
  isZeroMoney,
  moneyInputSchema,
  negateMoney,
  restoreMoney,
  serializeMoney,
  snapshotMoney,
  type Money,
  type MoneyInput,
  type MoneySnapshot,
} from '@open-mercato/shared/lib/money'
import type { CustomerCreditAccount } from '../data/entities'
import { customerCreditAdjustCommandSchema, type CustomerCreditAdjustCommandInput } from '../data/validators'
import {
  creditAccountNotFound,
  creditAccountScopeFromContext,
  findCreditAccountInScope,
} from '../lib/creditAccountScope'
import {
  emitPendingCreditEvents,
  isCustomerCreditServiceError,
  type AdjustCreditInput,
  type CreditEntryView,
  type CustomerCreditServiceFactory,
  type TransactionalCustomerCreditService,
} from '../services/customerCreditService'
import {
  CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND,
  CREDIT_ACCOUNT_RESOURCE_KIND,
  actorUserIdFromContext,
  invalidAmountError,
} from './creditAccounts'

export const CREDIT_ADJUST_COMMAND_ID = 'customer_groups.credit.adjust'

export type CreditAdjustEntry = {
  entryId: string
  creditAccountId: string
  entryType: CreditEntryView['entryType']
  amount: MoneyInput
  balanceAfter: MoneyInput
  idempotencyKey: string
  relatedEntryId: string | null
  linkedOrderId: string | null
}

export type CreditAdjustUndoPayload = {
  creditAccountId: string
  tenantId: string
  organizationId: string
  customerId: string
  entryId: string
  amount: MoneySnapshot
}

export type CreditAdjustCommandResult = {
  entry: CreditAdjustEntry
  undo: CreditAdjustUndoPayload
}

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type CreditAdjustPhase = 'execute' | 'undo' | 'redo'

type AccountRef = { id: string; tenantId: string; organizationId: string }

export function creditAdjustServiceErrorToHttp(err: unknown, translate: Translate): CrudHttpError | null {
  if (!isCustomerCreditServiceError(err)) return null
  switch (err.code) {
    case 'idempotency_key_mismatch':
      return new CrudHttpError(409, {
        error: translate(
          'customer_groups.errors.idempotency_key_mismatch',
          'This idempotency key was already used for a different request.',
        ),
        code: err.code,
      })
    case 'invalid_amount':
      return invalidAmountError(translate)
    case 'invalid_buyer':
      return new CrudHttpError(400, {
        error: translate('customer_groups.errors.invalid_buyer', 'The buyer is not a customer of this organization.'),
        code: err.code,
      })
    case 'no_account':
      return new CrudHttpError(422, {
        error: translate('customer_groups.errors.no_account', 'No active credit account exists for this customer and currency.'),
        code: err.code,
      })
    default:
      return null
  }
}

function commandEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
}

function creditServiceFor(ctx: CommandRuntimeContext, em: EntityManager): TransactionalCustomerCreditService {
  const factory = ctx.container.resolve('customerCreditServiceFactory') as CustomerCreditServiceFactory
  return factory(em)
}

function serializeAdjustEntry(entry: CreditEntryView): CreditAdjustEntry {
  return {
    entryId: entry.entryId,
    creditAccountId: entry.creditAccountId,
    entryType: entry.entryType,
    amount: serializeMoney(entry.amount),
    balanceAfter: serializeMoney(entry.balanceAfter),
    idempotencyKey: entry.idempotencyKey,
    relatedEntryId: entry.relatedEntryId,
    linkedOrderId: entry.linkedOrderId,
  }
}

function adjustmentAmount(raw: unknown, account: CustomerCreditAccount, translate: Translate): Money {
  const input = moneyInputSchema.safeParse(raw)
  if (!input.success) throw invalidAmountError(translate)
  const accountCurrency = moneyFromColumns(account.creditLimit).currency
  if (input.data.currencyCode !== accountCurrency.code) throw invalidAmountError(translate)
  const amount = createMoney(input.data.amount, accountCurrency)
  if (!fitsCurrencyPrecision(amount) || isZeroMoney(amount)) throw invalidAmountError(translate)
  return amount
}

async function adjustThroughService(
  service: TransactionalCustomerCreditService,
  input: AdjustCreditInput,
  translate: Translate,
): Promise<CreditEntryView> {
  try {
    const { entry } = await service.adjustCredit(input)
    return entry
  } catch (err) {
    throw creditAdjustServiceErrorToHttp(err, translate) ?? err
  }
}

// Ledger events and the cache flush wait for the command transaction: a rolled-back
// adjust leaves no entry, no audit row, no event and a still-valid cache.
async function finishAdjustWrite(
  ctx: CommandRuntimeContext,
  service: TransactionalCustomerCreditService,
  account: AccountRef,
  phase: CreditAdjustPhase,
): Promise<void> {
  const events = service.drainPendingEvents()
  const publish = async () => {
    await emitPendingCreditEvents(events)
    await invalidateCrudCache(
      ctx.container,
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: account.id, tenantId: account.tenantId, organizationId: account.organizationId },
      account.tenantId,
      `command:${CREDIT_ADJUST_COMMAND_ID}:${phase}`,
    )
  }
  if (ctx.transactionalEm && getTransactionLifetime(ctx.transactionalEm)) {
    onTransactionLifetimeComplete(ctx.transactionalEm, async (outcome) => {
      if (outcome === 'committed') await publish()
    })
    return
  }
  await publish()
}

async function postAdjustment(
  rawInput: unknown,
  ctx: CommandRuntimeContext,
  phase: Exclude<CreditAdjustPhase, 'undo'>,
): Promise<CreditAdjustCommandResult> {
  const parsed: CustomerCreditAdjustCommandInput = customerCreditAdjustCommandSchema.parse(rawInput)
  const { translate } = await resolveTranslations()
  const em = commandEm(ctx)
  const account = await findCreditAccountInScope(em, parsed.creditAccountId, creditAccountScopeFromContext(ctx))
  if (!account) throw creditAccountNotFound(translate)
  ensureTenantScope(ctx, account.tenantId)
  ensureOrganizationScope(ctx, account.organizationId)
  const amount = adjustmentAmount(parsed.amount, account, translate)

  const idempotencyKey =
    phase === 'execute' && parsed.idempotencyKey
      ? `adjust:client:${parsed.idempotencyKey}`
      : `adjust:auto:${randomUUID()}`
  const service = creditServiceFor(ctx, em)
  const entry = await adjustThroughService(
    service,
    {
      scope: { tenantId: account.tenantId, organizationId: account.organizationId },
      buyer: { customerId: account.customerId },
      amount,
      note: parsed.note,
      idempotencyKey,
      createdByUserId: actorUserIdFromContext(ctx),
    },
    translate,
  )
  await finishAdjustWrite(ctx, service, account, phase)

  return {
    entry: serializeAdjustEntry(entry),
    undo: {
      creditAccountId: entry.creditAccountId,
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      customerId: account.customerId,
      entryId: entry.entryId,
      amount: snapshotMoney(entry.amount),
    },
  }
}

const adjustCreditCommand: CommandHandler<CustomerCreditAdjustCommandInput, CreditAdjustCommandResult> = {
  id: CREDIT_ADJUST_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['customer_groups.credit.adjust'],
  },
  atomicWrite: true,
  atomicReplay: true,
  async authorizeReplay({ ctx, logEntry }) {
    if (ctx.systemActor === true && !ctx.auth) return
    const { translate } = await resolveTranslations()
    if (!ctx.auth?.sub || !logEntry.tenantId || !logEntry.organizationId) {
      throw new CrudHttpError(403, { error: translate('customer_groups.errors.creditAdjustForbidden') })
    }
    ensureTenantScope(ctx, logEntry.tenantId)
    ensureOrganizationScope(ctx, logEntry.organizationId)
    const rbac = ctx.container.resolve('rbacService') as RbacService
    const scope = {
      tenantId: logEntry.tenantId,
      organizationId: logEntry.organizationId,
    }
    const allowed = typeof rbac.userHasAllFeaturesWithEntityManager === 'function'
      ? await rbac.userHasAllFeaturesWithEntityManager(commandEm(ctx), ctx.auth.sub, ['customer_groups.credit.adjust'], scope)
      : await rbac.userHasAllFeatures(ctx.auth.sub, ['customer_groups.credit.adjust'], scope)
    if (!allowed) {
      throw new CrudHttpError(403, { error: translate('customer_groups.errors.creditAdjustForbidden') })
    }
  },
  async execute(rawInput, ctx) {
    return postAdjustment(rawInput, ctx, 'execute')
  },
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('customer_groups.audit.credit.adjust', 'Post credit adjustment'),
      resourceKind: CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND,
      resourceId: result.entry.creditAccountId,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotAfter: result.entry,
      payload: { undo: result.undo },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CreditAdjustUndoPayload>(logEntry)
    if (!payload?.entryId) return
    ensureTenantScope(ctx, payload.tenantId)
    ensureOrganizationScope(ctx, payload.organizationId)
    const { translate } = await resolveTranslations()
    const service = creditServiceFor(ctx, commandEm(ctx))
    await adjustThroughService(
      service,
      {
        scope: { tenantId: payload.tenantId, organizationId: payload.organizationId },
        buyer: { customerId: payload.customerId },
        amount: negateMoney(restoreMoney(payload.amount)),
        note: translate('customer_groups.audit.credit.adjustUndoNote', 'Reversal of adjustment {entryId}', {
          entryId: payload.entryId,
        }),
        idempotencyKey: `undo:${payload.entryId}`,
        relatedEntryId: payload.entryId,
        createdByUserId: actorUserIdFromContext(ctx),
      },
      translate,
    )
    await finishAdjustWrite(
      ctx,
      service,
      { id: payload.creditAccountId, tenantId: payload.tenantId, organizationId: payload.organizationId },
      'undo',
    )
  },
  // The bus would otherwise replay `execute(input)`: with a client key that finds the
  // original entry and reports success without writing, so redo posts a fresh auto key.
  redo: async ({ input, ctx }) => postAdjustment(input, ctx, 'redo'),
}

registerCommand(adjustCreditCommand)

export { adjustCreditCommand }
