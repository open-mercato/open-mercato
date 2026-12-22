import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ProgressJob } from '../../progress/data/entities'
import {
  PROGRESS_JOB_INTERNAL_META_PREFIX,
  type ProgressService,
  type ProgressServiceContext,
} from '../../progress/lib/progressService'
import { CommunicationChannel } from '../data/entities'
import { getChannelAdapterRegistry } from '../lib/adapter-registry-singleton'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from '../lib/queue'
import {
  IMPORT_HISTORY_MAX_CONTACT_EMAILS,
  getImportHistoryLimits,
  type ImportHistoryLimits,
} from '../lib/import-history-limits'

/**
 * Spec B § Phase B6 — operator-triggered backlog import.
 *
 * Validates the channel + adapter capability, creates a `ProgressJob`, then
 * enqueues a `channel-import-history` job. Returns the job id so the UI can
 * track progress via the existing ProgressTopBar.
 *
 * Concurrency guard: a second call while an import of the channel is pending
 * or running returns a 409 envelope via `createCrudFormError`. This check is
 * best-effort; the worker's claim (`claimChannelImport`: a short advisory
 * transaction lock, then the job heartbeat) is what keeps two imports of one
 * mailbox from overlapping.
 *
 * Resume: when the channel's latest import failed or was cancelled with a
 * stored resume point and the same settings, the new job starts from that
 * point instead of the first page (see `findImportResumePoint`).
 */

export function createQueueImportHistorySchema(limits: ImportHistoryLimits = getImportHistoryLimits()) {
  return z.object({
    channelId: z.string().uuid(),
    sinceDays: z.number().int().min(1).max(limits.maxSinceDays).default(limits.defaultSinceDays),
    contactEmails: z
      .array(z.string().email().max(255))
      .max(IMPORT_HISTORY_MAX_CONTACT_EMAILS)
      .optional(),
    maxMessages: z.number().int().min(1).max(limits.maxMessages).default(limits.defaultMaxMessages),
  })
}

export type QueueImportHistorySchema = ReturnType<typeof createQueueImportHistorySchema>

let cachedSchema: { key: string; schema: QueueImportHistorySchema } | null = null

/**
 * The ceilings come from env, which a test may change after this module was
 * imported, so the schema is rebuilt whenever the effective limits differ from
 * the ones the cached instance was built with.
 */
export function getQueueImportHistorySchema(): QueueImportHistorySchema {
  const limits = getImportHistoryLimits()
  const key = `${limits.maxSinceDays}:${limits.maxMessages}`
  if (!cachedSchema || cachedSchema.key !== key) {
    cachedSchema = { key, schema: createQueueImportHistorySchema(limits) }
  }
  return cachedSchema.schema
}

/** Retained for callers that need a statically typed schema instance. */
export const queueImportHistorySchema = getQueueImportHistorySchema()

export type QueueImportHistoryInput = z.infer<QueueImportHistorySchema>

export interface QueueImportHistoryScope {
  tenantId: string
  organizationId: string
  userId?: string | null
}

export interface QueueImportHistoryResult {
  progressJobId: string
  totalCountHint: number
}

export const CHANNEL_IMPORT_HISTORY_JOB_TYPE = 'communication_channels.channel.import_history'

export interface ChannelImportHistoryJobPayload {
  progressJobId: string
  channelId: string
  sinceDays: number
  contactEmails?: string[]
  maxMessages: number
  scope: { tenantId: string; organizationId: string }
  /** Locale of the operator who queued the import; the worker words its stop messages in it. */
  locale?: string
}

/**
 * Where an interrupted import continues. Stored on the progress job's `meta`
 * after every page; read back by a queue retry of that job, and copied into a
 * new job when the user starts the same import again. All reads and writes of
 * the stored shape go through the helpers below.
 *
 * The cursor is provider-specific and can embed the search query, including
 * the `contactEmails` addresses, so it is stored under an internal meta key
 * (`PROGRESS_JOB_INTERNAL_META_PREFIX`): the progress API and progress events
 * never send it to clients.
 */
export interface ImportResumePoint {
  /** `buildImportResumeKey` of the settings the cursor was produced under. */
  key: string
  /** Opaque adapter cursor for the next page. */
  cursor: string
  processedCount: number
  importedCount: number
}

export const IMPORT_RESUME_META_KEY = `${PROGRESS_JOB_INTERNAL_META_PREFIX}importResume`
const IMPORT_RESUME_VERSION = 1

/**
 * Identifies an import's settings. A cursor is only valid for the query it was
 * produced by, so a resume point is used only when the key matches.
 */
export function buildImportResumeKey(input: {
  sinceDays: number
  maxMessages: number
  contactEmails?: string[] | null
  inboundSourcesVersion: number | null
}): string {
  const contactEmails = Array.from(new Set((input.contactEmails ?? []).map((email) => email.trim().toLowerCase()))).sort()
  return createHash('sha256')
    .update(JSON.stringify([input.sinceDays, input.maxMessages, contactEmails, input.inboundSourcesVersion]))
    .digest('hex')
    .slice(0, 32)
}

export function readImportResumePoint(
  meta: Record<string, unknown> | null | undefined,
  key: string,
): ImportResumePoint | null {
  const stored = meta?.[IMPORT_RESUME_META_KEY]
  if (!stored || typeof stored !== 'object') return null
  const candidate = stored as Record<string, unknown>
  if (candidate.v !== IMPORT_RESUME_VERSION || candidate.key !== key) return null
  if (typeof candidate.cursor !== 'string' || candidate.cursor.length === 0) return null
  const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0)
  return {
    key,
    cursor: candidate.cursor,
    processedCount: count(candidate.processedCount),
    importedCount: count(candidate.importedCount),
  }
}

/** The `meta` patch that stores `point`, or clears the stored point when `null`. */
export function importResumeMeta(point: ImportResumePoint | null): Record<string, unknown> {
  return { [IMPORT_RESUME_META_KEY]: point ? { v: IMPORT_RESUME_VERSION, ...point } : null }
}

/**
 * The resume point of the channel's latest import, when that import stopped
 * (failed or cancelled) and was started with the same settings. A completed
 * latest import means the next one starts from the first page. The settings
 * key includes the inbound sources version, so after the sources change the
 * next import starts over: the cursor remembers the old labels.
 */
export async function findImportResumePoint(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  channelId: string,
  key: string,
): Promise<ImportResumePoint | null> {
  const latest = await findOneWithDecryption(
    em,
    ProgressJob,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      jobType: CHANNEL_IMPORT_HISTORY_JOB_TYPE,
      parentJobId: null,
      meta: { channelId },
    },
    { orderBy: { createdAt: 'DESC' } },
    scope,
  )
  if (!latest || (latest.status !== 'failed' && latest.status !== 'cancelled')) return null
  return readImportResumePoint(latest.meta, key)
}

async function importHistoryUnavailableMessage(): Promise<string> {
  const fallback = 'History import is unavailable because the progress module is disabled.'
  try {
    const { translate } = await resolveTranslations()
    return translate('communication_channels.errors.importHistoryUnavailable', fallback)
  } catch {
    return fallback
  }
}

async function importHistoryInProgressMessage(): Promise<string> {
  const fallback = 'A history import is already running for this channel.'
  try {
    const { translate } = await resolveTranslations()
    return translate('communication_channels.errors.importHistoryInProgress', fallback)
  } catch {
    return fallback
  }
}

export async function queueImportHistory(params: {
  container: AwilixContainer
  scope: QueueImportHistoryScope
  input: QueueImportHistoryInput
  locale?: string
}): Promise<QueueImportHistoryResult> {
  const input = getQueueImportHistorySchema().parse(params.input)
  const { container, scope } = params

  const em = (container.resolve('em') as EntityManager).fork()
  const dscope = { tenantId: scope.tenantId, organizationId: scope.organizationId }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: input.channelId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    undefined,
    dscope,
  )
  if (!channel) {
    throw createCrudFormError(
      'Channel not found',
      { channelId: 'Channel not found' },
      { status: 404 },
    )
  }
  if (!channel.isActive || channel.status !== 'connected') {
    // 409 (not 400): the request is well-formed but the channel is in a
    // conflicting state (requires_reauth / error / disconnected). The UI maps
    // this to the localized "reconnect first" flash; see spec § API Contracts.
    throw createCrudFormError(
      'Channel is not connected',
      { channelId: 'Channel must be connected to import history' },
      { status: 409 },
    )
  }

  // Adapter must declare `importHistory` — Gmail / IMAP adapters gain it
  // in Spec C. Other providers (chat, SMS) cannot do historical inbox sweeps.
  const adapter = getChannelAdapterRegistry().get(channel.providerKey)
  if (!adapter) {
    throw createCrudFormError(
      'Channel provider is not available',
      { channelId: `No adapter registered for provider "${channel.providerKey}"` },
      { status: 400 },
    )
  }
  if (typeof adapter.importHistory !== 'function') {
    throw createCrudFormError(
      'History import is not supported on this provider',
      { channelId: `Provider "${channel.providerKey}" does not support history import yet` },
      { status: 400 },
    )
  }

  // The schema above validated against the deployment-wide ceiling; some
  // providers (IMAP) have a lower ceiling of their own (see
  // `import-history-limits.ts`). Reject rather than silently truncate — the
  // adapter itself has no way to report back "I clamped your request".
  const providerLimits = getImportHistoryLimits(channel.providerKey)
  if (input.sinceDays > providerLimits.maxSinceDays) {
    throw createCrudFormError(
      'sinceDays exceeds the limit for this provider',
      { sinceDays: `Provider "${channel.providerKey}" supports at most ${providerLimits.maxSinceDays} days` },
      { status: 400 },
    )
  }
  if (input.maxMessages > providerLimits.maxMessages) {
    throw createCrudFormError(
      'maxMessages exceeds the limit for this provider',
      { maxMessages: `Provider "${channel.providerKey}" supports at most ${providerLimits.maxMessages} messages` },
      { status: 400 },
    )
  }

  const progressService = container.resolve<ProgressService | undefined>('progressService', { allowUnregistered: true })
  if (!progressService) {
    throw new CrudHttpError(503, { error: await importHistoryUnavailableMessage() })
  }
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId ?? null,
  }

  // Concurrency guard (best-effort): refuse if another import is already
  // in-flight for the same channel, scanning the small active-jobs window.
  // This check and `createJob` below are NOT atomic, and it cannot see a run the
  // stale sweep marked failed while it kept going. The worker's per-channel
  // claim is the real guard: a job that cannot claim the channel does not run,
  // and a run that loses its claim stops. Inbound ingest also dedups by the
  // `(channel_id, external_message_id)` unique index.
  const active = await progressService.getActiveJobs(progressContext)
  const conflict = active.find((job) => {
    if (job.jobType !== CHANNEL_IMPORT_HISTORY_JOB_TYPE) return false
    const meta = (job.meta ?? {}) as Record<string, unknown>
    return meta.channelId === channel.id
  })
  if (conflict) {
    const message = await importHistoryInProgressMessage()
    throw createCrudFormError(message, { channelId: message }, { status: 409 })
  }

  const resumePoint = await findImportResumePoint(
    em,
    dscope,
    channel.id,
    buildImportResumeKey({
      sinceDays: input.sinceDays,
      maxMessages: input.maxMessages,
      contactEmails: input.contactEmails,
      inboundSourcesVersion: channel.inboundSourcesUpdatedAt?.getTime() ?? null,
    }),
  )

  const progressJob = await progressService.createJob(
    {
      jobType: CHANNEL_IMPORT_HISTORY_JOB_TYPE,
      name: `Import history: ${channel.displayName ?? channel.externalIdentifier ?? channel.providerKey}`,
      description: `Import up to ${input.maxMessages} messages from the last ${input.sinceDays} days`,
      totalCount: input.maxMessages,
      cancellable: true,
      meta: {
        channelId: channel.id,
        providerKey: channel.providerKey,
        sinceDays: input.sinceDays,
        contactEmailsCount: input.contactEmails?.length ?? 0,
        maxMessages: input.maxMessages,
        ...(resumePoint ? importResumeMeta(resumePoint) : {}),
      },
    },
    progressContext,
  )

  const payload: ChannelImportHistoryJobPayload = {
    progressJobId: progressJob.id,
    channelId: channel.id,
    sinceDays: input.sinceDays,
    contactEmails: input.contactEmails,
    maxMessages: input.maxMessages,
    scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    ...(params.locale ? { locale: params.locale } : {}),
  }
  const queue = getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.importHistory)
  await queue.enqueue(payload as unknown as Record<string, unknown>)

  return { progressJobId: progressJob.id, totalCountHint: input.maxMessages }
}
