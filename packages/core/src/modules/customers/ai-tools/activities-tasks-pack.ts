/**
 * `customers.list_activities` + `customers.list_tasks` (Phase 1 WS-C, Step 3.9)
 * plus the deal comment / activity manage tools (Phase 3 WS-C, follow-up).
 *
 * The mutation tools route every write through the AI pending-action approval
 * gate via `createAiApiOperationRunner` — same contract as
 * `customers.update_deal_stage`.
 */
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  createAiApiOperationRunner,
  type AiApiOperationRequest,
  type AiToolExecutionContext,
} from '@open-mercato/shared/lib/ai/api-operation-runner'
import { isInAiToolScope, resolveAiToolScope, type AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { isValidTimezone } from '@open-mercato/shared/lib/time/wall-time'
import { TERMINAL_INTERACTION_STATUS_LIST } from '../lib/interactionStatus'
import { resolveCustomerInteractionFeatureFlags } from '../lib/interactionFeatureFlags'
import { CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE } from '../lib/interactionCompatibility'
import { E } from '#generated/entities.ids.generated'
import { canReadCustomerParents, filterRowsByCustomerParents, loadDealForScope, projectRowsByEntity, resolveEm } from './_shared'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { listActivitiesForScope, loadActivityForScope, type ActivityRecord } from './activity-read-model'
import { resolveFollowUpTarget } from './follow-up-target'
import { translateCustomerToolMessage } from './translations'
import {
  CustomerComment,
  CustomerDealCompanyLink,
  CustomerDealPersonLink,
  CustomerInteraction,
  CustomerTodoLink,
} from '../data/entities'
import {
  type CustomersAiToolDefinition,
  type CustomersToolContext,
  type CustomersToolLoadBeforeSingleRecord,
} from './types'

function recordVersionFromUpdatedAt(updatedAt: Date | null | undefined): string | null {
  if (!updatedAt) return null
  const value = updatedAt instanceof Date ? updatedAt : new Date(updatedAt)
  if (Number.isNaN(value.getTime())) return null
  return value.toISOString()
}

// LLMs frequently emit `""` for "not provided" — coerce blanks (and surrounding
// whitespace) to `undefined` BEFORE per-field validators run. Mirrors the
// `blankToUndefined` helper in deals-pack.ts.
const blankToUndefined = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * `CustomerDeal` does NOT carry a direct `entity` field — deals are linked
 * to people / companies via the `customer_deal_person_links` and
 * `customer_deal_company_links` tables. Comments and activities however need
 * a non-null `entity_id` (the timeline owner) so this helper resolves the
 * deal's primary linked person, then the oldest person, then the oldest company.
 * When neither exists, the caller MUST instruct the operator to link a
 * contact before writing to the deal.
 *
 * The relations are `CustomerDealPersonLink.person` and
 * `CustomerDealCompanyLink.company` (#6119): populating them under any other
 * name makes MikroORM reject the query, so every write failed even for a deal
 * with linked contacts.
 *
 * The link tables carry no `tenant_id` / `organization_id` column either, so the
 * deal id is the whole criterion — the same query `api/deals/[id]/route.ts` runs.
 * Callers pass a deal already returned by `loadDealForScope`; that check is what
 * keeps the lookup inside the caller's tenant and organization.
 */
async function resolveDealLinkedEntityId(em: EntityManager, dealId: string): Promise<string | null> {
  const personLink = await em.findOne(
    CustomerDealPersonLink,
    { deal: dealId } as never,
    {
      populate: ['person'] as never,
      orderBy: { isPrimary: 'DESC', createdAt: 'ASC', id: 'ASC' },
    },
  )
  const personId = linkedEntityIdOf(personLink, 'person')
  if (personId) return personId
  const companyLink = await em.findOne(
    CustomerDealCompanyLink,
    { deal: dealId } as never,
    {
      populate: ['company'] as never,
      orderBy: { createdAt: 'ASC', id: 'ASC' },
    },
  )
  return linkedEntityIdOf(companyLink, 'company')
}

/** Id of a populated relation, or the raw foreign key when it was not loaded. */
function linkedEntityIdOf(row: unknown, relation: 'person' | 'company' | 'entity'): string | null {
  if (!row || typeof row !== 'object') return null
  const value = (row as Record<string, unknown>)[relation]
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id
  }
  return typeof value === 'string' ? value : null
}

function dealHasNoLinkedContactMessage(dealId: string, what: 'comment' | 'activity'): string {
  return `Deal "${dealId}" has no linked person or company. Link a contact to the deal in the backoffice before adding ${what === 'comment' ? 'a comment' : 'an activity'}, or post the ${what} directly on the person/company record instead.`
}

async function loadCommentForScope(
  em: EntityManager,
  scope: AiToolScope,
  commentId: string,
): Promise<CustomerComment | null> {
  if (scope.denyAll) return null
  const row = await findOneWithDecryption(
    em,
    CustomerComment,
    { ...scope.where, id: commentId },
    undefined,
    scope,
  )
  return row && isInAiToolScope(row, scope) ? row : null
}

const activitySchedule = {
  scheduledAt: z.preprocess(blankToUndefined, z.string().datetime({ offset: true }).nullable().optional())
    .describe('Planned instant with Z or an explicit UTC offset. Null clears the schedule on update.'),
  timezone: z.preprocess(blankToUndefined, z.string().refine(isValidTimezone).nullable().optional())
    .describe('IANA time zone for this activity, such as Europe/Warsaw.'),
  ownerUserId: z.preprocess(blankToUndefined, z.string().uuid().nullable().optional())
    .describe('Staff owner, distinct from the author. Null unassigns this activity.'),
}

function activityChanges(input: ManageDealActivityInput | ManageRecordActivityInput) {
  const { activityType, subject, body, occurredAt, scheduledAt, timezone, ownerUserId } = input
  return Object.fromEntries(Object.entries({ activityType, subject, body, occurredAt, scheduledAt, timezone, ownerUserId })
    .filter(([, value]) => value !== undefined))
}

async function canonicalActivityGrant(
  ctx: CustomersToolContext,
  tenantId: string,
  body: AiApiOperationRequest['body'],
) {
  const flags = await resolveCustomerInteractionFeatureFlags(ctx.container, tenantId)
  const needsCanonicalFields = Object.keys(activitySchedule).some(field => body?.[field] !== undefined)
  if (flags.legacyAdapters && !needsCanonicalFields) return null
  const requiredFeatures = ['customers.interactions.manage']
  if (!authorizeFeatures(requiredFeatures, {
    grantedFeatures: ctx.userFeatures,
    unrestricted: ctx.isSuperAdmin,
  })) {
    throw new Error('[internal] Canonical interaction management permission is required')
  }
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  if (scope.denyAll || (scope.organizationIds && !scope.organizationIds.includes(String(body?.organizationId ?? ctx.organizationId)))) {
    throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.interactionOrganizationPermission', 'Canonical interaction management permission is required in this organization'))
  }
  return requiredFeatures
}

async function runActivityOperation(ctx: CustomersToolContext, tenantId: string, request: AiApiOperationRequest) {
  const executionContext = ctx as AiToolExecutionContext
  const id = request.body?.id
  if (typeof id === 'string' && ctx.expectedRecordVersions?.[id]) {
    request = { ...request, expectedUpdatedAt: ctx.expectedRecordVersions[id] }
  }
  const requiredFeatures = await canonicalActivityGrant(ctx, tenantId, request.body)
  if (!requiredFeatures) return createAiApiOperationRunner(executionContext).run(request)
  const { activityType, subject, ...body } = request.body ?? {}
  const runner = createAiApiOperationRunner({
    ...executionContext,
    tool: { ...executionContext.tool, requiredFeatures },
  })
  return runner.run({
    ...request,
    path: '/customers/interactions',
    body: {
      ...body,
      ...(activityType !== undefined ? { interactionType: activityType, enforceSelectableType: true } : {}),
      ...(subject !== undefined ? { title: subject } : {}),
      ...(request.method === 'POST' ? {
        source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
        status: body.occurredAt ? 'done' : 'planned',
      } : {}),
      ...(request.method === 'PUT' && body.occurredAt ? { status: 'done' } : {}),
    },
  })
}

function activitySnapshot(activity: ActivityRecord | null) {
  return activity ? {
    activityType: activity.activityType,
    subject: activity.subject,
    body: activity.body,
    occurredAt: recordVersionFromUpdatedAt(activity.occurredAt),
    scheduledAt: recordVersionFromUpdatedAt(activity.scheduledAt),
    ownerUserId: activity.ownerUserId,
    timezone: activity.timezone,
  } : null
}

function isInteractionActivity(row: ActivityRecord): boolean {
  return row.entityType === 'customers.customer_interaction'
}

function activityRecordEntityId(row: ActivityRecord): string {
  return isInteractionActivity(row) ? E.customers.customer_interaction : E.customers.customer_activity
}

function commentEntityIdOf(row: CustomerComment): string | null {
  const ent = (row as any).entity
  if (!ent) return null
  if (typeof ent === 'string') return ent
  if (typeof ent === 'object' && typeof ent.id === 'string') return ent.id
  return null
}

const listActivitiesInput = z
  .object({
    personId: z.string().uuid().optional().describe('Restrict to activities attached to this person entity id.'),
    companyId: z.string().uuid().optional().describe('Restrict to activities attached to this company entity id.'),
    dealId: z.string().uuid().optional().describe('Restrict to activities attached to this deal id.'),
    activityType: z.string().optional().describe('Filter by activity type (e.g. "call", "email").'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listActivitiesTool: CustomersAiToolDefinition = {
  name: 'customers.list_activities',
  displayName: 'List activities',
  description:
    'List logged customer activities (calls, emails, meetings, notes, etc.) scoped to tenant + organization. Supply `personId` / `companyId` / `dealId` to narrow; otherwise returns the most recent activities across the tenant.',
  inputSchema: listActivitiesInput,
  requiredFeatures: ['customers.activities.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listActivitiesInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const access = resolveAiToolRecordReadGuard(ctx, listActivitiesTool.requiredFeatures)
    const parentRefs = { entityId: input.personId ?? input.companyId ?? null, dealId: input.dealId ?? null }
    if (!(await canReadCustomerParents(access, parentRefs))) return { items: [], total: 0, limit, offset }
    const listed = await listActivitiesForScope(em, ctx, scope, { ...input, limit, offset })
    const total = listed.total
    const readableRows = await filterRowsByCustomerParents(access, listed.items, (row) => ({ entityId: row.entityId, dealId: row.dealId }))
    const readableInteractionIds = new Set(await access.filterIds(
      E.customers.customer_interaction,
      readableRows.filter(isInteractionActivity).map((row) => row.id),
    ))
    const rows = readableRows.filter((row) => !isInteractionActivity(row) || readableInteractionIds.has(row.id))
    const items = await projectRowsByEntity(
      access,
      rows.map((row) => ({
        id: row.id,
        activityType: row.activityType,
        subject: row.subject ?? null,
        body: row.body ?? null,
        occurredAt: row.occurredAt ? new Date(row.occurredAt).toISOString() : null,
        scheduledAt: row.scheduledAt?.toISOString() ?? null,
        ownerUserId: row.ownerUserId,
        timezone: row.timezone,
        updatedAt: row.updatedAt?.toISOString() ?? null,
        authorUserId: row.authorUserId ?? null,
        entityId: row.entityId,
        dealId: row.dealId,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
      (_item, index) => activityRecordEntityId(rows[index]),
    )
    return {
      items,
      total,
      limit,
      offset,
    }
  },
}

const listTasksInput = z
  .object({
    personId: z.string().uuid().optional().describe('Restrict to tasks linked to this person entity id.'),
    companyId: z.string().uuid().optional().describe('Restrict to tasks linked to this company entity id.'),
    dealId: z.string().uuid().optional().describe('Restrict to tasks connected to this deal id.'),
    status: z
      .enum(['open', 'in_progress', 'waiting', 'done', 'canceled', 'cancelled'])
      .optional()
      .describe('Filter canonical interaction tasks by status. "open" matches every non-terminal status (planned/in_progress/waiting and custom statuses). "cancelled" is accepted as an alias for "canceled". Ignored when listing legacy todo links.'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listTasksTool: CustomersAiToolDefinition = {
  name: 'customers.list_tasks',
  displayName: 'List tasks',
  description:
    'List customer tasks scoped to tenant + organization. Returns canonical interaction tasks (interactionType="task") merged with legacy todo links for compatibility.',
  inputSchema: listTasksInput,
  requiredFeatures: ['customers.interactions.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listTasksInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const entityId = input.personId ?? input.companyId ?? null
    if (scope.denyAll) return { items: [], total: 0, limit, offset }
    const access = resolveAiToolRecordReadGuard(ctx, listTasksTool.requiredFeatures)
    if (!(await canReadCustomerParents(access, { entityId, dealId: input.dealId ?? null }))) {
      return { items: [], total: 0, limit, offset }
    }
    const interactionWhere: FilterQuery<CustomerInteraction> = {
      ...scope.where,
      interactionType: 'task',
      deletedAt: null,
    }
    if (entityId) interactionWhere.entity = entityId
    if (input.dealId) interactionWhere.dealId = input.dealId
    if (input.status) {
      if (input.status === 'open') {
        interactionWhere.status = { $nin: [...TERMINAL_INTERACTION_STATUS_LIST] }
      } else if (input.status === 'cancelled') {
        interactionWhere.status = 'canceled'
      } else {
        interactionWhere.status = input.status
      }
    }
    const interactionRows = await findWithDecryption<CustomerInteraction>(
      em,
      CustomerInteraction,
      interactionWhere,
      { limit, offset, orderBy: { scheduledAt: 'desc', createdAt: 'desc' } },
      scope,
    )
    const legacyWhere: FilterQuery<CustomerTodoLink> = { ...scope.where }
    if (entityId) legacyWhere.entity = entityId
    const legacyRows =
      input.status || input.dealId
        ? []
        : await findWithDecryption<CustomerTodoLink>(
            em,
            CustomerTodoLink,
            legacyWhere,
            { limit, offset, orderBy: { createdAt: 'desc' } },
            scope,
          )
    const filteredInteractions = await filterRowsByCustomerParents(
      access,
      await access.filterRows(
        E.customers.customer_interaction,
        interactionRows.filter((row) => isInAiToolScope(row, scope)),
        (row) => row.id,
      ),
      (row) => ({ entityId: linkedEntityIdOf(row, 'entity'), dealId: row.dealId ?? null }),
    )
    const filteredLegacy = await filterRowsByCustomerParents(
      access,
      legacyRows.filter((row) => isInAiToolScope(row, scope)),
      (row) => ({ entityId: linkedEntityIdOf(row, 'entity') }),
    )
    const [projectedInteractions, projectedLegacy] = await Promise.all([
      access.projectRows(E.customers.customer_interaction, filteredInteractions.map((row) => ({
        kind: 'interaction' as const,
        id: row.id,
        title: row.title ?? null,
        body: row.body ?? null,
        status: row.status,
        scheduledAt: row.scheduledAt ? new Date(row.scheduledAt).toISOString() : null,
        occurredAt: row.occurredAt ? new Date(row.occurredAt).toISOString() : null,
        dealId: row.dealId ?? null,
        ownerUserId: row.ownerUserId ?? null,
        timezone: row.timezone ?? null,
        updatedAt: recordVersionFromUpdatedAt(row.updatedAt),
        priority: row.priority ?? null,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      }))),
      access.projectRows(E.customers.customer_todo_link, filteredLegacy.map((row) => ({
        kind: 'todo_link' as const,
        id: row.id,
        todoId: row.todoId,
        todoSource: row.todoSource,
        entityId: (row as any).entity && typeof (row as any).entity === 'object' ? (row as any).entity.id : (row as any).entity ?? null,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      }))),
    ])
    const items = [...projectedInteractions, ...projectedLegacy]
    return {
      items,
      total: items.length,
      limit,
      offset,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.list_deal_comments — read-only dedicated comment listing
// ---------------------------------------------------------------------------

const listDealCommentsInput = z
  .object({
    dealId: z.string().uuid().describe('Deal id whose comments should be listed.'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listDealCommentsTool: CustomersAiToolDefinition = {
  name: 'customers.list_deal_comments',
  displayName: 'List deal comments',
  description:
    'List comments left on a specific deal, ordered by most recent first. Read-only; tenant + organization scoped.',
  inputSchema: listDealCommentsInput,
  requiredFeatures: ['customers.activities.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listDealCommentsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    if (scope.denyAll) return { items: [], total: 0, limit, offset }
    const access = resolveAiToolRecordReadGuard(ctx, listDealCommentsTool.requiredFeatures)
    if (!(await canReadCustomerParents(access, { dealId: input.dealId }))) return { items: [], total: 0, limit, offset }
    const where: FilterQuery<CustomerComment> = { ...scope.where, deal: input.dealId }
    const [rows, total] = await Promise.all([
      findWithDecryption<CustomerComment>(
        em,
        CustomerComment,
        where,
        { limit, offset, orderBy: { createdAt: 'desc' } },
        scope,
      ),
      em.count(CustomerComment, where),
    ])
    const filtered = rows.filter((row) => isInAiToolScope(row, scope))
    const items = await access.projectRows(E.customers.customer_comment, filtered.map((row) => ({
        id: row.id,
        body: row.body ?? null,
        entityId: commentEntityIdOf(row),
        dealId: (row as any).deal && typeof (row as any).deal === 'object' ? (row as any).deal.id : (row as any).deal ?? null,
        authorUserId: row.authorUserId ?? null,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      })))
    return {
      items,
      total,
      limit,
      offset,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.manage_deal_comment — create / update / delete a deal comment
// ---------------------------------------------------------------------------

const manageDealCommentInput = z
  .object({
    operation: z
      .enum(['create', 'update', 'delete'])
      .describe('Which write to perform: create a new comment, update an existing one, or delete it.'),
    dealId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` — the deal the comment is attached to.'),
    commentId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `update` and `delete` — id of the existing comment row.'),
    body: z
      .preprocess(blankToUndefined, z.string().min(1).max(8000).optional())
      .describe('Comment text. Required for `create`; optional on `update`.'),
  })
  .superRefine((value, ctx) => {
    if (value.operation === 'create') {
      if (!value.dealId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'dealId is required for create.', path: ['dealId'] })
      if (!value.body) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'body is required for create.', path: ['body'] })
    }
    if (value.operation === 'update') {
      if (!value.commentId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'commentId is required for update.', path: ['commentId'] })
      if (!value.body) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'body is required for update.', path: ['body'] })
    }
    if (value.operation === 'delete') {
      if (!value.commentId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'commentId is required for delete.', path: ['commentId'] })
    }
  })

type ManageDealCommentInput = z.infer<typeof manageDealCommentInput>

/**
 * Shared predicate for multi-operation customer comment/activity tools.
 * Under `confirm-required` every branch gates; under `destructive-confirm-required`
 * only `delete` (or malformed/unrecognized inputs, fail-safe) gates through the
 * approval card while explicit `create`/`update` branches run directly.
 */
function isDeleteOperation(input: unknown): boolean {
  if (!input || typeof input !== 'object') return true
  const operation = (input as { operation?: unknown }).operation
  return operation !== 'create' && operation !== 'update'
}

const manageDealCommentTool: CustomersAiToolDefinition = {
  name: 'customers.manage_deal_comment',
  displayName: 'Manage deal comment',
  description:
    'Create, update, or delete a comment on a deal. Use `operation` to pick the action. Under `destructive-confirm-required` policy, only the `delete` branch routes through the approval card; `create` and `update` execute directly.',
  inputSchema: manageDealCommentInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: isDeleteOperation,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    if (scope.denyAll) return null
    const input: ManageDealCommentInput = manageDealCommentInput.parse(rawInput)
    const em = resolveEm(ctx)
    if (input.operation === 'create') {
      const deal = await loadDealForScope(em, scope, input.dealId!, resolveAiToolRecordReadGuard(ctx))
      if (!deal) return null
      return {
        recordId: deal.id,
        entityType: 'customers.deal',
        recordVersion: recordVersionFromUpdatedAt(deal.updatedAt),
        before: { commentId: null, body: null, dealId: deal.id },
      }
    }
    const existing = await loadCommentForScope(em, scope, input.commentId!)
    if (!existing) return null
    return {
      recordId: existing.id,
      entityType: 'customers.customer_comment',
      recordVersion: recordVersionFromUpdatedAt(existing.updatedAt),
      before: {
        body: existing.body ?? null,
        dealId: (existing as any).deal && typeof (existing as any).deal === 'object'
          ? (existing as any).deal.id
          : (existing as any).deal ?? null,
        entityId: commentEntityIdOf(existing),
        authorUserId: existing.authorUserId ?? null,
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: ManageDealCommentInput = manageDealCommentInput.parse(rawInput)
    const em = resolveEm(ctx)
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)

    if (input.operation === 'create') {
      const deal = await loadDealForScope(em, scope, input.dealId!, resolveAiToolRecordReadGuard(ctx))
      if (!deal) throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
      const organizationId = deal.organizationId
      if (!organizationId) throw new Error(`Deal "${deal.id}" has no organization scope.`)
      // `CustomerDeal` has no direct `.entity` field — deals link to
      // people/companies via two link tables. Resolve the first available
      // person, then fall back to the first linked company. Only fail the
      // operation when the deal has no linked contacts at all.
      const dealEntityId = await resolveDealLinkedEntityId(em, deal.id)
      if (!dealEntityId) {
        throw new Error(dealHasNoLinkedContactMessage(deal.id, 'comment'))
      }
      const body: Record<string, unknown> = {
        tenantId,
        organizationId,
        dealId: deal.id,
        // Comments require an `entityId` (the person/company on the timeline).
        entityId: dealEntityId,
        body: input.body,
      }
      const response = await runner.run({ method: 'POST', path: '/customers/comments', body })
      if (!response.success) {
        throw new Error(response.error ?? 'Failed to create comment')
      }
      const result = (response.data ?? {}) as { id?: string | null }
      return {
        operation: 'create' as const,
        commentId: result.id ?? null,
        dealId: deal.id,
        commandName: 'customers.comments.create',
        before: null,
        after: { body: input.body ?? null, dealId: deal.id },
      }
    }

    if (input.operation === 'update') {
      const existing = await loadCommentForScope(em, scope, input.commentId!)
      if (!existing) throw new Error(`Comment "${input.commentId}" is not accessible to the caller.`)
      const organizationId = existing.organizationId
      if (!organizationId) throw new Error(`Comment "${existing.id}" has no organization scope.`)
      const body: Record<string, unknown> = {
        id: existing.id,
        tenantId,
        organizationId,
        body: input.body,
      }
      const response = await runner.run({ method: 'PUT', path: '/customers/comments', body })
      if (!response.success) {
        throw new Error(response.error ?? `Failed to update comment "${existing.id}"`)
      }
      const after = await loadCommentForScope(em, scope, existing.id)
      return {
        operation: 'update' as const,
        commentId: existing.id,
        commandName: 'customers.comments.update',
        before: { body: existing.body ?? null },
        after: after ? { body: after.body ?? null } : null,
      }
    }

    // delete
    const existing = await loadCommentForScope(em, scope, input.commentId!)
    if (!existing) throw new Error(`Comment "${input.commentId}" is not accessible to the caller.`)
    const body: Record<string, unknown> = { id: existing.id }
    const response = await runner.run({ method: 'DELETE', path: '/customers/comments', body })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to delete comment "${existing.id}"`)
    }
    return {
      operation: 'delete' as const,
      commentId: existing.id,
      commandName: 'customers.comments.delete',
      before: { body: existing.body ?? null },
      after: null,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.manage_deal_activity — create / update / delete an activity
// ---------------------------------------------------------------------------

const manageDealActivityInput = z
  .object({
    operation: z
      .enum(['create', 'update', 'delete'])
      .describe('Which write to perform: create a new activity, update an existing one, or delete it.'),
    activityId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `update` and `delete`.'),
    dealId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` — the deal the activity is logged against.'),
    activityType: z
      .preprocess(blankToUndefined, z.string().min(1).max(100).optional())
      .describe('Required for `create` — e.g. "call", "email", "meeting", "note".'),
    subject: z
      .preprocess(blankToUndefined, z.string().max(200).optional())
      .describe('Optional short subject line.'),
    body: z
      .preprocess(blankToUndefined, z.string().max(8000).optional())
      .describe('Optional free-text body.'),
    occurredAt: z
      .preprocess(blankToUndefined, z.string().datetime({ offset: true }).optional())
      .describe('Actual completion instant. Omit for a planned activity.'),
    ...activitySchedule,
  })
  .superRefine((value, ctx) => {
    if (value.operation === 'create') {
      if (!value.dealId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'dealId is required for create.', path: ['dealId'] })
      if (!value.activityType) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'activityType is required for create.', path: ['activityType'] })
    }
    if (value.operation === 'update' || value.operation === 'delete') {
      if (!value.activityId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'activityId is required.', path: ['activityId'] })
    }
  })

type ManageDealActivityInput = z.infer<typeof manageDealActivityInput>

const manageDealActivityTool: CustomersAiToolDefinition = {
  name: 'customers.manage_deal_activity',
  displayName: 'Manage deal activity',
  description:
    'Create, update, or delete a deal activity (call, email, meeting, note, etc.). Use `operation` to pick the action. Under `confirm-required` every call gates through approval; under `destructive-confirm-required` the `delete` branch gates while `create` and `update` execute directly.',
  inputSchema: manageDealActivityInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: isDeleteOperation,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    if (scope.denyAll) return null
    const input: ManageDealActivityInput = manageDealActivityInput.parse(rawInput)
    await canonicalActivityGrant(ctx, scope.tenantId, input)
    const em = resolveEm(ctx)
    if (input.operation === 'create') {
      const deal = await loadDealForScope(em, scope, input.dealId!, resolveAiToolRecordReadGuard(ctx))
      if (!deal) return null
      return {
        recordId: deal.id,
        entityType: 'customers.deal',
        recordVersion: recordVersionFromUpdatedAt(deal.updatedAt),
        before: { activityId: null, dealId: deal.id },
        after: { dealId: deal.id, ...activityChanges(input) },
      }
    }
    const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
    if (!existing) return null
    return {
      recordId: existing.id,
      entityType: existing.entityType,
      recordVersion: recordVersionFromUpdatedAt(existing.updatedAt),
      before: {
        ...activitySnapshot(existing),
        dealId: existing.dealId,
      },
      after: input.operation === 'delete' ? { deleted: true } : {
        ...activitySnapshot(existing), dealId: existing.dealId, ...activityChanges(input),
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: ManageDealActivityInput = manageDealActivityInput.parse(rawInput)
    const em = resolveEm(ctx)

    if (input.operation === 'create') {
      const deal = await loadDealForScope(em, scope, input.dealId!, resolveAiToolRecordReadGuard(ctx))
      if (!deal) throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
      const organizationId = deal.organizationId
      if (!organizationId) throw new Error(`Deal "${deal.id}" has no organization scope.`)
      // Same rule as the comment tool (#6119): `CustomerDeal` has no `.entity`,
      // the activity's timeline owner is the deal's first linked person, then
      // its first linked company.
      const entityId = await resolveDealLinkedEntityId(em, deal.id)
      if (!entityId) {
        throw new Error(dealHasNoLinkedContactMessage(deal.id, 'activity'))
      }
      const body: Record<string, unknown> = {
        tenantId,
        organizationId,
        entityId,
        dealId: deal.id,
        ...activityChanges(input),
      }
      const response = await runActivityOperation(ctx, tenantId, { method: 'POST', path: '/customers/activities', body })
      if (!response.success) {
        throw new Error(response.error ?? 'Failed to create activity')
      }
      const result = (response.data ?? {}) as { id?: string | null }
      const created = result.id ? await loadActivityForScope(em, ctx, scope, result.id) : null
      return {
        operation: 'create' as const,
        activityId: result.id ?? null,
        dealId: deal.id,
        commandName: 'customers.activities.create',
        before: null,
        after: activitySnapshot(created),
      }
    }

    if (input.operation === 'update') {
      const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
      if (!existing) throw new Error(`Activity "${input.activityId}" is not accessible to the caller.`)
      const organizationId = existing.organizationId
      if (!organizationId) throw new Error(`Activity "${existing.id}" has no organization scope.`)
      const body = { id: existing.id, tenantId, organizationId, ...activityChanges(input) }
      const response = await runActivityOperation(ctx, tenantId, { method: 'PUT', path: '/customers/activities', body })
      if (!response.success) {
        throw new Error(response.error ?? `Failed to update activity "${existing.id}"`)
      }
      const after = await loadActivityForScope(em, ctx, scope, existing.id)
      return {
        operation: 'update' as const,
        activityId: existing.id,
        commandName: 'customers.activities.update',
        before: activitySnapshot(existing),
        after: activitySnapshot(after),
      }
    }

    // delete
    const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
    if (!existing) throw new Error(`Activity "${input.activityId}" is not accessible to the caller.`)
    const body: Record<string, unknown> = { id: existing.id }
    const response = await runActivityOperation(ctx, tenantId, { method: 'DELETE', path: '/customers/activities', body })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to delete activity "${existing.id}"`)
    }
    return {
      operation: 'delete' as const,
      activityId: existing.id,
      commandName: 'customers.activities.delete',
      before: {
        activityType: existing.activityType,
        subject: existing.subject ?? null,
        body: existing.body ?? null,
      },
      after: null,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.list_record_comments — list comments on a person / company / deal
// ---------------------------------------------------------------------------

const listRecordCommentsInput = z
  .object({
    personId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Restrict to comments on this person entity id.'),
    companyId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Restrict to comments on this company entity id.'),
    dealId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Restrict to comments attached to this deal id.'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .superRefine((value, ctx) => {
    if (!value.personId && !value.companyId && !value.dealId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide at least one of personId, companyId, or dealId.',
        path: ['personId'],
      })
    }
  })

const listRecordCommentsTool: CustomersAiToolDefinition = {
  name: 'customers.list_record_comments',
  displayName: 'List record comments',
  description:
    'List comments left on a person, company, or deal record. Read-only; tenant + organization scoped. Provide at least one of `personId`, `companyId`, or `dealId`.',
  inputSchema: listRecordCommentsInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.activities.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listRecordCommentsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    if (scope.denyAll) return { items: [], total: 0, limit, offset }
    const where: FilterQuery<CustomerComment> = { ...scope.where }
    const entityId = input.personId ?? input.companyId ?? null
    const access = resolveAiToolRecordReadGuard(ctx, listRecordCommentsTool.requiredFeatures)
    if (!(await canReadCustomerParents(access, { entityId, dealId: input.dealId ?? null }))) {
      return { items: [], total: 0, limit, offset }
    }
    if (entityId) where.entity = entityId
    if (input.dealId) where.deal = input.dealId
    const [rows, total] = await Promise.all([
      findWithDecryption<CustomerComment>(
        em,
        CustomerComment,
        where,
        { limit, offset, orderBy: { createdAt: 'desc' } },
        scope,
      ),
      em.count(CustomerComment, where),
    ])
    const filtered = rows.filter((row) => isInAiToolScope(row, scope))
    const items = await access.projectRows(E.customers.customer_comment, filtered.map((row) => ({
        id: row.id,
        body: row.body ?? null,
        entityId: commentEntityIdOf(row),
        dealId: (row as any).deal && typeof (row as any).deal === 'object' ? (row as any).deal.id : (row as any).deal ?? null,
        authorUserId: row.authorUserId ?? null,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      })))
    return {
      items,
      total,
      limit,
      offset,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.manage_record_comment — create / update / delete a comment on a
// person, company, or deal record. Mutation tool.
// ---------------------------------------------------------------------------

const manageRecordCommentInput = z
  .object({
    operation: z
      .enum(['create', 'update', 'delete'])
      .describe('Which write to perform: create a new comment, update an existing one, or delete it.'),
    personId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` (or supply `companyId`) — the person entity the comment is attached to.'),
    companyId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` (or supply `personId`) — the company entity the comment is attached to.'),
    dealId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Optional on `create` — when set, the comment also shows up under that deal.'),
    commentId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `update` and `delete` — id of the existing comment row.'),
    body: z
      .preprocess(blankToUndefined, z.string().min(1).max(8000).optional())
      .describe('Comment text. Required for `create`; optional on `update`.'),
  })
  .superRefine((value, ctx) => {
    if (value.operation === 'create') {
      if (!value.personId && !value.companyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provide personId or companyId for create.',
          path: ['personId'],
        })
      }
      if (value.personId && value.companyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provide only one of personId or companyId.',
          path: ['personId'],
        })
      }
      if (!value.body) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'body is required for create.', path: ['body'] })
    }
    if (value.operation === 'update') {
      if (!value.commentId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'commentId is required for update.', path: ['commentId'] })
      if (!value.body) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'body is required for update.', path: ['body'] })
    }
    if (value.operation === 'delete') {
      if (!value.commentId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'commentId is required for delete.', path: ['commentId'] })
    }
  })

type ManageRecordCommentInput = z.infer<typeof manageRecordCommentInput>

const manageRecordCommentTool: CustomersAiToolDefinition = {
  name: 'customers.manage_record_comment',
  displayName: 'Manage record comment',
  description:
    'Create, update, or delete a comment on a person, company, or deal record. Use `operation` to pick the action; for `create` provide `personId` OR `companyId` (and optionally `dealId`). Under `confirm-required` every call gates through approval; under `destructive-confirm-required` the `delete` branch gates while `create` and `update` execute directly.',
  inputSchema: manageRecordCommentInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: isDeleteOperation,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    if (scope.denyAll) return null
    const input: ManageRecordCommentInput = manageRecordCommentInput.parse(rawInput)
    const em = resolveEm(ctx)
    if (input.operation === 'create') {
      const entityId = input.personId ?? input.companyId
      // We do not load the host person/company entity here — the
      // `customers/comments` POST handler validates its existence and tenant
      // scope. We do hydrate the deal when supplied so the approval card has
      // a stable record-version anchor.
      if (input.dealId) {
        const deal = await loadDealForScope(em, scope, input.dealId, resolveAiToolRecordReadGuard(ctx))
        if (!deal) return null
        return {
          recordId: deal.id,
          entityType: 'customers.deal',
          recordVersion: recordVersionFromUpdatedAt(deal.updatedAt),
          before: { commentId: null, body: null, entityId, dealId: deal.id },
        }
      }
      return {
        recordId: entityId!,
        entityType: input.personId ? 'customers.person' : 'customers.company',
        recordVersion: null,
        before: { commentId: null, body: null, entityId, dealId: null },
      }
    }
    const existing = await loadCommentForScope(em, scope, input.commentId!)
    if (!existing) return null
    return {
      recordId: existing.id,
      entityType: 'customers.customer_comment',
      recordVersion: recordVersionFromUpdatedAt(existing.updatedAt),
      before: {
        body: existing.body ?? null,
        dealId: (existing as any).deal && typeof (existing as any).deal === 'object'
          ? (existing as any).deal.id
          : (existing as any).deal ?? null,
        entityId: commentEntityIdOf(existing),
        authorUserId: existing.authorUserId ?? null,
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: ManageRecordCommentInput = manageRecordCommentInput.parse(rawInput)
    const em = resolveEm(ctx)
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)

    if (input.operation === 'create') {
      const entityId = input.personId ?? input.companyId!
      // Resolve organization scope: prefer the deal's org when one is supplied,
      // otherwise fall back to the caller context's org.
      let organizationId = scope.organizationId
      let dealId: string | null = null
      if (input.dealId) {
        const deal = await loadDealForScope(em, scope, input.dealId, resolveAiToolRecordReadGuard(ctx))
        if (!deal) throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
        organizationId = deal.organizationId ?? organizationId
        dealId = deal.id
      }
      if (!organizationId) {
        throw new Error('Organization scope is required to create a comment.')
      }
      const body: Record<string, unknown> = {
        tenantId,
        organizationId,
        entityId,
        body: input.body,
      }
      if (dealId) body.dealId = dealId
      const response = await runner.run({ method: 'POST', path: '/customers/comments', body })
      if (!response.success) {
        throw new Error(response.error ?? 'Failed to create comment')
      }
      const result = (response.data ?? {}) as { id?: string | null }
      return {
        operation: 'create' as const,
        commentId: result.id ?? null,
        entityId,
        dealId,
        commandName: 'customers.comments.create',
        before: null,
        after: { body: input.body ?? null, entityId, dealId },
      }
    }

    if (input.operation === 'update') {
      const existing = await loadCommentForScope(em, scope, input.commentId!)
      if (!existing) throw new Error(`Comment "${input.commentId}" is not accessible to the caller.`)
      const organizationId = existing.organizationId
      if (!organizationId) throw new Error(`Comment "${existing.id}" has no organization scope.`)
      const body: Record<string, unknown> = {
        id: existing.id,
        tenantId,
        organizationId,
        body: input.body,
      }
      const response = await runner.run({ method: 'PUT', path: '/customers/comments', body })
      if (!response.success) {
        throw new Error(response.error ?? `Failed to update comment "${existing.id}"`)
      }
      const after = await loadCommentForScope(em, scope, existing.id)
      return {
        operation: 'update' as const,
        commentId: existing.id,
        commandName: 'customers.comments.update',
        before: { body: existing.body ?? null },
        after: after ? { body: after.body ?? null } : null,
      }
    }

    // delete
    const existing = await loadCommentForScope(em, scope, input.commentId!)
    if (!existing) throw new Error(`Comment "${input.commentId}" is not accessible to the caller.`)
    const body: Record<string, unknown> = { id: existing.id }
    const response = await runner.run({ method: 'DELETE', path: '/customers/comments', body })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to delete comment "${existing.id}"`)
    }
    return {
      operation: 'delete' as const,
      commentId: existing.id,
      commandName: 'customers.comments.delete',
      before: { body: existing.body ?? null },
      after: null,
    }
  },
}

// ---------------------------------------------------------------------------
// customers.manage_record_activity — create / update / delete an activity on
// a person, company, or deal record. Mutation tool.
// ---------------------------------------------------------------------------

const manageRecordActivityInput = z
  .object({
    operation: z
      .enum(['create', 'update', 'delete'])
      .describe('Which write to perform: create a new activity, update an existing one, or delete it.'),
    activityId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `update` and `delete`.'),
    personId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` (or supply `companyId`) — the person entity the activity is logged on.'),
    companyId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Required for `create` (or supply `personId`) — the company entity the activity is logged on.'),
    dealId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Optional on `create` — when set, the activity is also linked to that deal.'),
    activityType: z
      .preprocess(blankToUndefined, z.string().min(1).max(100).optional())
      .describe('Required for `create` — e.g. "call", "email", "meeting", "note".'),
    subject: z
      .preprocess(blankToUndefined, z.string().max(200).optional())
      .describe('Optional short subject line.'),
    body: z
      .preprocess(blankToUndefined, z.string().max(8000).optional())
      .describe('Optional free-text body.'),
    occurredAt: z
      .preprocess(blankToUndefined, z.string().datetime({ offset: true }).optional())
      .describe('Actual completion instant. Omit for a planned activity.'),
    ...activitySchedule,
  })
  .superRefine((value, ctx) => {
    if (value.operation === 'create') {
      if (!value.personId && !value.companyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provide personId or companyId for create.',
          path: ['personId'],
        })
      }
      if (value.personId && value.companyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provide only one of personId or companyId.',
          path: ['personId'],
        })
      }
      if (!value.activityType) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'activityType is required for create.', path: ['activityType'] })
    }
    if (value.operation === 'update' || value.operation === 'delete') {
      if (!value.activityId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'activityId is required.', path: ['activityId'] })
    }
  })

type ManageRecordActivityInput = z.infer<typeof manageRecordActivityInput>

const manageRecordActivityTool: CustomersAiToolDefinition = {
  name: 'customers.manage_record_activity',
  displayName: 'Manage record activity',
  description:
    'Create, update, or delete an activity (call, email, meeting, note) on a person, company, or deal record. For `create` provide `personId` OR `companyId` (and optionally `dealId`). Under `confirm-required` every call gates through approval; under `destructive-confirm-required` the `delete` branch gates while `create` and `update` execute directly.',
  inputSchema: manageRecordActivityInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: isDeleteOperation,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    if (scope.denyAll) return null
    const input: ManageRecordActivityInput = manageRecordActivityInput.parse(rawInput)
    await canonicalActivityGrant(ctx, scope.tenantId, input)
    const em = resolveEm(ctx)
    if (input.operation === 'create') {
      const entityId = input.personId ?? input.companyId
      if (input.dealId) {
        const deal = await loadDealForScope(em, scope, input.dealId, resolveAiToolRecordReadGuard(ctx))
        if (!deal) return null
        return {
          recordId: deal.id,
          entityType: 'customers.deal',
          recordVersion: recordVersionFromUpdatedAt(deal.updatedAt),
          before: { activityId: null, dealId: deal.id, entityId },
          after: { entityId, dealId: deal.id, ...activityChanges(input) },
        }
      }
      return {
        recordId: entityId!,
        entityType: input.personId ? 'customers.person' : 'customers.company',
        recordVersion: null,
        before: { activityId: null, entityId, dealId: null },
        after: { entityId, ...activityChanges(input) },
      }
    }
    const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
    if (!existing) return null
    return {
      recordId: existing.id,
      entityType: existing.entityType,
      recordVersion: recordVersionFromUpdatedAt(existing.updatedAt),
      before: {
        ...activitySnapshot(existing),
        entityId: existing.entityId,
        dealId: existing.dealId,
      },
      after: input.operation === 'delete' ? { deleted: true } : {
        ...activitySnapshot(existing), entityId: existing.entityId, dealId: existing.dealId, ...activityChanges(input),
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: ManageRecordActivityInput = manageRecordActivityInput.parse(rawInput)
    const em = resolveEm(ctx)

    if (input.operation === 'create') {
      const entityId = input.personId ?? input.companyId!
      let organizationId = scope.organizationId
      let dealId: string | null = null
      if (input.dealId) {
        const deal = await loadDealForScope(em, scope, input.dealId, resolveAiToolRecordReadGuard(ctx))
        if (!deal) throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
        organizationId = deal.organizationId ?? organizationId
        dealId = deal.id
      }
      if (!organizationId) {
        throw new Error('Organization scope is required to create an activity.')
      }
      const body: Record<string, unknown> = {
        tenantId,
        organizationId,
        entityId,
        ...activityChanges(input),
      }
      if (dealId) body.dealId = dealId
      const response = await runActivityOperation(ctx, tenantId, { method: 'POST', path: '/customers/activities', body })
      if (!response.success) {
        throw new Error(response.error ?? 'Failed to create activity')
      }
      const result = (response.data ?? {}) as { id?: string | null }
      const created = result.id ? await loadActivityForScope(em, ctx, scope, result.id) : null
      return {
        operation: 'create' as const,
        activityId: result.id ?? null,
        entityId,
        dealId,
        commandName: 'customers.activities.create',
        before: null,
        after: activitySnapshot(created),
      }
    }

    if (input.operation === 'update') {
      const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
      if (!existing) throw new Error(`Activity "${input.activityId}" is not accessible to the caller.`)
      const organizationId = existing.organizationId
      if (!organizationId) throw new Error(`Activity "${existing.id}" has no organization scope.`)
      const body = { id: existing.id, tenantId, organizationId, ...activityChanges(input) }
      const response = await runActivityOperation(ctx, tenantId, { method: 'PUT', path: '/customers/activities', body })
      if (!response.success) {
        throw new Error(response.error ?? `Failed to update activity "${existing.id}"`)
      }
      const after = await loadActivityForScope(em, ctx, scope, existing.id)
      return {
        operation: 'update' as const,
        activityId: existing.id,
        commandName: 'customers.activities.update',
        before: activitySnapshot(existing),
        after: activitySnapshot(after),
      }
    }

    // delete
    const existing = await loadActivityForScope(em, ctx, scope, input.activityId!)
    if (!existing) throw new Error(`Activity "${input.activityId}" is not accessible to the caller.`)
    const body: Record<string, unknown> = { id: existing.id }
    const response = await runActivityOperation(ctx, tenantId, { method: 'DELETE', path: '/customers/activities', body })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to delete activity "${existing.id}"`)
    }
    return {
      operation: 'delete' as const,
      activityId: existing.id,
      commandName: 'customers.activities.delete',
      before: {
        activityType: existing.activityType,
        subject: existing.subject ?? null,
        body: existing.body ?? null,
      },
      after: null,
    }
  },
}

const appendTarget = {
  personId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  dealId: z.string().uuid().optional(),
}

const exactlyOneParent = (input: { personId?: string; companyId?: string }) => Boolean(input.personId) !== Boolean(input.companyId)
const appendCommentInput = z.object({
  ...appendTarget,
  body: z.string().trim().min(1).max(8000),
}).strict().refine(exactlyOneParent)
const logActivityInput = z.object({
  ...appendTarget,
  activityType: z.string().trim().min(1).max(100),
  subject: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(8000).optional(),
  occurredAt: z.string().datetime({ offset: true }),
  ownerUserId: z.string().uuid().optional(),
}).strict().refine(exactlyOneParent)

function appendOnlyTool(
  definition: Pick<CustomersAiToolDefinition, 'name' | 'displayName' | 'description'>,
  schema: typeof appendCommentInput | typeof logActivityInput,
  delegate: CustomersAiToolDefinition,
): CustomersAiToolDefinition {
  const requiredFeatures = ['customers.activities.manage']
  async function prepare(raw: unknown, ctx: CustomersToolContext) {
    const input = schema.parse(raw)
    const target = await resolveFollowUpTarget(ctx, input, requiredFeatures)
    return { input, target }
  }
  return {
    ...definition,
    requiredFeatures,
    inputSchema: schema,
    isMutation: true,
    isDestructive: false,
    tags: ['write', 'customers'],
    loadBeforeRecord: async (raw, ctx) => {
      const { input, target } = await prepare(raw, ctx)
      if ('activityType' in input) await canonicalActivityGrant(ctx, target.tenantId, input)
      const { recordId, recordVersion, entityType } = target
      return { recordId, recordVersion, entityType, before: {}, after: input }
    },
    handler: async (raw, ctx) => {
      const { input } = await prepare(raw, ctx)
      return delegate.handler({ ...input, operation: 'create' }, ctx)
    },
  }
}

const appendCommentTool = appendOnlyTool({
  name: 'customers.append_record_comment',
  displayName: 'Add a CRM note',
  description: 'Append one comment to a person or company, optionally linked to a deal. Provide exactly one of personId or companyId.',
}, appendCommentInput, manageRecordCommentTool)

const logActivityTool = appendOnlyTool({
  name: 'customers.log_activity',
  displayName: 'Log a completed activity',
  description: 'Log one completed activity for a person or company, optionally linked to a deal. Include the actual time with its UTC offset. An owner or disabled legacy adapters require customers.interactions.manage. This only records history and never sends email.',
}, logActivityInput, manageRecordActivityTool)

export const activitiesTasksAiTools: CustomersAiToolDefinition[] = [
  appendCommentTool,
  logActivityTool,
  listActivitiesTool,
  listTasksTool,
  listDealCommentsTool,
  manageDealCommentTool,
  manageDealActivityTool,
  listRecordCommentsTool,
  manageRecordCommentTool,
  manageRecordActivityTool,
]

export default activitiesTasksAiTools
