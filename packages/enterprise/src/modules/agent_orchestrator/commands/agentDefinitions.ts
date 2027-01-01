import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AgentDefinition,
  type AgentDefinitionLifecycle,
  type AgentDefinitionResultKind,
} from '../data/entities'
import {
  agentDefinitionArchiveSchema,
  agentDefinitionCreateSchema,
  agentDefinitionUpdateSchema,
  type AgentType,
} from '../data/validators'
import { emitAgentOrchestratorEvent } from '../events'
import {
  AGENT_DEFINITION_RESOURCE_KIND,
  callerHasAuthorFeature,
  normalizeStoredSampleInput,
  resolveAuthorUserId,
  serializeAgentDefinitionRecord,
  validateAndCompileAgentDefinition,
  type AgentDefinitionRecord,
} from '../lib/authoring/agentDefinitionValidation'
import { CUSTOM_AGENT_ID_PREFIX } from '../lib/sdk/agentDefinitionSource'
import {
  resolveAgentRegistry,
  scheduleAgentRegistryInvalidation,
} from '../lib/sdk/agentRegistry'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { AgentAttachmentLimits, AgentFact } from '../lib/sdk/defineAgent'

export const CREATE_AGENT_DEFINITION_COMMAND_ID = 'agent_orchestrator.agent_definition.create' as const
export const UPDATE_AGENT_DEFINITION_COMMAND_ID = 'agent_orchestrator.agent_definition.update' as const
export const PUBLISH_AGENT_DEFINITION_COMMAND_ID = 'agent_orchestrator.agent_definition.publish' as const
export const ARCHIVE_AGENT_DEFINITION_COMMAND_ID = 'agent_orchestrator.agent_definition.archive' as const
export const DELETE_AGENT_DEFINITION_COMMAND_ID = 'agent_orchestrator.agent_definition.delete' as const

const scopeInputSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

const createCommandInputSchema = agentDefinitionCreateSchema.and(scopeInputSchema)
export type CreateAgentDefinitionCommandInput = z.infer<typeof createCommandInputSchema>

const updateCommandInputSchema = agentDefinitionUpdateSchema.and(
  scopeInputSchema.extend({
    agentId: z.string().min(1).max(120),
  }),
)
export type UpdateAgentDefinitionCommandInput = z.infer<typeof updateCommandInputSchema>

const publishCommandInputSchema = scopeInputSchema.extend({
  agentId: z.string().min(1).max(120),
})
export type PublishAgentDefinitionCommandInput = z.infer<typeof publishCommandInputSchema>

const archiveCommandInputSchema = agentDefinitionArchiveSchema.and(
  scopeInputSchema.extend({
    agentId: z.string().min(1).max(120),
  }),
)
export type ArchiveAgentDefinitionCommandInput = z.infer<typeof archiveCommandInputSchema>

const deleteCommandInputSchema = scopeInputSchema.extend({
  agentId: z.string().min(1).max(120),
})
export type DeleteAgentDefinitionCommandInput = z.infer<typeof deleteCommandInputSchema>

const UNDO_DATE_FIELDS = ['publishedAt', 'createdAt', 'updatedAt', 'deletedAt'] as const

export interface AgentDefinitionRowSnapshot {
  id: string
  tenantId: string
  organizationId: string
  agentId: string
  slug: string
  version: number
  lifecycle: AgentDefinitionLifecycle
  definitionHash: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AgentDefinitionResultKind
  instructions: string
  tools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFact[] | null
  outcomeSchema: Record<string, unknown>
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: Record<string, unknown> | null
  maxSteps: number | null
  sampleInput: unknown | null
  requiredFeatures: string[]
  acceptedMediaTypes: AiAgentAcceptedMediaType[] | null
  attachmentLimits: AgentAttachmentLimits | null
  createdByUserId: string | null
  publishedByUserId: string | null
  publishedAt: string | Date | null
  createdAt: string | Date
  updatedAt: string | Date
  deletedAt: string | Date | null
}

type CreateUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  createdDraftId: string
  after: AgentDefinitionRowSnapshot
}

type UpdateUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  wasAutoCreated: boolean
  createdDraftId?: string | null
  before: AgentDefinitionRowSnapshot | null
  after: AgentDefinitionRowSnapshot
}

type PublishUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  draftBefore: AgentDefinitionRowSnapshot
  draftAfter: AgentDefinitionRowSnapshot
  priorPublishedBefore: AgentDefinitionRowSnapshot | null
  priorPublishedAfter: AgentDefinitionRowSnapshot | null
}

type ArchiveUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  includeDraft: boolean
  publishedBefore: AgentDefinitionRowSnapshot
  publishedAfter: AgentDefinitionRowSnapshot
  draftBefore: AgentDefinitionRowSnapshot | null
  draftAfter: AgentDefinitionRowSnapshot | null
}

type DeleteUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  mode: 'draft' | 'archived'
  beforeRows: AgentDefinitionRowSnapshot[]
  afterRows: AgentDefinitionRowSnapshot[]
}

export type CreateAgentDefinitionResult = {
  item: AgentDefinitionRecord
  undo: CreateUndoPayload
}

export type UpdateAgentDefinitionResult = {
  item: AgentDefinitionRecord
  autoCreated: boolean
  undo: UpdateUndoPayload
}

export type PublishAgentDefinitionResult = {
  item: AgentDefinitionRecord
  archivedVersion: number | null
  undo: PublishUndoPayload
}

export type ArchiveAgentDefinitionResult = {
  archivedVersions: number[]
  undo: ArchiveUndoPayload
}

export type DeleteAgentDefinitionResult = {
  deletedIds: string[]
  undo: DeleteUndoPayload
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? new Date(value.getTime()) : new Date(value)
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (value == null) return null
  return toDate(value)
}

function toIso(value: Date | string): string {
  return toDate(value).toISOString()
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  return toIso(value)
}

function sameDate(a: Date | string | null | undefined, b: Date | string | null | undefined): boolean {
  if (a == null && b == null) return true
  if (a == null || b == null) return false
  return toDate(a).getTime() === toDate(b).getTime()
}

function snapshotRow(row: AgentDefinition): AgentDefinitionRowSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    agentId: row.agentId,
    slug: row.slug,
    version: row.version,
    lifecycle: row.lifecycle,
    definitionHash: row.definitionHash,
    label: row.label,
    description: row.description,
    agentType: row.agentType,
    resultKind: row.resultKind,
    instructions: row.instructions,
    tools: Array.isArray(row.tools) ? [...row.tools] : [],
    skills: Array.isArray(row.skills) ? [...row.skills] : [],
    allowedActions: Array.isArray(row.allowedActions) ? [...row.allowedActions] : null,
    facts: Array.isArray(row.facts) ? (structuredClone(row.facts) as AgentFact[]) : null,
    outcomeSchema: structuredClone((row.outcomeSchema ?? {}) as Record<string, unknown>),
    defaultProvider: row.defaultProvider ?? null,
    defaultModel: row.defaultModel ?? null,
    modelSettings: row.modelSettings ? structuredClone(row.modelSettings) : null,
    maxSteps: row.maxSteps ?? null,
    sampleInput: normalizeStoredSampleInput(row.sampleInput),
    requiredFeatures: Array.isArray(row.requiredFeatures) ? [...row.requiredFeatures] : [],
    acceptedMediaTypes:
      Array.isArray(row.acceptedMediaTypes) && row.acceptedMediaTypes.length > 0
        ? ([...row.acceptedMediaTypes] as AiAgentAcceptedMediaType[])
        : null,
    attachmentLimits:
      row.attachmentLimits && typeof row.attachmentLimits === 'object' && Object.keys(row.attachmentLimits).length > 0
        ? ({ ...row.attachmentLimits } as AgentAttachmentLimits)
        : null,
    createdByUserId: row.createdByUserId ?? null,
    publishedByUserId: row.publishedByUserId ?? null,
    publishedAt: toIsoOrNull(row.publishedAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    deletedAt: toIsoOrNull(row.deletedAt),
  }
}

function applySnapshotFields(row: AgentDefinition, snap: AgentDefinitionRowSnapshot): void {
  row.lifecycle = snap.lifecycle
  row.definitionHash = snap.definitionHash
  row.label = snap.label
  row.description = snap.description
  row.agentType = snap.agentType
  row.resultKind = snap.resultKind
  row.instructions = snap.instructions
  row.tools = [...snap.tools]
  row.skills = [...snap.skills]
  row.allowedActions = snap.allowedActions ? [...snap.allowedActions] : null
  row.facts = snap.facts ? (structuredClone(snap.facts) as unknown[]) : null
  row.outcomeSchema = structuredClone(snap.outcomeSchema)
  row.defaultProvider = snap.defaultProvider ?? null
  row.defaultModel = snap.defaultModel ?? null
  row.modelSettings = snap.modelSettings ? structuredClone(snap.modelSettings) : null
  row.maxSteps = snap.maxSteps ?? null
  row.sampleInput = snap.sampleInput ?? null
  row.requiredFeatures = [...snap.requiredFeatures]
  row.acceptedMediaTypes = snap.acceptedMediaTypes ? [...snap.acceptedMediaTypes] : null
  row.attachmentLimits = snap.attachmentLimits ? { ...snap.attachmentLimits } : null
  row.publishedByUserId = snap.publishedByUserId ?? null
  row.publishedAt = toDateOrNull(snap.publishedAt)
  row.deletedAt = toDateOrNull(snap.deletedAt)
}

function assertScopeAuth(ctx: CommandRuntimeContext, tenantId: string, organizationId: string): void {
  if (!ctx.auth) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  if (ctx.auth.tenantId && ctx.auth.tenantId !== tenantId) {
    throw new CrudHttpError(403, { error: 'Agent definition belongs to another tenant' })
  }
  if (ctx.selectedOrganizationId && ctx.selectedOrganizationId !== organizationId) {
    throw new CrudHttpError(403, { error: 'Agent definition belongs to another organization' })
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(organizationId)) {
    throw new CrudHttpError(403, { error: 'Agent definition belongs to another organization' })
  }
}

async function runInWriteTx<T>(
  ctx: CommandRuntimeContext,
  work: (tx: EntityManager) => Promise<T>,
): Promise<T> {
  if (ctx.transactionalEm) {
    return work(ctx.transactionalEm)
  }
  const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
  return baseEm.transactional(work)
}

/**
 * Loads ALL rows (including soft-deleted when `includeDeleted: true`) for
 * `(tenant_id, organization_id, agent_id)` with deterministic
 * `LockMode.PESSIMISTIC_WRITE` + `refresh: true` ordered by `id ASC` to
 * prevent deadlocks and concurrent lifecycle/version races.
 */
async function lockAgentRows(
  tx: EntityManager,
  scope: { tenantId: string; organizationId: string; agentId: string },
  options: { includeDeleted?: boolean } = {},
): Promise<AgentDefinition[]> {
  const where: Record<string, unknown> = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    agentId: scope.agentId,
  }
  if (!options.includeDeleted) {
    where.deletedAt = null
  }
  return tx.find(AgentDefinition, where, {
    lockMode: LockMode.PESSIMISTIC_WRITE,
    refresh: true,
    orderBy: { id: 'asc' },
  })
}

async function lockAgentRowsDecrypted(
  tx: EntityManager,
  scope: { tenantId: string; organizationId: string; agentId: string },
  options: { includeDeleted?: boolean } = {},
): Promise<AgentDefinition[]> {
  const where: Record<string, unknown> = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    agentId: scope.agentId,
  }
  if (!options.includeDeleted) {
    where.deletedAt = null
  }
  return findWithDecryption(
    tx,
    AgentDefinition,
    where,
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
      orderBy: { id: 'asc' },
    },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

async function restoreRowTimestamp(
  tx: EntityManager,
  row: AgentDefinition,
  recordedUpdatedAt: Date | string,
): Promise<void> {
  const exactDate = toDate(recordedUpdatedAt)
  await tx.nativeUpdate(AgentDefinition, { id: row.id }, { updatedAt: exactDate })
  row.updatedAt = exactDate
  tx.getUnitOfWork().merge(row)
}

async function assertReplayAuthorized(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string } | null | undefined,
): Promise<void> {
  if (!scope?.tenantId || !scope?.organizationId) {
    throw new CrudHttpError(400, { error: 'Agent definition replay payload is missing scope' })
  }
  assertScopeAuth(ctx, scope.tenantId, scope.organizationId)
  const em = ctx.transactionalEm
  if (!em) {
    throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })
  }
  const hasAuthor = await callerHasAuthorFeature({
    container: ctx.container,
    auth: ctx.auth,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    transactionalEm: em,
  })
  if (!hasAuthor) {
    throw new CrudHttpError(403, {
      error: 'Missing agent_orchestrator.agents.author permission to replay this action',
      code: 'forbidden',
    })
  }
}

async function assertSnapshotAntiEscalation(
  ctx: CommandRuntimeContext,
  tx: EntityManager,
  snap: AgentDefinitionRowSnapshot,
): Promise<void> {
  await validateAndCompileAgentDefinition({
    container: ctx.container,
    em: tx,
    transactionalEm: tx,
    auth: ctx.auth,
    tenantId: snap.tenantId,
    organizationId: snap.organizationId,
    input: {
      slug: snap.slug,
      agentId: snap.agentId,
      version: snap.version,
      definitionHash: snap.definitionHash,
      label: snap.label,
      description: snap.description,
      agentType: snap.agentType,
      resultKind: snap.resultKind,
      instructions: snap.instructions,
      tools: snap.tools,
      skills: snap.skills,
      allowedActions: snap.allowedActions,
      facts: snap.facts,
      outcomeSchema: snap.outcomeSchema,
      defaultProvider: snap.defaultProvider,
      defaultModel: snap.defaultModel,
      modelSettings: snap.modelSettings,
      maxSteps: snap.maxSteps,
      sampleInput: snap.sampleInput,
      requiredFeatures: snap.requiredFeatures,
      acceptedMediaTypes: snap.acceptedMediaTypes,
      attachmentLimits: snap.attachmentLimits,
    },
  })
}

function rowMatchesSnapshot(row: AgentDefinition | undefined, expected: AgentDefinitionRowSnapshot): boolean {
  if (!row) return false
  return (
    row.lifecycle === expected.lifecycle &&
    sameDate(row.deletedAt, expected.deletedAt) &&
    sameDate(row.updatedAt, expected.updatedAt)
  )
}

function maxVersionOf(rows: readonly AgentDefinition[]): number {
  let max = 0
  for (const row of rows) {
    if (row.version > max) max = row.version
  }
  return max
}

function latestArchivedOf(rows: readonly AgentDefinition[]): AgentDefinition | null {
  let latest: AgentDefinition | null = null
  for (const row of rows) {
    if (row.deletedAt !== null || row.lifecycle !== 'archived') continue
    if (!latest || row.version > latest.version) latest = row
  }
  return latest
}

function readUndoPayloadOrThrow<T>(logEntry: CommandUndoLogEntry, conflictCode: string): T {
  const payload = extractUndoPayload<T>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
  if (!payload) {
    throw new CrudHttpError(409, {
      error: 'Replay payload is missing or corrupted',
      code: conflictCode,
    })
  }
  return payload
}

// ---------------------------------------------------------------------------
// 1. CREATE
// ---------------------------------------------------------------------------

export const createAgentDefinitionCommand: CommandHandler<
  CreateAgentDefinitionCommandInput,
  CreateAgentDefinitionResult
> = {
  id: CREATE_AGENT_DEFINITION_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.author'],
  },
  atomicReplay: true,
  atomicWrite: true,

  async execute(rawInput, ctx) {
    const input = createCommandInputSchema.parse(rawInput)
    assertScopeAuth(ctx, input.tenantId, input.organizationId)

    const agentId = `${CUSTOM_AGENT_ID_PREFIX}${input.slug}`
    const authorUserId = resolveAuthorUserId(ctx.auth)

    const created = await runInWriteTx(ctx, async (tx) => {
      const compiled = await validateAndCompileAgentDefinition({
        container: ctx.container,
        em: tx,
        transactionalEm: tx,
        auth: ctx.auth,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        input: {
          slug: input.slug,
          agentId,
          label: input.label,
          description: input.description,
          agentType: input.agentType,
          resultKind: input.resultKind,
          instructions: input.instructions,
          tools: input.tools,
          skills: input.skills,
          allowedActions: input.allowedActions ?? null,
          facts: input.facts ?? null,
          outcomeSchema: input.outcomeSchema,
          defaultProvider: input.defaultProvider ?? null,
          defaultModel: input.defaultModel ?? null,
          modelSettings: input.modelSettings ?? null,
          maxSteps: input.maxSteps ?? null,
          sampleInput: input.sampleInput ?? null,
          requiredFeatures: input.requiredFeatures,
          acceptedMediaTypes: input.acceptedMediaTypes ?? null,
          attachmentLimits: input.attachmentLimits ?? null,
        },
      })

      const allRows = await lockAgentRows(
        tx,
        { tenantId: input.tenantId, organizationId: input.organizationId, agentId },
        { includeDeleted: true },
      )
      const activeRows = allRows.filter((row) => row.deletedAt === null)
      if (activeRows.length > 0) {
        throw new CrudHttpError(409, {
          error: `Agent definition "${agentId}" already exists in this organization`,
          code: 'agent_definition_slug_exists',
          fieldErrors: { slug: ['An agent with this slug already exists in this organization'] },
        })
      }

      const nextVersion = maxVersionOf(allRows) + 1
      const now = new Date()
      const row = tx.create(AgentDefinition, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        agentId,
        slug: input.slug,
        version: nextVersion,
        lifecycle: 'draft',
        definitionHash: compiled.definitionHash,
        label: input.label,
        description: input.description,
        agentType: compiled.entry.agentType!,
        resultKind: compiled.entry.resultKind as AgentDefinitionResultKind,
        instructions: input.instructions,
        tools: [...compiled.entry.tools],
        skills: [...compiled.entry.skills],
        allowedActions: compiled.narrowedAllowedActions ? [...compiled.narrowedAllowedActions] : null,
        facts: compiled.entry.facts ? [...compiled.entry.facts] : null,
        outcomeSchema: structuredClone(input.outcomeSchema),
        defaultProvider: compiled.entry.defaultProvider ?? null,
        defaultModel: compiled.entry.defaultModel ?? null,
        modelSettings: compiled.entry.modelSettings ? structuredClone(compiled.entry.modelSettings as Record<string, unknown>) : null,
        maxSteps: compiled.entry.loop?.maxSteps ?? null,
        sampleInput: input.sampleInput ?? null,
        requiredFeatures: [...(compiled.entry.requiredFeatures ?? ['agent_orchestrator.agents.run'])],
        acceptedMediaTypes: compiled.entry.acceptedMediaTypes ? [...compiled.entry.acceptedMediaTypes] : null,
        attachmentLimits: compiled.entry.attachmentLimits ? { ...compiled.entry.attachmentLimits } : null,
        createdByUserId: authorUserId,
        publishedByUserId: null,
        publishedAt: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      })
      tx.persist(row)
      try {
        await tx.flush()
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new CrudHttpError(409, {
            error: `Agent definition "${agentId}" already exists in this organization`,
            code: 'agent_definition_slug_exists',
            fieldErrors: { slug: ['An agent with this slug already exists in this organization'] },
          })
        }
        throw err
      }

      const snap = snapshotRow(row)
      const item = serializeAgentDefinitionRecord(row)
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

      await scheduleAgentRegistryInvalidation(tx, resolveAgentRegistry(ctx.container), scope, agentId)
      await deferAfterTransactionCommit(tx, async () => {
        await emitAgentOrchestratorEvent('agent_orchestrator.agent_definition.created', {
          id: row.id,
          agentId,
          version: row.version,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      })

      return {
        item,
        undo: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId,
          createdDraftId: row.id,
          after: snap,
        },
      }
    })

    return created
  },

  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    const afterSnap = result.undo.after
    const undo = result.undo
    return {
      actionLabel: translate('agent_orchestrator.audit.agentDefinition.create', 'Create UI agent draft'),
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: result.undo.createdDraftId,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotBefore: null,
      snapshotAfter: afterSnap,
      payload: { undo },
    }
  },

  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<CreateUndoPayload>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
    await assertReplayAuthorized(ctx, payload)
  },

  async undo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<CreateUndoPayload>(logEntry, 'agent_definition_undo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )
    const target = rows.find((row) => row.id === payload.createdDraftId)
    if (!rowMatchesSnapshot(target, payload.after)) {
      throw new CrudHttpError(409, {
        error: 'Agent definition changed after creation and cannot be undone',
        code: 'agent_definition_undo_conflict',
      })
    }

    target!.deletedAt = new Date()
    await tx.flush()
    await restoreRowTimestamp(tx, target!, payload.after.updatedAt)

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )
  },

  async redo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<CreateUndoPayload>(logEntry, 'agent_definition_redo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    await assertSnapshotAntiEscalation(ctx, tx, payload.after)

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )
    const target = rows.find((row) => row.id === payload.createdDraftId)
    const activeOthers = rows.filter((row) => row.id !== payload.createdDraftId && row.deletedAt === null)
    if (
      !target ||
      target.deletedAt === null ||
      target.lifecycle !== 'draft' ||
      !sameDate(target.updatedAt, payload.after.updatedAt) ||
      activeOthers.length > 0
    ) {
      throw new CrudHttpError(409, {
        error: 'Agent definition state changed and creation cannot be redone',
        code: 'agent_definition_redo_conflict',
      })
    }

    applySnapshotFields(target, payload.after)
    target.deletedAt = null
    await tx.flush()
    await restoreRowTimestamp(tx, target, payload.after.updatedAt)

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )

    return {
      item: serializeAgentDefinitionRecord(target),
      undo: {
        ...payload,
        after: snapshotRow(target),
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 2. UPDATE (in-place draft update OR auto-create Draft vN+1)
// ---------------------------------------------------------------------------

export const updateAgentDefinitionCommand: CommandHandler<
  UpdateAgentDefinitionCommandInput,
  UpdateAgentDefinitionResult
> = {
  id: UPDATE_AGENT_DEFINITION_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.author'],
  },
  atomicReplay: true,
  atomicWrite: true,

  async execute(rawInput, ctx) {
    const input = updateCommandInputSchema.parse(rawInput)
    assertScopeAuth(ctx, input.tenantId, input.organizationId)
    const authorUserId = resolveAuthorUserId(ctx.auth)

    return runInWriteTx(ctx, async (tx) => {
      const allRows = await lockAgentRowsDecrypted(
        tx,
        { tenantId: input.tenantId, organizationId: input.organizationId, agentId: input.agentId },
        { includeDeleted: true },
      )
      const activeRows = allRows.filter((row) => row.deletedAt === null)
      if (activeRows.length === 0) {
        throw new CrudHttpError(404, { error: 'Agent definition not found' })
      }

      const existingDraft = activeRows.find((row) => row.lifecycle === 'draft') ?? null
      const existingPublished = activeRows.find((row) => row.lifecycle === 'published') ?? null
      const latestArchived = latestArchivedOf(activeRows)
      const lockTarget = existingDraft ?? existingPublished ?? latestArchived
      if (!lockTarget) {
        throw new CrudHttpError(404, { error: 'Agent definition not found' })
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
        resourceId: lockTarget.id,
        current: lockTarget.updatedAt,
        request: ctx.request ?? null,
      })

      const compiled = await validateAndCompileAgentDefinition({
        container: ctx.container,
        em: tx,
        transactionalEm: tx,
        auth: ctx.auth,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        input: {
          slug: lockTarget.slug,
          agentId: input.agentId,
          label: input.label,
          description: input.description,
          agentType: input.agentType,
          resultKind: input.resultKind,
          instructions: input.instructions,
          tools: input.tools,
          skills: input.skills,
          allowedActions: input.allowedActions ?? null,
          facts: input.facts ?? null,
          outcomeSchema: input.outcomeSchema,
          defaultProvider: input.defaultProvider ?? null,
          defaultModel: input.defaultModel ?? null,
          modelSettings: input.modelSettings ?? null,
          maxSteps: input.maxSteps ?? null,
          sampleInput: input.sampleInput ?? null,
          requiredFeatures: input.requiredFeatures,
          acceptedMediaTypes: input.acceptedMediaTypes ?? null,
          attachmentLimits: input.attachmentLimits ?? null,
        },
      })

      let targetRow: AgentDefinition
      let beforeSnap: AgentDefinitionRowSnapshot | null = null
      let wasAutoCreated = false

      if (existingDraft) {
        beforeSnap = snapshotRow(existingDraft)
        existingDraft.definitionHash = compiled.definitionHash
        existingDraft.label = input.label
        existingDraft.description = input.description
        existingDraft.agentType = compiled.entry.agentType!
        existingDraft.resultKind = compiled.entry.resultKind as AgentDefinitionResultKind
        existingDraft.instructions = input.instructions
        existingDraft.tools = [...compiled.entry.tools]
        existingDraft.skills = [...compiled.entry.skills]
        existingDraft.allowedActions = compiled.narrowedAllowedActions ? [...compiled.narrowedAllowedActions] : null
        existingDraft.facts = compiled.entry.facts ? [...compiled.entry.facts] : null
        existingDraft.outcomeSchema = structuredClone(input.outcomeSchema)
        existingDraft.defaultProvider = compiled.entry.defaultProvider ?? null
        existingDraft.defaultModel = compiled.entry.defaultModel ?? null
        existingDraft.modelSettings = compiled.entry.modelSettings
          ? structuredClone(compiled.entry.modelSettings as Record<string, unknown>)
          : null
        existingDraft.maxSteps = compiled.entry.loop?.maxSteps ?? null
        existingDraft.sampleInput = input.sampleInput ?? null
        existingDraft.requiredFeatures = [...(compiled.entry.requiredFeatures ?? ['agent_orchestrator.agents.run'])]
        existingDraft.acceptedMediaTypes = compiled.entry.acceptedMediaTypes ? [...compiled.entry.acceptedMediaTypes] : null
        existingDraft.attachmentLimits = compiled.entry.attachmentLimits ? { ...compiled.entry.attachmentLimits } : null
        await tx.flush()
        targetRow = existingDraft
      } else {
        wasAutoCreated = true
        const nextVersion = maxVersionOf(allRows) + 1
        const now = new Date()
        const createdDraft = tx.create(AgentDefinition, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId: input.agentId,
          slug: lockTarget.slug,
          version: nextVersion,
          lifecycle: 'draft',
          definitionHash: compiled.definitionHash,
          label: input.label,
          description: input.description,
          agentType: compiled.entry.agentType!,
          resultKind: compiled.entry.resultKind as AgentDefinitionResultKind,
          instructions: input.instructions,
          tools: [...compiled.entry.tools],
          skills: [...compiled.entry.skills],
          allowedActions: compiled.narrowedAllowedActions ? [...compiled.narrowedAllowedActions] : null,
          facts: compiled.entry.facts ? [...compiled.entry.facts] : null,
          outcomeSchema: structuredClone(input.outcomeSchema),
          defaultProvider: compiled.entry.defaultProvider ?? null,
          defaultModel: compiled.entry.defaultModel ?? null,
          modelSettings: compiled.entry.modelSettings
            ? structuredClone(compiled.entry.modelSettings as Record<string, unknown>)
            : null,
          maxSteps: compiled.entry.loop?.maxSteps ?? null,
          sampleInput: input.sampleInput ?? null,
          requiredFeatures: [...(compiled.entry.requiredFeatures ?? ['agent_orchestrator.agents.run'])],
          acceptedMediaTypes: compiled.entry.acceptedMediaTypes ? [...compiled.entry.acceptedMediaTypes] : null,
          attachmentLimits: compiled.entry.attachmentLimits ? { ...compiled.entry.attachmentLimits } : null,
          createdByUserId: authorUserId,
          publishedByUserId: null,
          publishedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        })
        tx.persist(createdDraft)
        try {
          await tx.flush()
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new CrudHttpError(409, {
              error: 'A concurrent draft was already created for this agent',
              code: 'agent_definition_draft_conflict',
            })
          }
          throw err
        }
        targetRow = createdDraft
      }

      const afterSnap = snapshotRow(targetRow)
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

      await scheduleAgentRegistryInvalidation(tx, resolveAgentRegistry(ctx.container), scope, input.agentId)
      await deferAfterTransactionCommit(tx, async () => {
        await emitAgentOrchestratorEvent('agent_orchestrator.agent_definition.updated', {
          id: targetRow.id,
          agentId: input.agentId,
          version: targetRow.version,
          autoCreated: wasAutoCreated,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      })

      return {
        item: serializeAgentDefinitionRecord(targetRow),
        autoCreated: wasAutoCreated,
        undo: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId: input.agentId,
          wasAutoCreated,
          createdDraftId: wasAutoCreated ? targetRow.id : null,
          before: beforeSnap,
          after: afterSnap,
        },
      }
    })
  },

  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    const afterSnap = result.undo.after
    const undo = result.undo
    return {
      actionLabel: translate('agent_orchestrator.audit.agentDefinition.update', 'Update UI agent draft'),
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: afterSnap.id,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotBefore: result.undo.before,
      snapshotAfter: afterSnap,
      payload: { undo },
    }
  },

  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<UpdateUndoPayload>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
    await assertReplayAuthorized(ctx, payload)
  },

  async undo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<UpdateUndoPayload>(logEntry, 'agent_definition_undo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    if (payload.wasAutoCreated) {
      const createdId = payload.createdDraftId ?? payload.after.id
      const target = rows.find((row) => row.id === createdId)
      if (!rowMatchesSnapshot(target, payload.after)) {
        throw new CrudHttpError(409, {
          error: 'Auto-created draft changed and cannot be undone',
          code: 'agent_definition_undo_conflict',
        })
      }
      target!.deletedAt = new Date()
      await tx.flush()
      await restoreRowTimestamp(tx, target!, payload.after.updatedAt)
    } else {
      if (!payload.before) {
        throw new CrudHttpError(409, {
          error: 'Missing prior draft snapshot for undo',
          code: 'agent_definition_undo_conflict',
        })
      }
      const target = rows.find((row) => row.id === payload.after.id)
      if (!rowMatchesSnapshot(target, payload.after)) {
        throw new CrudHttpError(409, {
          error: 'Draft changed after this update and cannot be undone',
          code: 'agent_definition_undo_conflict',
        })
      }
      await assertSnapshotAntiEscalation(ctx, tx, payload.before)
      applySnapshotFields(target!, payload.before)
      await tx.flush()
      await restoreRowTimestamp(tx, target!, payload.before.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )
  },

  async redo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<UpdateUndoPayload>(logEntry, 'agent_definition_redo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    await assertSnapshotAntiEscalation(ctx, tx, payload.after)

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    const target = rows.find((row) => row.id === payload.after.id)
    if (payload.wasAutoCreated) {
      const otherActiveDraft = rows.find(
        (row) => row.id !== payload.after.id && row.lifecycle === 'draft' && row.deletedAt === null,
      )
      if (
        !target ||
        target.deletedAt === null ||
        target.lifecycle !== 'draft' ||
        !sameDate(target.updatedAt, payload.after.updatedAt) ||
        otherActiveDraft
      ) {
        throw new CrudHttpError(409, {
          error: 'Draft slot is occupied or changed; auto-created draft cannot be redone',
          code: 'agent_definition_redo_conflict',
        })
      }
      applySnapshotFields(target, payload.after)
      target.deletedAt = null
      await tx.flush()
      await restoreRowTimestamp(tx, target, payload.after.updatedAt)
    } else {
      if (!payload.before || !rowMatchesSnapshot(target, payload.before)) {
        throw new CrudHttpError(409, {
          error: 'Draft changed since undo and cannot be redone',
          code: 'agent_definition_redo_conflict',
        })
      }
      applySnapshotFields(target!, payload.after)
      await tx.flush()
      await restoreRowTimestamp(tx, target!, payload.after.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )

    return {
      item: serializeAgentDefinitionRecord(target!),
      autoCreated: payload.wasAutoCreated,
      undo: {
        ...payload,
        after: snapshotRow(target!),
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 3. PUBLISH (archive-before-promote inside single locked transaction)
// ---------------------------------------------------------------------------

export const publishAgentDefinitionCommand: CommandHandler<
  PublishAgentDefinitionCommandInput,
  PublishAgentDefinitionResult
> = {
  id: PUBLISH_AGENT_DEFINITION_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.author'],
  },
  atomicReplay: true,
  atomicWrite: true,

  async execute(rawInput, ctx) {
    const input = publishCommandInputSchema.parse(rawInput)
    assertScopeAuth(ctx, input.tenantId, input.organizationId)
    const authorUserId = resolveAuthorUserId(ctx.auth)

    return runInWriteTx(ctx, async (tx) => {
      const activeRows = await lockAgentRowsDecrypted(
        tx,
        { tenantId: input.tenantId, organizationId: input.organizationId, agentId: input.agentId },
        { includeDeleted: false },
      )
      if (activeRows.length === 0) {
        throw new CrudHttpError(404, { error: 'Agent definition not found' })
      }

      const draftRow = activeRows.find((row) => row.lifecycle === 'draft') ?? null
      if (!draftRow) {
        throw new CrudHttpError(409, {
          error: 'No active draft exists to publish for this agent',
          code: 'agent_definition_no_draft',
        })
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
        resourceId: draftRow.id,
        current: draftRow.updatedAt,
        request: ctx.request ?? null,
      })

      const compiled = await validateAndCompileAgentDefinition({
        container: ctx.container,
        em: tx,
        transactionalEm: tx,
        auth: ctx.auth,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        input: {
          slug: draftRow.slug,
          agentId: draftRow.agentId,
          version: draftRow.version,
          label: draftRow.label,
          description: draftRow.description,
          agentType: draftRow.agentType,
          resultKind: draftRow.resultKind,
          instructions: draftRow.instructions,
          tools: Array.isArray(draftRow.tools) ? draftRow.tools : [],
          skills: Array.isArray(draftRow.skills) ? draftRow.skills : [],
          allowedActions: Array.isArray(draftRow.allowedActions) ? draftRow.allowedActions : null,
          facts: Array.isArray(draftRow.facts) ? draftRow.facts : null,
          outcomeSchema: (draftRow.outcomeSchema ?? {}) as Record<string, unknown>,
          defaultProvider: draftRow.defaultProvider ?? null,
          defaultModel: draftRow.defaultModel ?? null,
          modelSettings: draftRow.modelSettings ?? null,
          maxSteps: draftRow.maxSteps ?? null,
          sampleInput: normalizeStoredSampleInput(draftRow.sampleInput),
          requiredFeatures: Array.isArray(draftRow.requiredFeatures) ? draftRow.requiredFeatures : [],
          acceptedMediaTypes: Array.isArray(draftRow.acceptedMediaTypes) ? draftRow.acceptedMediaTypes : null,
          attachmentLimits: draftRow.attachmentLimits ?? null,
        },
      })

      const priorPublished = activeRows.find((row) => row.lifecycle === 'published') ?? null
      const draftBefore = snapshotRow(draftRow)
      const priorPublishedBefore = priorPublished ? snapshotRow(priorPublished) : null
      let archivedVersion: number | null = null

      // Archive prior published row FIRST so partial unique index `agent_definitions_one_published_uq` is cleared.
      if (priorPublished) {
        archivedVersion = priorPublished.version
        priorPublished.lifecycle = 'archived'
        await tx.flush()
      }

      const now = new Date()
      draftRow.lifecycle = 'published'
      draftRow.definitionHash = compiled.definitionHash
      draftRow.publishedAt = now
      draftRow.publishedByUserId = authorUserId
      await tx.flush()

      const draftAfter = snapshotRow(draftRow)
      const priorPublishedAfter = priorPublished ? snapshotRow(priorPublished) : null
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

      await scheduleAgentRegistryInvalidation(tx, resolveAgentRegistry(ctx.container), scope, input.agentId)
      await deferAfterTransactionCommit(tx, async () => {
        await emitAgentOrchestratorEvent('agent_orchestrator.agent_definition.published', {
          id: draftRow.id,
          agentId: input.agentId,
          version: draftRow.version,
          archivedVersion,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      })

      return {
        item: serializeAgentDefinitionRecord(draftRow),
        archivedVersion,
        undo: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId: input.agentId,
          draftBefore,
          draftAfter,
          priorPublishedBefore,
          priorPublishedAfter,
        },
      }
    })
  },

  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    const undo = result.undo
    return {
      actionLabel: translate('agent_orchestrator.audit.agentDefinition.publish', 'Publish UI agent definition'),
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: undo.draftAfter.id,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotBefore: {
        draft: result.undo.draftBefore,
        priorPublished: result.undo.priorPublishedBefore,
      },
      snapshotAfter: {
        published: undo.draftAfter,
        archivedPrior: undo.priorPublishedAfter,
      },
      payload: { undo },
    }
  },

  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<PublishUndoPayload>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
    await assertReplayAuthorized(ctx, payload)
  },

  async undo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<PublishUndoPayload>(logEntry, 'agent_definition_undo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    if (payload.priorPublishedBefore) {
      await assertSnapshotAntiEscalation(ctx, tx, payload.priorPublishedBefore)
    }

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    const promotedRow = rows.find((row) => row.id === payload.draftAfter.id)
    const priorRow = payload.priorPublishedAfter
      ? rows.find((row) => row.id === payload.priorPublishedAfter!.id)
      : undefined
    const conflictingDraft = rows.find(
      (row) => row.id !== payload.draftAfter.id && row.lifecycle === 'draft' && row.deletedAt === null,
    )

    if (
      !rowMatchesSnapshot(promotedRow, payload.draftAfter) ||
      (payload.priorPublishedAfter && !rowMatchesSnapshot(priorRow, payload.priorPublishedAfter)) ||
      conflictingDraft
    ) {
      throw new CrudHttpError(409, {
        error: 'Agent definition state moved on after publish and cannot be undone',
        code: 'agent_definition_undo_conflict',
      })
    }

    // Revert newly published row -> draft FIRST so published slot is cleared before restoring priorPublished.
    applySnapshotFields(promotedRow!, payload.draftBefore)
    await tx.flush()
    await restoreRowTimestamp(tx, promotedRow!, payload.draftBefore.updatedAt)

    if (priorRow && payload.priorPublishedBefore) {
      applySnapshotFields(priorRow, payload.priorPublishedBefore)
      await tx.flush()
      await restoreRowTimestamp(tx, priorRow, payload.priorPublishedBefore.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )
  },

  async redo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<PublishUndoPayload>(logEntry, 'agent_definition_redo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    await assertSnapshotAntiEscalation(ctx, tx, payload.draftAfter)

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    const draftRow = rows.find((row) => row.id === payload.draftBefore.id)
    const priorRow = payload.priorPublishedBefore
      ? rows.find((row) => row.id === payload.priorPublishedBefore!.id)
      : undefined
    const unexpectedPublished = rows.find(
      (row) =>
        row.lifecycle === 'published' &&
        row.deletedAt === null &&
        row.id !== payload.priorPublishedBefore?.id,
    )

    if (
      !rowMatchesSnapshot(draftRow, payload.draftBefore) ||
      (payload.priorPublishedBefore && !rowMatchesSnapshot(priorRow, payload.priorPublishedBefore)) ||
      unexpectedPublished
    ) {
      throw new CrudHttpError(409, {
        error: 'Agent definition state changed since undo and publish cannot be redone',
        code: 'agent_definition_redo_conflict',
      })
    }

    if (priorRow && payload.priorPublishedAfter) {
      applySnapshotFields(priorRow, payload.priorPublishedAfter)
      await tx.flush()
      await restoreRowTimestamp(tx, priorRow, payload.priorPublishedAfter.updatedAt)
    }

    applySnapshotFields(draftRow!, payload.draftAfter)
    await tx.flush()
    await restoreRowTimestamp(tx, draftRow!, payload.draftAfter.updatedAt)

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )

    return {
      item: serializeAgentDefinitionRecord(draftRow!),
      archivedVersion: priorRow ? priorRow.version : null,
      undo: {
        ...payload,
        draftAfter: snapshotRow(draftRow!),
        priorPublishedAfter: priorRow ? snapshotRow(priorRow) : null,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 4. ARCHIVE
// ---------------------------------------------------------------------------

export const archiveAgentDefinitionCommand: CommandHandler<
  ArchiveAgentDefinitionCommandInput,
  ArchiveAgentDefinitionResult
> = {
  id: ARCHIVE_AGENT_DEFINITION_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.author'],
  },
  atomicReplay: true,
  atomicWrite: true,

  async execute(rawInput, ctx) {
    const input = archiveCommandInputSchema.parse(rawInput)
    assertScopeAuth(ctx, input.tenantId, input.organizationId)

    return runInWriteTx(ctx, async (tx) => {
      const activeRows = await lockAgentRowsDecrypted(
        tx,
        { tenantId: input.tenantId, organizationId: input.organizationId, agentId: input.agentId },
        { includeDeleted: false },
      )
      if (activeRows.length === 0) {
        throw new CrudHttpError(404, { error: 'Agent definition not found' })
      }

      const publishedRow = activeRows.find((row) => row.lifecycle === 'published') ?? null
      const draftRow = activeRows.find((row) => row.lifecycle === 'draft') ?? null
      if (!publishedRow) {
        if (draftRow) {
          throw new CrudHttpError(409, {
            error: 'No published version exists to archive; delete the draft instead',
            code: 'agent_definition_no_published_version',
          })
        }
        throw new CrudHttpError(409, {
          error: 'Agent definition is already archived',
          code: 'agent_definition_already_archived',
        })
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
        resourceId: publishedRow.id,
        current: publishedRow.updatedAt,
        request: ctx.request ?? null,
      })

      const publishedBefore = snapshotRow(publishedRow)
      const draftBefore = input.includeDraft && draftRow ? snapshotRow(draftRow) : null

      publishedRow.lifecycle = 'archived'
      const archivedVersions = [publishedRow.version]

      if (input.includeDraft && draftRow) {
        draftRow.lifecycle = 'archived'
        archivedVersions.push(draftRow.version)
      }

      await tx.flush()

      const publishedAfter = snapshotRow(publishedRow)
      const draftAfter = input.includeDraft && draftRow ? snapshotRow(draftRow) : null
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

      await scheduleAgentRegistryInvalidation(tx, resolveAgentRegistry(ctx.container), scope, input.agentId)
      await deferAfterTransactionCommit(tx, async () => {
        await emitAgentOrchestratorEvent('agent_orchestrator.agent_definition.archived', {
          id: publishedRow.id,
          agentId: input.agentId,
          archivedVersions,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      })

      return {
        archivedVersions,
        undo: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId: input.agentId,
          includeDraft: input.includeDraft,
          publishedBefore,
          publishedAfter,
          draftBefore,
          draftAfter,
        },
      }
    })
  },

  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    const undo = result.undo
    return {
      actionLabel: translate('agent_orchestrator.audit.agentDefinition.archive', 'Archive UI agent definition'),
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: undo.publishedAfter.id,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotBefore: {
        published: result.undo.publishedBefore,
        draft: result.undo.draftBefore,
      },
      snapshotAfter: {
        archivedPublished: undo.publishedAfter,
        archivedDraft: undo.draftAfter,
      },
      payload: { undo },
    }
  },

  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<ArchiveUndoPayload>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
    await assertReplayAuthorized(ctx, payload)
  },

  async undo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<ArchiveUndoPayload>(logEntry, 'agent_definition_undo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    await assertSnapshotAntiEscalation(ctx, tx, payload.publishedBefore)
    if (payload.draftBefore) {
      await assertSnapshotAntiEscalation(ctx, tx, payload.draftBefore)
    }

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    const publishedRow = rows.find((row) => row.id === payload.publishedAfter.id)
    const draftRow = payload.draftAfter ? rows.find((row) => row.id === payload.draftAfter!.id) : undefined
    const conflictingPublished = rows.find(
      (row) => row.id !== payload.publishedAfter.id && row.lifecycle === 'published' && row.deletedAt === null,
    )
    const conflictingDraft = payload.draftBefore
      ? rows.find((row) => row.id !== payload.draftAfter?.id && row.lifecycle === 'draft' && row.deletedAt === null)
      : undefined

    if (
      !rowMatchesSnapshot(publishedRow, payload.publishedAfter) ||
      (payload.draftAfter && !rowMatchesSnapshot(draftRow, payload.draftAfter)) ||
      conflictingPublished ||
      conflictingDraft
    ) {
      throw new CrudHttpError(409, {
        error: 'Agent definition state changed after archive and cannot be undone',
        code: 'agent_definition_undo_conflict',
      })
    }

    applySnapshotFields(publishedRow!, payload.publishedBefore)
    if (draftRow && payload.draftBefore) {
      applySnapshotFields(draftRow, payload.draftBefore)
    }
    await tx.flush()
    await restoreRowTimestamp(tx, publishedRow!, payload.publishedBefore.updatedAt)
    if (draftRow && payload.draftBefore) {
      await restoreRowTimestamp(tx, draftRow, payload.draftBefore.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )
  },

  async redo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<ArchiveUndoPayload>(logEntry, 'agent_definition_redo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )

    const publishedRow = rows.find((row) => row.id === payload.publishedBefore.id)
    const draftRow = payload.draftBefore ? rows.find((row) => row.id === payload.draftBefore!.id) : undefined

    if (
      !rowMatchesSnapshot(publishedRow, payload.publishedBefore) ||
      (payload.draftBefore && !rowMatchesSnapshot(draftRow, payload.draftBefore))
    ) {
      throw new CrudHttpError(409, {
        error: 'Agent definition state changed since undo and archive cannot be redone',
        code: 'agent_definition_redo_conflict',
      })
    }

    applySnapshotFields(publishedRow!, payload.publishedAfter)
    const archivedVersions = [publishedRow!.version]
    if (draftRow && payload.draftAfter) {
      applySnapshotFields(draftRow, payload.draftAfter)
      archivedVersions.push(draftRow.version)
    }
    await tx.flush()
    await restoreRowTimestamp(tx, publishedRow!, payload.publishedAfter.updatedAt)
    if (draftRow && payload.draftAfter) {
      await restoreRowTimestamp(tx, draftRow, payload.draftAfter.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )

    return {
      archivedVersions,
      undo: {
        ...payload,
        publishedAfter: snapshotRow(publishedRow!),
        draftAfter: draftRow ? snapshotRow(draftRow) : null,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 5. DELETE (soft-delete active draft OR all archived rows)
// ---------------------------------------------------------------------------

export const deleteAgentDefinitionCommand: CommandHandler<
  DeleteAgentDefinitionCommandInput,
  DeleteAgentDefinitionResult
> = {
  id: DELETE_AGENT_DEFINITION_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.author'],
  },
  atomicReplay: true,
  atomicWrite: true,

  async execute(rawInput, ctx) {
    const input = deleteCommandInputSchema.parse(rawInput)
    assertScopeAuth(ctx, input.tenantId, input.organizationId)

    return runInWriteTx(ctx, async (tx) => {
      const activeRows = await lockAgentRowsDecrypted(
        tx,
        { tenantId: input.tenantId, organizationId: input.organizationId, agentId: input.agentId },
        { includeDeleted: false },
      )
      if (activeRows.length === 0) {
        throw new CrudHttpError(404, { error: 'Agent definition not found' })
      }

      const draftRow = activeRows.find((row) => row.lifecycle === 'draft') ?? null
      const publishedRow = activeRows.find((row) => row.lifecycle === 'published') ?? null

      let mode: 'draft' | 'archived'
      let targetRows: AgentDefinition[]
      let lockTarget: AgentDefinition

      if (draftRow) {
        mode = 'draft'
        targetRows = [draftRow]
        lockTarget = draftRow
      } else if (publishedRow) {
        throw new CrudHttpError(409, {
          error: 'Archive the published version before deleting this agent definition',
          code: 'agent_definition_published_cannot_delete',
        })
      } else {
        mode = 'archived'
        targetRows = activeRows.filter((row) => row.lifecycle === 'archived')
        const latest = latestArchivedOf(targetRows)
        if (!latest) {
          throw new CrudHttpError(404, { error: 'Agent definition not found' })
        }
        lockTarget = latest
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
        resourceId: lockTarget.id,
        current: lockTarget.updatedAt,
        request: ctx.request ?? null,
      })

      const beforeRows = targetRows.map(snapshotRow)
      const now = new Date()
      for (const row of targetRows) {
        row.deletedAt = now
      }
      await tx.flush()

      const afterRows = targetRows.map(snapshotRow)
      const deletedIds = targetRows.map((row) => row.id)
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

      await scheduleAgentRegistryInvalidation(tx, resolveAgentRegistry(ctx.container), scope, input.agentId)
      await deferAfterTransactionCommit(tx, async () => {
        await emitAgentOrchestratorEvent('agent_orchestrator.agent_definition.deleted', {
          agentId: input.agentId,
          deletedIds,
          mode,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      })

      return {
        deletedIds,
        undo: {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          agentId: input.agentId,
          mode,
          beforeRows,
          afterRows,
        },
      }
    })
  },

  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    const undo = result.undo
    return {
      actionLabel: translate('agent_orchestrator.audit.agentDefinition.delete', 'Delete UI agent definition'),
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: result.deletedIds[0] ?? result.undo.agentId,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotBefore: { rows: result.undo.beforeRows },
      snapshotAfter: { rows: undo.afterRows },
      payload: { undo },
    }
  },

  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<DeleteUndoPayload>(logEntry, { dateFields: [...UNDO_DATE_FIELDS] })
    await assertReplayAuthorized(ctx, payload)
  },

  async undo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<DeleteUndoPayload>(logEntry, 'agent_definition_undo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    if (payload.mode === 'draft' && payload.beforeRows[0]) {
      await assertSnapshotAntiEscalation(ctx, tx, payload.beforeRows[0])
    }

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )
    const rowById = new Map(rows.map((row) => [row.id, row]))

    if (payload.mode === 'draft') {
      const targetId = payload.afterRows[0]?.id
      const conflictingDraft = rows.find(
        (row) => row.id !== targetId && row.lifecycle === 'draft' && row.deletedAt === null,
      )
      if (conflictingDraft) {
        throw new CrudHttpError(409, {
          error: 'Another active draft occupies the draft slot; deletion cannot be undone',
          code: 'agent_definition_undo_conflict',
        })
      }
    } else if (payload.mode === 'archived') {
      const afterIds = new Set(payload.afterRows.map((row) => row.id))
      const activeOthers = rows.filter((row) => !afterIds.has(row.id) && row.deletedAt === null)
      if (activeOthers.length > 0) {
        throw new CrudHttpError(409, {
          error: 'Active versions exist for this agent slug; archived deletion cannot be undone',
          code: 'agent_definition_undo_conflict',
        })
      }
    }

    for (const expectedAfter of payload.afterRows) {
      const row = rowById.get(expectedAfter.id)
      if (!rowMatchesSnapshot(row, expectedAfter)) {
        throw new CrudHttpError(409, {
          error: 'Deleted agent definition row was modified and cannot be undone',
          code: 'agent_definition_undo_conflict',
        })
      }
    }

    for (const beforeSnap of payload.beforeRows) {
      const row = rowById.get(beforeSnap.id)!
      applySnapshotFields(row, beforeSnap)
      row.deletedAt = null
    }
    await tx.flush()

    for (const beforeSnap of payload.beforeRows) {
      const row = rowById.get(beforeSnap.id)!
      await restoreRowTimestamp(tx, row, beforeSnap.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )
  },

  async redo({ ctx, logEntry }) {
    const payload = readUndoPayloadOrThrow<DeleteUndoPayload>(logEntry, 'agent_definition_redo_conflict')
    const tx = ctx.transactionalEm
    if (!tx) throw new CrudHttpError(500, { error: '[internal] atomicReplay requires transactionalEm' })

    const rows = await lockAgentRows(
      tx,
      { tenantId: payload.tenantId, organizationId: payload.organizationId, agentId: payload.agentId },
      { includeDeleted: true },
    )
    const rowById = new Map(rows.map((row) => [row.id, row]))

    if (payload.mode === 'archived') {
      const activeNonArchived = rows.find(
        (row) => row.deletedAt === null && (row.lifecycle === 'draft' || row.lifecycle === 'published'),
      )
      if (activeNonArchived) {
        throw new CrudHttpError(409, {
          error: 'Active draft or published versions exist; archived deletion cannot be redone',
          code: 'agent_definition_redo_conflict',
        })
      }
    }

    for (const expectedBefore of payload.beforeRows) {
      const row = rowById.get(expectedBefore.id)
      if (!rowMatchesSnapshot(row, expectedBefore)) {
        throw new CrudHttpError(409, {
          error: 'Agent definition row changed since undo and deletion cannot be redone',
          code: 'agent_definition_redo_conflict',
        })
      }
    }

    for (const afterSnap of payload.afterRows) {
      const row = rowById.get(afterSnap.id)!
      applySnapshotFields(row, afterSnap)
    }
    await tx.flush()

    for (const afterSnap of payload.afterRows) {
      const row = rowById.get(afterSnap.id)!
      await restoreRowTimestamp(tx, row, afterSnap.updatedAt)
    }

    await scheduleAgentRegistryInvalidation(
      tx,
      resolveAgentRegistry(ctx.container),
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      payload.agentId,
    )

    return {
      deletedIds: payload.afterRows.map((r) => r.id),
      undo: {
        ...payload,
        afterRows: payload.afterRows.map((r) => snapshotRow(rowById.get(r.id)!)),
      },
    }
  },
}

registerCommand(createAgentDefinitionCommand)
registerCommand(updateAgentDefinitionCommand)
registerCommand(publishAgentDefinitionCommand)
registerCommand(archiveAgentDefinitionCommand)
registerCommand(deleteAgentDefinitionCommand)
