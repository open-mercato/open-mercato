import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, buildChanges } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { ResourcesResourceComment } from '../data/entities'
import {
  resourcesResourceCommentCreateSchema,
  resourcesResourceCommentUpdateSchema,
  type ResourcesResourceCommentCreateInput,
  type ResourcesResourceCommentUpdateInput,
} from '../data/validators'
import { resourcesResourceCommentCrudEvents } from '../lib/crud'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { ensureResourceScope, findResourceRecord, requireResourceRecordId, extractUndoPayload, requireResourceInScope, resolveResourceAuthorUserId } from './shared'
import { E } from '#generated/entities.ids.generated'

const commentCrudIndexer: CrudIndexerConfig<ResourcesResourceComment> = {
  entityType: E.resources.resources_resource_comment,
}

type CommentSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  resourceId: string
  body: string
  authorUserId: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  createdAt?: Date
}

type CommentUndoPayload = {
  before?: CommentSnapshot | null
  after?: CommentSnapshot | null
}

async function loadCommentSnapshot(em: EntityManager, ctx: CommandRuntimeContext, id: string): Promise<CommentSnapshot | null> {
  const comment = await findResourceRecord(em, ResourcesResourceComment, ctx, id, { live: true })
  if (!comment) return null
  return {
    id: comment.id,
    organizationId: comment.organizationId,
    tenantId: comment.tenantId,
    resourceId: typeof comment.resource === 'string' ? comment.resource : comment.resource.id,
    body: comment.body,
    authorUserId: comment.authorUserId ?? null,
    appearanceIcon: comment.appearanceIcon ?? null,
    appearanceColor: comment.appearanceColor ?? null,
    createdAt: comment.createdAt,
  }
}

const createCommentCommand: CommandHandler<
  ResourcesResourceCommentCreateInput,
  { commentId: string; authorUserId: string | null }
> = {
  id: 'resources.resource-comments.create',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async execute(rawInput, ctx) {
    const parsed = resourcesResourceCommentCreateSchema.parse(rawInput)
    await ensureResourceScope(ctx, parsed)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const resource = await requireResourceInScope(em, parsed.entityId, parsed)
    const normalizedAuthor = await resolveResourceAuthorUserId(em, parsed.authorUserId, ctx, {
      tenantId: resource.tenantId,
      organizationId: resource.organizationId,
    })

    const comment = em.create(ResourcesResourceComment, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      resource,
      body: parsed.body,
      authorUserId: normalizedAuthor,
      appearanceIcon: parsed.appearanceIcon ?? null,
      appearanceColor: parsed.appearanceColor ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(comment)
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: comment,
      identifiers: {
        id: comment.id,
        organizationId: comment.organizationId,
        tenantId: comment.tenantId,
      },
      events: resourcesResourceCommentCrudEvents,
      indexer: commentCrudIndexer,
    })

    return { commentId: comment.id, authorUserId: comment.authorUserId ?? null }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadCommentSnapshot(em, ctx, result.commentId)
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadCommentSnapshot(em, ctx, result.commentId)
    return {
      actionLabel: translate('resources.audit.resourceComments.create', 'Create note'),
      resourceKind: 'resources.resource_comment',
      resourceId: result.commentId,
      parentResourceKind: 'resources.resource',
      parentResourceId: snapshot?.resourceId ?? null,
      tenantId: snapshot?.tenantId ?? null,
      organizationId: snapshot?.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
        } satisfies CommentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const commentId = logEntry?.resourceId ?? null
    if (!commentId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = logEntry.tenantId && logEntry.organizationId
      ? { tenantId: logEntry.tenantId, organizationId: logEntry.organizationId }
      : undefined
    const existing = await findResourceRecord(em, ResourcesResourceComment, ctx, commentId, { live: true, snapshot })
    if (existing) {
      existing.deletedAt = new Date()
      await em.flush()

      const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: existing,
        identifiers: {
          id: existing.id,
          organizationId: existing.organizationId,
          tenantId: existing.tenantId,
        },
        events: resourcesResourceCommentCrudEvents,
        indexer: commentCrudIndexer,
      })
    }
  },
  redo: makeCreateRedo<ResourcesResourceComment, CommentSnapshot, ResourcesResourceCommentCreateInput, { commentId: string; authorUserId: string | null }>({
    entityClass: ResourcesResourceComment,
    seedFromSnapshot: (after) => reviveSnapshotDates({
      id: after.id,
      organizationId: after.organizationId,
      tenantId: after.tenantId,
      body: after.body,
      authorUserId: after.authorUserId,
      appearanceIcon: after.appearanceIcon,
      appearanceColor: after.appearanceColor,
      createdAt: after.createdAt ?? new Date(),
    }, ['createdAt']),
    beforeRestore: async ({ em, ctx, snapshot }) => {
      const resource = await requireResourceInScope(em, snapshot.resourceId, await ensureResourceScope(ctx, snapshot))
      return { resource }
    },
    findRow: ({ em, ctx, id, snapshot }) => findResourceRecord(em, ResourcesResourceComment, ctx, id, { snapshot }),
    buildResult: (entity) => ({ commentId: entity.id, authorUserId: entity.authorUserId ?? null }),
    events: resourcesResourceCommentCrudEvents,
    indexer: commentCrudIndexer,
  }),
}

const updateCommentCommand: CommandHandler<ResourcesResourceCommentUpdateInput, { commentId: string }> = {
  id: 'resources.resource-comments.update',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(rawInput, ctx) {
    const parsed = resourcesResourceCommentUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadCommentSnapshot(em, ctx, parsed.id)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = resourcesResourceCommentUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const comment = await findResourceRecord(em, ResourcesResourceComment, ctx, parsed.id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.errors.commentNotFound', 'Comment not found')
    if (!comment) throw new CrudHttpError(404, { error: notFoundMsg })

    if (parsed.entityId !== undefined) {
      const resource = await requireResourceInScope(em, parsed.entityId, comment)
      comment.resource = resource
    }
    if (parsed.body !== undefined) comment.body = parsed.body
    if (parsed.appearanceIcon !== undefined) comment.appearanceIcon = parsed.appearanceIcon ?? null
    if (parsed.appearanceColor !== undefined) comment.appearanceColor = parsed.appearanceColor ?? null

    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: comment,
      identifiers: {
        id: comment.id,
        organizationId: comment.organizationId,
        tenantId: comment.tenantId,
      },
      events: resourcesResourceCommentCrudEvents,
      indexer: commentCrudIndexer,
    })

    return { commentId: comment.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CommentSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const afterSnapshot = await loadCommentSnapshot(em, ctx, before.id)
    const changes =
      afterSnapshot && before
        ? buildChanges(
            before as Record<string, unknown>,
            afterSnapshot as Record<string, unknown>,
            ['resourceId', 'body', 'authorUserId', 'appearanceIcon', 'appearanceColor'],
          )
        : {}
    return {
      actionLabel: translate('resources.audit.resourceComments.update', 'Update note'),
      resourceKind: 'resources.resource_comment',
      resourceId: before.id,
      parentResourceKind: 'resources.resource',
      parentResourceId: before.resourceId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      changes,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies CommentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CommentUndoPayload>(logEntry, { datePaths: ['before.createdAt'] })
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let comment = await findResourceRecord(em, ResourcesResourceComment, ctx, before.id, { snapshot: before })
    const resource = await requireResourceInScope(em, before.resourceId, await ensureResourceScope(ctx, before))

    if (!comment) {
      comment = em.create(ResourcesResourceComment, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        resource,
        body: before.body,
        authorUserId: before.authorUserId,
        appearanceIcon: before.appearanceIcon,
        appearanceColor: before.appearanceColor,
        createdAt: before.createdAt ?? new Date(),
        updatedAt: new Date(),
      })
      em.persist(comment)
    } else {
      comment.resource = resource
      comment.body = before.body
      comment.authorUserId = before.authorUserId
      comment.appearanceIcon = before.appearanceIcon
      comment.appearanceColor = before.appearanceColor
      comment.deletedAt = null
    }
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: comment,
      identifiers: {
        id: comment.id,
        organizationId: comment.organizationId,
        tenantId: comment.tenantId,
      },
      events: resourcesResourceCommentCrudEvents,
      indexer: commentCrudIndexer,
    })
  },
}

const deleteCommentCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { commentId: string }> = {
  id: 'resources.resource-comments.delete',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadCommentSnapshot(em, ctx, id)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const comment = await findResourceRecord(em, ResourcesResourceComment, ctx, id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.errors.commentNotFound', 'Comment not found')
    if (!comment) throw new CrudHttpError(404, { error: notFoundMsg })
    em.remove(comment)
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: comment,
      identifiers: {
        id: comment.id,
        organizationId: comment.organizationId,
        tenantId: comment.tenantId,
      },
      events: resourcesResourceCommentCrudEvents,
      indexer: commentCrudIndexer,
    })
    return { commentId: comment.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as CommentSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resourceComments.delete', 'Delete note'),
      resourceKind: 'resources.resource_comment',
      resourceId: before.id,
      parentResourceKind: 'resources.resource',
      parentResourceId: before.resourceId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies CommentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CommentUndoPayload>(logEntry, { datePaths: ['before.createdAt'] })
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const resource = await requireResourceInScope(em, before.resourceId, await ensureResourceScope(ctx, before))
    let comment = await findResourceRecord(em, ResourcesResourceComment, ctx, before.id, { snapshot: before })
    if (!comment) {
      comment = em.create(ResourcesResourceComment, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        resource,
        body: before.body,
        authorUserId: before.authorUserId,
        appearanceIcon: before.appearanceIcon,
        appearanceColor: before.appearanceColor,
        createdAt: before.createdAt ?? new Date(),
        updatedAt: new Date(),
      })
      em.persist(comment)
    } else {
      comment.resource = resource
      comment.body = before.body
      comment.authorUserId = before.authorUserId
      comment.appearanceIcon = before.appearanceIcon
      comment.appearanceColor = before.appearanceColor
      comment.deletedAt = null
    }
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'created',
      entity: comment,
      identifiers: {
        id: comment.id,
        organizationId: comment.organizationId,
        tenantId: comment.tenantId,
      },
      events: resourcesResourceCommentCrudEvents,
      indexer: commentCrudIndexer,
    })
  },
}

registerCommand(createCommentCommand)
registerCommand(updateCommentCommand)
registerCommand(deleteCommentCommand)
