import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { parseWithCustomFields } from '@open-mercato/shared/lib/commands/helpers'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, conflict, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { LedgerAccount } from '../../ledger/data/entities'
import { DefaultAccountPostingRule } from '../data/entities'
import { isAccountInPolishGroup } from '../lib/accountGroups'
import { DEFAULT_ACCOUNT_POSTING_RULE_SOURCE_UNIQUE, withUniqueConflict } from '../lib/uniqueConflict'
import { resolveRecordScopeFilter } from '../lib/recordScope'
import { lockLiveCostCenter } from '../lib/costCenterLock'
import {
  defaultAccountPostingRuleCreateSchema,
  defaultAccountPostingRuleUpdateSchema,
  defaultAccountPostingRuleDeleteSchema,
  type DefaultAccountPostingRuleCreateInput,
  type DefaultAccountPostingRuleUpdateInput,
  type DefaultAccountPostingRuleDeleteInput,
} from '../data/validators'

const DEFAULT_ACCOUNT_POSTING_RULE_ENTITY_ID = 'ledger_posting_rules:default_account_posting_rule'

const RULE_SOURCE_TAKEN_KEY = 'ledger_posting_rules.errors.defaultAccountPostingRuleSourceTaken'
const RULE_SOURCE_TAKEN_FALLBACK = 'A default account posting rule already exists for this source account.'

type Scope = { organizationId: string; tenantId: string }

const ruleCrudEvents: CrudEventsConfig<DefaultAccountPostingRule> = {
  module: 'ledger_posting_rules',
  entity: 'default_account_posting_rule',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const ruleCrudIndexer: CrudIndexerConfig<DefaultAccountPostingRule> = {
  entityType: E.ledger_posting_rules.default_account_posting_rule,
}

async function requireExistingLedgerAccount(
  em: EntityManager,
  accountId: string,
  scope: Scope,
  translate: (key: string, fallback: string) => string,
  errorKey: string,
  errorFallback: string,
): Promise<void> {
  const account = await em.findOne(LedgerAccount, {
    id: accountId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (!account) {
    throw conflict(translate(errorKey, errorFallback))
  }
}

async function requireAccountInPolishGroup(
  em: EntityManager,
  accountId: string,
  scope: Scope,
  groupCode: '4' | '5',
  translate: (key: string, fallback: string) => string,
  errorKey: string,
  errorFallback: string,
): Promise<void> {
  if (!(await isAccountInPolishGroup(em, accountId, scope, groupCode))) {
    throw new CrudHttpError(422, { error: translate(errorKey, errorFallback) })
  }
}

const SOURCE_NOT_ZESPOL_4_KEY = 'ledger_posting_rules.errors.sourceAccountNotClass4'
const SOURCE_NOT_ZESPOL_4_FALLBACK = 'The source account must be an account class 4 (costs by nature) account.'
const TARGET_NOT_ZESPOL_5_KEY = 'ledger_posting_rules.errors.targetAccountNotClass5'
const TARGET_NOT_ZESPOL_5_FALLBACK = 'The target account must be an account class 5 (costs by function) account.'

async function requireLiveCostCenterLocked(
  em: EntityManager,
  costCenterId: string,
  scope: Scope,
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  const costCenter = await lockLiveCostCenter(em, costCenterId, scope, LockMode.PESSIMISTIC_READ)
  if (!costCenter) {
    throw conflict(translate('ledger_posting_rules.errors.defaultCostCenterNotFoundForOrg', 'The specified default cost centre does not exist for this organization.'))
  }
}

const createDefaultAccountPostingRuleCommand: CommandHandler<
  DefaultAccountPostingRuleCreateInput,
  { defaultAccountPostingRuleId: string }
> = {
  id: 'ledger_posting_rules.createDefaultAccountPostingRule',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(defaultAccountPostingRuleCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope: Scope = { organizationId: parsed.organizationId, tenantId: parsed.tenantId }
    const { translate } = await resolveTranslations()

    const existing = await em.findOne(DefaultAccountPostingRule, {
      sourceAccountId: parsed.sourceAccountId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    if (existing) {
      throw conflict(translate(RULE_SOURCE_TAKEN_KEY, RULE_SOURCE_TAKEN_FALLBACK))
    }

    await requireExistingLedgerAccount(
      em, parsed.sourceAccountId, scope, translate,
      'ledger_posting_rules.errors.sourceAccountNotFoundForOrg', 'The specified source account does not exist for this organization.',
    )
    await requireExistingLedgerAccount(
      em, parsed.targetAccountId, scope, translate,
      'ledger_posting_rules.errors.targetAccountNotFoundForOrg', 'The specified target account does not exist for this organization.',
    )
    await requireAccountInPolishGroup(em, parsed.sourceAccountId, scope, '4', translate, SOURCE_NOT_ZESPOL_4_KEY, SOURCE_NOT_ZESPOL_4_FALLBACK)
    await requireAccountInPolishGroup(em, parsed.targetAccountId, scope, '5', translate, TARGET_NOT_ZESPOL_5_KEY, TARGET_NOT_ZESPOL_5_FALLBACK)

    let record!: DefaultAccountPostingRule
    await withUniqueConflict(
      DEFAULT_ACCOUNT_POSTING_RULE_SOURCE_UNIQUE,
      () => translate(RULE_SOURCE_TAKEN_KEY, RULE_SOURCE_TAKEN_FALLBACK),
      () =>
        runCrudCommandWrite({
          ctx,
          em,
          entityId: DEFAULT_ACCOUNT_POSTING_RULE_ENTITY_ID,
          action: 'created',
          scope,
          customFields: custom,
          events: ruleCrudEvents,
          indexer: ruleCrudIndexer,
          sideEffect: () => ({
            entity: record,
            identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
          }),
          phases: [
            async () => {
              if (parsed.defaultCostCenterId) {
                await requireLiveCostCenterLocked(em, parsed.defaultCostCenterId, scope, translate)
              }
              const now = new Date()
              record = em.create(DefaultAccountPostingRule, {
                id: randomUUID(),
                organizationId: parsed.organizationId,
                tenantId: parsed.tenantId,
                sourceAccountId: parsed.sourceAccountId,
                targetAccountId: parsed.targetAccountId,
                defaultCostCenterId: parsed.defaultCostCenterId ?? null,
                createdAt: now,
                updatedAt: now,
              })
              em.persist(record)
            },
          ],
        }),
    )

    return { defaultAccountPostingRuleId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.createDefaultAccountPostingRule', 'Create default account posting rule'),
      resourceKind: 'ledger_posting_rules.default_account_posting_rule',
      resourceId: result.defaultAccountPostingRuleId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const updateDefaultAccountPostingRuleCommand: CommandHandler<
  DefaultAccountPostingRuleUpdateInput,
  { defaultAccountPostingRuleId: string }
> = {
  id: 'ledger_posting_rules.updateDefaultAccountPostingRule',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(defaultAccountPostingRuleUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const record = await em.findOne(DefaultAccountPostingRule, { id: parsed.id, ...resolveRecordScopeFilter(ctx, parsed) })
    const { translate } = await resolveTranslations()
    if (!record) throw notFound(translate('ledger_posting_rules.errors.defaultAccountPostingRuleNotFound', 'Default account posting rule not found.'))
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

    if (parsed.targetAccountId !== undefined) {
      await requireExistingLedgerAccount(
        em, parsed.targetAccountId, scope, translate,
        'ledger_posting_rules.errors.targetAccountNotFoundForOrg', 'The specified target account does not exist for this organization.',
      )
      await requireAccountInPolishGroup(em, parsed.targetAccountId, scope, '5', translate, TARGET_NOT_ZESPOL_5_KEY, TARGET_NOT_ZESPOL_5_FALLBACK)
    }

    await runCrudCommandWrite({
      ctx,
      em,
      entityId: DEFAULT_ACCOUNT_POSTING_RULE_ENTITY_ID,
      action: 'updated',
      scope,
      customFields: custom,
      events: ruleCrudEvents,
      indexer: ruleCrudIndexer,
      sideEffect: () => ({
        entity: record,
        identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      }),
      phases: [
        async () => {
          if (parsed.defaultCostCenterId) {
            await requireLiveCostCenterLocked(em, parsed.defaultCostCenterId, scope, translate)
          }
          if (parsed.targetAccountId !== undefined) record.targetAccountId = parsed.targetAccountId
          if (parsed.defaultCostCenterId !== undefined) record.defaultCostCenterId = parsed.defaultCostCenterId ?? null
          record.updatedAt = new Date()
          em.persist(record)
        },
      ],
    })

    return { defaultAccountPostingRuleId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.updateDefaultAccountPostingRule', 'Update default account posting rule'),
      resourceKind: 'ledger_posting_rules.default_account_posting_rule',
      resourceId: result.defaultAccountPostingRuleId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const deleteDefaultAccountPostingRuleCommand: CommandHandler<
  DefaultAccountPostingRuleDeleteInput,
  { defaultAccountPostingRuleId: string }
> = {
  id: 'ledger_posting_rules.deleteDefaultAccountPostingRule',
  async execute(rawInput, ctx) {
    const parsed = defaultAccountPostingRuleDeleteSchema.parse(rawInput ?? {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const record = await em.findOne(DefaultAccountPostingRule, { id: parsed.id, ...resolveRecordScopeFilter(ctx, parsed) })
    const { translate } = await resolveTranslations()
    if (!record) throw notFound(translate('ledger_posting_rules.errors.defaultAccountPostingRuleNotFound', 'Default account posting rule not found.'))
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

    await runCrudCommandWrite({
      ctx,
      em,
      entityId: DEFAULT_ACCOUNT_POSTING_RULE_ENTITY_ID,
      action: 'deleted',
      scope,
      events: ruleCrudEvents,
      indexer: ruleCrudIndexer,
      sideEffect: () => ({
        entity: record,
        identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      }),
      phases: [
        () => {
          em.remove(record)
        },
      ],
    })

    return { defaultAccountPostingRuleId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.deleteDefaultAccountPostingRule', 'Delete default account posting rule'),
      resourceKind: 'ledger_posting_rules.default_account_posting_rule',
      resourceId: result.defaultAccountPostingRuleId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

registerCommand(createDefaultAccountPostingRuleCommand)
registerCommand(updateDefaultAccountPostingRuleCommand)
registerCommand(deleteDefaultAccountPostingRuleCommand)
