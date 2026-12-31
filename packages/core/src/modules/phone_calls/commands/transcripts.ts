import { createHash, randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { ensureEncryptionMapFields, invalidateEncryptionMapScopes } from '@open-mercato/shared/lib/encryption/maps'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'
import type { PhoneCallTranscriptSegment } from '@open-mercato/shared/modules/phone_calls/types'
import { PhoneCall, PhoneCallTranscriptVersion } from '../data/entities'
import { defaultEncryptionMaps } from '../encryption'
import {
  eraseTranscriptsSchema,
  recordTranscriptSchema,
  type EraseTranscriptsInput,
  type RecordTranscriptInput,
  type TranscriptSegmentInput,
} from '../data/validators'
import { reportError } from '@open-mercato/telemetry'
import { emitPhoneCallsEvent } from '../events'

export const PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID = 'phone_calls.transcript.record'
export const PHONE_CALLS_TRANSCRIPT_ERASE_COMMAND_ID = 'phone_calls.transcript.erase'
export const PHONE_CALL_TRANSCRIPT_RESOURCE_KIND = 'phone_calls.phone_call_transcript'

const PHONE_CALL_CACHE_ALIASES = [PhoneCall.name]

export type RecordTranscriptResult = {
  versionId: string
  version: number
  created: boolean
  previousActiveVersionId: string | null
}
export type EraseTranscriptsResult = { phoneCallId: string; versionCount: number }

export type TranscriptRecordUndoSnapshot = {
  phoneCallId: string
  versionId: string
  version: number
  previousActiveVersionId: string | null
  tenantId: string
  organizationId: string
}

type ScopeIds = { tenantId: string; organizationId: string }

export function normalizeTranscriptSegments(segments: TranscriptSegmentInput[]): PhoneCallTranscriptSegment[] {
  return segments.map((segment) => ({
    role: segment.role,
    speaker: segment.speaker ?? null,
    startSec: segment.startSec,
    endSec: segment.endSec ?? null,
    text: segment.text,
  }))
}

export function computeTranscriptContentHash(segments: PhoneCallTranscriptSegment[]): string {
  const canonical = segments.map((segment) => [
    segment.role,
    segment.speaker ?? null,
    segment.startSec,
    segment.endSec ?? null,
    segment.text,
  ])
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function buildTranscriptText(segments: PhoneCallTranscriptSegment[]): string {
  return segments
    .map((segment) => segment.text.trim())
    .filter((text) => text.length > 0)
    .join('\n')
}

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function lockScopedCall(em: EntityManager, phoneCallId: string, scope: ScopeIds): Promise<PhoneCall | null> {
  return findOneWithDecryption(
    em,
    PhoneCall,
    { id: phoneCallId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
}

const TRANSCRIPT_ENTITY_ID = 'phone_calls:phone_call_transcript_version'
const PHONE_CALL_ENTITY_ID = 'phone_calls:phone_call'
const REQUIRED_TRANSCRIPT_ENCRYPTED_FIELDS = ['segments', 'text', 'metadata'] as const

function tryResolveEncryptionService(ctx: CommandRuntimeContext): TenantDataEncryptionService | null {
  const container = ctx.container as unknown as {
    hasRegistration?: (name: string) => boolean
    resolve: (name: string) => unknown
  }
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('tenantEncryptionService')) {
    return null
  }
  try {
    return (container.resolve('tenantEncryptionService') as TenantDataEncryptionService | null) ?? null
  } catch (error) {
    if (
      typeof container.hasRegistration !== 'function'
      && error instanceof Error
      && error.name === 'AwilixResolutionError'
      && error.message.includes("Could not resolve 'tenantEncryptionService'")
    ) {
      return null
    }
    reportError(
      new Error('[internal] Failed to resolve tenantEncryptionService for transcript encryption guard'),
      {
        module: 'phone_calls',
        code: 'phone_calls.transcript_encryption_service_resolve_failed',
      },
    )
    throw new EncryptionUnavailableError({ cause: error })
  }
}

async function scopeHasActiveEncryptionMaps(
  em: EntityManager,
  encryptionService: TenantDataEncryptionService,
  scope: ScopeIds,
): Promise<boolean> {
  const callFields = await encryptionService.getEncryptedFieldNames(
    PHONE_CALL_ENTITY_ID,
    scope.tenantId,
    scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (callFields.length > 0) return true
  if (typeof em.getConnection !== 'function') return false
  const rows = await em.getConnection().execute<Array<{ exists?: unknown }>>(
    `select 1 as exists from "encryption_maps"
     where "is_active" = true and "deleted_at" is null
       and "tenant_id" is not distinct from ?
       and ("organization_id" = ? or "organization_id" is null)
     limit 1`,
    [scope.tenantId, scope.organizationId],
  )
  return Array.isArray(rows) && rows.length > 0
}

async function ensureTranscriptEncryptionMap(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: ScopeIds,
): Promise<void> {
  if (!isTenantDataEncryptionEnabled()) return
  const encryptionService = tryResolveEncryptionService(ctx)
  if (!encryptionService) return

  const hasAllRequired = (fields: readonly string[]) =>
    REQUIRED_TRANSCRIPT_ENCRYPTED_FIELDS.every((field) => fields.includes(field))

  const currentFields = await encryptionService.getEncryptedFieldNames(
    TRANSCRIPT_ENTITY_ID,
    scope.tenantId,
    scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (hasAllRequired(currentFields)) return

  const tenantEncrypted = await scopeHasActiveEncryptionMaps(em, encryptionService, scope)
  if (!tenantEncrypted) return

  const transcriptFields = defaultEncryptionMaps
    .filter((map) => map.entityId === TRANSCRIPT_ENTITY_ID)
    .flatMap((map) => map.fields)
  try {
    const materializedScopes = await ensureEncryptionMapFields(em, {
      entityId: TRANSCRIPT_ENTITY_ID,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      fields: transcriptFields,
    })
    await invalidateEncryptionMapScopes(encryptionService, materializedScopes)
  } catch (cause) {
    throw new EncryptionUnavailableError({ cause })
  }

  const verifiedFields = await encryptionService.getEncryptedFieldNames(
    TRANSCRIPT_ENTITY_ID,
    scope.tenantId,
    scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (!hasAllRequired(verifiedFields)) {
    throw new EncryptionUnavailableError()
  }
}

async function callNotFound(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('phone_calls.errors.callNotFound', 'Phone call not found'))
}

const recordTranscriptCommand: CommandHandler<RecordTranscriptInput, RecordTranscriptResult> = {
  id: PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID,
  replayAuthorization: { features: ['phone_calls.manage', 'phone_calls.transcript.view'] },
  async execute(rawInput, ctx) {
    const input = recordTranscriptSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const segments = normalizeTranscriptSegments(input.segments)
    const contentHash = computeTranscriptContentHash(segments)
    const text = input.text?.trim() ? input.text : buildTranscriptText(segments)

    const em = resolveEm(ctx)
    await ensureTranscriptEncryptionMap(ctx, em, scope)
    const state: { call: PhoneCall | null; result: RecordTranscriptResult | null } = { call: null, result: null }

    await withAtomicFlush(
      em,
      [
        async () => {
          const call = await lockScopedCall(em, input.phoneCallId, scope)
          if (!call) return
          state.call = call
          const previousActiveVersionId = call.activeTranscriptVersionId ?? null
          const versions = await findWithDecryption(
            em,
            PhoneCallTranscriptVersion,
            { phoneCallId: call.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
            { fields: ['id', 'version', 'contentHash', 'deletedAt'] },
            scope,
          )
          const active = previousActiveVersionId
            ? versions.find((version) => version.id === previousActiveVersionId && !version.deletedAt)
            : undefined
          if (active && active.contentHash === contentHash) {
            state.result = { versionId: active.id, version: active.version, created: false, previousActiveVersionId }
            return
          }
          const nextVersion = versions.reduce((max, version) => Math.max(max, version.version), 0) + 1
          const versionId = randomUUID()
          const created = em.create(PhoneCallTranscriptVersion, {
            id: versionId,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            phoneCallId: call.id,
            version: nextVersion,
            source: 'provider',
            providerKey: input.providerKey,
            language: input.language ?? null,
            segments,
            text,
            segmentCount: segments.length,
            contentHash,
            metadata: input.metadata ?? null,
          })
          em.persist(created)
          state.result = { versionId, version: nextVersion, created: true, previousActiveVersionId }
        },
        async () => {
          if (!state.call || !state.result?.created) return
          state.call.activeTranscriptVersionId = state.result.versionId
        },
      ],
      { transaction: true, label: PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID },
    )

    const outcome = state.result
    if (!state.call || !outcome) return callNotFound()
    if (outcome.created) {
      await emitPhoneCallsEvent('phone_calls.transcript.recorded', {
        phoneCallId: input.phoneCallId,
        versionId: outcome.versionId,
        version: outcome.version,
        providerKey: input.providerKey,
        segmentCount: segments.length,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }, organizationEventScope(scope)).catch((error: unknown) => {
        reportError(error, { module: 'phone_calls', code: 'phone_calls.transcript_recorded_emit_failed' })
      })
    }
    return outcome
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    const snapshot: TranscriptRecordUndoSnapshot = {
      phoneCallId: input.phoneCallId,
      versionId: result.versionId,
      version: result.version,
      previousActiveVersionId: result.previousActiveVersionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
    return {
      actionLabel: translate('phone_calls.audit.transcripts.recorded', 'Record phone call transcript'),
      resourceKind: PHONE_CALL_RESOURCE_KIND,
      resourceId: input.phoneCallId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      replayable: result.created,
      redoInput: { phoneCallId: input.phoneCallId, tenantId: input.tenantId, organizationId: input.organizationId },
      snapshotAfter: snapshot,
      payload: { undo: { after: snapshot } satisfies UndoPayload<TranscriptRecordUndoSnapshot> },
      context: { cacheAliases: PHONE_CALL_CACHE_ALIASES },
    }
  },
  async undo({ ctx, logEntry }) {
    const snapshot = extractUndoPayload<UndoPayload<TranscriptRecordUndoSnapshot>>(logEntry)?.after
    if (!snapshot) return
    ensureTenantScope(ctx, snapshot.tenantId)
    ensureOrganizationScope(ctx, snapshot.organizationId)
    const scope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
    const em = resolveEm(ctx)
    await withAtomicFlush(
      em,
      [
        async () => {
          const call = await lockScopedCall(em, snapshot.phoneCallId, scope)
          if (!call) return
          const recorded = await findOneWithDecryption(
            em,
            PhoneCallTranscriptVersion,
            { id: snapshot.versionId, phoneCallId: call.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
            undefined,
            scope,
          )
          if (!recorded) return
          if (snapshot.previousActiveVersionId) {
            const previous = await findOneWithDecryption(
              em,
              PhoneCallTranscriptVersion,
              {
                id: snapshot.previousActiveVersionId,
                phoneCallId: call.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                deletedAt: null,
              },
              undefined,
              scope,
            )
            if (!previous) return
          }
          recorded.deletedAt = new Date()
          if (call.activeTranscriptVersionId === recorded.id) {
            call.activeTranscriptVersionId = snapshot.previousActiveVersionId
          }
        },
      ],
      { transaction: true, label: `${PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID}:undo` },
    )
  },
  async redo({ ctx, logEntry }) {
    const snapshot = extractUndoPayload<UndoPayload<TranscriptRecordUndoSnapshot>>(logEntry)?.after
    if (!snapshot) return callNotFound()
    ensureTenantScope(ctx, snapshot.tenantId)
    ensureOrganizationScope(ctx, snapshot.organizationId)
    const scope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
    const em = resolveEm(ctx)
    let restored = false
    await withAtomicFlush(
      em,
      [
        async () => {
          const call = await lockScopedCall(em, snapshot.phoneCallId, scope)
          if (!call) return
          const recorded = await findOneWithDecryption(
            em,
            PhoneCallTranscriptVersion,
            { id: snapshot.versionId, phoneCallId: call.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
            undefined,
            scope,
          )
          if (!recorded) return
          recorded.deletedAt = null
          call.activeTranscriptVersionId = recorded.id
          restored = true
        },
      ],
      { transaction: true, label: `${PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID}:redo` },
    )
    return {
      versionId: snapshot.versionId,
      version: snapshot.version,
      created: restored,
      previousActiveVersionId: snapshot.previousActiveVersionId,
    }
  },
}

const eraseTranscriptsCommand: CommandHandler<EraseTranscriptsInput, EraseTranscriptsResult> = {
  id: PHONE_CALLS_TRANSCRIPT_ERASE_COMMAND_ID,
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = eraseTranscriptsSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = resolveEm(ctx)
    let found = false
    let versionCount = 0

    await withAtomicFlush(
      em,
      [
        async () => {
          const call = await lockScopedCall(em, input.phoneCallId, scope)
          if (!call) return
          found = true
          versionCount = await em.nativeDelete(PhoneCallTranscriptVersion, {
            phoneCallId: call.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
          call.activeTranscriptVersionId = null
        },
      ],
      { transaction: true, label: PHONE_CALLS_TRANSCRIPT_ERASE_COMMAND_ID },
    )

    if (!found) return callNotFound()
    await emitPhoneCallsEvent('phone_calls.transcript.erased', {
      phoneCallId: input.phoneCallId,
      versionCount,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch((error: unknown) => {
      reportError(error, { module: 'phone_calls', code: 'phone_calls.transcript_erased_emit_failed' })
    })
    return { phoneCallId: input.phoneCallId, versionCount }
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('phone_calls.audit.transcripts.erased', 'Erase phone call transcripts'),
      resourceKind: PHONE_CALL_RESOURCE_KIND,
      resourceId: input.phoneCallId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      replayable: false,
      snapshotAfter: { phoneCallId: result.phoneCallId, versionCount: result.versionCount },
      context: { cacheAliases: PHONE_CALL_CACHE_ALIASES },
    }
  },
}

registerCommand(recordTranscriptCommand)
registerCommand(eraseTranscriptsCommand)

export { recordTranscriptCommand, eraseTranscriptsCommand }
