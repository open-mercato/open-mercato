import { z } from 'zod'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { canonicalizeResourceTag, invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { conflict, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerGroup } from '../data/entities'
import { customerGroupReorderSchema, type CustomerGroupReorderInput } from '../data/validators'
import { emitCustomerGroupLifecycleEvent } from '../lib/groupEvents'
import {
  assertAllOrganizationsAccess,
  assertGroupMembershipsInScope,
  resolvePermittedOrganizationIdsForFeature,
} from '../lib/customerScope'
import { afterCustomerGroupCommit, assertCustomerGroupReplayFeature, indexCustomerGroupChange } from './writeSupport'

// Spec §14 Phase 1, R4 mitigation: "Import assigns priorities in gaps of 10 and
// renumbers on conflict; the admin list supports drag-reorder which rewrites
// priorities in one transaction." Gaps of 10 leave room for a future import or
// manual reprioritization to slot a group between two existing ones without
// renumbering the whole tenant.
const PRIORITY_STEP = 10

// `CustomerGroup.priority` carries the partial unique index
// `(tenant_id, priority) WHERE deleted_at IS NULL` (see data/entities.ts). It is a
// unique INDEX, so it can never be DEFERRABLE, and Postgres checks it row by row
// while a statement runs — not at statement or transaction end. Writing the final
// priorities straight over the current ones therefore collides on any swap
// (A 10→20 while B still holds 20). Any remaining unique violation (a concurrent
// create/adopt/reorder that landed between our read and our write) is surfaced as a
// clean 409 instead of a raw 500.

// The group list route's CRUD cache resource kind. `customer_groups.group` is the
// events-derived kind; `CustomerGroup` is the entity-name-derived fallback
// `makeCrudRoute` uses when no `events` config is declared — both are flushed so the
// admin list never serves pre-reorder priorities whichever one the route resolves to.
const CUSTOMER_GROUP_CACHE_RESOURCE = canonicalizeResourceTag('customer_groups.group') ?? 'customer_groups.group'
const CUSTOMER_GROUP_CACHE_ALIASES = [canonicalizeResourceTag('CustomerGroup') ?? 'customer.group']

type PriorityAssignment = { group: CustomerGroup; original: number; temporary: number; final: number }

/**
 * Computes the final priority for every listed group that resolves in the tenant.
 *
 * Two documented regimes, chosen so the result can never collide with a group
 * that is NOT being rewritten:
 * - Full ordering (the listed ids cover every non-deleted group in the tenant — what
 *   the admin list sends on its unfiltered view): priorities are renumbered to
 *   `(position + 1) * PRIORITY_STEP` following the list order. Every row in the
 *   tenant is rewritten, so nothing outside the list can hold one of those values.
 * - Partial ordering (any other non-deleted group is left out): the listed groups
 *   are reordered among the priority values they ALREADY hold (sorted ascending and
 *   handed out in list order). Groups outside the list keep their priority untouched
 *   and their precedence relative to the listed ones is unchanged, so a partial
 *   reorder never silently renumbers — or collides with — a group the caller did not
 *   mention, and replaying the previous order restores the exact previous values.
 *
 * Unknown / other-tenant / soft-deleted ids are skipped (still consuming their
 * position in the full-ordering regime); duplicate ids keep their first position.
 */
function planPriorityAssignments(ids: string[], tenantGroups: CustomerGroup[]): PriorityAssignment[] {
  const groupsById = new Map(tenantGroups.map((group) => [group.id, group]))
  const positions = new Map<string, number>()
  ids.forEach((id, index) => {
    if (!positions.has(id)) positions.set(id, index)
  })
  const targets = Array.from(positions.keys())
    .map((id) => groupsById.get(id))
    .filter((group): group is CustomerGroup => Boolean(group))
  if (!targets.length) return []

  const isFullOrdering = targets.length === tenantGroups.length
  const ownSlots = targets.map((group) => group.priority).sort((left, right) => left - right)

  // Temporary values sit strictly below every priority currently held in the tenant
  // (including adopted orphans, which live below the tenant minimum — see
  // `lib/reconcile.ts` `adoptOrphanedCustomerGroups`) and are distinct from each
  // other, so the first write pass can never hit the unique index.
  const tenantMinimum = tenantGroups.reduce((min, group) => Math.min(min, group.priority), 0)
  const temporaryBase = tenantMinimum - 1

  return targets.map((group, index) => ({
    group,
    original: group.priority,
    temporary: temporaryBase - index,
    final: isFullOrdering ? ((positions.get(group.id) ?? index) + 1) * PRIORITY_STEP : ownSlots[index],
  }))
}

const reorderSnapshotSchema = z.object({
  tenantId: z.string().uuid(),
  priorities: z.array(z.object({ id: z.string().uuid(), before: z.number().int(), after: z.number().int() })),
})
type ReorderSnapshot = z.infer<typeof reorderSnapshotSchema>

async function priorityConflict() {
  const { translate } = await resolveTranslations()
  return conflict(translate(
    'customer_groups.errors.reorderConflict',
    'Another change affected group priorities. Reload and try again.',
  ))
}

async function writePriorities(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  tenantId: string,
  assignments: PriorityAssignment[],
): Promise<void> {
  try {
    await withAtomicFlush(
      em,
      [
        () => {
          for (const assignment of assignments) assignment.group.priority = assignment.temporary
        },
        () => {
          const now = new Date()
          for (const assignment of assignments) {
            assignment.group.priority = assignment.final
            assignment.group.updatedAt = now
          }
        },
      ],
      { transaction: !ctx.transactionalEm, label: 'customer_groups.groups.reorder' },
    )
  } catch (err) {
    if (isUniqueViolation(err)) throw await priorityConflict()
    throw err
  }

  await afterCustomerGroupCommit(ctx, async () => {
    for (const { group, final, original } of assignments) {
      const identifiers = { id: group.id, tenantId, organizationId: null }
      await indexCustomerGroupChange(ctx, group, 'updated', 'customer_groups:customer_group')
      await invalidateCrudCache(ctx.container, CUSTOMER_GROUP_CACHE_RESOURCE, identifiers, tenantId, 'updated', CUSTOMER_GROUP_CACHE_ALIASES)
      if (final !== original) await emitCustomerGroupLifecycleEvent('customer_groups.group.updated', { id: group.id, tenantId })
    }
  })
}

async function loadTenantGroups(em: EntityManager, ctx: CommandRuntimeContext, tenantId: string) {
  return em.find(CustomerGroup, { tenantId, deletedAt: null }, ctx.transactionalEm ? {
    lockMode: LockMode.PESSIMISTIC_WRITE,
    orderBy: { id: 'asc' },
  } : undefined)
}

const reorderCustomerGroupsCommand: CommandHandler<CustomerGroupReorderInput, ReorderSnapshot | undefined> = {
  id: 'customer_groups.groups.reorder',
  replayAuthorization: {
    features: ['customer_groups.groups.manage'],
    tenantWide: true,
  },
  atomicWrite: true,
  atomicReplay: true,
  authorizeReplay: ({ ctx, logEntry }) => assertCustomerGroupReplayFeature(ctx, 'customer_groups.groups.manage', {
    tenantId: logEntry.tenantId ?? ctx.auth?.tenantId ?? null,
    tenantWide: true,
  }),
  async execute(rawInput, ctx) {
    const parsed = customerGroupReorderSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    await ctx.beforeTransactionalWrite?.(em, parsed)
    const tenantGroups = await loadTenantGroups(em, ctx, parsed.tenantId)
    const assignments = planPriorityAssignments(parsed.ids, tenantGroups)
    const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.groups.manage')
    if (organizationIds !== null) {
      const { translate } = await resolveTranslations()
      await assertGroupMembershipsInScope(
        em,
        parsed.tenantId,
        assignments.map(({ group }) => group.id),
        organizationIds,
        translate,
        'reorder',
      )
      assertAllOrganizationsAccess(organizationIds, translate, 'priority')
    }
    if (!assignments.length) return
    await writePriorities(em, ctx, parsed.tenantId, assignments)
    return {
      tenantId: parsed.tenantId,
      priorities: assignments.map(({ group, original, final }) => ({ id: group.id, before: original, after: final })),
    }
  },
  async buildLog({ result, ctx }) {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      tenantId: result.tenantId,
      organizationId: ctx.selectedOrganizationId,
      resourceKind: 'customer_groups.group',
      resourceId: result.tenantId,
      actionLabel: translate('customer_groups.audit.groups.reorder', 'Reorder customer groups'),
      payload: { undo: result },
    }
  },
  async undo({ logEntry, ctx }) {
    const snapshot = reorderSnapshotSchema.parse(extractUndoPayload(logEntry))
    ensureTenantScope(ctx, snapshot.tenantId)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const tenantGroups = await loadTenantGroups(em, ctx, snapshot.tenantId)
    const byId = new Map(tenantGroups.map((group) => [group.id, group]))
    const temporaryBase = tenantGroups.reduce((min, group) => Math.min(min, group.priority), 0) - 1
    const assignments = []
    for (const entry of snapshot.priorities) {
      const group = byId.get(entry.id)
      if (!group || group.priority !== entry.after) throw await priorityConflict()
      assignments.push({ group, original: entry.after, temporary: temporaryBase - assignments.length, final: entry.before })
    }
    const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.groups.manage')
    if (organizationIds !== null) {
      const { translate } = await resolveTranslations()
      await assertGroupMembershipsInScope(
        em,
        snapshot.tenantId,
        assignments.map(({ group }) => group.id),
        organizationIds,
        translate,
        'reorder',
      )
      assertAllOrganizationsAccess(organizationIds, translate, 'priority')
    }
    await writePriorities(em, ctx, snapshot.tenantId, assignments)
  },
}

registerCommand(reorderCustomerGroupsCommand)

export { reorderCustomerGroupsCommand }
