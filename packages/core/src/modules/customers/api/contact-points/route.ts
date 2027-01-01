import { contactPointRequestResources } from './requestResources'
import { E } from '#generated/entities.ids.generated'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { contactPointNotFound } from '../../lib/contactPoints/errors'
import { IsolationLevel, raw } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { CustomerContactPoint, type CustomerEntity } from '../../data/entities'
import {
  contactPointCreateRequestSchema, contactPointDeleteQuerySchema, contactPointListQuerySchema,
  contactPointUpdateRequestSchema, type ContactPointListQuery,
} from '../../data/validators'
import {
  assertTargetLive, buildContactPointCommandContext, resolveContactPointParent, resolveContactPointTarget,
} from '../../lib/contactPoints/access'
import { CONTACT_POINT_KINDS, CONTACT_POINT_RESOURCE_KIND, type ContactPointKind } from '../../lib/contactPoints/constants'
import { assertContactPointsReadable, assertContactProjectionReadable, describeContactPointState } from '../../lib/contactPoints/reconcile'
import {
  contactPointCreateResponseSchema, contactPointDeleteResponseSchema, contactPointListResponseSchema,
  contactPointReadErrors, contactPointUpdateResponseSchema, contactPointWriteResponses,
} from '../../lib/contactPoints/responseSchemas'
import {
  bindContactPointTarget, contactPointGuardAuth, contactPointResponse, executeInRouteTransaction, withContactPointRoute,
  type ContactPointHandlerContext,
} from '../../lib/contactPoints/routeExecution'
import { runContactPointGuardPass, type ContactPointOperation } from '../../lib/contactPoints/routeGuards'
import { serializeContactPointItem } from '../../lib/contactPoints/serialize'
import { resolveTypeEntries } from '../../lib/contactPoints/typeOptions'
import type { ContactPointItem, PrimaryEntry } from '../../lib/contactPoints/types'

export const metadata = {
  GET: { requireAuth: true }, POST: { requireAuth: true }, PUT: { requireAuth: true }, DELETE: { requireAuth: true },
}

async function primaryState(em: EntityManager, parent: CustomerEntity, kind: ContactPointKind, guard: RecordReadGuard) {
  const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
  await assertContactProjectionReadable(parent, kind)
  const primary = await findOneWithDecryption(em, CustomerContactPoint, {
    ...scope, entity: parent.id, kind, isPrimary: true, deletedAt: null,
  }, { exclude: ['deliverySource'] }, scope)
  if (primary && !await guard.canRead(E.customers.customer_contact_point, primary.id, primary)) throw await contactPointNotFound()
  if (primary) await assertContactPointsReadable([primary], 'identity', { ...scope, entityId: parent.id, kind })
  return describeContactPointState(parent, kind, primary)
}

async function listContactPoints(
  em: EntityManager, container: Parameters<typeof resolveTypeEntries>[1], parent: CustomerEntity, query: ContactPointListQuery, guard: RecordReadGuard,
) {
  const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
  const childScope = await guard.ormScope(E.customers.customer_contact_point, em, CustomerContactPoint)
  if (childScope.kind === 'deny' || childScope.kind === 'rows') throw await contactPointNotFound()
  const projection = await guard.projectRecord(E.customers.customer_entity, {
    id: parent.id, ...scope, primaryEmail: parent.primaryEmail, primaryPhone: parent.primaryPhone,
  })
  if (projection.primaryEmail !== parent.primaryEmail || projection.primaryPhone !== parent.primaryPhone) throw await contactPointNotFound()
  const email = await primaryState(em, parent, 'email', guard)
  const phone = await primaryState(em, parent, 'phone', guard)
  const reconciliation = { email: email.reconciliation, phone: phone.reconciliation }
  const reconciledKinds = CONTACT_POINT_KINDS.filter((kind) => reconciliation[kind] === 'reconciled')
  const baseWhere = {
    ...scope, entity: parent.id, deletedAt: null, ...(query.id && { id: query.id }), ...(query.kind && { kind: query.kind }),
  }
  const where = childScope.kind === 'filter' ? { $and: [baseWhere, childScope.filter] } : baseWhere
  const total = await em.count(CustomerContactPoint, where)
  const { page, pageSize } = query
  const rows = await findWithDecryption<CustomerContactPoint>(em, CustomerContactPoint, where, {
    orderBy: [
      { [raw('(is_primary and kind = any(array[?]::text[]))', [reconciledKinds])]: 'desc' },
      { createdAt: 'asc' }, { id: 'asc' },
    ],
    limit: pageSize, offset: (page - 1) * pageSize, exclude: ['deliverySource'],
  }, scope)
  await assertContactPointsReadable(rows, 'identity', { ...scope, entityId: parent.id })
  const primaries = [email.primary, phone.primary]
  if (guard.access.fieldHook) {
    const points = [...rows.map(row => serializeContactPointItem(row)), ...primaries.flatMap(primary => primary?.pending === false ? [primary] : [])]
    const projected = await guard.projectRows(E.customers.customer_contact_point, points.map(point => ({ ...point })))
    if (points.some((point, index) => Object.entries(point).some(([field, value]) => Reflect.get(projected[index] ?? {}, field) !== value))) {
      throw await contactPointNotFound()
    }
  }
  const tokens = new Set(
    [...rows.map((row) => row.type), ...primaries.flatMap((primary) => primary?.pending === false ? [primary.type] : [])]
      .filter((token): token is string => Boolean(token)),
  )
  const entries = await resolveTypeEntries(em, container, { ...scope, parentKind: parent.kind, tokens })
  const entryFor = (token: string | null | undefined) => token ? entries.get(token) ?? null : null
  const labelPrimary = (primary: PrimaryEntry | null) => primary?.pending === false ? { ...primary, typeEntry: entryFor(primary.type) } : primary
  return {
    total, page, pageSize, totalPages: Math.ceil(total / pageSize), entityUpdatedAt: parent.updatedAt.toISOString(),
    items: rows.map((row) => serializeContactPointItem(row, {
      typeEntry: entryFor(row.type), isPrimaryOverride: row.isPrimary && reconciliation[row.kind] === 'reconciled',
    })),
    primaries: { email: labelPrimary(email.primary), phone: labelPrimary(phone.primary) }, reconciliation,
  }
}

export async function GET(req: Request, handlerContext?: ContactPointHandlerContext) {
  return withContactPointRoute(req, await contactPointRequestResources(), contactPointListQuerySchema, async (query, { container, em, auth, filterIds }) => {
    const result = await em.transactional(async (snapshot) => {
      const readGuard = resolveRouteRecordReadGuard(container, { request: req, auth })
      const parent = await resolveContactPointParent(snapshot, container, { auth, filterIds, entityId: query.entityId, mode: 'read', readGuard })
      return listContactPoints(snapshot, container, parent, query, readGuard)
    }, { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })
    return contactPointResponse(contactPointListResponseSchema, result)
  }, handlerContext)
}

const requestSchemas = { create: contactPointCreateRequestSchema, update: contactPointUpdateRequestSchema, delete: contactPointDeleteQuerySchema }
const responseSchemas = { create: contactPointCreateResponseSchema, update: contactPointUpdateResponseSchema, delete: contactPointDeleteResponseSchema }

type MutationRequest = ReturnType<(typeof requestSchemas)[ContactPointOperation]['parse']>

async function mutate(req: Request, operation: ContactPointOperation, handlerContext?: ContactPointHandlerContext) {
  const schema = requestSchemas[operation]
  return withContactPointRoute<MutationRequest>(req, await contactPointRequestResources(), schema, async (payload, context) => {
    const { em, container, auth, filterIds, scope } = context
    const { parent, target } = 'id' in payload
      ? await resolveContactPointTarget(em, container, { auth, filterIds, id: payload.id, mode: 'write' })
      : { parent: await resolveContactPointParent(em, container, { auth, filterIds, entityId: payload.entityId, mode: 'write' }), target: null }
    if (target) await assertTargetLive(target, req)
    const observedUpdatedAt = target?.updatedAt.toISOString()
    const pass = await runContactPointGuardPass({
      container, req, auth: contactPointGuardAuth(context, parent), operation, resourceId: target?.id ?? null,
      payload, reparse: (candidate) => schema.parse(candidate),
    })
    if (!pass.ok) return pass.response
    const owner = { tenantId: parent.tenantId, organizationId: parent.organizationId }
    const input = { ...pass.input, ...owner }
    const { result, logEntry } = await executeInRouteTransaction<typeof input, { item: ContactPointItem } | { id: string }>({
      em, commandBus: container.resolve<CommandBus>('commandBus'), commandId: `customers.contact_points.${operation}`, input,
      ctx: buildContactPointCommandContext(req, auth, container, scope),
      bind: (transactionLifetime) => bindContactPointTarget({ em, transactionLifetime, operation, guarded: pass.guarded, observedUpdatedAt, ...owner }),
    })
    const resourceId = target?.id ?? logEntry?.resourceId ?? ('item' in result ? result.item.id : result.id)
    await pass.runAfterSuccess(resourceId)
    const response = contactPointResponse(responseSchemas[operation], result, operation === 'create' ? 201 : 200)
    if (logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set('x-om-operation', serializeOperationMetadata({
        id: logEntry.id, undoToken: logEntry.undoToken, commandId: logEntry.commandId,
        actionLabel: logEntry.actionLabel ?? null, resourceKind: logEntry.resourceKind ?? CONTACT_POINT_RESOURCE_KIND,
        resourceId: logEntry.resourceId ?? resourceId,
        executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : new Date().toISOString(),
      }))
    }
    return response
  }, handlerContext)
}

export function POST(req: Request, handlerContext?: ContactPointHandlerContext) { return mutate(req, 'create', handlerContext) }
export function PUT(req: Request, handlerContext?: ContactPointHandlerContext) { return mutate(req, 'update', handlerContext) }
export function DELETE(req: Request, handlerContext?: ContactPointHandlerContext) { return mutate(req, 'delete', handlerContext) }

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers', summary: 'CRM contact points', methods: {
    GET: {
      summary: 'List contact points', description: 'Filter by parent and optionally by both contact point ID and kind.',
      query: contactPointListQuerySchema,
      responses: [{ status: 200, description: 'Stored contact points and effective primaries', schema: contactPointListResponseSchema }],
      errors: contactPointReadErrors,
    },
    POST: {
      summary: 'Create a contact point', requestBody: { schema: contactPointCreateRequestSchema },
      ...contactPointWriteResponses(201, contactPointCreateResponseSchema, true),
    },
    PUT: {
      summary: 'Update a contact point', requestBody: { schema: contactPointUpdateRequestSchema },
      ...contactPointWriteResponses(200, contactPointUpdateResponseSchema, true),
    },
    DELETE: {
      summary: 'Delete a contact point', query: contactPointDeleteQuerySchema,
      ...contactPointWriteResponses(200, contactPointDeleteResponseSchema, true),
    },
  },
}
