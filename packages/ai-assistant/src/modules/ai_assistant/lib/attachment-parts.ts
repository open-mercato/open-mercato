import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { promises as fs } from 'fs'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { filterAttachmentRowsByOwnerAccess } from './attachment-owner-access'
import type {
  AiAgentAcceptedMediaType,
  AiAgentDefinition,
} from './ai-agent-definition'
import type {
  AiChatRequestContext,
  AiResolvedAttachmentPart,
} from './attachment-bridge-types'

const logger = createLogger('ai_assistant')

// Provider-native inline byte limit. Most AI providers accept inline image/PDF
// payloads comfortably under 4 MB; anything larger SHOULD travel as a short-lived
// signed URL (see AttachmentSigner below). Above this ceiling and with no signer
// configured, the helper downgrades to `metadata-only` so the model at least sees
// that the attachment exists.
const DEFAULT_MAX_INLINE_BYTES = 4 * 1024 * 1024

// Extracted text cap. The `content` column on the `attachments` table is the
// OCR/text-extraction output; we forward it verbatim up to this character count
// so the system prompt + messages combined do not blow past model context
// limits. Truncation is signaled to the model via a trailing `[... truncated]`
// marker.
const DEFAULT_MAX_TEXT_CHARS = 64 * 1024

/**
 * Optional attachment-signer. When the DI container resolves a value under
 * `attachmentSigner`, the resolver uses it to mint a short-lived URL for
 * images/PDFs that exceed the inline-bytes threshold. Phase 1 does not ship a
 * concrete signer; the hook exists so the `signed-url` branch of
 * {@link AiResolvedAttachmentPart} is reachable as soon as a provider wires one
 * up without requiring another runtime change.
 */
export interface AttachmentSigner {
  sign(input: {
    attachmentId: string
    fileName: string
    mediaType: string
    tenantId: string | null
    organizationId: string | null
  }): Promise<string | null>
}

export interface ResolveAttachmentPartsInput {
  attachmentIds: readonly string[]
  authContext: AiChatRequestContext
  acceptedMediaTypes?: readonly AiAgentAcceptedMediaType[]
  requiredFeatures?: readonly string[]
  container?: AwilixContainer
  /**
   * Optional override for the inline bytes threshold. Callers SHOULD leave
   * this untouched; the default tracks a safe cross-provider ceiling.
   */
  maxInlineBytes?: number
  /**
   * Optional override for the extracted-text character cap.
   */
  maxTextChars?: number
}

export interface ResolveAttachmentAllowedOrganizationIdsInput {
  container: AwilixContainer | undefined
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  principalApiKeyId?: string | null
  isSuperAdmin: boolean
  requiredFeatures?: readonly string[]
}

function normalizeOrganizationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolves the caller's allowed organization IDs for attachment loading when
 * `organizationId` is null (such as an org-less API key or tenant-wide call).
 *
 * Returns:
 * - `undefined`: caller is super-admin or already scoped to a concrete `organizationId`
 * - `null`: caller has verified tenant-wide organization access within `tenantId`
 * - `string[]`: caller may only access attachments in these organizations (`[]` denies all)
 *
 * Fails closed (`[]`) if tenant context is missing or scope resolution fails.
 */
export async function resolveAttachmentAllowedOrganizationIds(
  input: ResolveAttachmentAllowedOrganizationIdsInput,
): Promise<string[] | null | undefined> {
  if (input.isSuperAdmin) return undefined
  if (normalizeOrganizationId(input.organizationId) !== null) return undefined
  if (!input.tenantId?.trim() || !input.container) return []
  try {
    const { resolveAiToolScope } = await import('@open-mercato/core/modules/directory/utils/aiToolScope')
    const scope = await resolveAiToolScope({
      tenantId: input.tenantId,
      organizationId: null,
      userId: input.userId,
      principalApiKeyId: input.principalApiKeyId ?? undefined,
      container: input.container,
      ...(input.requiredFeatures?.length ? { tool: { requiredFeatures: input.requiredFeatures } } : {}),
    })
    if (scope.denyAll) return []
    if (scope.organizationIds === undefined) return null
    return [...scope.organizationIds]
  } catch (error) {
    logger.warn('Failed to resolve allowed organizations for attachment loading; denying attachments', {
      tenantId: input.tenantId,
      err: error,
    })
    getTelemetryRuntime()?.reportError(
      new Error('[internal] Attachment organization scope resolution failed'),
      {
        module: 'ai_assistant',
        code: 'ai_assistant.attachment_org_scope_failed',
      },
    )
    return []
  }
}

type ResolvedAttachmentScope =
  | { kind: 'superadmin' }
  | { kind: 'deny' }
  | {
      kind: 'scoped'
      tenantId: string
      organizationId: string | null
      allowedOrganizationIds: readonly string[] | null
      allowedOrganizationSet: ReadonlySet<string> | null
    }

async function resolveAttachmentScope(
  container: AwilixContainer | undefined,
  authContext: AiChatRequestContext,
  requiredFeatures?: readonly string[],
): Promise<ResolvedAttachmentScope> {
  if (authContext.isSuperAdmin) return { kind: 'superadmin' }
  if (authContext.tenantId == null || !authContext.tenantId.trim()) return { kind: 'deny' }
  const normalizedOrganizationId = normalizeOrganizationId(authContext.organizationId)
  if (normalizedOrganizationId !== null) {
    if (
      Array.isArray(authContext.allowedOrganizationIds) &&
      !authContext.allowedOrganizationIds.includes(normalizedOrganizationId)
    ) {
      return { kind: 'deny' }
    }
    return {
      kind: 'scoped',
      tenantId: authContext.tenantId,
      organizationId: normalizedOrganizationId,
      allowedOrganizationIds: null,
      allowedOrganizationSet: null,
    }
  }
  const allowed =
    authContext.allowedOrganizationIds !== undefined
      ? authContext.allowedOrganizationIds
      : await resolveAttachmentAllowedOrganizationIds({
          container,
          tenantId: authContext.tenantId,
          organizationId: null,
          userId: authContext.userId,
          principalApiKeyId: authContext.principalApiKeyId ?? null,
          isSuperAdmin: false,
          requiredFeatures,
        })
  if (allowed === null) {
    return {
      kind: 'scoped',
      tenantId: authContext.tenantId,
      organizationId: null,
      allowedOrganizationIds: null,
      allowedOrganizationSet: null,
    }
  }
  if (!Array.isArray(allowed)) return { kind: 'deny' }
  const normalizedIds = Array.from(
    new Set(allowed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)),
  )
  if (normalizedIds.length === 0) return { kind: 'deny' }
  return {
    kind: 'scoped',
    tenantId: authContext.tenantId,
    organizationId: null,
    allowedOrganizationIds: normalizedIds,
    allowedOrganizationSet: new Set(normalizedIds),
  }
}

function classifyMediaType(mimeType: string | null | undefined): AiAgentAcceptedMediaType {
  const normalized = (mimeType ?? '').toLowerCase().trim()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized === 'application/pdf') return 'pdf'
  return 'file'
}

function isTextLikeMime(mimeType: string | null | undefined): boolean {
  const normalized = (mimeType ?? '').toLowerCase().trim()
  if (!normalized) return false
  if (normalized.startsWith('text/')) return true
  if (normalized === 'application/json') return true
  if (normalized === 'application/xml') return true
  if (normalized === 'application/x-yaml' || normalized === 'text/yaml') return true
  if (normalized === 'application/csv') return true
  return false
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, Math.max(0, maxChars - 16))}\n[... truncated]`
}

function resolveEm(container: AwilixContainer | undefined): EntityManager | null {
  if (!container) return null
  try {
    const candidate = container.resolve('em') as EntityManager | undefined
    return candidate ?? null
  } catch {
    return null
  }
}

type AttachmentStorageDriverFactory = {
  resolveForPartition(
    partitionCode: string,
    scope?: { tenantId: string; organizationId: string },
  ): Promise<{ read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer }> }>
  resolveForAttachmentRecord?(
    record: { partitionCode: string; storageDriver?: string | null },
    scope?: { tenantId: string; organizationId: string },
  ): Promise<{ read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer }> }>
}

function resolveStorageDriverFactory(container: AwilixContainer | undefined): AttachmentStorageDriverFactory | null {
  if (!container) return null
  try {
    const candidate = container.resolve('storageDriverFactory') as AttachmentStorageDriverFactory | undefined
    if (
      candidate &&
      (typeof candidate.resolveForAttachmentRecord === 'function' ||
        typeof candidate.resolveForPartition === 'function')
    ) {
      return candidate
    }
  } catch {
    return null
  }
  return null
}

function resolveSigner(container: AwilixContainer | undefined): AttachmentSigner | null {
  if (!container) return null
  try {
    const candidate = container.resolve('attachmentSigner') as AttachmentSigner | undefined
    if (candidate && typeof candidate.sign === 'function') {
      return candidate
    }
  } catch {
    return null
  }
  return null
}

type AttachmentRow = {
  id: string
  entityId: string
  recordId: string
  storageMetadata: unknown
  fileName: string
  mimeType: string
  fileSize: number
  storagePath: string
  storageDriver: string
  partitionCode: string
  tenantId: string | null
  organizationId: string | null
  content: string | null
}

async function loadAttachmentRow(
  em: EntityManager,
  attachmentId: string,
  authContext: AiChatRequestContext,
  scope: ResolvedAttachmentScope,
): Promise<AttachmentRow | null> {
  if (scope.kind === 'deny') return null
  // Attachment entity is imported lazily to keep ai-assistant isomorphic — the
  // core package owns the MikroORM metadata and is the only place tests would
  // need to bootstrap for real DB access.
  const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')
  // Tenant and organization isolation are enforced in the SQL WHERE clause, not
  // just the JS post-filter below: the decryption scope (5th arg) only drives
  // field decryption, so omitting tenant/org from `where` would let `em.findOne`
  // return a row from another tenant or disallowed organization. Super-admins
  // bypass the scope. Org-scoped callers constrain by their organization;
  // callers with `organizationId === null` constrain by their resolved allowed
  // organizations (`$in`), or any org in their tenant when verified unrestricted.
  const where: Record<string, unknown> = { id: attachmentId }
  if (scope.kind === 'scoped') {
    where.tenantId = scope.tenantId
    if (scope.organizationId != null) {
      where.organizationId = scope.organizationId
    } else if (scope.allowedOrganizationIds !== null) {
      where.organizationId = { $in: scope.allowedOrganizationIds }
    }
  }
  const record = await findOneWithDecryption(
    em,
    Attachment as never,
    where as never,
    undefined,
    {
      tenantId: authContext.tenantId,
      organizationId: authContext.organizationId,
    },
  )
  if (!record) return null
  const row = record as unknown as AttachmentRow
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    storageMetadata: row.storageMetadata ?? null,
    fileName: row.fileName,
    mimeType: row.mimeType,
    fileSize: row.fileSize,
    storagePath: row.storagePath,
    storageDriver: row.storageDriver,
    partitionCode: row.partitionCode,
    tenantId: row.tenantId ?? null,
    organizationId: row.organizationId ?? null,
    content: row.content ?? null,
  }
}

function rowBelongsToCaller(row: AttachmentRow, scope: ResolvedAttachmentScope): boolean {
  if (scope.kind === 'superadmin') return true
  if (scope.kind === 'deny') return false
  // Tenant scope: fail closed. The record MUST carry the caller's tenant.
  // A null `tenant_id` (a supported "global"/unscoped attachment state) is NOT
  // accessible through the AI path: it has no `partition.isPublic` gate, so a
  // truthiness short-circuit here would leak the bytes / extracted text into a
  // different tenant's LLM context (cross-tenant IDOR, issue #2663). Requiring
  // strict equality also rejects a non-super-admin caller with a null tenant.
  if (row.tenantId !== scope.tenantId) return false
  // Organization scope: when the caller is org-scoped, the record MUST match
  // that organization (this also rejects null-org rows for an org-scoped
  // caller). When the caller has `organizationId === null` with a restricted
  // organization allowlist, the record MUST belong to one of those allowed
  // organizations (also rejecting null-org rows). Verified tenant-wide callers
  // (`allowedOrganizationSet === null`) may read any org within their tenant.
  if (scope.organizationId != null && row.organizationId !== scope.organizationId) return false
  if (
    scope.allowedOrganizationSet !== null &&
    (row.organizationId == null || !scope.allowedOrganizationSet.has(row.organizationId))
  ) {
    return false
  }
  return true
}

async function readAttachmentBytes(
  row: AttachmentRow,
  storageDriverFactory: AttachmentStorageDriverFactory | null,
  em: EntityManager,
): Promise<Uint8Array | null> {
  const scope =
    row.tenantId && row.organizationId
      ? { tenantId: row.tenantId, organizationId: row.organizationId }
      : undefined
  try {
    let factory = storageDriverFactory
    const driverKey = row.storageDriver?.trim()
    if (!factory && driverKey && driverKey !== 'local' && driverKey !== 'legacyPublic') {
      const { StorageDriverFactory } = await import(
        '@open-mercato/core/modules/attachments/lib/drivers'
      )
      factory = new StorageDriverFactory(em)
    }
    if (factory) {
      const driver =
        typeof factory.resolveForAttachmentRecord === 'function'
          ? await factory.resolveForAttachmentRecord(
              { partitionCode: row.partitionCode, storageDriver: row.storageDriver },
              scope,
            )
          : await factory.resolveForPartition(row.partitionCode, scope)
      const { buffer } = await driver.read(row.partitionCode, row.storagePath)
      return new Uint8Array(buffer)
    }
    const { resolveAttachmentAbsolutePath } = await import(
      '@open-mercato/core/modules/attachments/lib/storage'
    )
    const absolutePath = resolveAttachmentAbsolutePath(
      row.partitionCode,
      row.storagePath,
      row.storageDriver,
    )
    const buffer = await fs.readFile(absolutePath)
    return new Uint8Array(buffer)
  } catch (error) {
    logger.warn('Failed to read attachment from storage; falling back to metadata-only', { attachmentId: row.id, err: error })
    return null
  }
}

async function classifyAndBuildPart(
  row: AttachmentRow,
  mediaClass: AiAgentAcceptedMediaType,
  maxInlineBytes: number,
  maxTextChars: number,
  signer: AttachmentSigner | null,
  authContext: AiChatRequestContext,
  storageDriverFactory: AttachmentStorageDriverFactory | null,
  em: EntityManager,
): Promise<AiResolvedAttachmentPart> {
  const base: Pick<AiResolvedAttachmentPart, 'attachmentId' | 'fileName' | 'mediaType'> = {
    attachmentId: row.id,
    fileName: row.fileName,
    mediaType: row.mimeType || 'application/octet-stream',
  }

  // Text-like generic files — use the pre-extracted content column if present.
  if (mediaClass === 'file' && isTextLikeMime(row.mimeType) && typeof row.content === 'string' && row.content.length > 0) {
    return {
      ...base,
      source: 'text',
      textContent: truncateText(row.content, maxTextChars),
    }
  }

  // Images + PDFs — prefer inline bytes when small enough; otherwise signed URL
  // if the container registered an attachmentSigner; otherwise metadata-only.
  if (mediaClass === 'image' || mediaClass === 'pdf') {
    if (row.fileSize > 0 && row.fileSize <= maxInlineBytes) {
      const bytes = await readAttachmentBytes(row, storageDriverFactory, em)
      if (bytes) {
        return {
          ...base,
          source: 'bytes',
          data: bytes,
        }
      }
    }
    if (signer) {
      try {
        const url = await signer.sign({
          attachmentId: row.id,
          fileName: row.fileName,
          mediaType: row.mimeType,
          tenantId: authContext.tenantId,
          organizationId: authContext.organizationId,
        })
        if (typeof url === 'string' && url.length > 0) {
          return {
            ...base,
            source: 'signed-url',
            url,
          }
        }
      } catch (error) {
        logger.warn('attachmentSigner failed; falling back to metadata-only', { attachmentId: row.id, err: error })
      }
    }
    return { ...base, source: 'metadata-only' }
  }

  // Generic file without extracted text — metadata-only so the model at least
  // knows the attachment is present.
  return { ...base, source: 'metadata-only' }
}

/**
 * Resolves each `attachmentId` into a model-ready {@link AiResolvedAttachmentPart}.
 *
 * Contract:
 *
 * - Tenant/org scope is enforced: records that don't belong to the caller are
 *   dropped with a logger warning. Super-admin callers bypass the scope check.
 * - When the agent declares `acceptedMediaTypes`, parts whose classified media
 *   type is not in the whitelist are dropped with a logger warning.
 *   `acceptedMediaTypes: undefined` means "no filter".
 * - When the DI container is missing or the attachments service is
 *   unavailable, the helper returns `[]` with a single logger warning and
 *   does NOT throw — the caller's `attachmentIds` pass-through to
 *   {@link resolveAiAgentTools} remains the Step 3.6 parity behavior.
 * - The returned parts are ordered to match `attachmentIds`. Any id that
 *   cannot be resolved (not found, out-of-scope, unreadable) is silently
 *   dropped from the result — the caller observes a shorter list.
 */
export async function resolveAttachmentParts(
  input: ResolveAttachmentPartsInput,
): Promise<AiResolvedAttachmentPart[]> {
  const ids = Array.from(input.attachmentIds ?? [])
  if (ids.length === 0) return []

  const em = resolveEm(input.container)
  if (!em) {
    logger.warn('resolveAttachmentParts called without a DI container exposing `em`; skipping attachment resolution')
    return []
  }

  const maxInlineBytes = input.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES
  const maxTextChars = input.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
  const signer = resolveSigner(input.container)
  const storageDriverFactory = resolveStorageDriverFactory(input.container)
  const acceptedSet = input.acceptedMediaTypes
    ? new Set<AiAgentAcceptedMediaType>(input.acceptedMediaTypes)
    : null

  const scope = await resolveAttachmentScope(
    input.container,
    input.authContext,
    input.requiredFeatures,
  )
  if (scope.kind === 'deny') {
    logger.warn('Caller has no allowed organization scope for attachment loading; skipping all attachments', {
      tenantId: input.authContext.tenantId,
      organizationId: input.authContext.organizationId,
    })
    return []
  }

  const scopedRows: AttachmentRow[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue
    let row: AttachmentRow | null
    try {
      row = await loadAttachmentRow(em, id, input.authContext, scope)
    } catch (error) {
      logger.warn('Failed to load attachment; skipping', { attachmentId: id, err: error })
      continue
    }
    if (!row) {
      logger.warn('Attachment not found; skipping', { attachmentId: id })
      continue
    }
    if (!rowBelongsToCaller(row, scope)) {
      logger.warn('Attachment is out of scope for caller; skipping', { attachmentId: id, tenantId: input.authContext.tenantId, organizationId: input.authContext.organizationId })
      continue
    }
    scopedRows.push(row)
  }

  let deniedIds: Set<string>
  try {
    const { denied } = await filterAttachmentRowsByOwnerAccess(
      {
        tenantId: input.authContext.tenantId,
        organizationId: input.authContext.organizationId,
        userId: input.authContext.userId,
        principalApiKeyId: input.authContext.principalApiKeyId ?? undefined,
        apiKeyUserId: input.authContext.apiKeyUserId ?? undefined,
        isSuperAdmin: input.authContext.isSuperAdmin,
        container: input.container,
        em,
      },
      scopedRows,
      'read',
    )
    deniedIds = new Set(denied.map((row) => row.id))
  } catch (error) {
    logger.warn('Attachment owner access evaluation failed; skipping all attachments', { attachmentCount: scopedRows.length, err: error })
    getTelemetryRuntime()?.reportError(new Error('[internal] Attachment owner access evaluation failed'), {
      module: 'ai_assistant', code: 'ai_assistant.attachment_owner_access_failed', attributes: { attachmentCount: scopedRows.length },
    })
    return []
  }

  const parts: AiResolvedAttachmentPart[] = []
  for (const row of scopedRows) {
    if (deniedIds.has(row.id)) {
      logger.warn('Attachment owner access denied for caller; skipping', { attachmentId: row.id })
      continue
    }
    const mediaClass = classifyMediaType(row.mimeType)
    if (acceptedSet && !acceptedSet.has(mediaClass)) {
      logger.warn('Attachment is not in agent acceptedMediaTypes; skipping', { attachmentId: row.id, mimeType: row.mimeType, acceptedMediaTypes: [...acceptedSet].join(',') })
      continue
    }
    try {
      const part = await classifyAndBuildPart(
        row,
        mediaClass,
        maxInlineBytes,
        maxTextChars,
        signer,
        input.authContext,
        storageDriverFactory,
        em,
      )
      parts.push(part)
    } catch (error) {
      logger.warn('Failed to build attachment part; skipping', { attachmentId: row.id, err: error })
    }
  }

  return parts
}

/**
 * Helper used by {@link ./agent-runtime} to fan out attachment resolution for
 * an agent. Kept separate so the runtime helpers share identical semantics
 * (Step 3.6 parity invariant #7 widened: resolved parts flow into both the
 * chat and object paths through the same code).
 */
export async function resolveAttachmentPartsForAgent(input: {
  agent: AiAgentDefinition
  attachmentIds: readonly string[] | undefined
  authContext: AiChatRequestContext
  container?: AwilixContainer
}): Promise<AiResolvedAttachmentPart[]> {
  if (!input.attachmentIds || input.attachmentIds.length === 0) return []
  return resolveAttachmentParts({
    attachmentIds: input.attachmentIds,
    authContext: input.authContext,
    acceptedMediaTypes: input.agent.acceptedMediaTypes,
    requiredFeatures: input.agent.requiredFeatures,
    container: input.container,
  })
}

/**
 * Converts resolved attachment parts into AI SDK v6 `FileUIPart` shapes so
 * they can be appended to the last user `UIMessage.parts`. `metadata-only`
 * parts are dropped — there is no provider-safe file-part shape for them;
 * their presence is surfaced through the system prompt instead by
 * {@link summarizeAttachmentPartsForPrompt}.
 */
export function attachmentPartsToUiFileParts(
  parts: readonly AiResolvedAttachmentPart[],
): Array<{ type: 'file'; mediaType: string; filename: string; url: string }> {
  const output: Array<{ type: 'file'; mediaType: string; filename: string; url: string }> = []
  for (const part of parts) {
    if (part.source === 'bytes' && part.data) {
      const base64 = toBase64(part.data)
      if (base64) {
        output.push({
          type: 'file',
          mediaType: part.mediaType,
          filename: part.fileName,
          url: `data:${part.mediaType};base64,${base64}`,
        })
      }
      continue
    }
    if (part.source === 'signed-url' && typeof part.url === 'string' && part.url.length > 0) {
      output.push({
        type: 'file',
        mediaType: part.mediaType,
        filename: part.fileName,
        url: part.url,
      })
    }
  }
  return output
}

/**
 * Renders a compact, human-readable attachment summary to append to the
 * system prompt. Covers `text`, `metadata-only`, and as a fallback the
 * `bytes`/`signed-url` kinds so the model can always reason about which
 * attachments are in scope. Keeping this as a string keeps provider-agnostic
 * behavior — object-mode and chat-mode both consume the same surface.
 */
export function summarizeAttachmentPartsForPrompt(
  parts: readonly AiResolvedAttachmentPart[],
): string | null {
  if (parts.length === 0) return null
  const lines: string[] = ['[ATTACHMENTS]']
  for (const part of parts) {
    const header = `- ${part.fileName} (${part.mediaType}, source=${part.source})`
    if (part.source === 'text' && typeof part.textContent === 'string' && part.textContent.length > 0) {
      lines.push(header)
      lines.push(part.textContent)
    } else {
      lines.push(header)
    }
  }
  return lines.join('\n')
}

function toBase64(data: Uint8Array | string): string | null {
  if (typeof data === 'string') return data
  try {
    return Buffer.from(data).toString('base64')
  } catch {
    return null
  }
}
