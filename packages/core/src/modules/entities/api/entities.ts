import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { z } from 'zod'
import { resolveDefinitionScopeFromOrganizationScope } from '../lib/definition-scope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CustomEntity, CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { customEntityPrivacyPolicySchema, upsertCustomEntitySchema } from '@open-mercato/core/modules/entities/data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isSystemEntitySelectable } from '@open-mercato/shared/lib/entities/system-entities'
import { SYSTEM_ENTITY_RECORDS_BLOCKED_CODE, isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { invalidateCustomEntityNavigation, persistCustomEntityMetadata } from '../lib/custom-entity-metadata'
import {
  loadScopedActiveCustomFieldDefs,
  validateCustomEntityPrivacyPolicyAgainstDefs,
} from '../lib/custom-entity-privacy'
import { canReadEntityMetadata, getDeclaredCustomEntityRestriction } from '../lib/entityAcl'
import {
  assertEntityRestrictionChangeAllowed,
  entityRestrictionRefusedSchema,
} from '../lib/entityRestriction'
import {
  beginEntitiesMutationGuard,
  ENTITY_DEFINITION_RESOURCE_KIND,
} from './definitions.mutation-guard'

const CUSTOM_ENTITY_DEFINITION_RESOURCE_KIND = ENTITY_DEFINITION_RESOURCE_KIND

export const metadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true, requireFeatures: ['entities.definitions.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['entities.definitions.manage'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const { resolve } = container
  const organizationScope = await resolveOrganizationScopeForRequest({ auth, container, request: req })
  if (
    organizationScope.selectionRejected
    || (auth.tenantId && organizationScope.tenantId && organizationScope.tenantId !== auth.tenantId)
  ) throw forbidden()
  const readScope = resolveDefinitionScopeFromOrganizationScope(auth, organizationScope)
  if (
    (organizationScope.allowedIds && (!readScope.organizationId || !organizationScope.allowedIds.includes(readScope.organizationId)))
    || (organizationScope.filterIds && (!readScope.organizationId || !organizationScope.filterIds.includes(readScope.organizationId)))
  ) throw forbidden()
  const em = resolve('em') as any
  const rbac = resolve('rbacService') as RbacService
  const acl = await rbac.loadAcl(auth.sub ?? '', {
    tenantId: readScope.tenantId,
    organizationId: readScope.organizationId ?? null,
  })

  // Generated entities from code
  const AllEntities = getEntityIds()
  const generated: { entityId: string; source: 'code'; label: string }[] = []
  for (const modId of Object.keys(AllEntities)) {
    const entities = (AllEntities as any)[modId] as Record<string, string>
    for (const k of Object.keys(entities)) {
      const id = entities[k]
      if (!isSystemEntitySelectable(id)) continue
      generated.push({ entityId: id, source: 'code', label: id })
    }
  }

  // Custom user-defined entities (global/org/tenant scoped)
  const where: any = { isActive: true }
  where.$and = [
    { $or: [ { organizationId: readScope.organizationId ?? undefined as any }, { organizationId: null } ] },
    { $or: [ { tenantId: readScope.tenantId ?? undefined as any }, { tenantId: null } ] },
  ]
  const customs = await em.find(CustomEntity as any, where as any, { orderBy: { entityId: 'asc' } as any })
  // Resolve overlay precedence: prefer organization/tenant-specific over global
  const customByEntityId = new Map<string, any>()
  for (const c of customs as any[]) {
    const specificity = (c.organizationId ? 2 : 0) + (c.tenantId ? 1 : 0)
    const prev = customByEntityId.get(c.entityId)
    const prevSpec = prev ? ((prev.organizationId ? 2 : 0) + (prev.tenantId ? 1 : 0)) : -1
    if (!prev || specificity > prevSpec) customByEntityId.set(c.entityId, c)
  }

  const custom = Array.from(customByEntityId.values())
    .filter((c) => isSystemEntitySelectable(c.entityId))
    .map((c) => ({
      entityId: c.entityId,
      source: 'custom' as const,
      label: c.label,
      description: c.description ?? undefined,
      labelField: (c as any).labelField ?? undefined,
      defaultEditor: (c as any).defaultEditor ?? undefined,
      showInSidebar: (c as any).showInSidebar ?? false,
      accessRestricted: (c as any).accessRestricted ?? false,
      ...((c as any).privacyPolicyJson !== undefined && (c as any).privacyPolicyJson !== null
        ? { privacyPolicy: (c as any).privacyPolicyJson }
        : {}),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : (c.updatedAt ?? undefined),
    }))

  const byId = new Map<string, any>()
  for (const g of generated) byId.set(g.entityId, g)
  for (const cu of custom) {
    const existing = byId.get(cu.entityId)
    byId.set(cu.entityId, { ...existing, ...cu, source: existing?.source ?? cu.source })
  }

  const visibleEntityIds = new Set(
    Array.from(byId.values())
      .filter((item: any) => {
        const isOrmBacked = isOrmBackedSystemEntityId(em, item.entityId)
        const declaredRestriction = isOrmBacked
          ? undefined
          : getDeclaredCustomEntityRestriction(item.entityId)
        return canReadEntityMetadata({
          entityId: item.entityId,
          isCustomEntity: !isOrmBacked
            && (item.source === 'custom' || declaredRestriction !== undefined),
          isRestricted: declaredRestriction ?? item.accessRestricted === true,
          acl,
        })
      })
      .map((item: any) => item.entityId),
  )
  if (!visibleEntityIds.size) return NextResponse.json({ items: [] })

  // Count field definitions scoped to current tenant/org (same scoping as custom entities)
  const defsWhere: any = { isActive: true, entityId: { $in: Array.from(visibleEntityIds) } }
  defsWhere.$and = [
    //{ $or: [ { organizationId: auth.orgId ?? undefined as any }, { organizationId: null } ] }, // the entities and custom fields are defined per tenant
    { tenantId: readScope.tenantId ?? undefined as any },
  ]
  const defs = await em.find(CustomFieldDef as any, defsWhere as any)
  // Count distinct field names (keys) per entityId
  const keySets = new Map<string, Set<string>>()
  for (const d of defs as any[]) {
    const eid = String(d.entityId)
    const k = String(d.key)
    if (!isSystemEntitySelectable(eid)) continue
    const set = keySets.get(eid) || new Set<string>()
    set.add(k)
    keySets.set(eid, set)
  }
  const counts: Record<string, number> = {}
  for (const [eid, set] of keySets.entries()) counts[eid] = set.size

  const items = Array.from(byId.values())
    .filter((item: any) => visibleEntityIds.has(item.entityId))
    .map((item: any) => ({ ...item, count: counts[item.entityId] || 0 }))
  return NextResponse.json({ items })
}

const entityWriteSchema = upsertCustomEntitySchema.extend({ accessRestricted: z.boolean().optional() })

/** Runs the checks and the write in one transaction, and rolls back when `write` answers with a response. */
async function writeInTransaction<T>(em: EntityManager, write: () => Promise<T | NextResponse>): Promise<T | NextResponse> {
  await em.begin()
  try {
    const result = await write()
    if (result instanceof NextResponse) await em.rollback()
    else await em.commit()
    return result
  } catch (err) {
    try { await em.rollback() } catch {}
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.orgId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: any
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const parsed = entityWriteSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Validation failed', details: parsed.error.flatten() }, { status: 400 })
  }
  let input = parsed.data

  const container = await createRequestContainer()
  const { resolve } = container
  const em = resolve('em') as any

  // A registration for a module-declared, table-backed system entity would flip
  // query-engine classification to doc storage for the whole entity type (#2939's
  // failure mode via another door) — refuse to create one.
  if (isOrmBackedSystemEntityId(em, input.entityId)) {
    return NextResponse.json(
      { error: 'System entities cannot be registered as custom entities', code: SYSTEM_ENTITY_RECORDS_BLOCKED_CODE, entityId: input.entityId },
      { status: 400 },
    )
  }

  const where: any = { entityId: input.entityId, organizationId: auth.orgId ?? null, tenantId: auth.tenantId ?? null }
  const saved = await writeInTransaction(em, async () => {
    const current: CustomEntity | null = await em.findOne(CustomEntity, where, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    if (current) {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: CUSTOM_ENTITY_DEFINITION_RESOURCE_KIND,
        resourceId: current.id,
        current: current.updatedAt ?? null,
        request: req,
      })
    }

    const guard = await beginEntitiesMutationGuard({
      container,
      auth,
      req,
      resourceKind: ENTITY_DEFINITION_RESOURCE_KIND,
      resourceId: current ? current.id : input.entityId,
      operation: current ? 'update' : 'create',
      mutationPayload: input as unknown as Record<string, unknown>,
    })
    if (guard.blockedResponse) return guard.blockedResponse
    if (guard.modifiedPayload) {
      const transformed = entityWriteSchema.safeParse({ ...guard.modifiedPayload, entityId: input.entityId })
      if (!transformed.success) {
        return NextResponse.json({ error: 'Validation failed', details: transformed.error.flatten() }, { status: 400 })
      }
      input = transformed.data
    }

    const explicitPrivacyPolicy = input.privacyPolicy
    const privacyPolicyExplicit = explicitPrivacyPolicy !== undefined
    if (explicitPrivacyPolicy != null) {
      const defsByKey = await loadScopedActiveCustomFieldDefs(em, input.entityId, {
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
      })
      const policyCheck = validateCustomEntityPrivacyPolicyAgainstDefs(explicitPrivacyPolicy, defsByKey)
      if (!policyCheck.ok) {
        return NextResponse.json(
          { error: 'Validation failed', details: { fieldErrors: policyCheck.errors } },
          { status: 400 },
        )
      }
    }

    await assertEntityRestrictionChangeAllowed(container, auth.sub, current, {
      accessRestricted: input.accessRestricted,
      isActive: input.isActive ?? true,
    })

    const ent = await persistCustomEntityMetadata(
      em,
      container,
      where,
      current,
      {
        ...input,
        accessRestricted: input.accessRestricted ?? false,
        privacyPolicy: input.privacyPolicy ?? null,
      },
      input.accessRestricted !== undefined,
      privacyPolicyExplicit,
    )
    await em.flush()
    return { ent, guard }
  })
  if (saved instanceof NextResponse) return saved
  const { ent, guard } = saved

  await guard.runAfterSuccess()
  await invalidateCustomEntityNavigation(container, auth.tenantId)
  return NextResponse.json({
    ok: true,
    item: {
      id: ent.id,
      entityId: ent.entityId,
      label: ent.label,
      description: ent.description ?? undefined,
      ...(ent.privacyPolicyJson != null ? { privacyPolicy: ent.privacyPolicyJson } : {}),
    },
  })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.orgId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let body: any
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const entityId = body?.entityId
  if (!entityId) return NextResponse.json({ error: 'entityId is required' }, { status: 400 })

  const container = await createRequestContainer()
  const { resolve } = container
  const em = resolve('em') as any

  const where: any = { entityId, organizationId: auth.orgId ?? null, tenantId: auth.tenantId ?? null }
  const guard = await writeInTransaction(em, async () => {
    const ent: CustomEntity | null = await em.findOne(CustomEntity, where, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    if (!ent) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    await assertEntityRestrictionChangeAllowed(container, auth.sub, ent, { isActive: false })

    const guard = await beginEntitiesMutationGuard({
      container,
      auth,
      req,
      resourceKind: ENTITY_DEFINITION_RESOURCE_KIND,
      resourceId: ent.id,
      operation: 'delete',
      mutationPayload: { entityId },
    })
    if (guard.blockedResponse) return guard.blockedResponse

    ent.isActive = false
    ent.updatedAt = new Date()
    ent.deletedAt = ent.deletedAt ?? new Date()
    em.persist(ent)
    await em.flush()
    return guard
  })
  if (guard instanceof NextResponse) return guard

  await guard.runAfterSuccess()
  // Invalidate sidebar/nav cache for tenant scope (also when tenantId is null)
  try {
    const cache = (await createRequestContainer()).resolve('cache') as any
    if (cache) {
      await cache.deleteByTags([`nav:entities:${auth.tenantId || 'null'}`])
    }
  } catch {}
  return NextResponse.json({ ok: true })
}

const entitySummarySchema = z.object({
  entityId: z.string(),
  source: z.enum(['code', 'custom']),
  label: z.string(),
  description: z.string().optional(),
  labelField: z.string().optional(),
  defaultEditor: z.string().optional(),
  showInSidebar: z.boolean().optional(),
  accessRestricted: z.boolean().optional(),
  privacyPolicy: customEntityPrivacyPolicySchema.optional().nullable(),
  updatedAt: z.string().optional(),
  count: z.number(),
})

const entityListResponseSchema = z.object({
  items: z.array(entitySummarySchema),
})

const deleteEntityRequestSchema = z.object({
  entityId: z.string(),
})

const upsertCustomEntityResponseSchema = z.object({
  ok: z.literal(true),
  item: z.object({
    id: z.string().uuid(),
    entityId: z.string(),
    label: z.string(),
    description: z.string().optional(),
    privacyPolicy: customEntityPrivacyPolicySchema.optional().nullable(),
  }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Entities',
  summary: 'Manage custom entities',
  methods: {
    GET: {
      summary: 'List available entities',
      description: 'Returns generated and custom entities scoped to the caller with field counts per entity.',
      responses: [
        {
          status: 200,
          description: 'List of entities',
          schema: entityListResponseSchema,
        },
        {
          status: 401,
          description: 'Missing authentication',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
    POST: {
      summary: 'Upsert custom entity',
      description: 'Creates or updates a tenant/org scoped custom entity definition.',
      requestBody: {
        contentType: 'application/json',
        schema: upsertCustomEntitySchema,
      },
      responses: [
        {
          status: 200,
          description: 'Entity saved',
          schema: upsertCustomEntityResponseSchema,
        },
        {
          status: 400,
          description: 'Validation error',
          schema: z.object({
            error: z.string(),
            details: z.any().optional(),
          }),
        },
        {
          status: 401,
          description: 'Missing authentication',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Lowering the access restriction requires the manage permission of this entity',
          schema: entityRestrictionRefusedSchema,
        },
      ],
    },
    DELETE: {
      summary: 'Soft delete custom entity',
      description: 'Marks the specified custom entity inactive within the current scope.',
      requestBody: {
        contentType: 'application/json',
        schema: deleteEntityRequestSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Entity deleted',
          schema: z.object({ ok: z.boolean() }),
        },
        {
          status: 400,
          description: 'Missing entity id',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 401,
          description: 'Missing authentication',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Lowering the access restriction requires the manage permission of this entity',
          schema: entityRestrictionRefusedSchema,
        },
        {
          status: 404,
          description: 'Entity not found in scope',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
