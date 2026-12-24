import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError, badRequest, conflict, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerGroup, CustomerGroupMembership, bindAuthorizedMembershipUpdate } from '../data/entities'
import { emitCustomerGroupsEvent } from '../events'
import {
  findCustomerInScope,
  isCustomerInScope,
} from '../lib/customerScope'
import { isMembershipValidAt } from '../services/customerGroupsService'
import {
  customerGroupMembershipCreateSchema,
  customerGroupMembershipUpdateSchema,
  type CustomerGroupMembershipCreateInput,
  type CustomerGroupMembershipUpdateInput,
} from '../data/validators'

import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import { lockCustomerGroups, lockCustomerGroupMembership } from '../lib/groupLock'
import { afterCustomerGroupCommit, assertCustomerGroupReplayFeature, assertReplayVersion, indexCustomerGroupChange, writeManager } from './writeSupport'

type RawCustomerGroupMembershipInput = Record<string, unknown>
const MEMBERSHIP_RESOURCE_KIND = 'customer.group.membership'
const MEMBERSHIP_ENTITY_TYPE = 'customer_groups:customer_group_membership'
const membershipManageFeature = 'customer_groups.memberships.manage'
type MembershipOperation = 'create' | 'update' | 'delete'

export function membershipScopeFromContext(ctx: CommandRuntimeContext): { tenantId: string } {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) {
    throw new CrudHttpError(400, { error: '[internal] customer group membership scope is missing a tenant id' })
  }
  return { tenantId }
}

const uuidSchema = z.string().uuid()

// `assigned_by_user_id` is an audit column: it records the acting user, so it is
// taken from the session and never from the request body. API-key callers have
// no user id (`sub` is `api_key:<id>`) and are recorded as null.
export function actorUserIdFromContext(ctx: CommandRuntimeContext): string | null {
  const auth = ctx.auth
  if (!auth || auth.isApiKey) return null
  return uuidSchema.safeParse(auth.sub).success ? auth.sub : null
}

function normalizeCreatePayload(input: RawCustomerGroupMembershipInput, ctx: CommandRuntimeContext): Record<string, unknown> {
  const { organizationId: _ignoredOrganizationId, ...rest } = input
  return { ...rest, ...membershipScopeFromContext(ctx), assignedByUserId: actorUserIdFromContext(ctx) }
}

function normalizeUpdatePayload(input: RawCustomerGroupMembershipInput, ctx: CommandRuntimeContext): Record<string, unknown> {
  const {
    assignedByUserId: _ignoredAssignedByUserId,
    organizationId: _ignoredOrganizationId,
    ...rest
  } = input
  return { ...rest, ...membershipScopeFromContext(ctx) }
}

function parseCreateInput(input: RawCustomerGroupMembershipInput, ctx: CommandRuntimeContext): CustomerGroupMembershipCreateInput {
  return customerGroupMembershipCreateSchema.parse(normalizeCreatePayload(input, ctx))
}

function parseUpdateInput(input: RawCustomerGroupMembershipInput, ctx: CommandRuntimeContext): CustomerGroupMembershipUpdateInput {
  return customerGroupMembershipUpdateSchema.parse(normalizeUpdatePayload(input, ctx))
}

function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function toCustomerGroupMembershipEntityData(
  input: CustomerGroupMembershipCreateInput,
  organizationId: string | null,
) {
  return {
    organizationId,
    tenantId: input.tenantId,
    groupId: input.groupId,
    customerId: input.customerId,
    source: input.source ?? 'manual',
    validFrom: input.validFrom ?? null,
    validUntil: input.validUntil ?? null,
    assignedByUserId: input.assignedByUserId ?? null,
    notes: input.notes ?? null,
  }
}

// Scope fields (tenantId/organizationId) are never taken from the body — same rule
// as `applyCustomerGroupUpdate` in `../crud.ts`. The organization only follows the
// customer when a membership is moved onto another customer.
function applyCustomerGroupMembershipUpdate(
  entity: CustomerGroupMembership,
  input: CustomerGroupMembershipUpdateInput,
  actorUserId: string | null,
  customerOrganization: { found: boolean; organizationId: string | null },
): void {
  const reassigned =
    (hasOwn(input, 'groupId') && !!input.groupId && input.groupId !== entity.groupId)
    || (hasOwn(input, 'customerId') && !!input.customerId && input.customerId !== entity.customerId)
  if (hasOwn(input, 'groupId') && input.groupId) entity.groupId = input.groupId
  if (hasOwn(input, 'customerId') && input.customerId) entity.customerId = input.customerId
  if (hasOwn(input, 'source') && input.source) entity.source = input.source
  if (hasOwn(input, 'validFrom')) entity.validFrom = input.validFrom ?? null
  if (hasOwn(input, 'validUntil')) entity.validUntil = input.validUntil ?? null
  if (reassigned) entity.assignedByUserId = actorUserId
  if (customerOrganization.found) entity.organizationId = customerOrganization.organizationId
  if (hasOwn(input, 'notes')) entity.notes = input.notes ?? null
}

async function assertMembershipUnique(
  em: EntityManager,
  scope: { tenantId: string },
  groupId: string,
  customerId: string,
  excludeId: string | null,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  const where: FilterQuery<CustomerGroupMembership> = {
    tenantId: scope.tenantId,
    groupId,
    customerId,
    deletedAt: null,
  }
  if (excludeId) where.id = { $ne: excludeId }
  const existing = await em.count(CustomerGroupMembership, where)
  if (existing > 0) {
    throw conflict(
      translate('customer_groups.errors.membershipDuplicate', 'This customer is already a member of this group.'),
    )
  }
}

const MEMBERSHIP_ACTIVE_UNIQUE_CONSTRAINT = 'customer_group_memberships_active_unique'

// The pre-check cannot see a concurrent write committing between the check and the
// flush; the partial unique index then rejects the loser with the same 409.
export function toMembershipUniqueConflict(
  err: unknown,
  translate: (key: string, fallback?: string) => string,
): unknown {
  if (!isUniqueViolation(err, MEMBERSHIP_ACTIVE_UNIQUE_CONSTRAINT)) return err
  return conflict(
    translate('customer_groups.errors.membershipDuplicate', 'This customer is already a member of this group.'),
  )
}

// `groupId` is a plain uuid column (no FK, see data/entities.ts), so nothing else stops
// a membership pointing at a deleted group or at another tenant's group.
export async function assertMembershipGroupExists(
  em: EntityManager,
  scope: { tenantId: string },
  groupId: string,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  const existing = await em.count(CustomerGroup, { id: groupId, tenantId: scope.tenantId, deletedAt: null })
  if (existing === 0) {
    throw badRequest(
      translate('customer_groups.errors.membershipGroupNotFound', 'The selected customer group does not exist.'),
    )
  }
}

type MembershipEventId = 'customer_groups.membership.added' | 'customer_groups.membership.removed'
type MembershipEventTarget = Pick<CustomerGroupMembership, 'id' | 'tenantId' | 'organizationId' | 'groupId' | 'customerId'>

// See `lib/customerScope.ts`: the customer a membership names must be visible in the
// caller's organization scope. A new customer reference that is out of scope reads as
// "does not exist" (400, like an unknown group); an existing membership whose customer
// is out of scope reads as 404, so neither reveals that the customer exists elsewhere.
export async function assertMembershipCustomerInScope(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  customerId: string,
  translate: (key: string, fallback?: string) => string,
): Promise<string | null> {
  const { tenantId } = membershipScopeFromContext(ctx)
  const customer = await findCustomerInScope(em, customerId, { tenantId, organizationIds: ctx.organizationIds })
  if (customer) return customer.organizationId
  throw badRequest(
    translate('customer_groups.errors.membershipCustomerNotFound', 'The selected customer does not exist.'),
  )
}

async function assertExistingMembershipInScope(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  membership: CustomerGroupMembership | null,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  if (!membership) return
  const { tenantId } = membershipScopeFromContext(ctx)
  const scope = { tenantId, organizationIds: ctx.organizationIds }
  // A soft-deleted customer keeps its organization, so its leftover memberships stay
  // manageable (removable) by callers who can see that organization.
  if (await isCustomerInScope(em, membership.customerId, scope, { includeDeleted: true })) return
  throw notFound(translate('customer_groups.errors.membershipNotFound', 'Customer group membership not found.'))
}

// The body-level refine only sees the fields a request sends, so a patch that moves
// one end of the window must also be checked against the stored other end.
export function assertMembershipValidityWindow(
  existing: Pick<CustomerGroupMembership, 'validFrom' | 'validUntil'>,
  input: CustomerGroupMembershipUpdateInput,
  translate: (key: string, fallback?: string) => string,
): void {
  const validFrom = hasOwn(input, 'validFrom') ? input.validFrom ?? null : existing.validFrom ?? null
  const validUntil = hasOwn(input, 'validUntil') ? input.validUntil ?? null : existing.validUntil ?? null
  if (!validFrom || !validUntil || validFrom <= validUntil) return
  throw badRequest(
    translate('customer_groups.errors.membershipValidityRange', 'Valid until must be on or after valid from.'),
  )
}

// Spec §10: `membership.added` / `.removed` MUST fire so buyer-context and price caches
// keyed on the customer are invalidated. The declared ids are not the factory's
// `created`/`deleted` shape, so they are emitted from the hooks instead of `events:`.
export async function emitMembershipEvent(
  eventId: MembershipEventId,
  membership: MembershipEventTarget,
): Promise<void> {
  const organizationId = membership.organizationId ?? null
  await emitCustomerGroupsEvent(
    eventId,
    {
      id: membership.id,
      tenantId: membership.tenantId,
      organizationId,
      groupId: membership.groupId,
      customerId: membership.customerId,
    },
    { persistent: true, tenantId: membership.tenantId, organizationId },
  )
}

type MembershipStateBeforeUpdate = { groupId: string; customerId: string; validAtUpdate: boolean; organizationId?: string | null }

// Spec §10 caches are keyed on the customer, so an update that changes WHICH customer
// is in WHICH group, or brings an expired / not-yet-started membership back into its
// validity window, must fire the same events as a remove + add. Only the declared
// `added` / `removed` ids exist (no `membership.updated`), so a move emits both and a
// renewal emits `added`. Other edits (notes, source, a still-valid window) emit nothing.
export function membershipUpdateEvents(
  before: MembershipStateBeforeUpdate,
  after: MembershipEventTarget & Pick<CustomerGroupMembership, 'validFrom' | 'validUntil'>,
  at: Date,
): Array<{ eventId: MembershipEventId; membership: MembershipEventTarget }> {
  const moved = before.groupId !== after.groupId || before.customerId !== after.customerId
  if (moved) {
    return [
      {
        eventId: 'customer_groups.membership.removed',
        membership: {
          id: after.id,
          tenantId: after.tenantId,
          organizationId: before.organizationId === undefined ? after.organizationId : before.organizationId,
          groupId: before.groupId,
          customerId: before.customerId,
        },
      },
      { eventId: 'customer_groups.membership.added', membership: after },
    ]
  }
  const validAfter = isMembershipValidAt(after, at)
  if (!before.validAtUpdate && validAfter) {
    return [{ eventId: 'customer_groups.membership.added', membership: after }]
  }
  if (before.validAtUpdate && !validAfter) {
    return [{ eventId: 'customer_groups.membership.removed', membership: after }]
  }
  return []
}

function snapshotMembership(row: CustomerGroupMembership) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    version: row.updatedAt.toISOString(),
    fields: {
      groupId: row.groupId,
      customerId: row.customerId,
      organizationId: row.organizationId ?? null,
      assignedByUserId: row.assignedByUserId ?? null,
      source: row.source,
      validFrom: row.validFrom ?? null,
      validUntil: row.validUntil ?? null,
      notes: row.notes ?? null,
    },
  }
}

type MembershipSnapshot = ReturnType<typeof snapshotMembership>
type MembershipUndo = { before: MembershipSnapshot | null; after: MembershipSnapshot }
type MembershipWriteResult = { id: string; undo: MembershipUndo; redoInput: Record<string, unknown> }
type Translate = (key: string, fallback?: string) => string

function membershipMissing(translate: Translate) {
  return notFound(translate('customer_groups.errors.membershipNotFound', 'Customer group membership not found.'))
}

// Takes the shared customer locks a customer merge holds, before any group or membership row
// lock, so a membership can never be written for a customer that is being merged away.
async function lockMembershipCustomers(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  target: { membershipId?: string; customerId?: string },
): Promise<void> {
  const { tenantId } = membershipScopeFromContext(ctx)
  const membership = target.membershipId
    ? await em.findOne(CustomerGroupMembership, { id: target.membershipId, tenantId })
    : null
  const customerId = membership?.customerId
  const references: Parameters<typeof lockEntityReferences>[1] = []
  for (const recordId of new Set([customerId, target.customerId])) {
    if (!recordId) continue
    const customer = await findCustomerInScope(em, recordId, { tenantId, organizationIds: ctx.organizationIds }, { includeDeleted: true })
    if (customer?.organizationId) {
      references.push({ entityId: 'customers:customer_entity', recordId, tenantId, organizationId: customer.organizationId })
    }
  }
  await lockEntityReferences(em, references)
  if (!membership) return
  await em.refresh(membership)
  if (membership.customerId !== customerId) throw new CrudHttpError(409, { code: 'customer_reference_changed' })
}

async function lockMembership(
  em: EntityManager, tenantId: string, id: string, destination: string | undefined, deleted: boolean,
): Promise<CustomerGroupMembership | null> {
  const where: FilterQuery<CustomerGroupMembership> = { id, tenantId, deletedAt: deleted ? { $ne: null } : null }
  const existing = await em.findOne(CustomerGroupMembership, where)
  if (!existing) return null
  await lockCustomerGroups(em, tenantId, [...new Set([existing.groupId, destination ?? existing.groupId])])
  const locked = await lockCustomerGroupMembership(em, tenantId, id)
  if (!locked || locked.group_id !== existing.groupId || locked.customer_id !== existing.customerId) return null
  return em.findOne(CustomerGroupMembership, where, { refresh: true })
}

export async function publishMembershipChange(
  ctx: CommandRuntimeContext,
  row: CustomerGroupMembership,
  action: 'created' | 'updated' | 'deleted',
  before?: MembershipSnapshot,
) {
  await afterCustomerGroupCommit(ctx, async () => {
    await indexCustomerGroupChange(ctx, row, action, MEMBERSHIP_ENTITY_TYPE)
    await invalidateCrudCache(ctx.container, MEMBERSHIP_RESOURCE_KIND,
      { id: row.id, tenantId: row.tenantId, organizationId: null }, row.tenantId, action)
    if (action !== 'updated') {
      await emitMembershipEvent(action === 'created' ? 'customer_groups.membership.added' : 'customer_groups.membership.removed', row)
    } else if (before) {
      const at = new Date()
      const events = membershipUpdateEvents({ ...before.fields, validAtUpdate: isMembershipValidAt(before.fields, at) }, row, at)
      for (const event of events) await emitMembershipEvent(event.eventId, event.membership)
    }
  })
}

function membershipCommand(operation: MembershipOperation): Omit<CommandHandler<RawCustomerGroupMembershipInput, MembershipWriteResult>, 'id'> {
  return {
    atomicWrite: true,
    atomicReplay: true,
    authorizeReplay: ({ ctx }) => assertCustomerGroupReplayFeature(ctx, membershipManageFeature),
    async execute(raw, ctx) {
      const scope = membershipScopeFromContext(ctx)
      const { translate } = await resolveTranslations()
      const em = writeManager(ctx)
      await ctx.beforeTransactionalWrite?.(em, raw)
      let row: CustomerGroupMembership
      let before: MembershipSnapshot | null = null
      let redoInput: Record<string, unknown>
      if (operation === 'create') {
        const parsed = parseCreateInput(raw, ctx)
        await lockMembershipCustomers(em, ctx, { customerId: parsed.customerId })
        const organizationId = await assertMembershipCustomerInScope(em, ctx, parsed.customerId, translate)
        await assertMembershipGroupExists(em, scope, parsed.groupId, translate)
        await assertMembershipUnique(em, scope, parsed.groupId, parsed.customerId, null, translate)
        row = em.create(CustomerGroupMembership, toCustomerGroupMembershipEntityData(parsed, organizationId))
        em.persist(row)
        redoInput = parsed
      } else {
        const parsed = operation === 'update' ? parseUpdateInput(raw, ctx) : z.object({ id: uuidSchema }).parse(raw)
        const update = operation === 'update' ? parsed as CustomerGroupMembershipUpdateInput : null
        await lockMembershipCustomers(em, ctx, { membershipId: parsed.id, customerId: update?.customerId })
        const existing = await lockMembership(em, scope.tenantId, parsed.id, update?.groupId, false)
        if (!existing) {
          enforceRecordGoneIsConflict({ resourceKind: MEMBERSHIP_RESOURCE_KIND, resourceId: parsed.id, request: ctx.request })
          if (operation === 'delete') throw notFound(translate('customer_groups.errors.notFound', 'Not found'))
          throw membershipMissing(translate)
        }
        await assertExistingMembershipInScope(em, ctx, existing, translate)
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: MEMBERSHIP_RESOURCE_KIND, resourceId: existing.id, current: existing.updatedAt, request: ctx.request,
        })
        row = existing
        before = snapshotMembership(row)
        if (update) {
          assertMembershipValidityWindow(row, update, translate)
          const movedCustomer = update.customerId !== undefined && update.customerId !== row.customerId
          const organizationId = movedCustomer ? await assertMembershipCustomerInScope(em, ctx, update.customerId!, translate) : null
          if (update.groupId !== undefined && update.groupId !== row.groupId) {
            await assertMembershipGroupExists(em, scope, update.groupId, translate)
          }
          if (update.groupId !== undefined || update.customerId !== undefined) {
            await assertMembershipUnique(em, scope, update.groupId ?? row.groupId, update.customerId ?? row.customerId, row.id, translate)
          }
          await bindAuthorizedMembershipUpdate(row, { id: row.id, groupId: row.groupId, customerId: row.customerId })
          applyCustomerGroupMembershipUpdate(row, update, actorUserIdFromContext(ctx), { found: movedCustomer, organizationId })
        } else {
          row.deletedAt = new Date()
        }
        redoInput = parsed
      }
      try {
        await em.flush()
      } catch (error) {
        throw toMembershipUniqueConflict(error, translate)
      }
      await publishMembershipChange(ctx, row, operation === 'create' ? 'created' : operation === 'update' ? 'updated' : 'deleted', before ?? undefined)
      return { id: row.id, undo: { before, after: snapshotMembership(row) }, redoInput }
    },
    async buildLog({ result, ctx }) {
      const { translate } = await resolveTranslations()
      const labels = {
        create: () => translate('customer_groups.audit.memberships.create', 'Add customer group member'),
        update: () => translate('customer_groups.audit.memberships.update', 'Update customer group membership'),
        delete: () => translate('customer_groups.audit.memberships.delete', 'Remove customer group member'),
      }
      return {
        resourceKind: MEMBERSHIP_RESOURCE_KIND,
        resourceId: result.id,
        tenantId: result.undo.after.tenantId,
        organizationId: ctx.selectedOrganizationId,
        actionLabel: labels[operation](),
        payload: { undo: result.undo },
        redoInput: result.redoInput,
      }
    },
    async undo({ logEntry, ctx }) {
      const undo = extractUndoPayload<MembershipUndo>(logEntry, { datePaths: ['before.fields.validFrom', 'before.fields.validUntil'] })
      if (!undo?.after) throw new Error('[internal] Missing customer group membership undo snapshot')
      const { id, tenantId, version } = undo.after
      ensureTenantScope(ctx, tenantId)
      const em = writeManager(ctx)
      const { translate } = await resolveTranslations()
      await lockMembershipCustomers(em, ctx, { membershipId: id, customerId: undo.before?.fields.customerId })
      const row = await lockMembership(em, tenantId, id, undo.before?.fields.groupId, operation === 'delete')
      if (!row) throw membershipMissing(translate)
      await assertExistingMembershipInScope(em, ctx, row, translate)
      assertReplayVersion(row.updatedAt, version)
      const current = snapshotMembership(row)
      if (undo.before) {
        const fields = undo.before.fields
        await assertMembershipGroupExists(em, { tenantId }, fields.groupId, translate)
        const customer = await findCustomerInScope(em, fields.customerId, { tenantId, organizationIds: ctx.organizationIds }, { includeDeleted: fields.customerId === row.customerId })
        if (!customer) throw membershipMissing(translate)
        await assertMembershipUnique(em, { tenantId }, fields.groupId, fields.customerId, row.id, translate)
        em.assign(row, { ...fields, organizationId: customer.organizationId, deletedAt: null })
      } else {
        row.deletedAt = new Date()
      }
      try {
        await em.flush()
      } catch (error) {
        throw toMembershipUniqueConflict(error, translate)
      }
      await publishMembershipChange(ctx, row, operation === 'create' ? 'deleted' : operation === 'update' ? 'updated' : 'created', current)
    },
  }
}

// Keep the factory's historical customer.group.membership resource key for guards and list caches.
export const createCustomerGroupMembership = { id: 'customer_group.memberships.create', ...membershipCommand('create') }
export const updateCustomerGroupMembership = { id: 'customer_group.memberships.update', ...membershipCommand('update') }
export const deleteCustomerGroupMembership = { id: 'customer_group.memberships.delete', ...membershipCommand('delete') }

registerCommand(createCustomerGroupMembership)
registerCommand(updateCustomerGroupMembership)
registerCommand(deleteCustomerGroupMembership)
