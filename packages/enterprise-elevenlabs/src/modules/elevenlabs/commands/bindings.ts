import { isDeepStrictEqual } from 'node:util'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { CrudHttpError, badRequest, conflict, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { ElevenLabsAgentBinding, type ElevenLabsChannel, type ElevenLabsVariableMappingEntry } from '../data/entities'
import {
  bindingCreateSchema,
  bindingDeleteSchema,
  bindingUpdateSchema,
  type BindingCreateInput,
  type BindingUpdateInput,
} from '../data/validators'
import {
  ELEVENLABS_BINDING_RESOURCE_KIND,
  ELEVENLABS_DEFAULT_AO_AGENT_ID,
  ELEVENLABS_ENTITY_IDS,
  ELEVENLABS_PROVISIONING_LEASE_MS,
  PROVISIONING_IN_PROGRESS_CODE,
  isProvisioningLeaseHeld,
} from '../lib/constants'
import type { ElevenLabsClientFactory } from '../lib/credentials'
import { generateBindingRouteKey } from '../lib/route-keys'
import { buildConfigSnapshot, remoteUpdatedAt } from '../lib/mirror'
import { loadToolCandidates } from '../lib/tool-candidates'
import type { RemoteAgent } from '../lib/client'
import { buildBindingCommandWhere, ensureBindingCommandScope, integrationScopeOf } from './scope'

const KEY_UNIQUE_INDEX = 'elevenlabs_agent_bindings_key_unique'

export const bindingCrudEvents: CrudEventsConfig<ElevenLabsAgentBinding> = {
  module: 'elevenlabs',
  entity: 'binding',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

/** Settings OM owns on a binding. The remote mirror is not part of undo: refresh re-reads it. */
export type BindingSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  key: string
  name: string
  aoAgentId: string
  remoteAgentId: string
  remoteBranchId: string | null
  channels: ElevenLabsChannel[]
  allowedTools: string[]
  variableMapping: Record<string, ElevenLabsVariableMappingEntry>
  maxDurationSeconds: number
  ringTimeoutSeconds: number
  writeSubjectNote?: boolean
  isActive: boolean
  provisionedToolCount: number
  createdAt: string
  updatedAt: string
}

type BindingUndoPayload = UndoPayload<BindingSnapshot>

type ScopedCreateInput = BindingCreateInput & { tenantId: string; organizationId: string }

const lockedUpdateSnapshots = new WeakMap<{ bindingId: string }, BindingSnapshot>()

export function toBindingSnapshot(record: ElevenLabsAgentBinding): BindingSnapshot {
  return {
    id: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
    key: record.key,
    name: record.name,
    aoAgentId: record.aoAgentId,
    remoteAgentId: record.remoteAgentId,
    remoteBranchId: record.remoteBranchId ?? null,
    channels: [...(record.channels ?? [])],
    allowedTools: [...(record.allowedTools ?? [])],
    variableMapping: { ...(record.variableMapping ?? {}) },
    maxDurationSeconds: record.maxDurationSeconds,
    ringTimeoutSeconds: record.ringTimeoutSeconds,
    writeSubjectNote: record.writeSubjectNote !== false,
    isActive: !!record.isActive,
    provisionedToolCount: Object.keys(record.provisionedTools ?? {}).length,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

function applySettings(record: ElevenLabsAgentBinding, snapshot: BindingSnapshot): void {
  record.name = snapshot.name
  record.aoAgentId = snapshot.aoAgentId
  record.remoteBranchId = snapshot.remoteBranchId
  record.channels = [...snapshot.channels]
  record.allowedTools = [...snapshot.allowedTools]
  record.variableMapping = { ...snapshot.variableMapping }
  record.maxDurationSeconds = snapshot.maxDurationSeconds
  record.ringTimeoutSeconds = snapshot.ringTimeoutSeconds
  record.writeSubjectNote = snapshot.writeSubjectNote ?? true
  record.isActive = snapshot.isActive
  record.updatedAt = new Date()
}

function settingsOf(snapshot: BindingSnapshot): Omit<BindingSnapshot, 'createdAt' | 'updatedAt' | 'provisionedToolCount'> {
  const { createdAt: _createdAt, updatedAt: _updatedAt, provisionedToolCount: _count, ...settings } = snapshot
  return settings
}

async function translateError(key: string, fallback: string): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(key, fallback)
}

async function throwDuplicateKey(): Promise<never> {
  throw conflict(await translateError('elevenlabs.errors.duplicateKey', 'A binding with this key already exists.'))
}

async function throwUndoConflict(): Promise<never> {
  throw new CrudHttpError(409, {
    error: await translateError('elevenlabs.errors.undoConflict', 'This binding changed since the action you are undoing. Undo was refused.'),
    code: 'elevenlabs.errors.undoConflict',
  })
}

const logger = createLogger('elevenlabs').child({ component: 'binding-commands' })

function hasRemoteTools(record: ElevenLabsAgentBinding): boolean {
  return Object.keys(record.provisionedTools ?? {}).length > 0 || (record.pendingToolRemovals ?? []).length > 0
}

/**
 * Takes the binding's provisioning lease (the same conditional claim a provisioning run takes), so a
 * delete can never interleave with a run that is creating remote tools for this binding.
 */
async function fenceBindingAgainstProvisioning(ctx: CommandRuntimeContext, em: EntityManager, id: string): Promise<Date> {
  const fencedAt = new Date()
  const leaseExpiredBefore = new Date(fencedAt.getTime() - ELEVENLABS_PROVISIONING_LEASE_MS)
  const fenced = await em.nativeUpdate(
    ElevenLabsAgentBinding,
    buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, {
      id,
      deletedAt: null,
      $or: [{ provisioningStartedAt: null }, { provisioningStartedAt: { $lt: leaseExpiredBefore } }],
    }),
    { provisioningStartedAt: fencedAt },
  )
  if (fenced === 0) {
    throw new CrudHttpError(409, {
      error: await translateError('elevenlabs.errors.provisioningInProgress', 'Another provisioning run for this binding is in progress. Try again shortly.'),
      code: PROVISIONING_IN_PROGRESS_CODE,
    })
  }
  return fencedAt
}

async function releaseBindingFence(em: EntityManager, record: { id: string; tenantId: string; organizationId: string }, fencedAt: Date): Promise<void> {
  try {
    await em.nativeUpdate(
      ElevenLabsAgentBinding,
      { id: record.id, tenantId: record.tenantId, organizationId: record.organizationId, provisioningStartedAt: fencedAt },
      { provisioningStartedAt: null },
    )
  } catch (error) {
    logger.warn('binding delete fence release failed; it expires on its own', {
      bindingId: record.id,
      err: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.binding_delete_fence_release_failed' })
  }
}

async function loadBindingSnapshot(em: EntityManager, id: string, ctx: CommandRuntimeContext): Promise<BindingSnapshot | null> {
  if (!bindingDeleteSchema.safeParse({ id }).success) return null
  const record = await findOneWithDecryption(em, ElevenLabsAgentBinding, buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id, deletedAt: null }))
  if (!record) return null
  ensureBindingCommandScope(ctx, record)
  return toBindingSnapshot(record)
}

export async function fetchRemoteAgent(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  remoteAgentId: string,
  remoteBranchId: string | null,
): Promise<RemoteAgent> {
  const factory = ctx.container.resolve('elevenLabsClientFactory') as ElevenLabsClientFactory
  const client = await factory(scope)
  return client.getAgent(remoteAgentId, { branchId: remoteBranchId })
}

/**
 * The binding may not promise longer calls than the remote agent allows, and may only list tools
 * the `external-runtime` channel exposes. Both are checked on every settings write.
 */
export async function assertBindingSettings(params: {
  allowedTools: string[]
  maxDurationSeconds: number
  remoteMaxDurationSeconds: number | null
}): Promise<void> {
  if (params.remoteMaxDurationSeconds && params.maxDurationSeconds > params.remoteMaxDurationSeconds) {
    const { translate } = await resolveTranslations()
    throw badRequest(
      translate('elevenlabs.errors.maxDurationAboveRemote', 'Maximum duration cannot exceed the ElevenLabs agent limit ({limit}s).', {
        limit: params.remoteMaxDurationSeconds,
      }),
    )
  }
  if (params.allowedTools.length === 0) return
  const candidates = await loadToolCandidates()
  const known = new Set(candidates.map((candidate) => candidate.name))
  const unknown = params.allowedTools.filter((name) => !known.has(name))
  if (unknown.length > 0) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('elevenlabs.errors.toolNotAvailable', 'Some tools are not available to external runtimes: {tools}', { tools: unknown.join(', ') }),
      code: 'tool_not_available',
      tools: unknown,
    })
  }
}

function remoteMaxDuration(agent: RemoteAgent): number | null {
  const value = agent.conversation_config?.conversation?.max_duration_seconds
  return typeof value === 'number' && value > 0 ? value : null
}

const createBindingCommand: CommandHandler<ScopedCreateInput, { bindingId: string }> = {
  id: 'elevenlabs.binding.create',
  replayAuthorization: { features: ['elevenlabs.bindings.manage'] },
  async execute(input, ctx) {
    const parsed = bindingCreateSchema.parse(input)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    ensureBindingCommandScope(ctx, scope)

    const remoteBranchId = parsed.remoteBranchId ?? null
    const agent = await fetchRemoteAgent(ctx, scope, parsed.remoteAgentId, remoteBranchId)
    const maxDurationSeconds = parsed.maxDurationSeconds ?? Math.min(600, remoteMaxDuration(agent) ?? 600)
    const allowedTools = [...new Set(parsed.allowedTools ?? [])]
    await assertBindingSettings({ allowedTools, maxDurationSeconds, remoteMaxDurationSeconds: remoteMaxDuration(agent) })

    const record = new ElevenLabsAgentBinding()
    record.tenantId = scope.tenantId
    record.organizationId = scope.organizationId
    record.key = parsed.key
    record.routeKey = generateBindingRouteKey()
    record.name = parsed.name
    record.aoAgentId = parsed.aoAgentId ?? ELEVENLABS_DEFAULT_AO_AGENT_ID
    record.remoteAgentId = parsed.remoteAgentId
    record.remoteBranchId = remoteBranchId
    record.channels = parsed.channels ?? ['browser']
    record.allowedTools = allowedTools
    record.variableMapping = parsed.variableMapping ?? {}
    record.maxDurationSeconds = maxDurationSeconds
    record.ringTimeoutSeconds = parsed.ringTimeoutSeconds ?? 60
    record.writeSubjectNote = parsed.writeSubjectNote ?? true
    record.configSnapshot = buildConfigSnapshot(agent)
    record.snapshotVersionId = agent.version_id ?? null
    record.snapshotFetchedAt = new Date()
    record.remoteUpdatedAt = remoteUpdatedAt(agent)
    record.provisionedTools = {}
    record.isActive = parsed.isActive ?? true

    try {
      await runCrudCommandWrite({
        ctx,
        entityId: ELEVENLABS_ENTITY_IDS.binding,
        action: 'created',
        scope,
        events: bindingCrudEvents,
        sideEffect: () => ({
          entity: record,
          identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
        }),
        phases: [({ em }) => { em.persist(record) }],
      })
    } catch (err) {
      if (isUniqueViolation(err, KEY_UNIQUE_INDEX)) await throwDuplicateKey()
      throw err
    }
    return { bindingId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadBindingSnapshot(em, result.bindingId, ctx)
  },
  buildLog: async ({ snapshots }) => {
    const after = snapshots.after as BindingSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.create', 'Connect ElevenLabs agent'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: { undo: { after } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<BindingUndoPayload>(logEntry)
    const after = payload?.after ?? null
    if (!after) return
    ensureBindingCommandScope(ctx, after)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const outcome = await em.transactional(async (tx) => {
      const record = await findOneWithDecryption(
        tx,
        ElevenLabsAgentBinding,
        { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: after.tenantId, organizationId: after.organizationId },
      )
      if (!record) return { record: null, stale: false }
      const stale = hasRemoteTools(record)
        || isProvisioningLeaseHeld(record.provisioningStartedAt)
        || !isDeepStrictEqual(settingsOf(toBindingSnapshot(record)), settingsOf(after))
      if (stale) return { record, stale }
      record.deletedAt = new Date()
      await tx.flush()
      return { record, stale }
    })
    if (outcome.stale) await throwUndoConflict()
    if (!outcome.record) return
    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
      action: 'deleted',
      entity: outcome.record,
      identifiers: { id: outcome.record.id, organizationId: outcome.record.organizationId, tenantId: outcome.record.tenantId },
      events: bindingCrudEvents,
    })
  },
}

const updateBindingCommand: CommandHandler<BindingUpdateInput, { bindingId: string }> = {
  id: 'elevenlabs.binding.update',
  replayAuthorization: { features: ['elevenlabs.bindings.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    requireId(input.id, 'Binding ID is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    return { before: await loadBindingSnapshot(em, input.id, ctx) }
  },
  async execute(input, ctx) {
    const parsed = bindingUpdateSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result = { bindingId: parsed.id }
    const current = await findOneWithDecryption(
      em,
      ElevenLabsAgentBinding,
      buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id: parsed.id, deletedAt: null }),
    )
    if (!current) throw notFound(await translateError('elevenlabs.errors.bindingNotFound', 'Binding not found'))
    ensureBindingCommandScope(ctx, current)

    const nextAllowedTools = parsed.allowedTools !== undefined ? [...new Set(parsed.allowedTools)] : current.allowedTools
    const nextMaxDuration = parsed.maxDurationSeconds ?? current.maxDurationSeconds
    const branchChanged = parsed.remoteBranchId !== undefined && (parsed.remoteBranchId ?? null) !== (current.remoteBranchId ?? null)
    let refreshedAgent: RemoteAgent | null = null
    if (branchChanged) {
      refreshedAgent = await fetchRemoteAgent(ctx, integrationScopeOf(current), current.remoteAgentId, parsed.remoteBranchId ?? null)
    }
    const snapshotMax = (() => {
      const source = refreshedAgent ?? null
      if (source) return remoteMaxDuration(source)
      const mirror = (current.configSnapshot as { mirror?: { maxDurationSeconds?: number | null } } | null)?.mirror
      return typeof mirror?.maxDurationSeconds === 'number' && mirror.maxDurationSeconds > 0 ? mirror.maxDurationSeconds : null
    })()
    if (parsed.allowedTools !== undefined || parsed.maxDurationSeconds !== undefined || branchChanged) {
      await assertBindingSettings({
        allowedTools: parsed.allowedTools !== undefined ? nextAllowedTools : [],
        maxDurationSeconds: nextMaxDuration,
        remoteMaxDurationSeconds: snapshotMax,
      })
    }

    let record!: ElevenLabsAgentBinding
    await withAtomicFlush(em, [
      async () => {
        const locked = await findOneWithDecryption(
          em,
          ElevenLabsAgentBinding,
          buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id: parsed.id, deletedAt: null }),
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        if (!locked) throw notFound(await translateError('elevenlabs.errors.bindingNotFound', 'Binding not found'))
        record = locked
        await ctx.beforeTransactionalWrite?.(em, input)
        if (parsed.name !== undefined) record.name = parsed.name
        if (parsed.aoAgentId !== undefined) record.aoAgentId = parsed.aoAgentId
        if (parsed.remoteBranchId !== undefined) record.remoteBranchId = parsed.remoteBranchId ?? null
        if (parsed.channels !== undefined) record.channels = parsed.channels
        if (parsed.allowedTools !== undefined) record.allowedTools = nextAllowedTools
        if (parsed.variableMapping !== undefined) record.variableMapping = parsed.variableMapping
        if (parsed.maxDurationSeconds !== undefined) record.maxDurationSeconds = parsed.maxDurationSeconds
        if (parsed.ringTimeoutSeconds !== undefined) record.ringTimeoutSeconds = parsed.ringTimeoutSeconds
        if (parsed.writeSubjectNote !== undefined) record.writeSubjectNote = parsed.writeSubjectNote
        if (parsed.isActive !== undefined) record.isActive = parsed.isActive
        if (refreshedAgent) {
          record.configSnapshot = buildConfigSnapshot(refreshedAgent)
          record.snapshotVersionId = refreshedAgent.version_id ?? null
          record.snapshotFetchedAt = new Date()
          record.remoteUpdatedAt = remoteUpdatedAt(refreshedAgent)
        }
        record.updatedAt = new Date()
      },
      () => { lockedUpdateSnapshots.set(result, toBindingSnapshot(record)) },
    ], { transaction: true, label: 'elevenlabs.binding.update' })

    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
      action: 'updated',
      entity: record,
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      syncOrigin: null,
      events: bindingCrudEvents,
    })
    return result
  },
  captureAfter: (_input, result) => lockedUpdateSnapshots.get(result),
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as BindingSnapshot | undefined
    const after = snapshots.after as BindingSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.update', 'Update ElevenLabs agent binding'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotBefore: before ?? undefined,
      snapshotAfter: after,
      payload: { undo: { before, after } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<BindingUndoPayload>(logEntry)
    const before = payload?.before ?? null
    const after = payload?.after ?? null
    if (!before) return
    if (!after) return throwUndoConflict()
    ensureBindingCommandScope(ctx, after)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const outcome = await em.transactional(async (tx) => {
      const record = await findOneWithDecryption(
        tx,
        ElevenLabsAgentBinding,
        { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: after.tenantId, organizationId: after.organizationId },
      )
      if (!record) return { record: null, stale: false }
      const stale = !isDeepStrictEqual(settingsOf(toBindingSnapshot(record)), settingsOf(after))
      if (stale) return { record, stale }
      applySettings(record, before)
      await tx.flush()
      return { record, stale }
    })
    if (outcome.stale) await throwUndoConflict()
    if (!outcome.record) return
    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
      action: 'updated',
      entity: outcome.record,
      identifiers: { id: outcome.record.id, organizationId: outcome.record.organizationId, tenantId: outcome.record.tenantId },
      events: bindingCrudEvents,
    })
  },
}

const deleteBindingCommand: CommandHandler<{ id: string }, { bindingId: string }> = {
  id: 'elevenlabs.binding.delete',
  replayAuthorization: { features: ['elevenlabs.bindings.manage'] },
  async prepare(input, ctx) {
    requireId(input.id, 'Binding ID is required')
    const em = ctx.container.resolve('em') as EntityManager
    return { before: await loadBindingSnapshot(em, input.id, ctx) }
  },
  async execute(input, ctx) {
    const parsed = bindingDeleteSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await findOneWithDecryption(
      em,
      ElevenLabsAgentBinding,
      buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id: parsed.id, deletedAt: null }),
    )
    if (!existing) throw notFound(await translateError('elevenlabs.errors.bindingNotFound', 'Binding not found'))
    ensureBindingCommandScope(ctx, existing)
    const fencedAt = await fenceBindingAgainstProvisioning(ctx, em, existing.id)
    try {
      em.clear()
      const record = await findOneWithDecryption(
        em,
        ElevenLabsAgentBinding,
        buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id: existing.id, deletedAt: null }),
      )
      if (!record) throw notFound(await translateError('elevenlabs.errors.bindingNotFound', 'Binding not found'))
      if (hasRemoteTools(record)) {
        throw new CrudHttpError(409, {
          error: await translateError('elevenlabs.errors.bindingProvisioned', 'Remove the provisioned tools from the ElevenLabs agent before deleting this binding.'),
          code: 'binding_provisioned',
        })
      }
      await runCrudCommandWrite({
        ctx,
        em,
        entityId: ELEVENLABS_ENTITY_IDS.binding,
        action: 'deleted',
        scope: { tenantId: record.tenantId, organizationId: record.organizationId },
        events: bindingCrudEvents,
        sideEffect: () => ({
          entity: record,
          identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
        }),
        phases: [
          ({ em: forkedEm }) => {
            const target = forkedEm.getReference(ElevenLabsAgentBinding, record.id)
            target.deletedAt = new Date()
          },
        ],
      })
      return { bindingId: record.id }
    } finally {
      await releaseBindingFence(em, existing, fencedAt)
    }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as BindingSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.delete', 'Delete ElevenLabs agent binding'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: { undo: { before } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<BindingUndoPayload>(logEntry)
    const before = payload?.before ?? null
    if (!before) return
    ensureBindingCommandScope(ctx, before)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findOneWithDecryption(
      em,
      ElevenLabsAgentBinding,
      { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
      undefined,
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!record) return
    record.deletedAt = null
    record.updatedAt = new Date()
    try {
      await em.flush()
    } catch (err) {
      if (isUniqueViolation(err, KEY_UNIQUE_INDEX)) await throwDuplicateKey()
      throw err
    }
    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
      action: 'created',
      entity: record,
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      events: bindingCrudEvents,
    })
  },
}

registerCommand(createBindingCommand)
registerCommand(updateBindingCommand)
registerCommand(deleteBindingCommand)

export { createBindingCommand, updateBindingCommand, deleteBindingCommand }
