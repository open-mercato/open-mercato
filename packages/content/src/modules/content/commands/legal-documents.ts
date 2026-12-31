import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayScope,
  type CommandReplayScopeResolver,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { LegalDocument, type LegalDocumentLocalesMap, type LegalDocumentStatus } from '../data/entities'
import {
  legalDocumentCreateSchema,
  legalDocumentUpdateSchema,
  type LegalDocumentCreateInput,
  type LegalDocumentUpdateInput,
} from '../data/validators'
import { invalidateLegalDocumentCache, type ContentCacheServiceLike } from '../lib/cache'
import { requireTenantWideLegalDocumentWriteAccess, resolveContentActorScope } from '../lib/scope'
import { tryResolve } from '../lib/tryResolve'

type LegalDocumentSnapshot = {
  id: string
  tenantId: string | null
  organizationId: string | null
  kind: string
  version: number
  status: LegalDocumentStatus
  locales: LegalDocumentLocalesMap
  effectiveAt: string | null
}

type LegalDocumentUndoPayload = {
  before?: LegalDocumentSnapshot | null
  after?: LegalDocumentSnapshot | null
}

function toSnapshot(doc: LegalDocument): LegalDocumentSnapshot {
  return {
    id: doc.id,
    tenantId: doc.tenantId ?? null,
    organizationId: doc.organizationId ?? null,
    kind: doc.kind,
    version: doc.version,
    status: doc.status,
    locales: structuredClone(doc.locales),
    effectiveAt: doc.effectiveAt ? doc.effectiveAt.toISOString() : null,
  }
}

function extractUndoPayload(logEntry: unknown): LegalDocumentUndoPayload | null {
  if (!logEntry || typeof logEntry !== 'object') return null
  const record = logEntry as Record<string, unknown>
  const payload = record.commandPayload ?? record.payload
  if (!payload || typeof payload !== 'object') return null
  const undo = (payload as Record<string, unknown>).undo
  return undo && typeof undo === 'object' ? (undo as LegalDocumentUndoPayload) : null
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: string; cause?: { code?: string }; message?: string }
  if (err.code === '23505' || err.cause?.code === '23505') return true
  return typeof err.message === 'string' && err.message.includes('duplicate key value violates unique constraint')
}

async function computeNextVersion(
  em: EntityManager,
  tenantId: string | null,
  kind: string,
): Promise<number> {
  const existing = await em.findOne(
    LegalDocument,
    {
      tenantId,
      kind,
      deletedAt: null,
    } as FilterQuery<LegalDocument>,
    { orderBy: { version: 'DESC' } },
  )
  return (existing?.version ?? 0) + 1
}

async function resolveScopeForCommand(
  ctx: CommandRuntimeContext,
  requestedScope?: 'tenant' | 'instance' | null,
): Promise<{ tenantId: string | null }> {
  if (!ctx.auth) {
    // Internal CLI / system callers pass explicit scope through ctx.selectedOrganizationId or input
    return { tenantId: null }
  }
  const resolved = await resolveContentActorScope(ctx.container, ctx.auth, { requestedScope })
  await requireTenantWideLegalDocumentWriteAccess(ctx.container, ctx.auth, resolved, {
    systemActor: ctx.systemActor === true,
  })
  return { tenantId: resolved.tenantId }
}

type LegalDocumentReplayCommandKind = 'create' | 'update' | 'delete'

function isLegalDocumentSnapshot(value: unknown): value is LegalDocumentSnapshot {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && 'tenantId' in (value as Record<string, unknown>)
}

async function authorizeLegalDocumentReplay(
  commandKind: LegalDocumentReplayCommandKind,
  { operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  if (!ctx.auth && ctx.systemActor === true) return
  const actorScope = await resolveContentActorScope(ctx.container, ctx.auth)

  const inputRecord = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null
  const requestedScope = operation === 'redo'
    ? ((inputRecord?.scope
      ?? (inputRecord?.query as Record<string, unknown> | undefined)?.scope
      ?? (inputRecord?.body as Record<string, unknown> | undefined)?.scope
      ?? null) as 'tenant' | 'instance' | null)
    : null

  if (requestedScope === 'instance') {
    if (!actorScope.isSuperAdmin) {
      throw forbidden('content.legalDocuments.errors.instanceScopeForbidden')
    }
    return
  }

  const undoPayload = extractUndoPayload(logEntry)
  const snapshotBefore = undoPayload?.before
    ?? (isLegalDocumentSnapshot(logEntry?.snapshotBefore) ? logEntry.snapshotBefore : null)
  const snapshotAfter = undoPayload?.after
    ?? (isLegalDocumentSnapshot(logEntry?.snapshotAfter) ? logEntry.snapshotAfter : null)
  const primarySnapshot = commandKind === 'create' ? snapshotAfter : snapshotBefore
  const candidateSnapshots = [primarySnapshot, snapshotBefore, snapshotAfter].filter(
    (snap): snap is LegalDocumentSnapshot => Boolean(snap),
  )

  const inputId = typeof inputRecord?.id === 'string' && inputRecord.id.trim().length > 0 ? inputRecord.id : null
  const docId = primarySnapshot?.id ?? snapshotBefore?.id ?? snapshotAfter?.id ?? inputId ?? logEntry?.resourceId ?? null
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
  const existing = docId ? await em.findOne(LegalDocument, { id: docId }) : null

  // Derive target tenant scope from live row and snapshots, never from logEntry.tenantId,
  // because CommandBus backfills null tenantId from the operator's selected tenant/org.
  const observedTenantIds: Array<string | null> = []
  if (existing) observedTenantIds.push(existing.tenantId ?? null)
  for (const snap of candidateSnapshots) {
    observedTenantIds.push(snap.tenantId ?? null)
  }

  if (observedTenantIds.length === 0 || observedTenantIds.some((tid) => tid === null)) {
    if (!actorScope.isSuperAdmin) {
      throw forbidden('content.legalDocuments.errors.instanceScopeForbidden')
    }
    return
  }

  for (const targetTenantId of new Set(observedTenantIds)) {
    if (targetTenantId === null) continue
    if (!actorScope.isSuperAdmin) {
      if (actorScope.tenantId !== targetTenantId) {
        throw forbidden('content.legalDocuments.errors.instanceScopeForbidden')
      }
    } else if (actorScope.tenantId !== null && actorScope.tenantId !== targetTenantId) {
      throw forbidden('content.legalDocuments.errors.instanceScopeForbidden')
    }
    await requireTenantWideLegalDocumentWriteAccess(
      ctx.container,
      ctx.auth,
      { ...actorScope, tenantId: targetTenantId, isInstanceScope: false },
      { systemActor: ctx.systemActor === true },
    )
  }
}

function createLegalDocumentReplayScopeResolver(
  commandKind: 'create' | 'update' | 'delete',
): CommandReplayScopeResolver {
  return async ({ ctx, logEntry, em }): Promise<CommandReplayScope> => {
    const undoPayload = extractUndoPayload(logEntry)
    const snapshotBefore = undoPayload?.before
      ?? (isLegalDocumentSnapshot(logEntry?.snapshotBefore) ? logEntry.snapshotBefore : null)
    const snapshotAfter = undoPayload?.after
      ?? (isLegalDocumentSnapshot(logEntry?.snapshotAfter) ? logEntry.snapshotAfter : null)
    const primarySnapshot = commandKind === 'create' ? snapshotAfter : snapshotBefore
    const candidateSnapshots = [primarySnapshot, snapshotBefore, snapshotAfter].filter(
      (snap): snap is LegalDocumentSnapshot => Boolean(snap),
    )

    const docId = primarySnapshot?.id ?? snapshotBefore?.id ?? snapshotAfter?.id ?? logEntry?.resourceId ?? null
    const resolvedEm = (em && typeof (em as Partial<EntityManager>).findOne === 'function')
      ? (em as EntityManager)
      : (ctx.transactionalEm ?? (() => {
          const base = tryResolve<EntityManager>(ctx.container, 'em')
          return base && typeof base.fork === 'function' ? base.fork() : base
        })())
    const existing = docId && resolvedEm ? await resolvedEm.findOne(LegalDocument, { id: docId }) : null

    const observedTenantIds: Array<string | null> = []
    if (existing) observedTenantIds.push(existing.tenantId ?? null)
    for (const snap of candidateSnapshots) {
      observedTenantIds.push(snap.tenantId ?? null)
    }

    if (observedTenantIds.length === 0 || observedTenantIds.some((tid) => tid === null)) {
      return { tenantId: null, organizationId: null, tenantWide: true }
    }
    const uniqueTenants = Array.from(new Set(observedTenantIds))
    return {
      tenantId: uniqueTenants.length === 1 ? uniqueTenants[0] : null,
      organizationId: null,
      tenantWide: true,
    }
  }
}

const createLegalDocumentCommand: CommandHandler<
  LegalDocumentCreateInput & { tenantId?: string | null },
  { id: string; version: number }
> = {
  id: 'content.legal_documents.create',
  replayAuthorization: {
    features: ['content.legal_documents.manage'],
    tenantWide: true,
    resolveScope: createLegalDocumentReplayScopeResolver('create'),
  },
  authorizeReplay: (params) => authorizeLegalDocumentReplay('create', params),
  async execute(rawInput, ctx) {
    const explicitTenantId =
      !ctx.auth && rawInput && typeof rawInput === 'object' && 'tenantId' in rawInput
        ? (rawInput as { tenantId?: string | null }).tenantId ?? null
        : undefined
    const parsed = legalDocumentCreateSchema.parse(rawInput)
    const { tenantId } = explicitTenantId !== undefined
      ? { tenantId: explicitTenantId }
      : await resolveScopeForCommand(ctx, parsed.scope ?? null)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let locales: LegalDocumentLocalesMap = parsed.locales ?? {}

    if (parsed.sourceDocumentId && Object.keys(locales).length === 0) {
      const sourceDoc = await em.findOne(LegalDocument, {
        id: parsed.sourceDocumentId,
        tenantId,
        deletedAt: null,
      } as FilterQuery<LegalDocument>)
      if (!sourceDoc) {
        throw notFound('content.legalDocuments.errors.sourceNotFound')
      }
      locales = structuredClone(sourceDoc.locales)
    }

    if (Object.keys(locales).length === 0) {
      throw new CrudHttpError(422, {
        error: 'content.legalDocuments.errors.emptyLocales',
        code: 'content.legalDocuments.errors.emptyLocales',
      })
    }

    let created: LegalDocument
    try {
      created = await em.transactional(async (tem) => {
        const version = await computeNextVersion(tem, tenantId, parsed.kind)
        const doc = tem.create(LegalDocument, {
          tenantId,
          organizationId: null,
          kind: parsed.kind,
          version,
          status: 'draft',
          locales,
          publishedLocales: null,
          contentHash: null,
          effectiveAt: parsed.effectiveAt ?? null,
          publishedAt: null,
        })
        tem.persist(doc)
        await tem.flush()
        return doc
      })
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CrudHttpError(409, {
          error: 'content.legalDocuments.errors.versionConflict',
          code: 'content.legalDocuments.errors.versionConflict',
        })
      }
      throw error
    }

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'created',
        entity: created,
        identifiers: {
          id: created.id,
          tenantId: created.tenantId ?? null,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, tenantId, created.kind)

    return { id: created.id, version: created.version }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, { id: result.id })
    return doc ? toSnapshot(doc) : null
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const after = (snapshots.after as LegalDocumentSnapshot | null | undefined) ?? null
    return {
      actionLabel: translate('content.audit.legalDocuments.create', 'Create legal document draft'),
      resourceKind: 'content.legal_document',
      resourceId: result.id,
      tenantId: after?.tenantId ?? null,
      organizationId: null,
      snapshotAfter: after,
      payload: {
        undo: { after } satisfies LegalDocumentUndoPayload,
      },
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    await authorizeLegalDocumentReplay('create', { operation: 'undo', input, ctx, logEntry })
    const id = logEntry?.resourceId ?? null
    if (!id) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, { id, deletedAt: null })
    if (!doc) return
    if (doc.status === 'published') {
      throw new CrudHttpError(409, {
        error: 'content.legalDocuments.errors.publishedImmutable',
        code: 'content.legalDocuments.errors.publishedImmutable',
      })
    }
    doc.deletedAt = new Date()
    await em.flush()
    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, doc.tenantId ?? null, doc.kind)
  },
}

const updateLegalDocumentCommand: CommandHandler<LegalDocumentUpdateInput, { id: string }> = {
  id: 'content.legal_documents.update',
  replayAuthorization: {
    features: ['content.legal_documents.manage'],
    tenantWide: true,
    resolveScope: createLegalDocumentReplayScopeResolver('update'),
  },
  authorizeReplay: (params) => authorizeLegalDocumentReplay('update', params),
  async prepare(rawInput, ctx) {
    const parsed = legalDocumentUpdateSchema.parse(rawInput)
    const { tenantId } = await resolveScopeForCommand(ctx, parsed.scope ?? null)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, {
      id: parsed.id,
      tenantId,
      deletedAt: null,
    } as FilterQuery<LegalDocument>)
    return doc ? { before: toSnapshot(doc) } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = legalDocumentUpdateSchema.parse(rawInput)
    const { tenantId } = await resolveScopeForCommand(ctx, parsed.scope ?? null)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, {
      id: parsed.id,
      tenantId,
      deletedAt: null,
    } as FilterQuery<LegalDocument>)
    if (!doc) throw notFound('content.legalDocuments.errors.notFound')

    if (doc.status === 'published') {
      throw new CrudHttpError(409, {
        error: 'content.legalDocuments.errors.publishedImmutable',
        code: 'content.legalDocuments.errors.publishedImmutable',
      })
    }

    if (parsed.locales !== undefined) {
      doc.locales = parsed.locales
    }
    if (parsed.effectiveAt !== undefined) {
      doc.effectiveAt = parsed.effectiveAt
    }
    doc.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'updated',
        entity: doc,
        identifiers: {
          id: doc.id,
          tenantId: doc.tenantId ?? null,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, tenantId, doc.kind)

    return { id: doc.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as LegalDocumentSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const current = await em.findOne(LegalDocument, { id: before.id })
    const after = current ? toSnapshot(current) : null
    const changes = after
      ? buildChanges(
          before as unknown as Record<string, unknown>,
          after as unknown as Record<string, unknown>,
          ['locales', 'effectiveAt'],
        )
      : {}
    return {
      actionLabel: translate('content.audit.legalDocuments.update', 'Update legal document draft'),
      resourceKind: 'content.legal_document',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: { before, after } satisfies LegalDocumentUndoPayload,
      },
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    await authorizeLegalDocumentReplay('update', { operation: 'undo', input, ctx, logEntry })
    const payload = extractUndoPayload(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, { id: before.id, deletedAt: null })
    if (!doc) return
    if (doc.status === 'published') {
      throw new CrudHttpError(409, {
        error: 'content.legalDocuments.errors.publishedImmutable',
        code: 'content.legalDocuments.errors.publishedImmutable',
      })
    }
    doc.locales = structuredClone(before.locales)
    doc.effectiveAt = before.effectiveAt ? new Date(before.effectiveAt) : null
    doc.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'updated',
        entity: doc,
        identifiers: {
          id: doc.id,
          tenantId: doc.tenantId ?? null,
          organizationId: null,
        },
      })
    }
    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, doc.tenantId ?? null, doc.kind)
  },
}

const deleteLegalDocumentCommand: CommandHandler<
  { id?: string; body?: Record<string, unknown>; query?: Record<string, unknown>; scope?: 'tenant' | 'instance' },
  { id: string }
> = {
  id: 'content.legal_documents.delete',
  replayAuthorization: {
    features: ['content.legal_documents.manage'],
    tenantWide: true,
    resolveScope: createLegalDocumentReplayScopeResolver('delete'),
  },
  authorizeReplay: (params) => authorizeLegalDocumentReplay('delete', params),
  async prepare(input, ctx) {
    const id = requireId(input, 'Legal document id required')
    const requestedScope = (input?.scope ?? input?.query?.scope ?? input?.body?.scope) as 'tenant' | 'instance' | undefined
    const { tenantId } = await resolveScopeForCommand(ctx, requestedScope ?? null)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, {
      id,
      tenantId,
      deletedAt: null,
    } as FilterQuery<LegalDocument>)
    return doc ? { before: toSnapshot(doc) } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Legal document id required')
    const requestedScope = (input?.scope ?? input?.query?.scope ?? input?.body?.scope) as 'tenant' | 'instance' | undefined
    const { tenantId } = await resolveScopeForCommand(ctx, requestedScope ?? null)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, {
      id,
      tenantId,
      deletedAt: null,
    } as FilterQuery<LegalDocument>)
    if (!doc) throw notFound('content.legalDocuments.errors.notFound')

    if (doc.status === 'published') {
      throw new CrudHttpError(409, {
        error: 'content.legalDocuments.errors.publishedImmutable',
        code: 'content.legalDocuments.errors.publishedImmutable',
      })
    }

    doc.deletedAt = new Date()
    doc.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: doc,
        identifiers: {
          id: doc.id,
          tenantId: doc.tenantId ?? null,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, tenantId, doc.kind)

    return { id: doc.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as LegalDocumentSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('content.audit.legalDocuments.delete', 'Delete legal document draft'),
      resourceKind: 'content.legal_document',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: null,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies LegalDocumentUndoPayload,
      },
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    await authorizeLegalDocumentReplay('delete', { operation: 'undo', input, ctx, logEntry })
    const payload = extractUndoPayload(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const doc = await em.findOne(LegalDocument, { id: before.id })
    if (!doc) return
    doc.deletedAt = null
    doc.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity: doc,
        identifiers: {
          id: doc.id,
          tenantId: doc.tenantId ?? null,
          organizationId: null,
        },
      })
    }
    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentCache(cache, doc.tenantId ?? null, doc.kind)
  },
}

registerCommand(createLegalDocumentCommand)
registerCommand(updateLegalDocumentCommand)
registerCommand(deleteLegalDocumentCommand)
