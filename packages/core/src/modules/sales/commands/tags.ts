// @ts-nocheck

import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { SalesDocumentTag, SalesDocumentTagAssignment } from '../data/entities'
import { ensureOrganizationScope, ensureTenantScope } from './shared'
import {
  salesTagCreateSchema,
  salesTagUpdateSchema,
  type SalesTagCreateInput,
  type SalesTagUpdateInput,
} from '../data/validators'

const salesTagIndexer: CrudIndexerConfig<SalesDocumentTag> = {
  entityType: E.sales.sales_document_tag,
}

async function queueSalesTagIndexChange(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  record: Pick<SalesDocumentTag, 'id' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    dataEngine = null
  }
  if (!dataEngine) return
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: record,
    identifiers: {
      id: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
    },
    indexer: salesTagIndexer,
  })
}

const createTagCommand: CommandHandler<SalesTagCreateInput, { tagId: string }> = {
  id: 'sales.tags.create',
  async execute(rawInput, ctx) {
    const parsed = salesTagCreateSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const conflict = await em.findOne(SalesDocumentTag, {
      slug: parsed.slug,
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
    })
    if (conflict) throw new CrudHttpError(409, { error: 'Tag slug already exists for this scope' })
    const tag = em.create(SalesDocumentTag, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      slug: parsed.slug,
      label: parsed.label,
      color: parsed.color ?? null,
      description: parsed.description ?? null,
    })
    await em.persist(tag).flush()
    await queueSalesTagIndexChange(ctx, 'created', tag)
    return { tagId: tag.id }
  },
}

const updateTagCommand: CommandHandler<SalesTagUpdateInput, { tagId: string }> = {
  id: 'sales.tags.update',
  async execute(rawInput, ctx) {
    const parsed = salesTagUpdateSchema.parse(rawInput ?? {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tag = await em.findOne(SalesDocumentTag, { id: parsed.id })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('sales.errors.tagNotFound', 'Tag not found')
    if (!tag) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, tag.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, tag.organizationId)
    if (parsed.slug && parsed.slug !== tag.slug) {
      const conflict = await em.findOne(SalesDocumentTag, {
        slug: parsed.slug,
        organizationId: tag.organizationId,
        tenantId: tag.tenantId,
      })
      if (conflict && conflict.id !== tag.id) {
        throw new CrudHttpError(409, { error: 'Tag slug already exists for this scope' })
      }
      tag.slug = parsed.slug
    }
    if (parsed.label !== undefined) tag.label = parsed.label
    if (parsed.color !== undefined) tag.color = parsed.color ?? null
    if (parsed.description !== undefined) tag.description = parsed.description ?? null
    await em.flush()
    await queueSalesTagIndexChange(ctx, 'updated', tag)
    return { tagId: tag.id }
  },
}

const deleteTagCommand: CommandHandler<{ id?: string }, { tagId: string }> = {
  id: 'sales.tags.delete',
  async execute(input, ctx) {
    const id = typeof input?.id === 'string' ? input.id : null
    if (!id) throw new CrudHttpError(400, { error: 'Tag id is required' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tag = await em.findOne(SalesDocumentTag, { id })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('sales.errors.tagNotFound', 'Tag not found')
    if (!tag) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, tag.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, tag.organizationId)
    await em.nativeDelete(SalesDocumentTagAssignment, { tag: tag.id })
    em.remove(tag)
    await em.flush()
    await queueSalesTagIndexChange(ctx, 'deleted', tag)
    return { tagId: id }
  },
}

registerCommand(createTagCommand)
registerCommand(updateTagCommand)
registerCommand(deleteTagCommand)
