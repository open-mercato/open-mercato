import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { slugifyTagLabel } from '@open-mercato/shared/lib/utils'
import { ResourcesResourceTag, ResourcesResourceTagAssignment } from '../data/entities'
import {
  resourcesResourceTagCreateSchema,
  resourcesResourceTagUpdateSchema,
  type ResourcesResourceTagCreateInput,
  type ResourcesResourceTagUpdateInput,
} from '../data/validators'
import { ensureResourceScope, findResourceRecord, flushTagChange, requireResourceRecordId } from './shared'

const createTagCommand: CommandHandler<ResourcesResourceTagCreateInput, { tagId: string }> = {
  id: 'resources.resourceTags.create',
  async execute(rawInput, ctx) {
    const parsed = resourcesResourceTagCreateSchema.parse(rawInput ?? {})
    const scope = await ensureResourceScope(ctx, parsed)
    const slug =
      typeof parsed.slug === 'string' && parsed.slug.trim().length
        ? parsed.slug.trim()
        : slugifyTagLabel(parsed.label)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const conflict = await findOneWithDecryption(em, ResourcesResourceTag, { slug, ...scope }, undefined, scope)
    if (conflict) throw new CrudHttpError(409, { error: 'Tag slug already exists for this scope' })
    const tag = em.create(ResourcesResourceTag, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      slug,
      label: parsed.label,
      color: parsed.color ?? null,
      description: parsed.description ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(tag)
    await flushTagChange(em, 'Tag slug already exists for this scope')
    return { tagId: tag.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resourceTags.create', 'Create resource tag'),
      resourceKind: 'resources.resourceTag',
      resourceId: result?.tagId ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? null,
    }
  },
}

const updateTagCommand: CommandHandler<ResourcesResourceTagUpdateInput, { tagId: string }> = {
  id: 'resources.resourceTags.update',
  async execute(rawInput, ctx) {
    const parsed = resourcesResourceTagUpdateSchema.parse(rawInput ?? {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tag = await findResourceRecord(em, ResourcesResourceTag, ctx, parsed.id)
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.errors.tagNotFound', 'Tag not found')
    if (!tag) throw new CrudHttpError(404, { error: notFoundMsg })
    const scope = await ensureResourceScope(ctx, tag)
    if (parsed.slug && parsed.slug !== tag.slug) {
      const conflict = await findOneWithDecryption(em, ResourcesResourceTag, { slug: parsed.slug, ...scope }, undefined, scope)
      if (conflict && conflict.id !== tag.id) {
        throw new CrudHttpError(409, { error: 'Tag slug already exists for this scope' })
      }
      tag.slug = parsed.slug
    }
    if (parsed.label !== undefined) tag.label = parsed.label
    if (parsed.color !== undefined) tag.color = parsed.color ?? null
    if (parsed.description !== undefined) tag.description = parsed.description ?? null
    await flushTagChange(em, 'Tag slug already exists for this scope')
    await invalidateCrudCache(ctx.container, 'resources.resource', scope, tag.tenantId, 'resources.tag.updated', ['resources:resources_resource'])
    return { tagId: tag.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tag = result?.tagId ? await findResourceRecord(em, ResourcesResourceTag, ctx, result.tagId) : null
    return {
      actionLabel: translate('resources.audit.resourceTags.update', 'Update resource tag'),
      resourceKind: 'resources.resourceTag',
      resourceId: result?.tagId ?? input?.id ?? null,
      tenantId: tag?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: tag?.organizationId ?? ctx.selectedOrganizationId ?? null,
    }
  },
}

const deleteTagCommand: CommandHandler<{ id?: string }, { tagId: string }> = {
  id: 'resources.resourceTags.delete',
  async prepare(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const tag = await findResourceRecord(em, ResourcesResourceTag, ctx, await requireResourceRecordId(input))
    return tag ? { before: { tenantId: tag.tenantId, organizationId: tag.organizationId } } : {}
  },
  async execute(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const tag = await findResourceRecord(em, ResourcesResourceTag, ctx, id)
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.errors.tagNotFound', 'Tag not found')
    if (!tag) throw new CrudHttpError(404, { error: notFoundMsg })
    const scope = await ensureResourceScope(ctx, tag)
    await withAtomicFlush(em, [
      async () => {
        await em.nativeDelete(ResourcesResourceTagAssignment, { tag: tag.id, ...scope })
        em.remove(tag)
      },
    ], { transaction: true })
    await invalidateCrudCache(ctx.container, 'resources.resource', scope, tag.tenantId, 'resources.tag.deleted', ['resources:resources_resource'])
    return { tagId: id }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as Pick<ResourcesResourceTag, 'tenantId' | 'organizationId'> | undefined
    return {
      actionLabel: translate('resources.audit.resourceTags.delete', 'Delete resource tag'),
      resourceKind: 'resources.resourceTag',
      resourceId: result?.tagId ?? input?.id ?? null,
      tenantId: before?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: before?.organizationId ?? ctx.selectedOrganizationId ?? null,
    }
  },
}

registerCommand(createTagCommand)
registerCommand(updateTagCommand)
registerCommand(deleteTagCommand)
