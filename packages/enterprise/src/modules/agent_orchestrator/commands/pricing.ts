import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { loadInvokerAcl } from '../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../lib/access/invokeDenial'
import { AgentModelPriceSchedule } from '../data/entities'
import { pricingOverrideCreateSchema } from '../data/validators'
import { rulesContentHash, sortRules } from '../lib/pricing/sources'
import type { PriceRule } from '../lib/pricing/types'

/**
 * Tenant price overrides. A price change is a NEW version row — nothing is
 * ever updated in place — so `create` is the only write, `retire` soft-deletes
 * a version, and both are undoable through the audit log.
 */

export const CREATE_PRICING_OVERRIDE_COMMAND_ID = 'agent_orchestrator.pricing.overrides.create'
export const RETIRE_PRICING_OVERRIDE_COMMAND_ID = 'agent_orchestrator.pricing.overrides.retire'
const RESOURCE_KIND = 'agent_orchestrator.price_override'

const createInputSchema = pricingOverrideCreateSchema.and(
  z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().optional(),
  }),
)
export type CreatePricingOverrideInput = z.infer<typeof createInputSchema>

const retireInputSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().optional(),
})
export type RetirePricingOverrideInput = z.infer<typeof retireInputSchema>

type OverrideUndoPayload = { id: string; tenantId: string; organizationId?: string | null }

function assertTenant(ctx: CommandRuntimeContext, tenantId: string): void {
  if (ctx.auth?.tenantId && ctx.auth.tenantId !== tenantId) {
    throw new CrudHttpError(403, { error: '[internal] price override belongs to another tenant' })
  }
}

async function resolveCommandOrganizationId(ctx: CommandRuntimeContext, inputOrganizationId?: string | null): Promise<string> {
  const ctxOrgId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const resolved = inputOrganizationId ?? ctxOrgId
  if (!resolved || !z.string().uuid().safeParse(resolved).success) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, { error: translate('agent_orchestrator.pricing.errors.organizationRequired') })
  }
  if (ctxOrgId && ctxOrgId !== resolved) {
    throw new CrudHttpError(403, { error: '[internal] price override belongs to another organization' })
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(resolved)) {
    throw new CrudHttpError(403, { error: '[internal] price override belongs to another organization' })
  }
  return resolved
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function findOverride(
  em: EntityManager,
  id: string,
  tenantId: string,
  organizationId: string | null,
  ctx: CommandRuntimeContext,
): Promise<AgentModelPriceSchedule | null> {
  const criteria = { id, tenantId, source: 'override' }
  if (organizationId) {
    const scoped = await em.findOne(AgentModelPriceSchedule, { ...criteria, organizationId })
    if (scoped) return scoped
  }
  const legacy = await em.findOne(AgentModelPriceSchedule, { ...criteria, organizationId: null })
  if (!legacy) return null
  if (!ctx.auth || ctx.auth.tenantId !== tenantId) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, { error: translate('agent_orchestrator.pricing.errors.legacySuperAdminOnly', 'Only a tenant super administrator can modify legacy tenant-wide price overrides.') })
  }
  const acl = await loadInvokerAcl(ctx.container, invokerFromAuth(ctx.auth), { tenantId, organizationId: null })
  if (!acl.isSuperAdmin) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, { error: translate('agent_orchestrator.pricing.errors.legacySuperAdminOnly', 'Only a tenant super administrator can modify legacy tenant-wide price overrides.') })
  }
  return legacy
}

export const createPricingOverrideCommand: CommandHandler<CreatePricingOverrideInput, { id: string }> = {
  id: CREATE_PRICING_OVERRIDE_COMMAND_ID,
  isUndoable: true,
  async execute(rawInput, ctx) {
    const input = createInputSchema.parse(rawInput)
    assertTenant(ctx, input.tenantId)
    const organizationId = await resolveCommandOrganizationId(ctx, input.organizationId)
    const em = forkEm(ctx)
    const rules = sortRules(input.rules as PriceRule[])
    const row = em.create(AgentModelPriceSchedule, {
      tenantId: input.tenantId,
      organizationId,
      provider: input.provider,
      model: input.model,
      source: 'override',
      effectiveFrom: input.effectiveFrom ? new Date(input.effectiveFrom) : new Date(),
      currency: 'USD',
      rules: rules as unknown as Array<Record<string, unknown>>,
      contextWindow: input.contextWindow ?? null,
      notes: input.notes ?? null,
      contentHash: rulesContentHash(rules),
      createdBy: ctx.auth?.sub ?? null,
    })
    em.persist(row)
    await em.flush()
    return { id: row.id }
  },
  async buildLog({ input, result, ctx }) {
    const parsed = createInputSchema.parse(input)
    const organizationId = await resolveCommandOrganizationId(ctx, parsed.organizationId)
    const { translate } = await resolveTranslations()
    const undo: OverrideUndoPayload = { id: result.id, tenantId: parsed.tenantId, organizationId }
    return {
      actionLabel: translate('agent_orchestrator.audit.pricing.overrideCreate', 'Add model price override'),
      resourceKind: RESOURCE_KIND,
      resourceId: result.id,
      tenantId: parsed.tenantId,
      organizationId,
      snapshotBefore: null,
      snapshotAfter: { provider: parsed.provider, model: parsed.model, rules: parsed.rules },
      payload: { undo },
    }
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<OverrideUndoPayload>(logEntry)
    if (!payload?.id) return
    assertTenant(ctx, payload.tenantId)
    const organizationId = payload.organizationId == null ? null : await resolveCommandOrganizationId(ctx, payload.organizationId)
    const em = forkEm(ctx)
    const row = await findOverride(em, payload.id, payload.tenantId, organizationId, ctx)
    if (!row || row.deletedAt) return
    row.deletedAt = new Date()
    await em.flush()
  },
}

export const retirePricingOverrideCommand: CommandHandler<RetirePricingOverrideInput, { id: string; organizationId: string | null }> = {
  id: RETIRE_PRICING_OVERRIDE_COMMAND_ID,
  isUndoable: true,
  async execute(rawInput, ctx) {
    const input = retireInputSchema.parse(rawInput)
    assertTenant(ctx, input.tenantId)
    const organizationId = await resolveCommandOrganizationId(ctx, input.organizationId)
    const em = forkEm(ctx)
    const row = await findOverride(em, input.id, input.tenantId, organizationId, ctx)
    if (!row || row.deletedAt) throw new CrudHttpError(404, { error: 'Price override not found' })
    row.deletedAt = new Date()
    await em.flush()
    return { id: row.id, organizationId: row.organizationId ?? null }
  },
  async buildLog({ input, result }) {
    const parsed = retireInputSchema.parse(input)
    const organizationId = result.organizationId
    const { translate } = await resolveTranslations()
    const undo: OverrideUndoPayload = { id: result.id, tenantId: parsed.tenantId, organizationId }
    return {
      actionLabel: translate('agent_orchestrator.audit.pricing.overrideRetire', 'Retire model price override'),
      resourceKind: RESOURCE_KIND,
      resourceId: result.id,
      tenantId: parsed.tenantId,
      organizationId,
      payload: { undo },
    }
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<OverrideUndoPayload>(logEntry)
    if (!payload?.id) return
    assertTenant(ctx, payload.tenantId)
    const organizationId = payload.organizationId == null ? null : await resolveCommandOrganizationId(ctx, payload.organizationId)
    const em = forkEm(ctx)
    const row = await findOverride(em, payload.id, payload.tenantId, organizationId, ctx)
    if (!row || !row.deletedAt) return
    row.deletedAt = null
    await em.flush()
  },
}

registerCommand(createPricingOverrideCommand)
registerCommand(retirePricingOverrideCommand)
