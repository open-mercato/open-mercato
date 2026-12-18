import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPipeline, CustomerPipelineStage, CustomerDeal } from '../data/entities'
import {
  pipelineStageCreateSchema,
  pipelineStageUpdateSchema,
  pipelineStageDeleteSchema,
  pipelineStageReorderSchema,
  type PipelineStageCreateInput,
  type PipelineStageUpdateInput,
  type PipelineStageDeleteInput,
  type PipelineStageReorderInput,
} from '../data/validators'
import { ensureOrganizationBelongsToTenant, ensureOrganizationScope, ensureTenantScope, ensureDictionaryEntry, invalidateDictionaryKindCaches } from './shared'
import { CrudHttpError, badRequest, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'

const createPipelineStageCommand: CommandHandler<PipelineStageCreateInput, { stageId: string }> = {
  id: 'customers.pipeline-stages.create',
  async execute(rawInput, ctx) {
    const parsed = pipelineStageCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const pipeline = await findOneWithDecryption(
      em,
      CustomerPipeline,
      { id: parsed.pipelineId, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      {},
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!pipeline) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('customers.errors.pipeline_not_found', 'Pipeline not found'))
    }

    // Load the full ordered list once. We need it both to know where "end" is and to
    // shift any stages that occupy positions at or after the chosen insert point.
    const existingStages = await findWithDecryption(
      em,
      CustomerPipelineStage,
      {
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        pipelineId: parsed.pipelineId,
      },
      { orderBy: { order: 'ASC' } },
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )

    // Clamp the requested insert position into the legal range [0, length]. Anything
    // outside that range (negative, way past the end) collapses to "append" so we never
    // create stages that hop the visible board boundary.
    const requestedOrder = parsed.order
    const insertIndex =
      requestedOrder === undefined
        ? existingStages.length
        : Math.max(0, Math.min(requestedOrder, existingStages.length))
    // The position is an index into the sorted list, but stored `order` values can have
    // gaps (deleting a stage does not renumber the rest). Take the stored value of the
    // stage currently at that index, or one past the last stage when appending, so the
    // new stage lands at the requested position either way.
    const stageAtIndex = existingStages[insertIndex]
    const lastStage = existingStages[existingStages.length - 1]
    const insertOrder = stageAtIndex
      ? stageAtIndex.order
      : lastStage
        ? lastStage.order + 1
        : 0

    const stage = em.create(CustomerPipelineStage, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      pipelineId: parsed.pipelineId,
      label: parsed.label,
      order: insertOrder,
      defaultProbability: parsed.defaultProbability ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    await withAtomicFlush(em, [
      () => {
        // Shift the order of every stage at or after the insert position. Skipping
        // this step would either duplicate `order` values (silently corrupting kanban
        // ordering) or push the new stage to the wrong spot when re-sorting.
        if (requestedOrder !== undefined) {
          for (const existing of existingStages) {
            if (existing.order >= insertOrder) {
              existing.order += 1
              existing.updatedAt = new Date()
            }
          }
        }
        em.persist(stage)
      },
      async () => {
        await ensureDictionaryEntry(em, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          kind: 'pipeline_stage',
          value: stage.label,
          color: parsed.color,
          icon: parsed.icon,
        })
      },
    ], { transaction: true })

    await invalidateDictionaryKindCaches(ctx, parsed, ['pipeline_stage'])

    return { stageId: stage.id }
  },
}

const updatePipelineStageCommand: CommandHandler<PipelineStageUpdateInput, void> = {
  id: 'customers.pipeline-stages.update',
  async execute(rawInput, ctx) {
    const parsed = pipelineStageUpdateSchema.parse(rawInput)

    // Restrict the lookup to the caller's tenant/organization scope so a
    // wrong-tenant id returns 404 (same as a missing row), not 403 — avoids
    // leaking existence of stages outside the caller's scope.
    const callerTenantId = ctx.auth?.tenantId ?? null
    const callerOrganizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const stage = await findOneWithDecryption(em, CustomerPipelineStage, {
      id: parsed.id,
      ...(callerTenantId ? { tenantId: callerTenantId } : {}),
      ...(callerOrganizationId ? { organizationId: callerOrganizationId } : {}),
    })
    if (!stage) {
      enforceRecordGoneIsConflict({ resourceKind: 'customers.pipelineStage', resourceId: parsed.id, request: ctx.request ?? null })
      throw notFound('Pipeline stage not found')
    }

    ensureTenantScope(ctx, stage.tenantId)
    ensureOrganizationScope(ctx, stage.organizationId)

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'customers.pipelineStage',
      resourceId: stage.id,
      current: stage.updatedAt,
      request: ctx.request ?? null,
    })

    const dictionaryEntryTouched = parsed.label !== undefined || parsed.color !== undefined || parsed.icon !== undefined
    await withAtomicFlush(em, [
      () => {
        if (parsed.label !== undefined) stage.label = parsed.label
        if (parsed.order !== undefined) stage.order = parsed.order
        if (parsed.defaultProbability !== undefined) stage.defaultProbability = parsed.defaultProbability
        stage.updatedAt = new Date()
      },
      async () => {
        if (dictionaryEntryTouched) {
          await ensureDictionaryEntry(em, {
            tenantId: stage.tenantId,
            organizationId: stage.organizationId,
            kind: 'pipeline_stage',
            value: stage.label,
            color: parsed.color,
            icon: parsed.icon,
          })
        }
      },
    ], { transaction: true })

    if (dictionaryEntryTouched) {
      await invalidateDictionaryKindCaches(ctx, stage, ['pipeline_stage'])
    }
  },
}

const deletePipelineStageCommand: CommandHandler<PipelineStageDeleteInput, void> = {
  id: 'customers.pipeline-stages.delete',
  async execute(rawInput, ctx) {
    const parsed = pipelineStageDeleteSchema.parse(rawInput)

    // See update command above — scope the lookup to the caller's tenant/org so a
    // cross-tenant id returns 404, not 403.
    const callerTenantId = ctx.auth?.tenantId ?? null
    const callerOrganizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const stage = await findOneWithDecryption(em, CustomerPipelineStage, {
      id: parsed.id,
      ...(callerTenantId ? { tenantId: callerTenantId } : {}),
      ...(callerOrganizationId ? { organizationId: callerOrganizationId } : {}),
    })
    if (!stage) {
      enforceRecordGoneIsConflict({ resourceKind: 'customers.pipelineStage', resourceId: parsed.id, request: ctx.request ?? null })
      throw notFound('Pipeline stage not found')
    }

    ensureTenantScope(ctx, stage.tenantId)
    ensureOrganizationScope(ctx, stage.organizationId)

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'customers.pipelineStage',
      resourceId: stage.id,
      current: stage.updatedAt,
      request: ctx.request ?? null,
    })

    const activeDealsCount = await em.count(CustomerDeal, {
      pipelineStageId: parsed.id,
      deletedAt: null,
    })
    if (activeDealsCount > 0) {
      throw new CrudHttpError(409, { error: 'Cannot delete pipeline stage with active deals' })
    }

    em.remove(stage)
    await em.flush()
  },
}

const reorderPipelineStagesCommand: CommandHandler<PipelineStageReorderInput, void> = {
  id: 'customers.pipeline-stages.reorder',
  async execute(rawInput, ctx) {
    const parsed = pipelineStageReorderSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const ids = parsed.stages.map((s) => s.id)
    const stages = await findWithDecryption(
      em,
      CustomerPipelineStage,
      {
        id: { $in: ids },
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
      },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )

    const stageMap = new Map<string, CustomerPipelineStage>()
    stages.forEach((stage) => stageMap.set(stage.id, stage))

    for (const { id, order } of parsed.stages) {
      const stage = stageMap.get(id)
      if (!stage) continue
      stage.order = order
      stage.updatedAt = new Date()
    }

    await em.flush()
  },
}

registerCommand(createPipelineStageCommand)
registerCommand(updatePipelineStageCommand)
registerCommand(deletePipelineStageCommand)
registerCommand(reorderPipelineStagesCommand)

export {
  createPipelineStageCommand,
  updatePipelineStageCommand,
  deletePipelineStageCommand,
  reorderPipelineStagesCommand,
}
