import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type {
  ProgressService,
  ProgressServiceContext,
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
 * Concurrency guard: at most one in-flight import per channel — a second call
 * while the first is still running returns a 429 envelope via
 * `createCrudFormError`. The worker itself runs with `concurrency: 1` so a
 * dropped guard is still safe.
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

async function importHistoryUnavailableMessage(): Promise<string> {
  const fallback = 'History import is unavailable because the progress module is disabled.'
  try {
    const { translate } = await resolveTranslations()
    return translate('communication_channels.errors.importHistoryUnavailable', fallback)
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
  // in-flight for the same channel. We can't query by meta in a portable way
  // without DB-specific JSON operators, so we scan the small active-jobs window.
  // This check and `createJob` below are NOT atomic — two near-simultaneous
  // requests for the same channel can both pass and enqueue. That is acceptable,
  // not corrupting: the import worker runs at concurrency 1 (duplicate jobs run
  // sequentially, never in parallel) and inbound ingest dedups by the
  // `(channel_id, external_message_id)` unique index, so the worst case is
  // wasted re-fetch work, never duplicate rows.
  const active = await progressService.getActiveJobs(progressContext)
  const conflict = active.find((job) => {
    if (job.jobType !== CHANNEL_IMPORT_HISTORY_JOB_TYPE) return false
    const meta = (job.meta ?? {}) as Record<string, unknown>
    return meta.channelId === channel.id
  })
  if (conflict) {
    throw createCrudFormError(
      'An import is already in progress for this channel',
      { channelId: 'Another history import is already running' },
      { status: 429 },
    )
  }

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
