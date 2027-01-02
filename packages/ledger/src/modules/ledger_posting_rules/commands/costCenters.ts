import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { parseWithCustomFields } from '@open-mercato/shared/lib/commands/helpers'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { conflict, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { COST_CENTER_CODE_UNIQUE, withUniqueConflict } from '../lib/uniqueConflict'
import { resolveRecordScopeFilter } from '../lib/recordScope'
import { lockLiveCostCenter } from '../lib/costCenterLock'
import { CostCenter } from '../data/entities'
import {
  costCenterCreateSchema,
  costCenterUpdateSchema,
  costCenterDeleteSchema,
  type CostCenterCreateInput,
  type CostCenterUpdateInput,
  type CostCenterDeleteInput,
} from '../data/validators'

const COST_CENTER_ENTITY_ID = 'ledger_posting_rules:cost_center'

const COST_CENTER_CODE_TAKEN_KEY = 'ledger_posting_rules.errors.costCenterCodeTaken'
const COST_CENTER_CODE_TAKEN_FALLBACK = 'A cost centre with this code already exists for this organization.'

type Scope = { organizationId: string; tenantId: string }

const costCenterCrudEvents: CrudEventsConfig<CostCenter> = {
  module: 'ledger_posting_rules',
  entity: 'cost_center',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const costCenterCrudIndexer: CrudIndexerConfig<CostCenter> = {
  entityType: E.ledger_posting_rules.cost_center,
}

async function costCenterReferencedByRule(em: EntityManager, costCenterId: string, scope: Scope): Promise<boolean> {
  const { DefaultAccountPostingRule } = await import('../data/entities')
  const count = await em.count(DefaultAccountPostingRule, {
    defaultCostCenterId: costCenterId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  return count > 0
}

const createCostCenterCommand: CommandHandler<CostCenterCreateInput, { costCenterId: string }> = {
  id: 'ledger_posting_rules.createCostCenter',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(costCenterCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope: Scope = { organizationId: parsed.organizationId, tenantId: parsed.tenantId }
    const { translate } = await resolveTranslations()

    const existing = await em.findOne(CostCenter, {
      code: parsed.code,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (existing) {
      throw conflict(translate(COST_CENTER_CODE_TAKEN_KEY, COST_CENTER_CODE_TAKEN_FALLBACK))
    }

    let record!: CostCenter
    await withUniqueConflict(
      COST_CENTER_CODE_UNIQUE,
      () => translate(COST_CENTER_CODE_TAKEN_KEY, COST_CENTER_CODE_TAKEN_FALLBACK),
      () =>
        runCrudCommandWrite({
          ctx,
          em,
          entityId: COST_CENTER_ENTITY_ID,
          action: 'created',
          scope,
          customFields: custom,
          events: costCenterCrudEvents,
          indexer: costCenterCrudIndexer,
          sideEffect: () => ({
            entity: record,
            identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
          }),
          phases: [
            () => {
              const now = new Date()
              record = em.create(CostCenter, {
                id: randomUUID(),
                organizationId: parsed.organizationId,
                tenantId: parsed.tenantId,
                code: parsed.code,
                name: parsed.name,
                isActive: parsed.isActive ?? true,
                createdAt: now,
                updatedAt: now,
              })
              em.persist(record)
            },
          ],
        }),
    )

    return { costCenterId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.createCostCenter', 'Create cost centre'),
      resourceKind: 'ledger_posting_rules.cost_center',
      resourceId: result.costCenterId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const updateCostCenterCommand: CommandHandler<CostCenterUpdateInput, { costCenterId: string }> = {
  id: 'ledger_posting_rules.updateCostCenter',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(costCenterUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const record = await em.findOne(CostCenter, { id: parsed.id, deletedAt: null, ...resolveRecordScopeFilter(ctx, parsed) })
    const { translate } = await resolveTranslations()
    if (!record) throw notFound(translate('ledger_posting_rules.errors.costCenterNotFound', 'Cost centre not found.'))
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

    const { UNALLOCATED_COST_CENTER_CODE } = await import('../lib/seedDefaults')
    if (record.code === UNALLOCATED_COST_CENTER_CODE) {
      if (parsed.code !== undefined && parsed.code !== record.code) {
        throw conflict(
          translate('ledger_posting_rules.errors.sentinelCostCenterCodeLocked', 'The code of the sentinel "UNALLOCATED" cost centre cannot be changed.'),
        )
      }
      if (parsed.isActive === false) {
        throw conflict(
          translate('ledger_posting_rules.errors.sentinelCostCenterCannotBeDeactivated', 'The sentinel "UNALLOCATED" cost centre cannot be deactivated.'),
        )
      }
    }

    if (parsed.code !== undefined && parsed.code !== record.code) {
      const existing = await em.findOne(CostCenter, {
        code: parsed.code,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        id: { $ne: record.id },
      })
      if (existing) throw conflict(translate(COST_CENTER_CODE_TAKEN_KEY, COST_CENTER_CODE_TAKEN_FALLBACK))
    }

    await withUniqueConflict(
      COST_CENTER_CODE_UNIQUE,
      () => translate(COST_CENTER_CODE_TAKEN_KEY, COST_CENTER_CODE_TAKEN_FALLBACK),
      () =>
        runCrudCommandWrite({
          ctx,
          em,
          entityId: COST_CENTER_ENTITY_ID,
          action: 'updated',
          scope,
          customFields: custom,
          events: costCenterCrudEvents,
          indexer: costCenterCrudIndexer,
          sideEffect: () => ({
            entity: record,
            identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
          }),
          phases: [
            () => {
              if (parsed.code !== undefined) record.code = parsed.code
              if (parsed.name !== undefined) record.name = parsed.name
              if (parsed.isActive !== undefined) record.isActive = parsed.isActive
              record.updatedAt = new Date()
              em.persist(record)
            },
          ],
        }),
    )

    return { costCenterId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.updateCostCenter', 'Update cost centre'),
      resourceKind: 'ledger_posting_rules.cost_center',
      resourceId: result.costCenterId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const deleteCostCenterCommand: CommandHandler<CostCenterDeleteInput, { costCenterId: string }> = {
  id: 'ledger_posting_rules.deleteCostCenter',
  async execute(rawInput, ctx) {
    const parsed = costCenterDeleteSchema.parse(rawInput ?? {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const record = await em.findOne(CostCenter, { id: parsed.id, deletedAt: null, ...resolveRecordScopeFilter(ctx, parsed) })
    const { translate } = await resolveTranslations()
    if (!record) throw notFound(translate('ledger_posting_rules.errors.costCenterNotFound', 'Cost centre not found.'))
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const scope: Scope = { organizationId: record.organizationId, tenantId: record.tenantId }

    const { UNALLOCATED_COST_CENTER_CODE } = await import('../lib/seedDefaults')
    if (record.code === UNALLOCATED_COST_CENTER_CODE) {
      throw conflict(
        translate('ledger_posting_rules.errors.sentinelCostCenterCannotBeDeleted', 'The sentinel "UNALLOCATED" cost centre cannot be deleted.'),
      )
    }

    await runCrudCommandWrite({
      ctx,
      em,
      entityId: COST_CENTER_ENTITY_ID,
      action: 'deleted',
      scope,
      events: costCenterCrudEvents,
      indexer: costCenterCrudIndexer,
      sideEffect: () => ({
        entity: record,
        identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      }),
      phases: [
        async () => {
          const locked = await lockLiveCostCenter(em, record.id, scope, LockMode.PESSIMISTIC_WRITE)
          if (!locked) throw notFound(translate('ledger_posting_rules.errors.costCenterNotFound', 'Cost centre not found.'))
          if (await costCenterReferencedByRule(em, record.id, scope)) {
            throw conflict(
              translate(
                'ledger_posting_rules.errors.costCenterStillInUseCannotDelete',
                'This cost centre cannot be deleted because a default account posting rule still uses it.',
              ),
            )
          }
          record.deletedAt = new Date()
          record.updatedAt = new Date()
          em.persist(record)
        },
      ],
    })

    return { costCenterId: record.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('ledger_posting_rules.audit.deleteCostCenter', 'Delete cost centre'),
      resourceKind: 'ledger_posting_rules.cost_center',
      resourceId: result.costCenterId,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

registerCommand(createCostCenterCommand)
registerCommand(updateCostCenterCommand)
registerCommand(deleteCostCenterCommand)
