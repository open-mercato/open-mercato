import { createHash } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { resolveVerifiedSessionKeyUserId } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import {
  isAttachmentStorageConfigurationError,
  type AttachmentService,
  type AuthorizedAttachmentMetadata,
} from '@open-mercato/core/modules/attachments'
import {
  resolveAgentTargetModelMetadata,
  type AiPreResolvedAttachmentPart,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { UntrustedSpan } from '../../data/validators'
import type { AgentAttachmentLimits, AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveInvoker, type InvokerAcl } from '../access/agentInvokeAccess'
import { AgentAttachmentError } from './errors'
import { sanitizeAttachmentDisplayName, type AgentFileInput } from './fileInput'
import type { AgentRunCtx } from './persistence'
import { getCurrentRunId } from './runContext'

const logger = createLogger('agent_orchestrator').child({ component: 'native-attachment-resolver' })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

import type { PersistedRunInputAttachment } from '../../data/entities'

export type { PersistedRunInputAttachment }

export type EffectiveAttachmentLimits = {
  maxCount: number
  maxImageBytes: number
  maxPdfBytes: number
  maxTextBytes: number
  maxTextChars: number
  maxTotalBytes: number
}

export const NATIVE_ATTACHMENT_LIMIT_DEFAULTS: Readonly<EffectiveAttachmentLimits> = Object.freeze({
  maxCount: 5,
  maxImageBytes: 5 * 1024 * 1024, // 5 MiB
  maxPdfBytes: 10 * 1024 * 1024, // 10 MiB
  maxTextBytes: 512 * 1024, // 512 KiB
  maxTextChars: 128_000,
  maxTotalBytes: 20 * 1024 * 1024, // 20 MiB
})

export const NATIVE_ATTACHMENT_LIMIT_CEILINGS: Readonly<EffectiveAttachmentLimits> = Object.freeze({
  maxCount: 20,
  maxImageBytes: 20 * 1024 * 1024, // 20 MiB
  maxPdfBytes: 25 * 1024 * 1024, // 25 MiB
  maxTextBytes: 2 * 1024 * 1024, // 2 MiB
  maxTextChars: 512_000,
  maxTotalBytes: 32 * 1024 * 1024, // 32 MiB
})

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const TEXT_APPLICATION_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/csv',
])
const NATIVE_PDF_CAPABLE_PROVIDERS = new Set(['anthropic', 'google', 'openai', 'azure'])

function parseEnvLimit(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
  ceiling: number,
): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return defaultValue
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    logger.warn('Malformed native attachment limit env var; falling back to default', { envVar: name, defaultValue })
    return defaultValue
  }
  return Math.min(parsed, ceiling)
}

export function resolveEffectiveAttachmentLimits(
  agentLimits?: AgentAttachmentLimits | null,
  env: Record<string, string | undefined> = process.env,
): EffectiveAttachmentLimits {
  const deployment: EffectiveAttachmentLimits = {
    maxCount: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxCount,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxCount,
    ),
    maxImageBytes: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_IMAGE_BYTES',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxImageBytes,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxImageBytes,
    ),
    maxPdfBytes: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_PDF_BYTES',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxPdfBytes,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxPdfBytes,
    ),
    maxTextBytes: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_BYTES',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxTextBytes,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxTextBytes,
    ),
    maxTextChars: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_CHARS',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxTextChars,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxTextChars,
    ),
    maxTotalBytes: parseEnvLimit(
      env,
      'OM_AGENT_NATIVE_ATTACHMENT_MAX_TOTAL_BYTES',
      NATIVE_ATTACHMENT_LIMIT_DEFAULTS.maxTotalBytes,
      NATIVE_ATTACHMENT_LIMIT_CEILINGS.maxTotalBytes,
    ),
  }
  if (!agentLimits) return deployment
  const narrow = (agentVal: number | undefined, deployVal: number) =>
    typeof agentVal === 'number' && Number.isFinite(agentVal) && agentVal >= 0
      ? Math.min(Math.floor(agentVal), deployVal)
      : deployVal
  return {
    maxCount: narrow(agentLimits.maxCount, deployment.maxCount),
    maxImageBytes: narrow(agentLimits.maxImageBytes, deployment.maxImageBytes),
    maxPdfBytes: narrow(agentLimits.maxPdfBytes, deployment.maxPdfBytes),
    maxTextBytes: narrow(agentLimits.maxTextBytes, deployment.maxTextBytes),
    maxTextChars: narrow(agentLimits.maxTextChars, deployment.maxTextChars),
    maxTotalBytes: narrow(agentLimits.maxTotalBytes, deployment.maxTotalBytes),
  }
}

export function normalizeAttachmentMimeType(rawMime: string | null | undefined): string {
  if (typeof rawMime !== 'string') return ''
  const semicolon = rawMime.indexOf(';')
  return (semicolon >= 0 ? rawMime.slice(0, semicolon) : rawMime).trim().toLowerCase()
}

export function classifyNativeAttachmentMime(rawMime: string | null | undefined): AiAgentAcceptedMediaType | null {
  const mime = normalizeAttachmentMimeType(rawMime)
  if (!mime) return null
  if (IMAGE_MIMES.has(mime)) return 'image'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) return 'file'
  return null
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function mapAttachmentServiceError(error: unknown, attachmentId?: string, phase?: 'describe' | 'read'): never {
  if (error instanceof AgentAttachmentError) throw error
  if (isAttachmentStorageConfigurationError(error)) throw error
  if (isAbortError(error)) throw error
  if (isCrudHttpError(error)) {
    const body = error.body && typeof error.body === 'object' ? (error.body as Record<string, unknown>) : {}
    const code = typeof body.code === 'string' ? body.code : null
    if (error.status === 504) {
      throw new AgentAttachmentError('agent_attachment_access_timeout', 'Attachment access evaluation timed out', {
        cause: error,
      })
    }
    if (error.status === 503 && code === 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED') {
      throw new AgentAttachmentError(
        'agent_attachment_bounded_read_unsupported',
        'Storage driver does not support bounded streaming reads',
        { attachmentId, cause: error },
      )
    }
    if (error.status === 413 || code === 'ATTACHMENT_SIZE_LIMIT_EXCEEDED') {
      throw new AgentAttachmentError(
        'agent_attachment_limit_exceeded',
        'Attachment exceeded the permitted byte budget',
        { attachmentId, cause: error },
      )
    }
    if (error.status === 401 || error.status === 403) {
      throw new AgentAttachmentError('agent_attachment_access_denied', 'Attachment access denied', {
        cause: error,
      })
    }
    if (error.status === 404) {
      if (phase === 'read' && body.error === 'File not available') {
        throw new AgentAttachmentError('agent_attachment_unreadable', 'Attachment content could not be read', {
          attachmentId,
          cause: error,
        })
      }
      throw new AgentAttachmentError('agent_attachment_not_found', 'Attachment not found', { cause: error })
    }
  }
  throw new AgentAttachmentError('agent_attachment_unreadable', 'Failed to read attachment', {
    attachmentId,
    cause: error,
  })
}

export async function resolveVerifiedApiKeySessionUserId(
  container: AwilixContainer,
  apiKeyId: string,
  tenantId: string,
  organizationId: string,
): Promise<string | null> {
  if (!UUID_RE.test(apiKeyId)) return null
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const key = await findOneWithDecryption(
      em,
      ApiKey,
      { id: apiKeyId, tenantId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
    if (!key) return null
    return await resolveVerifiedSessionKeyUserId(em, key)
  } catch (err) {
    logger.warn('Failed to resolve verified session key userId; evaluating API key without session user', {
      apiKeyId,
      error: err instanceof Error ? err.message : String(err),
    })
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.api_key_session_user_resolve_failed',
        attributes: { apiKeyId },
      })
    } catch {
      // Telemetry reporting must not break fail-closed attachment authorization.
    }
    return null
  }
}

export async function buildInvokerAttachmentAuth(
  container: AwilixContainer,
  ctx: Pick<AgentRunCtx, 'tenantId' | 'organizationId' | 'userId' | 'invoker'>,
): Promise<NonNullable<AuthContext>> {
  const tenantId = typeof ctx.tenantId === 'string' ? ctx.tenantId.trim() : ''
  const organizationId = typeof ctx.organizationId === 'string' ? ctx.organizationId.trim() : ''
  if (!tenantId || !organizationId) {
    throw new AgentAttachmentError('agent_attachment_access_denied', 'Attachment reads require tenant and organization scope')
  }
  const invoker = resolveInvoker(ctx)
  if (!invoker) {
    throw new AgentAttachmentError('agent_attachment_access_denied', 'No authenticated invoker for attachment read')
  }
  switch (invoker.kind) {
    case 'user': {
      if (!UUID_RE.test(invoker.userId)) {
        throw new AgentAttachmentError('agent_attachment_access_denied', 'Non-UUID user principal cannot read attachments')
      }
      return {
        sub: invoker.userId,
        userId: invoker.userId,
        tenantId,
        orgId: organizationId,
      }
    }
    case 'workflow': {
      if (!UUID_RE.test(invoker.actingUserId)) {
        throw new AgentAttachmentError('agent_attachment_access_denied', 'Non-UUID workflow principal cannot read attachments')
      }
      return {
        sub: invoker.actingUserId,
        userId: invoker.actingUserId,
        tenantId,
        orgId: organizationId,
      }
    }
    case 'agent_token': {
      if (!UUID_RE.test(invoker.agentUserId)) {
        throw new AgentAttachmentError('agent_attachment_access_denied', 'Non-UUID agent principal cannot read attachments')
      }
      return {
        sub: invoker.agentUserId,
        userId: invoker.agentUserId,
        tenantId,
        orgId: organizationId,
      }
    }
    case 'api_key': {
      const verifiedSessionUserId = await resolveVerifiedApiKeySessionUserId(
        container,
        invoker.apiKeyId,
        tenantId,
        organizationId,
      )
      return {
        sub: `api_key:${invoker.apiKeyId}`,
        isApiKey: true,
        keyId: invoker.apiKeyId,
        ...(verifiedSessionUserId ? { userId: verifiedSessionUserId } : {}),
        tenantId,
        orgId: organizationId,
      }
    }
  }
}

export type AuthorizedAttachmentServicePort = Pick<
  Required<AttachmentService>,
  'describeManyAuthorized' | 'readAuthorized'
>

export function resolveAuthorizedAttachmentService(container: AwilixContainer): AuthorizedAttachmentServicePort {
  let service: AttachmentService | null = null
  try {
    service = container.resolve<AttachmentService>('attachmentService')
  } catch {
    service = null
  }
  if (
    !service ||
    typeof service.describeManyAuthorized !== 'function' ||
    typeof service.readAuthorized !== 'function'
  ) {
    throw new AgentAttachmentError(
      'agent_attachment_service_unavailable',
      'attachmentService is unavailable or does not implement authorized read methods',
    )
  }
  return service as AuthorizedAttachmentServicePort
}

export type ResolveNativeAttachmentsInput = {
  container: AwilixContainer
  agentId: string
  entry: AgentRegistryEntry
  files: AgentFileInput
  ctx: AgentRunCtx
  effectiveAcl: InvokerAcl
  signal?: AbortSignal
  env?: Record<string, string | undefined>
}

export type ResolvedNativeAttachments = {
  preResolvedParts: AiPreResolvedAttachmentPart[]
  persistedAttachments: PersistedRunInputAttachment[]
  textSpans: UntrustedSpan[]
  totalBytes: number
  mediaTypes: string[]
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export async function resolveNativeAttachments(
  input: ResolveNativeAttachmentsInput,
): Promise<ResolvedNativeAttachments> {
  const { container, agentId, entry, files, ctx, effectiveAcl, signal, env } = input
  if (files.attachments.length === 0) {
    return {
      preResolvedParts: [],
      persistedAttachments: [],
      textSpans: [],
      totalBytes: 0,
      mediaTypes: [],
    }
  }

  // Gate 1: Block nested delegate_agent sub-runs from reading attachments.
  if (Boolean(ctx.parentRunId ?? getCurrentRunId())) {
    throw new AgentAttachmentError(
      'agent_attachment_not_accepted',
      'Nested delegated sub-runs may not receive input attachments',
    )
  }

  // Gate 2: Require explicit opt-in via acceptedMediaTypes.
  const acceptedClasses = entry.acceptedMediaTypes ?? []
  if (acceptedClasses.length === 0) {
    throw new AgentAttachmentError(
      'agent_attachment_not_accepted',
      `Agent "${agentId}" does not declare acceptedMediaTypes`,
    )
  }
  const acceptedSet = new Set<AiAgentAcceptedMediaType>(acceptedClasses)

  // Gate 3: Attachment count ceiling.
  const limits = resolveEffectiveAttachmentLimits(entry.attachmentLimits, env)
  if (files.attachments.length > limits.maxCount) {
    throw new AgentAttachmentError(
      'agent_attachment_limit_exceeded',
      `Attachment count ${files.attachments.length} exceeds limit ${limits.maxCount}`,
    )
  }

  // Gate 4: Effective ACL must hold attachments.view before any DB lookup.
  const hasAttachmentsView = authorizeFeatures(['attachments.view'], {
    grantedFeatures: effectiveAcl.features,
    unrestricted: effectiveAcl.isSuperAdmin,
  })
  if (!hasAttachmentsView) {
    throw new AgentAttachmentError(
      'agent_attachment_access_denied',
      'Effective ACL does not authorize attachments.view',
    )
  }

  // Gate 5: Build invoker AuthContext (strictly non-null scope, verified session user for API keys).
  const invokerAuth = await buildInvokerAttachmentAuth(container, ctx)

  // Gate 6: Resolve attachmentService via DI.
  const attachmentService = resolveAuthorizedAttachmentService(container)

  // Phase A: Batched metadata authorization (zero bytes allocated).
  const attachmentIds = files.attachments.map((item) => item.attachmentId)
  let described: AuthorizedAttachmentMetadata[]
  try {
    described = await attachmentService.describeManyAuthorized({
      attachmentIds,
      auth: invokerAuth,
      requirePrivateReadFeature: true,
      onDenied: 'throw',
    })
  } catch (error) {
    mapAttachmentServiceError(error, undefined, 'describe')
  }

  const metaById = new Map(described.map((meta) => [meta.id, meta]))
  type PlannedAttachment = {
    spec: AgentFileInput['attachments'][number]
    meta: AuthorizedAttachmentMetadata
    mediaClass: AiAgentAcceptedMediaType
    normalizedMime: string
    perTypeLimit: number
  }
  const planned: PlannedAttachment[] = []
  let declaredTotalBytes = 0
  let needsImage = false
  let needsPdf = false

  for (const spec of files.attachments) {
    const meta = metaById.get(spec.attachmentId)
    if (!meta) {
      throw new AgentAttachmentError('agent_attachment_not_found', 'Attachment not found')
    }
    const normalizedMime = normalizeAttachmentMimeType(meta.mimeType)
    const mediaClass = classifyNativeAttachmentMime(normalizedMime)
    if (!mediaClass) {
      throw new AgentAttachmentError(
        'agent_attachment_unsupported_type',
        `Unsupported MIME type for attachment`,
        { attachmentId: meta.id },
      )
    }
    if (!acceptedSet.has(mediaClass)) {
      throw new AgentAttachmentError(
        'agent_attachment_not_accepted',
        `Agent "${agentId}" does not accept "${mediaClass}" attachments`,
        { attachmentId: meta.id },
      )
    }
    if (meta.fileSize <= 0) {
      throw new AgentAttachmentError('agent_attachment_empty_content', 'Attachment file is empty', {
        attachmentId: meta.id,
      })
    }
    const perTypeLimit =
      mediaClass === 'image'
        ? limits.maxImageBytes
        : mediaClass === 'pdf'
          ? limits.maxPdfBytes
          : limits.maxTextBytes
    if (meta.fileSize > perTypeLimit) {
      throw new AgentAttachmentError(
        'agent_attachment_limit_exceeded',
        `Attachment size ${meta.fileSize} exceeds ${mediaClass} limit ${perTypeLimit}`,
        { attachmentId: meta.id },
      )
    }
    declaredTotalBytes += meta.fileSize
    if (declaredTotalBytes > limits.maxTotalBytes) {
      throw new AgentAttachmentError(
        'agent_attachment_limit_exceeded',
        `Combined attachment size exceeds total limit ${limits.maxTotalBytes}`,
        { attachmentId: meta.id },
      )
    }
    if (mediaClass === 'image') needsImage = true
    if (mediaClass === 'pdf') needsPdf = true
    planned.push({ spec, meta, mediaClass, normalizedMime, perTypeLimit })
  }

  // Phase A: Pure model-capability pre-flight (no client creation, zero replay slot consumption).
  if (needsImage || needsPdf) {
    const targetMeta = await resolveAgentTargetModelMetadata({
      agentId,
      agent: {
        id: entry.id,
        moduleId: entry.moduleId,
        defaultModel: entry.defaultModel,
        defaultProvider: entry.defaultProvider,
        ...(entry.allowRuntimeOverride !== undefined ? { allowRuntimeOverride: entry.allowRuntimeOverride } : {}),
      },
      container,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      env,
    })
    if (targetMeta) {
      if (Array.isArray(targetMeta.inputModalities)) {
        if (needsImage && !targetMeta.inputModalities.includes('image')) {
          throw new AgentAttachmentError(
            'agent_attachment_model_unsupported',
            `Target model "${targetMeta.providerId}/${targetMeta.modelId}" does not support image inputs`,
          )
        }
        if (needsPdf && !targetMeta.inputModalities.includes('pdf')) {
          throw new AgentAttachmentError(
            'agent_attachment_model_unsupported',
            `Target model "${targetMeta.providerId}/${targetMeta.modelId}" does not support native PDF inputs`,
          )
        }
      } else if (needsPdf && !NATIVE_PDF_CAPABLE_PROVIDERS.has(targetMeta.providerId)) {
        throw new AgentAttachmentError(
          'agent_attachment_model_unsupported',
          `Target provider "${targetMeta.providerId}" does not declare native PDF input support`,
        )
      }
    }
  }

  // Phase B: Sequential bounded streaming read, content validation, and SHA-256 digesting.
  const preResolvedParts: AiPreResolvedAttachmentPart[] = []
  const persistedAttachments: PersistedRunInputAttachment[] = []
  const textSpans: UntrustedSpan[] = []
  const mediaTypes = new Set<string>()
  let totalBytesRead = 0

  for (const item of planned) {
    const remainingBudget = limits.maxTotalBytes - totalBytesRead
    const perFileMaxBytes = Math.min(item.perTypeLimit, remainingBudget)
    if (perFileMaxBytes <= 0) {
      throw new AgentAttachmentError(
        'agent_attachment_limit_exceeded',
        'Remaining total attachment byte budget exhausted',
        { attachmentId: item.meta.id },
      )
    }

    let content
    try {
      content = await attachmentService.readAuthorized({
        attachmentId: item.meta.id,
        auth: invokerAuth,
        requirePrivateReadFeature: true,
        maxBytes: perFileMaxBytes,
        signal,
      })
    } catch (error) {
      mapAttachmentServiceError(error, item.meta.id, 'read')
    }

    const actualBytes = content.buffer.byteLength
    if (actualBytes === 0) {
      throw new AgentAttachmentError('agent_attachment_empty_content', 'Attachment file is empty', {
        attachmentId: item.meta.id,
      })
    }
    if (actualBytes > item.perTypeLimit || totalBytesRead + actualBytes > limits.maxTotalBytes) {
      throw new AgentAttachmentError(
        'agent_attachment_limit_exceeded',
        'Attachment bytes exceeded configured limit',
        { attachmentId: item.meta.id },
      )
    }
    totalBytesRead += actualBytes
    mediaTypes.add(item.normalizedMime)

    const sha256 = createHash('sha256').update(content.buffer).digest('hex')
    const displayAs = sanitizeAttachmentDisplayName(item.spec.as)
    const modelFileName = displayAs ?? sanitizeAttachmentDisplayName(content.fileName) ?? 'attachment'

    if (item.mediaClass === 'file') {
      let textContent: string
      try {
        textContent = utf8FatalDecoder.decode(content.buffer)
      } catch (decodeErr) {
        throw new AgentAttachmentError(
          'agent_attachment_unsupported_type',
          'Text attachment is not valid UTF-8',
          { attachmentId: item.meta.id, cause: decodeErr },
        )
      }
      if (textContent.includes('\u0000')) {
        throw new AgentAttachmentError(
          'agent_attachment_unsupported_type',
          'Text attachment contains NUL bytes',
          { attachmentId: item.meta.id },
        )
      }
      if (textContent.trim().length === 0) {
        throw new AgentAttachmentError(
          'agent_attachment_empty_content',
          'Text attachment contains only whitespace',
          { attachmentId: item.meta.id },
        )
      }
      if (textContent.length > limits.maxTextChars) {
        throw new AgentAttachmentError(
          'agent_attachment_limit_exceeded',
          `Text attachment length ${textContent.length} exceeds limit ${limits.maxTextChars} chars`,
          { attachmentId: item.meta.id },
        )
      }
      preResolvedParts.push({
        kind: 'text',
        attachmentId: content.id,
        fileName: modelFileName,
        mediaType: item.normalizedMime,
        textContent,
      })
      textSpans.push({
        sourceKind: 'document',
        sourceRef: content.id,
        locator: 'attachment:text',
        text: textContent,
      })
      persistedAttachments.push({
        attachmentId: content.id,
        ...(displayAs ? { as: displayAs } : {}),
        fileName: content.fileName,
        mimeType: item.normalizedMime,
        fileSize: actualBytes,
        sha256,
        delivery: 'text',
      })
    } else {
      const data = new Uint8Array(
        content.buffer.buffer,
        content.buffer.byteOffset,
        content.buffer.byteLength,
      )
      preResolvedParts.push({
        kind: 'file',
        attachmentId: content.id,
        fileName: modelFileName,
        mediaType: item.normalizedMime,
        data,
      })
      persistedAttachments.push({
        attachmentId: content.id,
        ...(displayAs ? { as: displayAs } : {}),
        fileName: content.fileName,
        mimeType: item.normalizedMime,
        fileSize: actualBytes,
        sha256,
        delivery: 'bytes',
      })
    }
  }

  return {
    preResolvedParts,
    persistedAttachments,
    textSpans,
    totalBytes: totalBytesRead,
    mediaTypes: [...mediaTypes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  }
}
