import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report, ReportDashboard, ReportEmbed } from '../data/entities'
import {
  embedCreateSchema,
  embedDeleteSchema,
  embedUpdateSchema,
  type EmbedCreateInput,
  type EmbedDeleteInput,
  type EmbedUpdateInput,
} from '../data/validators'
import { requireTenant } from './shared'
import {
  findUnindexedBindingFields,
  getEmbedHostSpot,
  readParameterDefs,
  validateEmbedConfig,
  type EmbedBindings,
  type EmbedHostSpot,
  type EmbedSize,
  type ReportEmbedPlacement,
} from '../lib/embed-spots'
import { listEmbedHosts } from '../lib/embed-hosts-registry'
import { readEmbedVisibility, type EmbedCondition, type EmbedVisibility } from '../lib/embed-visibility'
import { listAllDatasets } from '../lib/datasets-registry'

const embedIndexer: CrudIndexerConfig<ReportEmbed> = {
  entityType: 'reports:embed',
}
const embedEvents: CrudEventsConfig<ReportEmbed> = {
  module: 'reports',
  entity: 'embed',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type EmbedTarget = {
  hostSpotId: string
  hostEntityId?: string | null
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: EmbedBindings
  placement?: ReportEmbedPlacement | null
  condition?: EmbedCondition | null
}

export type EmbedTargetResult = {
  hostEntityId: string
  host: EmbedHostSpot | undefined
  /** Dataset fields the record-field bindings filter that a `large` dataset does not index. */
  unindexedFields: string[]
}

async function resolveUnindexedFields(report: Report, bindings: EmbedBindings): Promise<string[]> {
  if (!report.datasetId) return []
  try {
    const dataset = (await listAllDatasets()).find((candidate) => candidate.id === report.datasetId)
    return findUnindexedBindingFields(report.definitionJson as ReportDefinition | null, dataset, bindings)
  } catch {
    return []
  }
}

/**
 * Reject embeds that could never render: a spot outside the generated host
 * registry, a placement the host does not declare, an artifact missing from
 * the caller's scope, bindings or condition fields that do not match the
 * host / the artifact's declared parameters. Returns the host entity id
 * derived from the spot plus the index-guard result.
 */
export async function assertValidEmbedTarget(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  target: EmbedTarget,
  hostsInput?: readonly EmbedHostSpot[],
): Promise<EmbedTargetResult> {
  const hosts = hostsInput ?? await listEmbedHosts()
  const where = { id: target.artifactId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null }
  const artifact = target.artifactType === 'dashboard'
    ? await findOneWithDecryption(em, ReportDashboard, where as Record<string, unknown>, undefined, scope)
    : await findOneWithDecryption(em, Report, where as Record<string, unknown>, undefined, scope)
  if (!artifact) {
    throw new CrudHttpError(400, {
      error: 'Embedded artifact not found',
      code: 'EMBED_ARTIFACT_NOT_FOUND',
      fieldErrors: { artifactId: 'Embedded artifact not found' },
    })
  }
  const issues = validateEmbedConfig({
    hosts,
    hostSpotId: target.hostSpotId,
    hostEntityId: target.hostEntityId,
    paramBindings: target.paramBindings,
    parameters: readParameterDefs(artifact.parametersJson),
    placement: target.placement ?? null,
    condition: target.condition ?? null,
  })
  if (issues.length > 0) {
    throw new CrudHttpError(400, {
      error: issues[0].message,
      code: 'EMBED_INVALID',
      issues,
      fieldErrors: Object.fromEntries(issues.map((issue) => [issue.path, issue.message])),
    })
  }
  const host = getEmbedHostSpot(hosts, target.hostSpotId)
  const unindexedFields = target.artifactType === 'report'
    ? await resolveUnindexedFields(artifact as Report, target.paramBindings)
    : []
  return {
    hostEntityId: host ? host.hostEntityId : (target.hostEntityId ?? ''),
    host,
    unindexedFields,
  }
}

export type EmbedSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  hostSpotId: string
  hostEntityId: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: EmbedBindings
  displayTitle: string | null
  position: number
  enabled: boolean
  placement: ReportEmbedPlacement
  size: EmbedSize
  collapsed: boolean
  visibility: EmbedVisibility | null
  deletedAt: string | null
}

export function snapshotEmbed(embed: ReportEmbed): EmbedSnapshot {
  const visibility = readEmbedVisibility(embed.visibilityJson)
  return {
    id: embed.id,
    tenantId: embed.tenantId,
    organizationId: embed.organizationId,
    hostSpotId: embed.hostSpotId,
    hostEntityId: embed.hostEntityId,
    artifactType: embed.artifactType,
    artifactId: embed.artifactId,
    paramBindings: (embed.paramBindingsJson as EmbedBindings | null) ?? {},
    displayTitle: embed.displayTitle ?? null,
    position: embed.position,
    enabled: embed.enabled,
    placement: embed.placement ?? 'bottom',
    size: embed.size ?? 'normal',
    collapsed: embed.collapsed === true,
    visibility: visibility.requiredFeatures || visibility.condition ? visibility : null,
    deletedAt: embed.deletedAt ? embed.deletedAt.toISOString() : null,
  }
}

function applySnapshot(embed: ReportEmbed, snapshot: EmbedSnapshot): void {
  embed.hostSpotId = snapshot.hostSpotId
  embed.hostEntityId = snapshot.hostEntityId
  embed.artifactType = snapshot.artifactType
  embed.artifactId = snapshot.artifactId
  embed.paramBindingsJson = snapshot.paramBindings
  embed.displayTitle = snapshot.displayTitle
  embed.position = snapshot.position
  embed.enabled = snapshot.enabled
  embed.placement = snapshot.placement
  embed.size = snapshot.size
  embed.collapsed = snapshot.collapsed
  embed.visibilityJson = snapshot.visibility
  embed.deletedAt = snapshot.deletedAt ? new Date(snapshot.deletedAt) : null
  embed.updatedAt = new Date()
}

function visibilityToStore(visibility: EmbedVisibility | null | undefined): EmbedVisibility | null {
  if (!visibility) return null
  const normalized = readEmbedVisibility(visibility)
  return normalized.requiredFeatures || normalized.condition ? normalized : null
}

async function loadEmbedSnapshot(ctx: CommandRuntimeContext, id: string): Promise<EmbedSnapshot | null> {
  const { tenantId, organizationId } = requireTenant(ctx)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const embed = await em.findOne(ReportEmbed, { id, tenantId, organizationId } as Record<string, unknown>)
  return embed ? snapshotEmbed(embed) : null
}

async function emitEmbedSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  embed: ReportEmbed,
  undo = false,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  const options = {
    dataEngine,
    action,
    entity: embed,
    identifiers: { id: embed.id, organizationId: embed.organizationId, tenantId: embed.tenantId },
    indexer: embedIndexer,
    events: embedEvents,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

/** Restore an embed row to a snapshot (undo of update / delete); removes it when the snapshot is absent. */
async function restoreEmbed(ctx: CommandRuntimeContext, embedId: string, snapshot: EmbedSnapshot | null | undefined): Promise<void> {
  const { tenantId, organizationId } = requireTenant(ctx)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  let embed = await em.findOne(ReportEmbed, { id: embedId, tenantId, organizationId } as Record<string, unknown>)
  if (!snapshot) {
    if (!embed || embed.deletedAt) return
    embed.deletedAt = new Date()
    embed.updatedAt = new Date()
    await em.flush()
    await emitEmbedSideEffects(ctx, 'deleted', embed, true)
    return
  }
  if (snapshot.tenantId !== tenantId || snapshot.organizationId !== organizationId) return
  const created = !embed
  if (!embed) {
    embed = em.create(ReportEmbed, {
      id: snapshot.id,
      tenantId,
      organizationId,
      hostSpotId: snapshot.hostSpotId,
      hostEntityId: snapshot.hostEntityId,
      artifactType: snapshot.artifactType,
      artifactId: snapshot.artifactId,
      paramBindingsJson: snapshot.paramBindings,
      displayTitle: snapshot.displayTitle,
      position: snapshot.position,
      enabled: snapshot.enabled,
      placement: snapshot.placement,
      size: snapshot.size,
      collapsed: snapshot.collapsed,
      visibilityJson: snapshot.visibility,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(embed)
  }
  applySnapshot(embed, snapshot)
  await em.flush()
  await emitEmbedSideEffects(ctx, created ? 'created' : 'updated', embed, true)
}

type EmbedUndo = UndoPayload<EmbedSnapshot>

const createEmbedCommand: CommandHandler<EmbedCreateInput, { embedId: string; collapsed: boolean; unindexedFields: string[] }> = {
  id: 'reports.embed.create',
  async execute(rawInput, ctx) {
    const input = embedCreateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const visibility = visibilityToStore(input.visibility)
    const target = await assertValidEmbedTarget(em, { tenantId, organizationId }, {
      hostSpotId: input.hostSpotId,
      hostEntityId: input.hostEntityId,
      artifactType: input.artifactType,
      artifactId: input.artifactId,
      paramBindings: input.paramBindings ?? {},
      placement: input.placement ?? 'bottom',
      condition: visibility?.condition ?? null,
    })
    const collapsed = input.collapsed ?? target.unindexedFields.length > 0

    const embed = em.create(ReportEmbed, {
      organizationId,
      tenantId,
      hostSpotId: target.host?.spotId ?? input.hostSpotId,
      hostEntityId: target.hostEntityId,
      artifactType: input.artifactType,
      artifactId: input.artifactId,
      paramBindingsJson: input.paramBindings ?? {},
      displayTitle: input.displayTitle ?? null,
      position: input.position ?? 0,
      enabled: input.enabled ?? true,
      placement: input.placement ?? 'bottom',
      size: input.size ?? 'normal',
      collapsed,
      visibilityJson: visibility,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(embed)
    await em.flush()
    await emitEmbedSideEffects(ctx, 'created', embed)
    return { embedId: embed.id, collapsed, unindexedFields: target.unindexedFields }
  },
  captureAfter: async (_input, result, ctx) => loadEmbedSnapshot(ctx, result.embedId),
  buildLog: async ({ result, snapshots }) => {
    const after = (snapshots.after as EmbedSnapshot | null | undefined) ?? null
    return {
      actionLabel: 'Create embed',
      resourceKind: 'reports.embed',
      resourceId: result.embedId,
      tenantId: after?.tenantId,
      organizationId: after?.organizationId,
      snapshotAfter: after,
      payload: { undo: { before: null, after } satisfies EmbedUndo },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EmbedUndo>(logEntry)
    const embedId = payload?.after?.id ?? (logEntry as { resourceId?: string | null }).resourceId
    if (!embedId) return
    await restoreEmbed(ctx, embedId, null)
  },
}

const updateEmbedCommand: CommandHandler<EmbedUpdateInput, { embedId: string }> = {
  id: 'reports.embed.update',
  async prepare(rawInput, ctx) {
    const input = embedUpdateSchema.parse(rawInput)
    const before = await loadEmbedSnapshot(ctx, input.id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = embedUpdateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const embed = await em.findOne(ReportEmbed, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!embed) throw new CrudHttpError(404, { error: 'Embed not found' })

    const nextVisibility = input.visibility !== undefined
      ? visibilityToStore(input.visibility)
      : visibilityToStore(readEmbedVisibility(embed.visibilityJson))
    const touchesTarget = input.hostSpotId !== undefined
      || input.hostEntityId !== undefined
      || input.artifactType !== undefined
      || input.artifactId !== undefined
      || input.paramBindings !== undefined
      || input.placement !== undefined
      || input.visibility !== undefined
    if (touchesTarget) {
      const nextSpotId = input.hostSpotId ?? embed.hostSpotId
      const target = await assertValidEmbedTarget(em, { tenantId, organizationId }, {
        hostSpotId: nextSpotId,
        hostEntityId: input.hostEntityId ?? (input.hostSpotId !== undefined ? undefined : embed.hostEntityId),
        artifactType: input.artifactType ?? embed.artifactType,
        artifactId: input.artifactId ?? embed.artifactId,
        paramBindings: input.paramBindings ?? (embed.paramBindingsJson as EmbedBindings | null) ?? {},
        placement: input.placement ?? embed.placement ?? 'bottom',
        condition: nextVisibility?.condition ?? null,
      })
      embed.hostSpotId = target.host?.spotId ?? nextSpotId
      embed.hostEntityId = target.hostEntityId
      if (input.artifactType !== undefined) embed.artifactType = input.artifactType
      if (input.artifactId !== undefined) embed.artifactId = input.artifactId
      if (input.paramBindings !== undefined) embed.paramBindingsJson = input.paramBindings
    }
    if (input.displayTitle !== undefined) embed.displayTitle = input.displayTitle ?? null
    if (input.position !== undefined) embed.position = input.position
    if (input.enabled !== undefined) embed.enabled = input.enabled
    if (input.placement !== undefined) embed.placement = input.placement
    if (input.size !== undefined) embed.size = input.size
    if (input.collapsed !== undefined) embed.collapsed = input.collapsed
    if (input.visibility !== undefined) embed.visibilityJson = nextVisibility
    embed.updatedAt = new Date()
    await em.flush()
    await emitEmbedSideEffects(ctx, 'updated', embed)
    return { embedId: embed.id }
  },
  captureAfter: async (_input, result, ctx) => loadEmbedSnapshot(ctx, result.embedId),
  buildLog: async ({ result, snapshots }) => {
    const before = (snapshots.before as EmbedSnapshot | null | undefined) ?? null
    const after = (snapshots.after as EmbedSnapshot | null | undefined) ?? null
    return {
      actionLabel: 'Update embed',
      resourceKind: 'reports.embed',
      resourceId: result.embedId,
      tenantId: before?.tenantId ?? after?.tenantId,
      organizationId: before?.organizationId ?? after?.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies EmbedUndo },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EmbedUndo>(logEntry)
    const before = payload?.before
    if (!before) return
    await restoreEmbed(ctx, before.id, before)
  },
}

const deleteEmbedCommand: CommandHandler<EmbedDeleteInput, { embedId: string }> = {
  id: 'reports.embed.delete',
  async prepare(rawInput, ctx) {
    const input = embedDeleteSchema.parse(rawInput)
    const before = await loadEmbedSnapshot(ctx, input.id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = embedDeleteSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const embed = await em.findOne(ReportEmbed, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!embed) throw new CrudHttpError(404, { error: 'Embed not found' })

    embed.deletedAt = new Date()
    await em.flush()
    await emitEmbedSideEffects(ctx, 'deleted', embed)
    return { embedId: embed.id }
  },
  buildLog: async ({ result, snapshots }) => {
    const before = (snapshots.before as EmbedSnapshot | null | undefined) ?? null
    return {
      actionLabel: 'Delete embed',
      resourceKind: 'reports.embed',
      resourceId: result.embedId,
      tenantId: before?.tenantId,
      organizationId: before?.organizationId,
      snapshotBefore: before,
      payload: { undo: { before, after: null } satisfies EmbedUndo },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EmbedUndo>(logEntry)
    const before = payload?.before
    if (!before) return
    await restoreEmbed(ctx, before.id, { ...before, deletedAt: null })
  },
}

registerCommand(createEmbedCommand)
registerCommand(updateEmbedCommand)
registerCommand(deleteEmbedCommand)

export { createEmbedCommand, updateEmbedCommand, deleteEmbedCommand, restoreEmbed }
