import { z } from 'zod'
import { LockMode, type EntityManager, type FilterQuery } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, badRequest, conflict, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { CustomerGroup, CustomerGroupMembership, CustomerGroupTerms } from '../data/entities'
import { CUSTOMER_GROUP_MAX_ANCESTOR_DEPTH, customerGroupCreateSchema, customerGroupUpdateSchema, type CustomerGroupCreateInput, type CustomerGroupUpdateInput } from '../data/validators'
import { announceCustomerGroupTermsUpdated, emitCustomerGroupLifecycleEvent } from '../lib/groupEvents'
import {
  assertAllOrganizationsAccess,
  assertGroupMembershipsInScope,
  isCustomerInScope,
  isDefaultGroupOrAncestor,
  resolvePermittedOrganizationIdsForFeature,
} from '../lib/customerScope'
import { lockCustomerGroups } from '../lib/groupLock'
import { resolveCommandOrganizationId } from '../lib/authorizedOrgScope'
import { publishMembershipChange } from './groupMemberships'
import { afterCustomerGroupCommit, assertCustomerGroupReplayFeature, assertReplayVersion, indexCustomerGroupChange, writeManager } from './writeSupport'

function scopeFromContext(ctx: CommandRuntimeContext): { tenantId: string; organizationId?: string | null } {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) {
    throw new CrudHttpError(400, { error: '[internal] customer group scope is missing a tenant id' })
  }
  const organizationId = resolveCommandOrganizationId(ctx)
  return { tenantId, organizationId }
}

function parseCreateInput(input: Record<string, unknown>, ctx: CommandRuntimeContext): CustomerGroupCreateInput {
  return customerGroupCreateSchema.parse({ ...input, ...scopeFromContext(ctx) })
}

function parseUpdateInput(input: Record<string, unknown>, ctx: CommandRuntimeContext): CustomerGroupUpdateInput {
  return customerGroupUpdateSchema.parse({ ...input, ...scopeFromContext(ctx) })
}

function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function toCustomerGroupEntityData(input: CustomerGroupCreateInput) {
  return {
    organizationId: input.organizationId ?? null,
    tenantId: input.tenantId,
    code: input.code,
    name: input.name,
    description: input.description ?? null,
    kind: input.kind,
    parentId: input.parentId ?? null,
    priority: input.priority,
    isDefault: input.isDefault ?? false,
    isActive: input.isActive ?? true,
    metadata: input.metadata ?? null,
  }
}

// Scope fields (tenantId/organizationId) are deliberately excluded here — a group's
// tenant/organization is set once at creation and MUST NOT change on update.
function applyCustomerGroupUpdate(entity: CustomerGroup, input: CustomerGroupUpdateInput): void {
  if (hasOwn(input, 'code') && input.code) entity.code = input.code
  if (hasOwn(input, 'name') && input.name) entity.name = input.name
  if (hasOwn(input, 'description')) entity.description = input.description ?? null
  if (hasOwn(input, 'kind') && input.kind) entity.kind = input.kind
  if (hasOwn(input, 'parentId')) entity.parentId = input.parentId ?? null
  if (hasOwn(input, 'priority') && input.priority !== undefined) entity.priority = input.priority
  if (hasOwn(input, 'isDefault') && input.isDefault !== undefined) entity.isDefault = input.isDefault
  if (hasOwn(input, 'isActive') && input.isActive !== undefined) entity.isActive = input.isActive
  if (hasOwn(input, 'metadata')) entity.metadata = input.metadata ?? null
}

type Translate = (key: string, fallback?: string) => string

const CUSTOMER_GROUP_DEFAULT_UNIQUE_CONSTRAINT = 'customer_groups_tenant_default_unique'

// Clear-and-set cannot stop two CONCURRENT promotions: each clears the defaults it can
// see, then both set their own row, and the loser trips the partial unique index
// `customer_groups_tenant_default_unique`. That is a real conflict (the other write
// won), so it maps to a translated 409 instead of reaching the factory's generic 500.
export function toDefaultGroupConflict(err: unknown, translate: Translate): unknown {
  if (!isUniqueViolation(err, CUSTOMER_GROUP_DEFAULT_UNIQUE_CONSTRAINT)) return err
  return conflict(
    translate(
      'customer_groups.errors.defaultConflict',
      'Another customer group was made the default at the same time. Reload and try again.',
    ),
  )
}

const CUSTOMER_GROUP_CODE_UNIQUE_CONSTRAINT = 'customer_groups_tenant_code_unique'
const CUSTOMER_GROUP_PRIORITY_UNIQUE_CONSTRAINT = 'customer_groups_tenant_priority_unique'

// The pre-checks in `assertCustomerGroupWriteAllowed` cannot see a concurrent write that
// commits between the check and the flush; the partial unique indexes then reject the
// loser, which maps to the same translated 409 the pre-check answers.
export function toCustomerGroupUniqueConflict(err: unknown, translate: Translate): unknown {
  if (isUniqueViolation(err, CUSTOMER_GROUP_CODE_UNIQUE_CONSTRAINT)) {
    return conflict(translate('customer_groups.errors.codeDuplicate', 'A customer group with this code already exists.'))
  }
  if (isUniqueViolation(err, CUSTOMER_GROUP_PRIORITY_UNIQUE_CONSTRAINT)) {
    return conflict(
      translate('customer_groups.errors.priorityDuplicate', 'Another customer group already uses this priority.'),
    )
  }
  return toDefaultGroupConflict(err, translate)
}

export { assertGroupMembershipsInScope }

export type CustomerGroupNode = { id: string; parentId?: string | null }
export type CustomerGroupParentIssue = 'notFound' | 'self' | 'cycle' | 'tooDeep'

function measureSubtreeHeight(groups: CustomerGroupNode[], rootId: string): number {
  const childrenByParent = new Map<string, string[]>()
  for (const group of groups) {
    if (!group.parentId) continue
    const children = childrenByParent.get(group.parentId) ?? []
    children.push(group.id)
    childrenByParent.set(group.parentId, children)
  }
  const seen = new Set<string>([rootId])
  let level = [rootId]
  let height = 0
  while (level.length) {
    height += 1
    const next: string[] = []
    for (const id of level) {
      for (const childId of childrenByParent.get(id) ?? []) {
        if (seen.has(childId)) continue
        seen.add(childId)
        next.push(childId)
      }
    }
    level = next
  }
  return height
}

// Spec §5.1: `parent_id` must reference a live group of the same tenant, must not form
// a cycle, and the resulting hierarchy depth is capped — counting the new parent's
// ancestor chain plus the (moved) group's own subtree, so re-parenting a group with
// children cannot push a descendant past the cap either. `groups` is every live group
// of the tenant; `groupId` is null on create. The chain ends at the first ancestor that
// is not in `groups` (soft-deleted or dangling), exactly where the terms walk in
// `loadCustomerGroupAncestorChain` ends, so such an ancestor never counts toward the
// depth. Inactive ancestors DO count: activity is toggled freely, and reactivating a
// group must never produce an over-deep hierarchy.
export function findParentAssignmentIssue(
  groups: CustomerGroupNode[],
  groupId: string | null,
  parentId: string,
  maxDepth: number = CUSTOMER_GROUP_MAX_ANCESTOR_DEPTH,
): CustomerGroupParentIssue | null {
  if (groupId && parentId === groupId) return 'self'
  const byId = new Map(groups.map((group) => [group.id, group]))
  if (!byId.has(parentId)) return 'notFound'
  const visited = new Set<string>()
  let currentId: string | null = parentId
  let chainLength = 0
  while (currentId) {
    if (currentId === groupId || visited.has(currentId)) return 'cycle'
    const ancestor = byId.get(currentId)
    if (!ancestor) break
    visited.add(currentId)
    chainLength += 1
    currentId = ancestor.parentId ?? null
  }
  const subtreeHeight = groupId ? measureSubtreeHeight(groups, groupId) : 1
  return chainLength + subtreeHeight > maxDepth ? 'tooDeep' : null
}

const parentIssueMessages: Record<CustomerGroupParentIssue, { key: string; fallback: string }> = {
  notFound: { key: 'customer_groups.errors.parentNotFound', fallback: 'The selected parent group does not exist.' },
  self: { key: 'customer_groups.errors.parentSelf', fallback: 'A group cannot be its own parent.' },
  cycle: {
    key: 'customer_groups.errors.parentCycle',
    fallback: 'The selected parent is a descendant of this group, which would create a cycle.',
  },
  tooDeep: {
    key: 'customer_groups.errors.parentTooDeep',
    fallback: 'This parent would make the group hierarchy deeper than 5 levels.',
  },
}

export type CustomerGroupWriteCheck = {
  tenantId: string
  groupId: string | null
  code?: string
  priority?: number
  parentId?: string | null
}

// `code` and live `priority` are unique per tenant (spec §5.1, partial unique indexes in
// data/entities.ts). A raw unique violation would reach `makeCrudRoute`'s generic 500
// branch, so they are pre-checked with a translated 409 — the same pattern as
// `assertMembershipUnique` in `memberships/crud.ts`. Only fields present in `check` are
// validated, so an update that leaves a field unchanged skips its query.
export async function assertCustomerGroupWriteAllowed(
  em: EntityManager,
  check: CustomerGroupWriteCheck,
  translate: Translate,
): Promise<void> {
  const { tenantId, groupId } = check
  if (check.code !== undefined) {
    const where: FilterQuery<CustomerGroup> = { tenantId, code: check.code, deletedAt: null }
    if (groupId) where.id = { $ne: groupId }
    if ((await em.count(CustomerGroup, where)) > 0) {
      throw conflict(translate('customer_groups.errors.codeDuplicate', 'A customer group with this code already exists.'))
    }
  }
  if (check.priority !== undefined) {
    const where: FilterQuery<CustomerGroup> = { tenantId, priority: check.priority, deletedAt: null }
    if (groupId) where.id = { $ne: groupId }
    if ((await em.count(CustomerGroup, where)) > 0) {
      throw conflict(
        translate('customer_groups.errors.priorityDuplicate', 'Another customer group already uses this priority.'),
      )
    }
  }
  if (check.parentId) {
    const groups = await em.find(CustomerGroup, { tenantId, deletedAt: null })
    const issue = findParentAssignmentIssue(groups, groupId, check.parentId)
    if (issue) {
      const message = parentIssueMessages[issue]
      throw badRequest(translate(message.key, message.fallback))
    }
  }
}

const GROUP_RESOURCE_KIND = 'customer.groups.group'
const GROUP_ENTITY_TYPE = 'customer_groups:customer_group'
type Operation = 'create' | 'update' | 'delete'
const idSchema = z.string().uuid()

function snapshotGroup(group: CustomerGroup) {
  return {
    id: group.id,
    tenantId: group.tenantId,
    version: group.updatedAt.toISOString(),
    fields: {
      code: group.code, name: group.name, description: group.description ?? null, kind: group.kind,
      parentId: group.parentId ?? null, priority: group.priority, isDefault: group.isDefault,
      isActive: group.isActive, metadata: group.metadata ?? null,
    },
  }
}

type GroupSnapshot = ReturnType<typeof snapshotGroup>
type Cascade = { membershipIds: string[]; termsIds: string[]; deletedAt: string }
type GroupUndo = { before: GroupSnapshot | null; after: GroupSnapshot; previousDefault: GroupSnapshot | null; cascade: Cascade | null }
type GroupWriteResult = { id: string; isDefault: boolean; undo: GroupUndo; redoInput: Record<string, unknown> }

async function lockGroupWrites(em: EntityManager, tenantId: string): Promise<void> {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`customer_groups.group:${tenantId}`])
}

async function loadGroup(em: EntityManager, tenantId: string, id: string, deleted: boolean) {
  return em.findOne(CustomerGroup, { id, tenantId, deletedAt: deleted ? { $ne: null } : null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
}

async function lockGroupAndDefault(em: EntityManager, tenantId: string, id: string) {
  const previous = await em.findOne(CustomerGroup, { tenantId, isDefault: true, deletedAt: null, id: { $ne: id } }, { fields: ['id'] })
  if (previous) await lockCustomerGroups(em, tenantId, [id, previous.id])
}

async function clearPreviousDefault(em: EntityManager, tenantId: string, id?: string): Promise<CustomerGroup | null> {
  const previous = await em.findOne(CustomerGroup, {
    tenantId, isDefault: true, deletedAt: null, ...(id ? { id: { $ne: id } } : {}),
  }, { lockMode: LockMode.PESSIMISTIC_WRITE })
  if (!previous) return null
  previous.isDefault = false
  await em.flush()
  return previous
}

async function publishGroup(ctx: CommandRuntimeContext, row: CustomerGroup, action: 'created' | 'updated' | 'deleted') {
  await afterCustomerGroupCommit(ctx, async () => {
    await indexCustomerGroupChange(ctx, row, action, GROUP_ENTITY_TYPE)
    await invalidateCrudCache(ctx.container, GROUP_RESOURCE_KIND,
      { id: row.id, tenantId: row.tenantId, organizationId: null }, row.tenantId, action, ['customer.group'])
    await emitCustomerGroupLifecycleEvent(`customer_groups.group.${action}`, row)
  })
}

async function publishCascade(ctx: CommandRuntimeContext, memberships: CustomerGroupMembership[], terms: CustomerGroupTerms[], restore: boolean) {
  const action = restore ? 'created' : 'deleted'
  for (const membership of memberships) await publishMembershipChange(ctx, membership, action)
  for (const row of terms) {
    await afterCustomerGroupCommit(ctx, async () => {
      await indexCustomerGroupChange(ctx, row, action, 'customer_groups:customer_group_terms')
      await announceCustomerGroupTermsUpdated(ctx.container, row)
    })
  }
}

function changedGroup(translate: Translate) {
  return conflict(translate('customer_groups.errors.groupUndoConflict', 'This customer group changed after the recorded action.'))
}

function groupCommand(operation: Operation): Omit<CommandHandler<Record<string, unknown>, GroupWriteResult>, 'id' | 'replayAuthorization'> {
  return {
    atomicWrite: true,
    atomicReplay: true,
    authorizeReplay: ({ ctx, logEntry }) => assertCustomerGroupReplayFeature(ctx, 'customer_groups.groups.manage', {
      tenantId: logEntry.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: logEntry.organizationId ?? null,
      tenantWide: !logEntry.organizationId,
    }),
    async execute(raw, ctx) {
      const em = writeManager(ctx)
      const { tenantId } = scopeFromContext(ctx)
      const { translate } = await resolveTranslations()
      await ctx.beforeTransactionalWrite?.(em, raw)
      await lockGroupWrites(em, tenantId)
      let group: CustomerGroup
      let before: GroupSnapshot | null = null
      let previousDefault: CustomerGroup | null = null
      let cascade: Cascade | null = null
      let redoInput: Record<string, unknown>
      let memberships: CustomerGroupMembership[] = []
      let terms: CustomerGroupTerms[] = []
      try {
        const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.groups.manage')
        if (operation === 'create') {
          const parsed = parseCreateInput(raw, ctx)
          if (parsed.isDefault) assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
          await assertCustomerGroupWriteAllowed(em, { ...parsed, groupId: null }, translate)
          if (parsed.isDefault) previousDefault = await clearPreviousDefault(em, tenantId)
          group = em.create(CustomerGroup, toCustomerGroupEntityData(parsed))
          em.persist(group)
          redoInput = parsed
        } else {
          const id = idSchema.parse(raw.id)
          const parsed = operation === 'update' ? parseUpdateInput(raw, ctx) : null
          if (parsed?.isDefault) await lockGroupAndDefault(em, tenantId, id)
          const existing = await loadGroup(em, tenantId, id, false)
          if (!existing) {
            enforceRecordGoneIsConflict({ resourceKind: GROUP_RESOURCE_KIND, resourceId: id, request: ctx.request })
            throw notFound(translate('customer_groups.errors.notFound', 'Not found'))
          }
          if (organizationIds !== null) {
            await assertGroupMembershipsInScope(em, tenantId, id, organizationIds, translate, parsed ? 'update' : 'delete')
            const touchesDefault =
              existing.isDefault
              || parsed?.isDefault === true
              || await isDefaultGroupOrAncestor(em, tenantId, id)
            if (touchesDefault) assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
            if (parsed && parsed.priority !== undefined && parsed.priority !== existing.priority) {
              assertAllOrganizationsAccess(organizationIds, translate, 'priority')
            }
          }
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: GROUP_RESOURCE_KIND, resourceId: id, current: existing.updatedAt, request: ctx.request,
          })
          group = existing
          before = snapshotGroup(group)
          if (parsed) {
            const nextParentId = hasOwn(parsed, 'parentId') ? parsed.parentId ?? null : undefined
            await assertCustomerGroupWriteAllowed(em, {
              tenantId, groupId: id,
              code: parsed.code !== group.code ? parsed.code : undefined,
              priority: parsed.priority !== group.priority ? parsed.priority : undefined,
              parentId: nextParentId !== (group.parentId ?? null) ? nextParentId : undefined,
            }, translate)
            if (parsed.isDefault) previousDefault = await clearPreviousDefault(em, tenantId, id)
            applyCustomerGroupUpdate(group, parsed)
            redoInput = parsed
          } else {
            memberships = await em.find(CustomerGroupMembership, { tenantId, groupId: id, deletedAt: null })
            terms = await em.find(CustomerGroupTerms, { tenantId, groupId: id, deletedAt: null })
            const deletedAt = new Date()
            for (const row of [...memberships, ...terms, group]) row.deletedAt = deletedAt
            cascade = { membershipIds: memberships.map((row) => row.id), termsIds: terms.map((row) => row.id), deletedAt: deletedAt.toISOString() }
            redoInput = { id }
          }
        }
        await em.flush()
      } catch (error) {
        throw toCustomerGroupUniqueConflict(error, translate)
      }
      await publishGroup(ctx, group, operation === 'create' ? 'created' : operation === 'update' ? 'updated' : 'deleted')
      if (previousDefault) await publishGroup(ctx, previousDefault, 'updated')
      await publishCascade(ctx, memberships, terms, false)
      return { id: group.id, isDefault: group.isDefault, redoInput, undo: {
        before, after: snapshotGroup(group), previousDefault: previousDefault ? snapshotGroup(previousDefault) : null, cascade,
      } }
    },
    async buildLog({ result, ctx }) {
      const { translate } = await resolveTranslations()
      const labels = {
        create: () => translate('customer_groups.audit.groups.create', 'Create customer group'),
        update: () => translate('customer_groups.audit.groups.update', 'Update customer group'),
        delete: () => translate('customer_groups.audit.groups.delete', 'Delete customer group'),
      }
      return {
        tenantId: result.undo.after.tenantId,
        organizationId: ctx.selectedOrganizationId,
        resourceKind: GROUP_RESOURCE_KIND,
        resourceId: result.id,
        actionLabel: labels[operation](),
        payload: { undo: result.undo },
        redoInput: result.redoInput,
      }
    },
    async undo({ logEntry, ctx }) {
      const undo = extractUndoPayload<GroupUndo>(logEntry)
      if (!undo?.after) throw new Error('[internal] Missing customer group undo snapshot')
      const { id, tenantId, version } = undo.after
      ensureTenantScope(ctx, tenantId)
      const em = writeManager(ctx)
      const { translate } = await resolveTranslations()
      await lockGroupWrites(em, tenantId)
      if (undo.previousDefault) await lockCustomerGroups(em, tenantId, [id, undo.previousDefault.id])
      const group = await loadGroup(em, tenantId, id, operation === 'delete')
      if (!group) throw changedGroup(translate)
      assertReplayVersion(group.updatedAt, version)
      const previousDefault = undo.previousDefault ? await loadGroup(em, tenantId, undo.previousDefault.id, false) : null
      if (undo.previousDefault) {
        if (!previousDefault) throw changedGroup(translate)
        assertReplayVersion(previousDefault.updatedAt, undo.previousDefault.version)
      }
      const competingDefault = undo.before?.fields.isDefault || previousDefault
        ? await em.findOne(CustomerGroup, { tenantId, isDefault: true, deletedAt: null, id: { $ne: id } })
        : null
      if (competingDefault) throw changedGroup(translate)
      const organizationIds = await resolvePermittedOrganizationIdsForFeature(ctx, em, 'customer_groups.groups.manage')
      if (organizationIds !== null) {
        if (operation === 'update') {
          await assertGroupMembershipsInScope(em, tenantId, id, organizationIds, translate, 'update')
          const touchesDefault =
            group.isDefault
            || undo.before?.fields.isDefault === true
            || Boolean(undo.previousDefault)
            || await isDefaultGroupOrAncestor(em, tenantId, id)
          if (touchesDefault) assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
          if (undo.before && undo.before.fields.priority !== group.priority) {
            assertAllOrganizationsAccess(organizationIds, translate, 'priority')
          }
        } else if (operation === 'create') {
          await assertGroupMembershipsInScope(em, tenantId, id, organizationIds, translate, 'delete')
          if (group.isDefault || Boolean(undo.previousDefault) || await isDefaultGroupOrAncestor(em, tenantId, id)) {
            assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
          }
        } else {
          await assertGroupMembershipsInScope(em, tenantId, id, organizationIds, translate, 'update')
          if (undo.before?.fields.isDefault || await isDefaultGroupOrAncestor(em, tenantId, id)) {
            assertAllOrganizationsAccess(organizationIds, translate, 'defaultGroup')
          }
        }
      }
      const scope = { tenantId, organizationIds }
      let memberships: CustomerGroupMembership[] = []
      let terms: CustomerGroupTerms[] = []
      if (undo.cascade) {
        const deletedAt = new Date(undo.cascade.deletedAt)
        memberships = await em.find(CustomerGroupMembership, { tenantId, groupId: id, deletedAt })
        terms = await em.find(CustomerGroupTerms, { tenantId, groupId: id, deletedAt })
        const membershipIds = new Set(undo.cascade.membershipIds)
        const termsIds = new Set(undo.cascade.termsIds)
        if (memberships.length !== membershipIds.size || memberships.some((row) => !membershipIds.has(row.id))
          || terms.length !== termsIds.size || terms.some((row) => !termsIds.has(row.id))) throw changedGroup(translate)
        for (const customerId of new Set(memberships.map((row) => row.customerId))) {
          if (!await isCustomerInScope(em, customerId, scope, { includeDeleted: true })) throw changedGroup(translate)
        }
      }
      if (undo.before) {
        const fields = undo.before.fields
        await assertCustomerGroupWriteAllowed(em, {
          tenantId, groupId: id, code: fields.code, priority: fields.priority,
          parentId: operation === 'delete' || fields.parentId !== group.parentId ? fields.parentId : undefined,
        }, translate)
        em.assign(group, { ...fields, deletedAt: null })
      } else {
        const dependants = await em.count(CustomerGroup, { tenantId, parentId: id, deletedAt: null })
          + await em.count(CustomerGroupMembership, { tenantId, groupId: id, deletedAt: null })
          + await em.count(CustomerGroupTerms, { tenantId, groupId: id, deletedAt: null })
        if (dependants) throw changedGroup(translate)
        group.deletedAt = new Date()
      }
      try {
        await em.flush()
        for (const row of [...memberships, ...terms]) row.deletedAt = null
        if (previousDefault) previousDefault.isDefault = true
        await em.flush()
      } catch (error) {
        throw toCustomerGroupUniqueConflict(error, translate)
      }
      await publishGroup(ctx, group, operation === 'create' ? 'deleted' : operation === 'update' ? 'updated' : 'created')
      if (previousDefault) await publishGroup(ctx, previousDefault, 'updated')
      await publishCascade(ctx, memberships, terms, true)
    },
  }
}

export const createCustomerGroup: CommandHandler<Record<string, unknown>, GroupWriteResult> = {
  id: 'customer_groups.groups.create',
  replayAuthorization: { features: ['customer_groups.groups.manage'] },
  ...groupCommand('create'),
}
export const updateCustomerGroup: CommandHandler<Record<string, unknown>, GroupWriteResult> = {
  id: 'customer_groups.groups.update',
  replayAuthorization: { features: ['customer_groups.groups.manage'] },
  ...groupCommand('update'),
}
export const deleteCustomerGroup: CommandHandler<Record<string, unknown>, GroupWriteResult> = {
  id: 'customer_groups.groups.delete',
  replayAuthorization: { features: ['customer_groups.groups.manage'] },
  ...groupCommand('delete'),
}

registerCommand(createCustomerGroup)
registerCommand(updateCustomerGroup)
registerCommand(deleteCustomerGroup)
