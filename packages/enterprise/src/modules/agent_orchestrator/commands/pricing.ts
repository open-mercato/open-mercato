import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { loadInvokerAcl } from '../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../lib/access/invokeDenial'
import { AgentModelPriceSchedule } from '../data/entities'
import { pricingOverrideCreateSchema } from '../data/validators'
import { rulesContentHash, sortRules } from '../lib/pricing/sources'
import type { PriceRule } from '../lib/pricing/types'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'

/**
 * Tenant price overrides. A price change is a NEW version row — nothing is
 * ever updated in place — so `create` is the only write, `retire` soft-deletes
 * a version, and both are undoable through the audit log.
 */

export const CREATE_PRICING_OVERRIDE_COMMAND_ID = 'agent_orchestrator.pricing.overrides.create'
export const RETIRE_PRICING_OVERRIDE_COMMAND_ID = 'agent_orchestrator.pricing.overrides.retire'
export const PRICING_OVERRIDE_RESOURCE_KIND = 'agent_orchestrator.price_override'
export const PRICING_OVERRIDE_WRITE_FEATURES = ['agent_orchestrator.pricing.manage'] as const
const RESOURCE_KIND = PRICING_OVERRIDE_RESOURCE_KIND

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

/**
 * Changing model pricing overrides requires `pricing.manage` across every
 * organization of the tenant (or super admin). Fails closed.
 */
export async function hasPricingOverrideWriteAccess(
  container: CommandRuntimeContext['container'],
  auth: CommandRuntimeContext['auth'],
  tenantId: string | null,
): Promise<boolean> {
  return hasTenantWideFeatures(container, auth, tenantId, PRICING_OVERRIDE_WRITE_FEATURES)
}

async function assertPricingOverrideWriteAccess(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  if (!(await hasPricingOverrideWriteAccess(ctx.container, ctx.auth, tenantId))) {
    throw new CrudHttpError(403, { error: '[internal] price overrides need tenant-wide pricing.manage' })
  }
}

async function hasLegacyTenantSuperAdminAccess(ctx: CommandRuntimeContext, tenantId: string): Promise<boolean> {
  if (!ctx.auth || ctx.auth.tenantId !== tenantId) return false
  try {
    const acl = await loadInvokerAcl(ctx.container, invokerFromAuth(ctx.auth), { tenantId, organizationId: null })
    return acl.isSuperAdmin === true
  } catch {
    return false
  }
}

async function authorizeOverrideReplay(
  ctx: CommandRuntimeContext,
  payload: OverrideUndoPayload | null,
  logEntry?: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  const tenantId = payload?.tenantId ?? logEntry?.tenantId ?? null
  if (!payload?.id || !tenantId) {
    throw new CrudHttpError(400, { error: '[internal] price override undo payload is missing' })
  }
  assertTenant(ctx, tenantId)
  await assertPricingOverrideWriteAccess(ctx, tenantId)
  const targetOrganizationId = payload.organizationId !== undefined
    ? payload.organizationId
    : (logEntry?.organizationId ?? null)
  if (targetOrganizationId === null && !(await hasLegacyTenantSuperAdminAccess(ctx, tenantId))) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, { error: translate('agent_orchestrator.pricing.errors.legacySuperAdminOnly', 'Only a tenant super administrator can modify legacy tenant-wide price overrides.') })
  }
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
  findOptions?: { lockMode?: LockMode; refresh?: boolean },
): Promise<AgentModelPriceSchedule | null> {
  const criteria = { id, tenantId, source: 'override' }
  if (organizationId) {
    const scoped = await em.findOne(AgentModelPriceSchedule, { ...criteria, organizationId }, findOptions)
    if (scoped) return scoped
  }
  const legacy = await em.findOne(AgentModelPriceSchedule, { ...criteria, organizationId: null }, findOptions)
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

async function canReplayPricingOverride({ ctx, logEntry }: { ctx: CommandRuntimeContext; logEntry: { tenantId?: string | null; organizationId?: string | null; commandPayload?: unknown } }): Promise<boolean> {
  const payload = extractUndoPayload<OverrideUndoPayload>(logEntry)
  if (!payload?.id) return false
  const tenantId = payload.tenantId ?? logEntry.tenantId ?? null
  if (!tenantId) return false
  if (ctx.auth?.tenantId && ctx.auth.tenantId !== tenantId) return false
  if (!(await hasPricingOverrideWriteAccess(ctx.container, ctx.auth, tenantId))) return false
  const targetOrganizationId = payload.organizationId !== undefined ? payload.organizationId : (logEntry.organizationId ?? null)
  if (targetOrganizationId === null) {
    return hasLegacyTenantSuperAdminAccess(ctx, tenantId)
  }
  return true
}

export const createPricingOverrideCommand: CommandHandler<CreatePricingOverrideInput, { id: string }> = {
  id: CREATE_PRICING_OVERRIDE_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.pricing.manage'],
    tenantWide: true,
    canReplay: ({ ctx, logEntry }) => canReplayPricingOverride({ ctx, logEntry }),
  },
  async execute(rawInput, ctx) {
    const input = createInputSchema.parse(rawInput)
    assertTenant(ctx, input.tenantId)
    await assertPricingOverrideWriteAccess(ctx, input.tenantId)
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
  async authorizeReplay({ ctx, logEntry }) {
    await authorizeOverrideReplay(ctx, extractUndoPayload<OverrideUndoPayload>(logEntry), logEntry)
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
  replayAuthorization: {
    features: ['agent_orchestrator.pricing.manage'],
    tenantWide: true,
    canReplay: ({ ctx, logEntry }) => canReplayPricingOverride({ ctx, logEntry }),
  },
  async execute(rawInput, ctx) {
    const input = retireInputSchema.parse(rawInput)
    assertTenant(ctx, input.tenantId)
    await assertPricingOverrideWriteAccess(ctx, input.tenantId)
    const organizationId = await resolveCommandOrganizationId(ctx, input.organizationId)
    const { translate } = await resolveTranslations()
    return forkEm(ctx).transactional(async (tx) => {
      const row = await findOverride(tx, input.id, input.tenantId, organizationId, ctx, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
      })
      if (!row) {
        throw new CrudHttpError(404, {
          error: translate('agent_orchestrator.pricing.errors.overrideNotFound', 'Price override not found'),
        })
      }
      if (row.deletedAt) {
        enforceRecordGoneIsConflict({
          resourceKind: RESOURCE_KIND,
          resourceId: row.id,
          request: ctx.request ?? null,
        })
        throw new CrudHttpError(404, {
          error: translate('agent_orchestrator.pricing.errors.overrideNotFound', 'Price override not found'),
        })
      }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: RESOURCE_KIND,
        resourceId: row.id,
        current: row.updatedAt,
        request: ctx.request ?? null,
      })
      row.deletedAt = new Date()
      await tx.flush()
      return { id: row.id, organizationId: row.organizationId ?? null }
    })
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
  async authorizeReplay({ ctx, logEntry }) {
    await authorizeOverrideReplay(ctx, extractUndoPayload<OverrideUndoPayload>(logEntry), logEntry)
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
