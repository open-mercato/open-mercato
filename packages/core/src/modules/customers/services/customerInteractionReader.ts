import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerInteraction, CustomerTodoLink } from '../data/entities'
import { hydrateCanonicalInteractions, loadCustomerSummaries } from '../lib/interactionReadModel'
import { resolveKyselyClient } from '../lib/kysely'
import { listInteractionBusyIntervals } from '../lib/calendar/busyIntervals'

type Scope = { tenantId: string; organizationId: string }

/** `organizationIds: null` reads every organization of the tenant; an empty list reads none. */
type TenantScope = { tenantId: string; organizationIds: string[] | null }

type TodoLinkCursor = { createdAt: Date; id: string }

type TodoLinksDb = {
  customer_todo_links: {
    id: string
    entity_id: string
    todo_id: string
    todo_source: string
    created_by_user_id: string | null
    created_at: Date | string
    organization_id: string
    tenant_id: string
  }
}

const containerUnusedWithoutEnrichment = { resolve: () => undefined }

function entityIdOf(entity: unknown): string | null {
  if (typeof entity === 'string') return entity.length > 0 ? entity : null
  if (entity && typeof entity === 'object') {
    const id = (entity as { id?: unknown }).id
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

async function loadInteractionSnapshot(em: EntityManager, scope: Scope, interactionId?: string | null) {
  if (!interactionId) return null
  const interaction = await findOneWithDecryption(
    em,
    CustomerInteraction,
    { id: interactionId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!interaction) return null
  const [record] = await hydrateCanonicalInteractions({
    em,
    container: containerUnusedWithoutEnrichment,
    auth: { tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId,
    interactions: [interaction],
    enrich: false,
  })
  if (!record) return null
  return {
    id: record.id,
    entityId: record.entityId ?? null,
    interactionType: record.interactionType,
    status: record.status,
    source: record.source ?? null,
    title: record.title ?? null,
    body: record.body ?? null,
    priority: record.priority ?? null,
    updatedAt: record.updatedAt,
    customValues: record.customValues ?? null,
  }
}

async function findInteractionStatus(em: EntityManager, scope: Scope, interactionId?: string | null) {
  if (!interactionId) return null
  const interaction = await findOneWithDecryption(
    em,
    CustomerInteraction,
    { id: interactionId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  return interaction ? { id: interaction.id, status: interaction.status } : null
}

async function loadInteractionSummaries(em: EntityManager, scope: TenantScope, interactionIds: string[]) {
  if (!interactionIds.length) return []
  if (scope.organizationIds && scope.organizationIds.length === 0) return []
  const interactions = await findWithDecryption(
    em,
    CustomerInteraction,
    {
      id: { $in: interactionIds },
      tenantId: scope.tenantId,
      ...(scope.organizationIds ? { organizationId: { $in: scope.organizationIds } } : {}),
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: null },
  )
  const customerIds = Array.from(new Set(
    interactions
      .map((interaction) => entityIdOf(interaction.entity))
      .filter((value): value is string => value !== null),
  ))
  const customers = await loadCustomerSummaries(em, customerIds, scope.tenantId, null)
  return interactions.map((interaction) => {
    const entityId = entityIdOf(interaction.entity)
    return {
      id: interaction.id,
      entityId,
      title: interaction.title ?? null,
      status: interaction.status,
      interactionType: interaction.interactionType,
      customer: entityId ? (customers.get(entityId) ?? null) : null,
    }
  })
}

async function findTodoLink(
  em: EntityManager,
  scope: Scope,
  input: { todoId?: string | null; todoSource: string },
) {
  if (!input.todoId) return null
  const link = await findOneWithDecryption(
    em,
    CustomerTodoLink,
    {
      todoId: input.todoId,
      todoSource: input.todoSource,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    undefined,
    scope,
  )
  if (!link) return null
  return {
    id: link.id,
    entityId: entityIdOf(link.entity),
    todoId: link.todoId,
    createdByUserId: link.createdByUserId ?? null,
    createdAt: link.createdAt,
  }
}

/** Keyset page ordered by `(createdAt, id)`; pass the last row of a page as `after` to read the next one. */
async function listTodoLinks(
  em: EntityManager,
  scope: Scope,
  input: { todoSource: string; limit: number; after?: TodoLinkCursor | null },
) {
  if (!Number.isInteger(input.limit) || input.limit <= 0) return []
  const db = resolveKyselyClient<TodoLinksDb>(em)
  if (!db) throw new Error('[internal] customerInteractionReader.listTodoLinks requires an entity manager with a Kysely client')
  let query = db
    .selectFrom('customer_todo_links')
    .select([
      'id',
      'entity_id as entityId',
      'todo_id as todoId',
      'created_by_user_id as createdByUserId',
      'created_at as createdAt',
    ])
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', '=', scope.organizationId)
    .where('todo_source', '=', input.todoSource)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(input.limit)

  const after = input.after
  if (after) {
    query = query.where((eb) => eb.or([
      eb('created_at', '>', after.createdAt),
      eb.and([
        eb('created_at', '=', after.createdAt),
        eb('id', '>', after.id),
      ]),
    ]))
  }

  const rows = await query.execute()
  return rows.map((row) => ({
    id: row.id,
    entityId: row.entityId,
    todoId: row.todoId,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: toDate(row.createdAt),
  }))
}

export const customerInteractionReader = {
  loadInteractionSnapshot,
  findInteractionStatus,
  loadInteractionSummaries,
  findTodoLink,
  listTodoLinks,
  listBusyIntervals: listInteractionBusyIntervals,
}

export type CustomerInteractionReader = typeof customerInteractionReader
export type CustomerInteractionSnapshot = NonNullable<Awaited<ReturnType<typeof loadInteractionSnapshot>>>
export type CustomerInteractionStatus = NonNullable<Awaited<ReturnType<typeof findInteractionStatus>>>
export type CustomerInteractionSummary = Awaited<ReturnType<typeof loadInteractionSummaries>>[number]
export type CustomerTodoLinkSnapshot = NonNullable<Awaited<ReturnType<typeof findTodoLink>>>
export type CustomerTodoLinkRow = Awaited<ReturnType<typeof listTodoLinks>>[number]
