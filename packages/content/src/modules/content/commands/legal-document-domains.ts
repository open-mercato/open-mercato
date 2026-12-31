import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { normalizeHostname } from '@open-mercato/shared/lib/hostname'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { LegalDocumentDomain } from '../data/entities'
import {
  legalDocumentDomainCreateSchema,
  legalDocumentDomainUpdateSchema,
  type LegalDocumentDomainCreateInput,
  type LegalDocumentDomainUpdateInput,
} from '../data/validators'
import { invalidateLegalDocumentDomainCache, type ContentCacheServiceLike } from '../lib/cache'
import { isPlatformHostname } from '../lib/publicTenantScope'
import { requirePublicAccessOperator, tenantExistsById } from '../lib/scope'
import { tryResolve } from '../lib/tryResolve'

type DomainSnapshot = {
  id: string
  hostname: string
  tenantId: string
}

type DomainUndoPayload = {
  before?: DomainSnapshot | null
  after?: DomainSnapshot | null
}

function toSnapshot(row: LegalDocumentDomain): DomainSnapshot {
  return {
    id: row.id,
    hostname: row.hostname,
    tenantId: row.tenantId,
  }
}

function extractUndoPayload(logEntry: unknown): DomainUndoPayload | null {
  if (!logEntry || typeof logEntry !== 'object') return null
  const record = logEntry as Record<string, unknown>
  const payload = record.commandPayload ?? record.payload
  if (!payload || typeof payload !== 'object') return null
  const undo = (payload as Record<string, unknown>).undo
  return undo && typeof undo === 'object' ? (undo as DomainUndoPayload) : null
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: string; cause?: { code?: string }; message?: string }
  if (err.code === '23505' || err.cause?.code === '23505') return true
  return typeof err.message === 'string' && err.message.includes('duplicate key value violates unique constraint')
}

function validateAndNormalizeBindingHostname(rawHostname: string): string {
  let normalized: string
  try {
    normalized = normalizeHostname(rawHostname)
  } catch {
    throw new CrudHttpError(422, {
      error: 'content.legalDocumentDomains.errors.invalidHostname',
      code: 'content.legalDocumentDomains.errors.invalidHostname',
    })
  }
  if (isPlatformHostname(normalized)) {
    throw new CrudHttpError(422, {
      error: 'content.legalDocumentDomains.errors.platformDomainForbidden',
      code: 'content.legalDocumentDomains.errors.platformDomainForbidden',
    })
  }
  return normalized
}

async function authorizeLegalDocumentDomainReplay({ ctx }: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  await requirePublicAccessOperator(ctx.container, ctx.auth)
}

const createLegalDocumentDomainCommand: CommandHandler<LegalDocumentDomainCreateInput, { id: string; hostname: string }> = {
  id: 'content.legal_document_domains.create',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['content.legal_documents.manage'],
    tenantWide: true,
  },
  authorizeReplay: authorizeLegalDocumentDomainReplay,
  async execute(rawInput, ctx) {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const parsed = legalDocumentDomainCreateSchema.parse(rawInput)
    const hostname = validateAndNormalizeBindingHostname(parsed.hostname)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantExists = await tenantExistsById(em, parsed.tenantId)
    if (!tenantExists) {
      throw new CrudHttpError(422, {
        error: 'content.legalDocumentDomains.errors.tenantNotFound',
        code: 'content.legalDocumentDomains.errors.tenantNotFound',
      })
    }

    const existing = await em.findOne(LegalDocumentDomain, {
      hostname,
      deletedAt: null,
    } as FilterQuery<LegalDocumentDomain>)
    if (existing) {
      throw new CrudHttpError(409, {
        error: 'content.legalDocumentDomains.errors.duplicateHostname',
        code: 'content.legalDocumentDomains.errors.duplicateHostname',
      })
    }

    const binding = em.create(LegalDocumentDomain, {
      hostname,
      tenantId: parsed.tenantId,
    })
    em.persist(binding)
    try {
      await em.flush()
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CrudHttpError(409, {
          error: 'content.legalDocumentDomains.errors.duplicateHostname',
          code: 'content.legalDocumentDomains.errors.duplicateHostname',
        })
      }
      throw error
    }

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'created',
        entity: binding,
        identifiers: {
          id: binding.id,
          tenantId: binding.tenantId,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, binding.hostname)

    return { id: binding.id, hostname: binding.hostname }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id: result.id })
    return row ? toSnapshot(row) : null
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const after = (snapshots.after as DomainSnapshot | null | undefined) ?? null
    return {
      actionLabel: translate('content.audit.legalDocumentDomains.create', 'Bind legal document domain'),
      resourceKind: 'content.legal_document_domain',
      resourceId: result.id,
      tenantId: after?.tenantId ?? null,
      organizationId: null,
      snapshotAfter: after,
      payload: {
        undo: { after } satisfies DomainUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const id = logEntry?.resourceId ?? null
    if (!id) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id, deletedAt: null })
    if (!row) return
    row.deletedAt = new Date()
    row.updatedAt = new Date()
    await em.flush()
    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, row.hostname)
  },
}

const updateLegalDocumentDomainCommand: CommandHandler<LegalDocumentDomainUpdateInput, { id: string }> = {
  id: 'content.legal_document_domains.update',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['content.legal_documents.manage'],
    tenantWide: true,
  },
  authorizeReplay: authorizeLegalDocumentDomainReplay,
  async prepare(rawInput, ctx) {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const parsed = legalDocumentDomainUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id: parsed.id, deletedAt: null })
    return row ? { before: toSnapshot(row) } : {}
  },
  async execute(rawInput, ctx) {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const parsed = legalDocumentDomainUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id: parsed.id, deletedAt: null })
    if (!row) throw notFound('content.legalDocumentDomains.errors.notFound')

    const previousHostname = row.hostname
    if (parsed.hostname !== undefined) {
      const normalized = validateAndNormalizeBindingHostname(parsed.hostname)
      if (normalized !== row.hostname) {
        const duplicate = await em.findOne(LegalDocumentDomain, {
          hostname: normalized,
          deletedAt: null,
          id: { $ne: row.id },
        } as FilterQuery<LegalDocumentDomain>)
        if (duplicate) {
          throw new CrudHttpError(409, {
            error: 'content.legalDocumentDomains.errors.duplicateHostname',
            code: 'content.legalDocumentDomains.errors.duplicateHostname',
          })
        }
        row.hostname = normalized
      }
    }

    if (parsed.tenantId !== undefined) {
      const tenantExists = await tenantExistsById(em, parsed.tenantId)
      if (!tenantExists) {
        throw new CrudHttpError(422, {
          error: 'content.legalDocumentDomains.errors.tenantNotFound',
          code: 'content.legalDocumentDomains.errors.tenantNotFound',
        })
      }
      row.tenantId = parsed.tenantId
    }

    row.updatedAt = new Date()
    try {
      await em.flush()
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CrudHttpError(409, {
          error: 'content.legalDocumentDomains.errors.duplicateHostname',
          code: 'content.legalDocumentDomains.errors.duplicateHostname',
        })
      }
      throw error
    }

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'updated',
        entity: row,
        identifiers: {
          id: row.id,
          tenantId: row.tenantId,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, previousHostname)
    if (row.hostname !== previousHostname) {
      await invalidateLegalDocumentDomainCache(cache, row.hostname)
    }

    return { id: row.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as DomainSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const current = await em.findOne(LegalDocumentDomain, { id: before.id })
    const after = current ? toSnapshot(current) : null
    const changes = after
      ? buildChanges(
          before as unknown as Record<string, unknown>,
          after as unknown as Record<string, unknown>,
          ['hostname', 'tenantId'],
        )
      : {}
    return {
      actionLabel: translate('content.audit.legalDocumentDomains.update', 'Update legal document domain binding'),
      resourceKind: 'content.legal_document_domain',
      resourceId: before.id,
      tenantId: after?.tenantId ?? before.tenantId,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: { before, after } satisfies DomainUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const payload = extractUndoPayload(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id: before.id, deletedAt: null })
    if (!row) return
    const prevHostname = row.hostname
    row.hostname = before.hostname
    row.tenantId = before.tenantId
    row.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'updated',
        entity: row,
        identifiers: {
          id: row.id,
          tenantId: row.tenantId,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, prevHostname)
    await invalidateLegalDocumentDomainCache(cache, before.hostname)
  },
}

const deleteLegalDocumentDomainCommand: CommandHandler<
  { id?: string; body?: Record<string, unknown>; query?: Record<string, unknown> },
  { id: string }
> = {
  id: 'content.legal_document_domains.delete',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['content.legal_documents.manage'],
    tenantWide: true,
  },
  authorizeReplay: authorizeLegalDocumentDomainReplay,
  async prepare(input, ctx) {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const id = requireId(input, 'Domain binding id required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id, deletedAt: null })
    return row ? { before: toSnapshot(row) } : {}
  },
  async execute(input, ctx) {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const id = requireId(input, 'Domain binding id required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id, deletedAt: null })
    if (!row) throw notFound('content.legalDocumentDomains.errors.notFound')

    row.deletedAt = new Date()
    row.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: row,
        identifiers: {
          id: row.id,
          tenantId: row.tenantId,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, row.hostname)

    return { id: row.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as DomainSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('content.audit.legalDocumentDomains.delete', 'Remove legal document domain binding'),
      resourceKind: 'content.legal_document_domain',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: null,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies DomainUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    await requirePublicAccessOperator(ctx.container, ctx.auth)
    const payload = extractUndoPayload(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(LegalDocumentDomain, { id: before.id })
    if (!row) return
    row.deletedAt = null
    row.updatedAt = new Date()
    await em.flush()

    const de = tryResolve<DataEngine>(ctx.container, 'dataEngine')
    if (de) {
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity: row,
        identifiers: {
          id: row.id,
          tenantId: row.tenantId,
          organizationId: null,
        },
      })
    }

    const cache = tryResolve<ContentCacheServiceLike>(ctx.container, 'cache')
    await invalidateLegalDocumentDomainCache(cache, row.hostname)
  },
}

registerCommand(createLegalDocumentDomainCommand)
registerCommand(updateLegalDocumentDomainCommand)
registerCommand(deleteLegalDocumentDomainCommand)
