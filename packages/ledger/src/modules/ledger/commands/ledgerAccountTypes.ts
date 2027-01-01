import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, parseWithCustomFields } from '@open-mercato/shared/lib/commands/helpers'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { badRequest, conflict, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { JournalEntryLine, LedgerAccount, LedgerAccountGroup, LedgerAccountType } from '../data/entities'
import { accountNumberFitsType, checkTypeNumber, isPolishGroup, planAccountRenumber } from '../lib/accountNumbering'
import { normalizeScopeId, resolveCommandOrganizationId } from '../lib/authorizedOrgScope'
import {
  LEDGER_ACCOUNT_TYPE_ENTITY_ID,
  ledgerAccountCrudEvents,
  ledgerAccountCrudIndexer,
  ledgerAccountTypeCrudEvents,
  ledgerAccountTypeCrudIndexer,
} from '../lib/ledgerAccountCrud'
import {
  ledgerAccountTypeCreateSchema,
  ledgerAccountTypeUpdateSchema,
  ledgerAccountTypeDeleteSchema,
  type LedgerAccountTypeCreateInput,
  type LedgerAccountTypeUpdateInput,
  type LedgerAccountTypeDeleteInput,
} from '../data/validators'

type Scope = { organizationId: string; tenantId: string }

/**
 * Whether any `LedgerAccount` of `accountTypeId` has a posted
 * `JournalEntryLine` — the invariant `updateLedgerAccountType`'s
 * `normalBalance`/`accountGroupId`-immutability guard checks (see Testing
 * Strategy). No ORM relation exists between the two entities (plain FK-id
 * columns, see Design decisions), so this is a two-step lookup rather than
 * a join: the account ids of this type, then whether any line references
 * one of them.
 */
async function accountTypeHasPostedEntries(
  em: EntityManager,
  accountTypeId: string,
  scope: Scope,
): Promise<boolean> {
  const accounts = await em.find(
    LedgerAccount,
    { accountTypeId, organizationId: scope.organizationId, tenantId: scope.tenantId },
    { fields: ['id'] },
  )
  if (!accounts.length) return false
  const accountIds = accounts.map((account) => account.id)
  const count = await em.count(JournalEntryLine, {
    accountId: { $in: accountIds },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  return count > 0
}

/**
 * Whether any `LedgerAccount` still names `accountTypeId` as its
 * `accountTypeId` — deleting the type out from under an unposted account
 * would leave that account pointing at a soft-deleted type, which nothing
 * else checks for. Distinct from
 * `accountTypeHasPostedEntries` above: that one only cares whether any of
 * those accounts have posted entries; this one blocks the delete whenever
 * *any* non-deleted account of this type still exists, posted or not.
 */
async function accountTypeStillInUse(em: EntityManager, accountTypeId: string, scope: Scope): Promise<boolean> {
  const count = await em.count(LedgerAccount, {
    accountTypeId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  return count > 0
}

/**
 * Rejects an `accountGroupId` that doesn't exist, is soft-deleted, or
 * belongs to a different organization/tenant, and returns the group so the
 * caller can apply its numbering rule.
 */
async function requireExistingAccountGroup(
  em: EntityManager,
  accountGroupId: string,
  scope: Scope,
  translate: TranslateWithFallbackFn,
): Promise<LedgerAccountGroup> {
  const group = await em.findOne(LedgerAccountGroup, {
    id: accountGroupId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (!group) {
    throw conflict(
      translate('ledger.errors.accountGroupNotFoundForOrg', 'The specified account group does not exist for this organization.'),
    )
  }
  return group
}

/**
 * Rejects a type number that breaks the PL rule for its group (three
 * digits, first digit = the group's `code`). No-op for a type without a
 * group or in a non-PL group. See `lib/accountNumbering.ts`.
 */
function requireTypeNumberMatchesGroup(
  number: string,
  group: LedgerAccountGroup | null,
  translate: TranslateWithFallbackFn,
): void {
  const violation = checkTypeNumber(number, group)
  if (violation === 'format') {
    throw badRequest(
      translate('ledger.errors.accountTypeNumberFormat', 'A type number in a Polish group must be exactly three digits.'),
    )
  }
  if (violation === 'groupDigit') {
    throw badRequest(
      translate(
        'ledger.errors.accountTypeNumberGroupDigit',
        'The first digit of the type number must be the group code ({{code}}).',
        { code: group?.code ?? '' },
      ),
    )
  }
}

/**
 * Loads the type's live accounts and plans their renumbering for a type
 * number change (see `planAccountRenumber`): accounts follow their type, so
 * `402-01` becomes `412-01` when type 402 becomes 412.
 */
async function planTypeAccountRenumber(
  em: EntityManager,
  accountTypeId: string,
  previousNumber: string,
  nextNumber: string,
  scope: Scope,
) {
  const accounts = await em.find(LedgerAccount, {
    accountTypeId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  const plan = planAccountRenumber(accounts, previousNumber, nextNumber)
  return { accounts, plan }
}

const createLedgerAccountTypeCommand: CommandHandler<LedgerAccountTypeCreateInput, { ledgerAccountTypeId: string }> = {
  id: 'ledger.createLedgerAccountType',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(ledgerAccountTypeCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope: Scope = { organizationId: parsed.organizationId, tenantId: parsed.tenantId }
    const { translate } = await resolveTranslations()

    const existing = await em.findOne(LedgerAccountType, {
      number: parsed.number,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (existing) {
      throw conflict(translate('ledger.errors.accountTypeNumberTaken', 'An account type with this number already exists for this organization.'))
    }

    const group = parsed.accountGroupId
      ? await requireExistingAccountGroup(em, parsed.accountGroupId, scope, translate)
      : null
    requireTypeNumberMatchesGroup(parsed.number, group, translate)

    let record!: LedgerAccountType
    await runCrudCommandWrite({
      ctx,
      em,
      entityId: LEDGER_ACCOUNT_TYPE_ENTITY_ID,
      action: 'created',
      scope,
      customFields: custom,
      atomicCustomFields: true,
      events: ledgerAccountTypeCrudEvents,
      indexer: ledgerAccountTypeCrudIndexer,
      sideEffect: () => ({
        entity: record,
        identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      }),
      phases: [
        () => {
          const now = new Date()
          record = em.create(LedgerAccountType, {
            id: randomUUID(),
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
            number: parsed.number,
            name: parsed.name,
            normalBalance: parsed.normalBalance,
            accountGroupId: parsed.accountGroupId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          em.persist(record)
        },
      ],
    })

    return { ledgerAccountTypeId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger.audit.createLedgerAccountType', 'Create ledger account type'),
      resourceKind: 'ledger.ledger_account_type',
      resourceId: result.ledgerAccountTypeId,
      tenantId: input?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? resolveCommandOrganizationId(ctx),
    }
  },
}

const updateLedgerAccountTypeCommand: CommandHandler<LedgerAccountTypeUpdateInput, { ledgerAccountTypeId: string }> = {
  id: 'ledger.updateLedgerAccountType',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(ledgerAccountTypeUpdateSchema, rawInput)
    const targetTenantId = parsed.tenantId ?? normalizeScopeId(ctx.organizationScope?.tenantId) ?? normalizeScopeId(ctx.auth?.tenantId) ?? undefined
    const targetOrganizationId = parsed.organizationId ?? resolveCommandOrganizationId(ctx) ?? undefined
    if (targetTenantId) ensureTenantScope(ctx, targetTenantId)
    if (targetOrganizationId) ensureOrganizationScope(ctx, targetOrganizationId)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()

    const record = await rootEm.transactional(async (em) => {
      const record = await em.findOne(
        LedgerAccountType,
        {
          id: parsed.id,
          ...(targetOrganizationId ? { organizationId: targetOrganizationId } : {}),
          ...(targetTenantId ? { tenantId: targetTenantId } : {}),
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!record) throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      ensureTenantScope(ctx, record.tenantId)
      ensureOrganizationScope(ctx, record.organizationId)
      if (targetTenantId && record.tenantId !== targetTenantId) {
        throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      }
      if (targetOrganizationId && record.organizationId !== targetOrganizationId) {
        throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      }
      const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

      if (parsed.number !== undefined && parsed.number !== record.number) {
        const existing = await em.findOne(LedgerAccountType, {
          number: parsed.number,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          id: { $ne: record.id },
        })
        if (existing) throw conflict(translate('ledger.errors.accountTypeNumberTaken', 'An account type with this number already exists for this organization.'))
      }

      // Lock protocol shared with `postJournalEntry`: posting holds `for share`
      // on each account it touches until it commits. Taking `for update` on the
      // type row and then on every account of the type (id order, matching the
      // order posting locks in) makes this update wait for an in-flight post
      // and makes any later post wait for this update, so the posted-entries
      // checks below see committed lines only and the write follows in the same
      // transaction. Order is type -> accounts, as in `updateLedgerAccount`.
      if (parsed.number !== undefined || parsed.normalBalance !== undefined || parsed.accountGroupId !== undefined) {
        await em.find(
          LedgerAccount,
          {
            accountTypeId: record.id,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            deletedAt: null,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' } },
        )
      }

      let renumberedAccounts: Array<{ account: LedgerAccount; to: string }> = []
      const changesNumber = parsed.number !== undefined && parsed.number !== record.number
      const changesNormalBalance = parsed.normalBalance !== undefined && parsed.normalBalance !== record.normalBalance
      const changesAccountGroup =
        parsed.accountGroupId !== undefined && (parsed.accountGroupId ?? null) !== (record.accountGroupId ?? null)

      // Posted history and JPK output are keyed by the number, so it is frozen
      // together with `normalBalance` and `accountGroupId`. The name stays
      // editable.
      if (changesNumber && (await accountTypeHasPostedEntries(em, record.id, scope))) {
        throw conflict(
          translate(
            'ledger.errors.accountTypeNumberImmutableAfterPosting',
            'The type number cannot be changed once an account of this type has posted entries.',
          ),
        )
      }

      if (changesNormalBalance || changesAccountGroup) {
        if (await accountTypeHasPostedEntries(em, record.id, scope)) {
          throw conflict(
            translate(
              'ledger.errors.accountTypeAttributesImmutableAfterPosting',
              'normalBalance and accountGroupId cannot be changed once an account of this type has posted entries.',
            ),
          )
        }
      }

      // The rule is checked against the resulting (number, group) pair whenever
      // either side changes, so moving a type to another group cannot leave a
      // number with the wrong first digit.
      if (changesNumber || changesAccountGroup) {
        const nextNumber = parsed.number ?? record.number
        const nextGroupId = parsed.accountGroupId !== undefined ? parsed.accountGroupId : (record.accountGroupId ?? null)
        const nextGroup = nextGroupId ? await requireExistingAccountGroup(em, nextGroupId, scope, translate) : null
        requireTypeNumberMatchesGroup(nextNumber, nextGroup, translate)
        // Moving a type into a PL group without changing its number: every live
        // account of the type must already start with the type number, or the
        // stored data would break the rule `accountNumberFitsType` enforces
        // everywhere else. Refused rather than cascaded: these accounts have
        // no old prefix to swap, so a cascade would mean inventing numbers
        // (#6340 review of 2026-10-26, N2).
        if (!changesNumber && changesAccountGroup && isPolishGroup(nextGroup)) {
          const accounts = await em.find(LedgerAccount, {
            accountTypeId: record.id,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            deletedAt: null,
          })
          if (accounts.some((account) => !accountNumberFitsType(account.number, nextNumber, nextGroup))) {
            throw conflict(
              translate(
                'ledger.errors.accountTypeGroupAccountsPrefix',
                'The type cannot be assigned to this group while accounts of this type have numbers that do not start with {{typeNumber}}.',
                { typeNumber: nextNumber },
              ),
            )
          }
        }
        if (changesNumber && isPolishGroup(nextGroup)) {
          // The accounts follow their type: their prefix is swapped together
          // with the type number. A type with posted lines is frozen above, so
          // none of these accounts has posted lines.
          const planned = await planTypeAccountRenumber(em, record.id, record.number, nextNumber, scope)
          if (planned.plan.unfixable.length) {
            throw conflict(
              translate(
                'ledger.errors.accountTypeNumberAccountsPrefix',
                'The type number cannot change while accounts of this type have numbers that do not start with it.',
              ),
            )
          }
          if (planned.plan.renames.length) {
            const taken = await em.count(LedgerAccount, {
              number: { $in: planned.plan.renames.map((rename) => rename.to) },
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              deletedAt: null,
              id: { $nin: planned.plan.renames.map((rename) => rename.id) },
            })
            if (taken > 0) {
              throw conflict(
                translate(
                  'ledger.errors.accountTypeRenumberCollision',
                  'Renumbering the type would give an account a number that is already taken in this organization.',
                ),
              )
            }
            renumberedAccounts = planned.accounts.flatMap((account) => {
              const rename = planned.plan.renames.find((entry) => entry.id === account.id)
              return rename ? [{ account, to: rename.to }] : []
            })
          }
        }
      }

      await runCrudCommandWrite({
        ctx,
        em,
        entityId: LEDGER_ACCOUNT_TYPE_ENTITY_ID,
        action: 'updated',
        scope,
        customFields: custom,
      atomicCustomFields: true,
        events: ledgerAccountTypeCrudEvents,
        indexer: ledgerAccountTypeCrudIndexer,
        sideEffect: () => ({
          entity: record,
          identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
        }),
        phases: [
          () => {
            if (parsed.number !== undefined) record.number = parsed.number
            if (parsed.name !== undefined) record.name = parsed.name
            if (parsed.normalBalance !== undefined) record.normalBalance = parsed.normalBalance
            if (parsed.accountGroupId !== undefined) record.accountGroupId = parsed.accountGroupId ?? null
            record.updatedAt = new Date()
            em.persist(record)
            for (const { account, to } of renumberedAccounts) {
              account.number = to
              account.updatedAt = new Date()
              em.persist(account)
            }
          },
        ],
      })

      // Accounts renumbered by the cascade are updates in their own right:
      // announce them so subscribers and the search index follow.
      const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
      for (const { account } of renumberedAccounts) {
        await emitCrudSideEffects({
          dataEngine,
          action: 'updated',
          entity: account,
          identifiers: { id: account.id, organizationId: account.organizationId, tenantId: account.tenantId },
          events: ledgerAccountCrudEvents,
          indexer: ledgerAccountCrudIndexer,
        })
      }

      return record
    })

    return { ledgerAccountTypeId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger.audit.updateLedgerAccountType', 'Update ledger account type'),
      resourceKind: 'ledger.ledger_account_type',
      resourceId: result.ledgerAccountTypeId,
      tenantId: input?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? resolveCommandOrganizationId(ctx),
    }
  },
}

/**
 * `deleteLedgerAccountType` — soft delete (`deletedAt`). Blocked when any
 * account of this type has posted entries or an account still uses it.
 */
const deleteLedgerAccountTypeCommand: CommandHandler<LedgerAccountTypeDeleteInput, { ledgerAccountTypeId: string }> = {
  id: 'ledger.deleteLedgerAccountType',
  async execute(rawInput, ctx) {
    const parsed = ledgerAccountTypeDeleteSchema.parse(rawInput ?? {})
    const targetTenantId = parsed.tenantId ?? normalizeScopeId(ctx.organizationScope?.tenantId) ?? normalizeScopeId(ctx.auth?.tenantId) ?? undefined
    const targetOrganizationId = parsed.organizationId ?? resolveCommandOrganizationId(ctx) ?? undefined
    if (targetTenantId) ensureTenantScope(ctx, targetTenantId)
    if (targetOrganizationId) ensureOrganizationScope(ctx, targetOrganizationId)
    const rootEm = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()

    const record = await rootEm.transactional(async (em) => {
      const record = await em.findOne(
        LedgerAccountType,
        {
          id: parsed.id,
          ...(targetOrganizationId ? { organizationId: targetOrganizationId } : {}),
          ...(targetTenantId ? { tenantId: targetTenantId } : {}),
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!record) throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      ensureTenantScope(ctx, record.tenantId)
      ensureOrganizationScope(ctx, record.organizationId)
      if (targetTenantId && record.tenantId !== targetTenantId) {
        throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      }
      if (targetOrganizationId && record.organizationId !== targetOrganizationId) {
        throw notFound(translate('ledger.errors.accountTypeNotFound', 'Ledger account type not found.'))
      }
      const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

      if (await accountTypeHasPostedEntries(em, record.id, scope)) {
        throw conflict(
          translate(
            'ledger.errors.accountTypeHasPostedEntriesCannotDelete',
            'This account type cannot be deleted because an account of this type has posted entries.',
          ),
        )
      }
      if (await accountTypeStillInUse(em, record.id, scope)) {
        throw conflict(
          translate(
            'ledger.errors.accountTypeStillInUseCannotDelete',
            'This account type cannot be deleted because an account still uses it.',
          ),
        )
      }

      await runCrudCommandWrite({
        ctx,
        em,
        entityId: LEDGER_ACCOUNT_TYPE_ENTITY_ID,
        action: 'deleted',
        scope,
        events: ledgerAccountTypeCrudEvents,
        indexer: ledgerAccountTypeCrudIndexer,
        sideEffect: () => ({
          entity: record,
          identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
        }),
        phases: [
          () => {
            record.deletedAt = new Date()
            record.updatedAt = new Date()
            em.persist(record)
          },
        ],
      })

      return record
    })

    return { ledgerAccountTypeId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger.audit.deleteLedgerAccountType', 'Delete ledger account type'),
      resourceKind: 'ledger.ledger_account_type',
      resourceId: result.ledgerAccountTypeId,
      tenantId: input?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? resolveCommandOrganizationId(ctx),
    }
  },
}

registerCommand(createLedgerAccountTypeCommand)
registerCommand(updateLedgerAccountTypeCommand)
registerCommand(deleteLedgerAccountTypeCommand)
