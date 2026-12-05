import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  Ms365ContactImport,
  Ms365ContactImportLink,
  type Ms365ContactImportResultEntry,
  type Ms365ContactImportStatus,
} from '../data/entities'
import { CONTACT_IMPORT_QUEUED_ABANDON_SECONDS, CONTACT_IMPORT_RUNNING_ABANDON_SECONDS } from './contact-import-bounds'

export { CONTACT_IMPORT_QUEUED_ABANDON_SECONDS, CONTACT_IMPORT_RUNNING_ABANDON_SECONDS }
export const CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS = 45
export const CONTACT_IMPORT_TERMINAL_RETENTION_DAYS = 180
export const CONTACT_IMPORT_PENDING_LINK_RETENTION_DAYS = 30
export const CONTACT_IMPORT_RETENTION_BATCH_SIZE = 500
export const CONTACT_IMPORT_RECONCILE_LIMIT = 500

export const CONTACT_IMPORT_ACTIVE_STATUSES = ['queued', 'running'] as const
export const CONTACT_IMPORT_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const

export type ContactImportActiveStatus = (typeof CONTACT_IMPORT_ACTIVE_STATUSES)[number]
export type ContactImportTerminalStatus = (typeof CONTACT_IMPORT_TERMINAL_STATUSES)[number]

export type ContactImportScope = {
  tenantId: string
  organizationId: string
}

export type ContactImportRef = ContactImportScope & {
  importId: string
}

export type ContactImportAttempt = ContactImportRef & {
  attemptId: string
}

export type ContactImportResultCounter = 'created' | 'skipped' | 'failed'

export type LockedContactImport = {
  id: string
  userId: string
}

export type ContactImportLeaseState = {
  id: string
  userId: string
  status: Ms365ContactImportStatus
  attemptId: string | null
  progressJobId: string | null
  cancelRequestedAt: Date | null
  leaseExpired: boolean
  /** Past its abandonment bound: queued for 24 hours, or running without keepalive for 5 minutes. */
  dead: boolean
}

export type ContactImportLeaseTouch =
  | { held: false }
  | { held: true; renewed: boolean; cancelRequestedAt: Date | null }

export type ContactImportAbandonResult = { status: 'failed' | 'cancelled'; progressJobId: string | null } | null

export type ContactImportReconcileCandidate = {
  id: string
  userId: string
  status: ContactImportActiveStatus
  progressJobId: string | null
  cancelRequestedAt: Date | null
  stale: boolean
}

export type CreateContactImportInput = ContactImportScope & {
  userId: string
  channelId: string
  items: unknown[]
}

export type CreateContactImportResult =
  | { ok: true; record: Ms365ContactImport }
  | { ok: false; reason: 'import_in_progress' }

export type ContactImportItemResultInput = ContactImportAttempt & {
  entry: Ms365ContactImportResultEntry
  counter: ContactImportResultCounter
}

export type FinalizeContactImportItemInput = ContactImportItemResultInput & {
  graphContactId: string
  personEntityId: string
  companyEntityId?: string | null
  now?: Date
}

export type FinalizeContactImportItemResult =
  | { held: false }
  | { held: true; link: 'done' | 'deleted'; appended: boolean }

export type RejectedContactImportItemInput = ContactImportItemResultInput & {
  graphContactId: string
}

export type ContactImportRetentionBatchOptions = {
  batchSize?: number
}

type IdRow = { id: string }

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function toBoolean(value: unknown): boolean {
  return value === true || value === 't' || value === 'true'
}

function resolveBatchSize(options: ContactImportRetentionBatchOptions | undefined): number {
  const batchSize = options?.batchSize ?? CONTACT_IMPORT_RETENTION_BATCH_SIZE
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > CONTACT_IMPORT_RETENTION_BATCH_SIZE) {
    throw new Error('[internal] contact import retention batch size must be an integer between 1 and 500')
  }
  return batchSize
}

function counterIncrements(counter: ContactImportResultCounter): { created: number; skipped: number; failed: number } {
  return {
    created: counter === 'created' ? 1 : 0,
    skipped: counter === 'skipped' ? 1 : 0,
    failed: counter === 'failed' ? 1 : 0,
  }
}

function withoutPersonEntityId(entry: Ms365ContactImportResultEntry): Ms365ContactImportResultEntry {
  const stripped: Ms365ContactImportResultEntry = { ...entry }
  delete stripped.personEntityId
  return stripped
}

function abandonBoundColumn(status: ContactImportActiveStatus) {
  return status === 'running' ? sql.raw('updated_at') : sql.raw('created_at')
}

function abandonBoundSeconds(status: ContactImportActiveStatus): number {
  return status === 'running' ? CONTACT_IMPORT_RUNNING_ABANDON_SECONDS : CONTACT_IMPORT_QUEUED_ABANDON_SECONDS
}

function isUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  return (error as { code?: unknown }).code === '23505'
}

export async function createContactImport(
  em: EntityManager,
  input: CreateContactImportInput,
): Promise<CreateContactImportResult> {
  const fork = em.fork()
  const record = fork.create(Ms365ContactImport, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    userId: input.userId,
    channelId: input.channelId,
    status: 'queued',
    itemCount: input.items.length,
    requestItems: input.items,
    resultItems: null,
  })
  try {
    await fork.persist(record).flush()
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: 'import_in_progress' }
    throw error
  }
  return { ok: true, record }
}

export async function findContactImport(
  em: EntityManager,
  ref: ContactImportRef,
): Promise<Ms365ContactImport | null> {
  return findOneWithDecryption(
    em,
    Ms365ContactImport,
    { id: ref.importId, tenantId: ref.tenantId, organizationId: ref.organizationId },
    undefined,
    { tenantId: ref.tenantId, organizationId: ref.organizationId },
  )
}

export async function findActiveContactImportForUser(
  em: EntityManager,
  input: ContactImportScope & { userId: string },
): Promise<Ms365ContactImport | null> {
  return findOneWithDecryption(
    em,
    Ms365ContactImport,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      status: { $in: [...CONTACT_IMPORT_ACTIVE_STATUSES] },
    },
    { orderBy: { createdAt: 'desc' } },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export async function findLatestContactImportForUser(
  em: EntityManager,
  input: ContactImportScope & { userId: string },
): Promise<Ms365ContactImport | null> {
  return findOneWithDecryption(
    em,
    Ms365ContactImport,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
    },
    { orderBy: { createdAt: 'desc' } },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export function readContactImportRequestItems(record: Pick<Ms365ContactImport, 'requestItems'>): unknown {
  const raw = record.requestItems
  return typeof raw === 'string' ? parseDecryptedFieldValue(raw) : raw ?? null
}

export async function findContactImportLink(
  em: EntityManager,
  input: ContactImportScope & { userId: string; graphContactId: string },
): Promise<Ms365ContactImportLink | null> {
  return findOneWithDecryption(
    em,
    Ms365ContactImportLink,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      graphContactId: input.graphContactId,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export async function findContactImportLinksByContactIds(
  em: EntityManager,
  input: ContactImportScope & { userId: string; graphContactIds: string[] },
): Promise<Ms365ContactImportLink[]> {
  const ids = Array.from(new Set(input.graphContactIds.filter((value) => value.length > 0)))
  if (ids.length === 0) return []
  return findWithDecryption(
    em,
    Ms365ContactImportLink,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      graphContactId: { $in: ids },
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export async function setContactImportProgressJob(
  em: EntityManager,
  input: ContactImportRef & { progressJobId: string },
): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set progress_job_id = ${input.progressJobId}
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and progress_job_id is null
      and status = 'queued'
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

export async function failQueuedContactImport(
  em: EntityManager,
  input: ContactImportRef & { errorCode: string },
): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set status = 'failed', error_code = ${input.errorCode}, request_items = null, attempt_id = null,
      completed_at = now(), updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and status = 'queued'
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

export async function cancelQueuedContactImport(
  em: EntityManager,
  ref: ContactImportRef,
): Promise<{ cancelled: boolean; progressJobId: string | null }> {
  const { rows } = await sql<{ id: string; progress_job_id: string | null }>`
    update channel_ms365_contact_imports
    set status = 'cancelled', request_items = null, attempt_id = null, completed_at = now(), updated_at = now()
    where id = ${ref.importId}
      and tenant_id = ${ref.tenantId}
      and organization_id = ${ref.organizationId}
      and status = 'queued'
    returning id, progress_job_id`
    .execute(em.getKysely())
  const row = rows[0]
  return row ? { cancelled: true, progressJobId: row.progress_job_id ?? null } : { cancelled: false, progressJobId: null }
}

/**
 * `DELETE imports/:id` on a running row whose worker is dead (no keepalive for
 * the lease takeover bound): cancel it at once in one compare-and-set.
 */
export async function cancelStaleRunningContactImport(
  em: EntityManager,
  ref: ContactImportRef,
): Promise<{ cancelled: boolean; progressJobId: string | null }> {
  const { rows } = await sql<{ id: string; progress_job_id: string | null }>`
    update channel_ms365_contact_imports
    set status = 'cancelled', request_items = null, attempt_id = null,
      cancel_requested_at = coalesce(cancel_requested_at, now()), completed_at = now(), updated_at = now()
    where id = ${ref.importId}
      and tenant_id = ${ref.tenantId}
      and organization_id = ${ref.organizationId}
      and status = 'running'
      and updated_at < now() - make_interval(secs => ${CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS})
    returning id, progress_job_id`
    .execute(em.getKysely())
  const row = rows[0]
  return row ? { cancelled: true, progressJobId: row.progress_job_id ?? null } : { cancelled: false, progressJobId: null }
}

export async function requestContactImportCancel(em: EntityManager, ref: ContactImportRef): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set cancel_requested_at = coalesce(cancel_requested_at, now())
    where id = ${ref.importId}
      and tenant_id = ${ref.tenantId}
      and organization_id = ${ref.organizationId}
      and status = 'running'
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

export async function acquireContactImportLease(em: EntityManager, attempt: ContactImportAttempt): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set status = 'running', attempt_id = ${attempt.attemptId}, updated_at = now()
    where id = ${attempt.importId}
      and tenant_id = ${attempt.tenantId}
      and organization_id = ${attempt.organizationId}
      and (
        (status = 'queued' and created_at >= now() - make_interval(secs => ${CONTACT_IMPORT_QUEUED_ABANDON_SECONDS}))
        or (
          status = 'running'
          and updated_at < now() - make_interval(secs => ${CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS})
          and updated_at >= now() - make_interval(secs => ${CONTACT_IMPORT_RUNNING_ABANDON_SECONDS})
        )
      )
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

export async function readContactImportLeaseState(
  em: EntityManager,
  ref: ContactImportRef,
): Promise<ContactImportLeaseState | null> {
  const { rows } = await sql<{
    id: string
    user_id: string
    status: Ms365ContactImportStatus
    attempt_id: string | null
    progress_job_id: string | null
    cancel_requested_at: unknown
    lease_expired: unknown
    dead: unknown
  }>`
    select id, user_id, status, attempt_id, progress_job_id, cancel_requested_at,
      (updated_at < now() - make_interval(secs => ${CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS})) as lease_expired,
      (
        (status = 'queued' and created_at < now() - make_interval(secs => ${CONTACT_IMPORT_QUEUED_ABANDON_SECONDS}))
        or (status = 'running' and updated_at < now() - make_interval(secs => ${CONTACT_IMPORT_RUNNING_ABANDON_SECONDS}))
      ) as dead
    from channel_ms365_contact_imports
    where id = ${ref.importId}
      and tenant_id = ${ref.tenantId}
      and organization_id = ${ref.organizationId}`
    .execute(em.getKysely())
  const row = rows[0]
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    attemptId: row.attempt_id ?? null,
    progressJobId: row.progress_job_id ?? null,
    cancelRequestedAt: toDate(row.cancel_requested_at),
    leaseExpired: toBoolean(row.lease_expired),
    dead: toBoolean(row.dead),
  }
}

export async function isContactImportLeaseHeld(em: EntityManager, attempt: ContactImportAttempt): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    select id
    from channel_ms365_contact_imports
    where id = ${attempt.importId}
      and tenant_id = ${attempt.tenantId}
      and organization_id = ${attempt.organizationId}
      and attempt_id = ${attempt.attemptId}
      and status = 'running'`
    .execute(em.getKysely())
  return rows.length > 0
}

/**
 * Keepalive of the owning attempt. A row whose cancel request is older than
 * the takeover bound is no longer renewed, so an item hung in a command cannot
 * keep a cancelled row alive; the dead-attempt rules then apply.
 */
export async function touchContactImportLease(
  em: EntityManager,
  attempt: ContactImportAttempt,
): Promise<ContactImportLeaseTouch> {
  const { rows } = await sql<{ cancel_requested_at: unknown; renewed: unknown }>`
    update channel_ms365_contact_imports
    set updated_at = case
      when cancel_requested_at < now() - make_interval(secs => ${CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS}) then updated_at
      else now()
    end
    where id = ${attempt.importId}
      and tenant_id = ${attempt.tenantId}
      and organization_id = ${attempt.organizationId}
      and attempt_id = ${attempt.attemptId}
      and status = 'running'
    returning cancel_requested_at,
      (cancel_requested_at is null
        or cancel_requested_at >= now() - make_interval(secs => ${CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS})) as renewed`
    .execute(em.getKysely())
  const row = rows[0]
  if (!row) return { held: false }
  return { held: true, renewed: toBoolean(row.renewed), cancelRequestedAt: toDate(row.cancel_requested_at) }
}

export async function finishContactImportAttempt(
  em: EntityManager,
  input: ContactImportAttempt & { status: ContactImportTerminalStatus; errorCode?: string | null },
): Promise<boolean> {
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set status = ${input.status}, error_code = ${input.errorCode ?? null}, request_items = null, attempt_id = null,
      completed_at = now(), updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and attempt_id = ${input.attemptId}
      and status = 'running'
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

/**
 * Job-level failure of the owning attempt. Cancellation wins: when the row's
 * `cancel_requested_at` or the job's cancel signal is set, the row ends
 * `cancelled` instead of `failed`. Returns the written status, or `null` when
 * the attempt no longer holds the lease.
 */
export async function failContactImportAttempt(
  em: EntityManager,
  input: ContactImportAttempt & { errorCode: string; jobCancelRequested: boolean },
): Promise<'failed' | 'cancelled' | null> {
  const jobCancelRequested = input.jobCancelRequested === true
  const { rows } = await sql<{ status: 'failed' | 'cancelled' }>`
    update channel_ms365_contact_imports
    set status = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then 'cancelled' else 'failed' end,
      error_code = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then null else ${input.errorCode} end,
      request_items = null, attempt_id = null, completed_at = now(), updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and attempt_id = ${input.attemptId}
      and status = 'running'
    returning status`
    .execute(em.getKysely())
  return rows[0]?.status ?? null
}

export async function appendContactImportResult(
  em: EntityManager,
  input: ContactImportItemResultInput,
): Promise<boolean> {
  const increments = counterIncrements(input.counter)
  const indexProbe = JSON.stringify([{ index: input.entry.index }])
  const { rows } = await sql<IdRow>`
    update channel_ms365_contact_imports
    set result_items = coalesce(result_items, '[]'::jsonb) || ${JSON.stringify([input.entry])}::jsonb,
      created_count = created_count + ${increments.created},
      skipped_count = skipped_count + ${increments.skipped},
      failed_count = failed_count + ${increments.failed},
      updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and attempt_id = ${input.attemptId}
      and status = 'running'
      and not (coalesce(result_items, '[]'::jsonb) @> ${indexProbe}::jsonb)
    returning id`
    .execute(em.getKysely())
  return rows.length > 0
}

export async function withLockedContactImportAttempt<T>(
  em: EntityManager,
  attempt: ContactImportAttempt,
  work: (tx: EntityManager, locked: LockedContactImport) => Promise<T>,
): Promise<{ held: false } | { held: true; value: T }> {
  return em.transactional(async (tx) => {
    const { rows } = await sql<{ id: string; user_id: string }>`
      select id, user_id
      from channel_ms365_contact_imports
      where id = ${attempt.importId}
        and tenant_id = ${attempt.tenantId}
        and organization_id = ${attempt.organizationId}
        and attempt_id = ${attempt.attemptId}
        and status = 'running'
      for update`
      .execute(tx.getKysely())
    const row = rows[0]
    if (!row) return { held: false as const }
    const value = await work(tx, { id: row.id, userId: row.user_id })
    return { held: true as const, value }
  })
}

export async function upsertPendingContactImportLink(
  em: EntityManager,
  input: ContactImportAttempt & { graphContactId: string; now?: Date },
): Promise<boolean> {
  const writtenAt = input.now ?? new Date()
  const result = await withLockedContactImportAttempt(em, input, async (tx, locked) => {
    const { rows } = await sql<IdRow>`
      insert into channel_ms365_contact_import_links
        (id, tenant_id, organization_id, user_id, graph_contact_id, state, person_entity_id, company_entity_id,
          import_id, created_at, updated_at)
      values (gen_random_uuid(), ${input.tenantId}, ${input.organizationId}, ${locked.userId}, ${input.graphContactId},
        'pending', null, null, ${input.importId}, ${writtenAt}, ${writtenAt})
      on conflict (tenant_id, organization_id, user_id, graph_contact_id) do update
        set state = 'pending', person_entity_id = null, company_entity_id = null,
          import_id = excluded.import_id, updated_at = excluded.updated_at
      returning id`
      .execute(tx.getKysely())
    return rows.length > 0
  })
  return result.held && result.value
}

export async function finalizeContactImportItem(
  em: EntityManager,
  input: FinalizeContactImportItemInput,
  isPersonLive: (tx: EntityManager) => Promise<boolean>,
): Promise<FinalizeContactImportItemResult> {
  const writtenAt = input.now ?? new Date()
  const result = await withLockedContactImportAttempt(em, input, async (tx, locked) => {
    const live = await isPersonLive(tx)
    const db = tx.getKysely()
    if (live) {
      await sql<IdRow>`
        update channel_ms365_contact_import_links
        set state = 'done', person_entity_id = ${input.personEntityId},
          company_entity_id = ${input.companyEntityId ?? null}, updated_at = ${writtenAt}
        where tenant_id = ${input.tenantId}
          and organization_id = ${input.organizationId}
          and user_id = ${locked.userId}
          and graph_contact_id = ${input.graphContactId}
          and import_id = ${input.importId}
        returning id`
        .execute(db)
    } else {
      await sql<IdRow>`
        delete from channel_ms365_contact_import_links
        where tenant_id = ${input.tenantId}
          and organization_id = ${input.organizationId}
          and user_id = ${locked.userId}
          and graph_contact_id = ${input.graphContactId}
          and import_id = ${input.importId}
        returning id`
        .execute(db)
    }
    const appended = await appendContactImportResult(tx, {
      ...input,
      entry: live ? input.entry : withoutPersonEntityId(input.entry),
    })
    return { link: live ? ('done' as const) : ('deleted' as const), appended }
  })
  if (!result.held) return { held: false }
  return { held: true, link: result.value.link, appended: result.value.appended }
}

export async function recordRejectedContactImportItem(
  em: EntityManager,
  input: RejectedContactImportItemInput,
): Promise<{ held: false } | { held: true; appended: boolean }> {
  const result = await withLockedContactImportAttempt(em, input, async (tx, locked) => {
    await sql<IdRow>`
      delete from channel_ms365_contact_import_links
      where tenant_id = ${input.tenantId}
        and organization_id = ${input.organizationId}
        and user_id = ${locked.userId}
        and graph_contact_id = ${input.graphContactId}
        and import_id = ${input.importId}
        and state = 'pending'
      returning id`
      .execute(tx.getKysely())
    return appendContactImportResult(tx, input)
  })
  if (!result.held) return { held: false }
  return { held: true, appended: result.value }
}

/**
 * A pending link whose contact matched an existing person this import did not
 * create: delete the pending link and append the `skipped_existing` entry in
 * one attempt-conditional transaction, so a person this import did not create
 * is never shown as imported.
 */
export async function resolvePendingContactImportLinkAsExisting(
  em: EntityManager,
  input: ContactImportItemResultInput & { graphContactId: string; pendingImportId: string },
): Promise<{ held: false } | { held: true; appended: boolean }> {
  const result = await withLockedContactImportAttempt(em, input, async (tx, locked) => {
    await sql<IdRow>`
      delete from channel_ms365_contact_import_links
      where tenant_id = ${input.tenantId}
        and organization_id = ${input.organizationId}
        and user_id = ${locked.userId}
        and graph_contact_id = ${input.graphContactId}
        and import_id = ${input.pendingImportId}
        and state = 'pending'
      returning id`
      .execute(tx.getKysely())
    return appendContactImportResult(tx, input)
  })
  if (!result.held) return { held: false }
  return { held: true, appended: result.value }
}

/** Whether another user's `done` link points at the person (a colleague imported the same email). */
export async function hasOtherUserDoneContactImportLink(
  em: EntityManager,
  input: ContactImportScope & { userId: string; personEntityId: string },
): Promise<boolean> {
  const link = await findOneWithDecryption(
    em,
    Ms365ContactImportLink,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      personEntityId: input.personEntityId,
      state: 'done',
      userId: { $ne: input.userId },
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  return link !== null
}

export async function listContactImportsForReconciliation(
  em: EntityManager,
  input: ContactImportScope & { userId?: string | null; limit?: number },
): Promise<ContactImportReconcileCandidate[]> {
  const limit = input.limit ?? CONTACT_IMPORT_RECONCILE_LIMIT
  const userPredicate = input.userId ? sql`and user_id = ${input.userId}` : sql``
  const { rows } = await sql<{
    id: string
    user_id: string
    status: ContactImportActiveStatus
    progress_job_id: string | null
    cancel_requested_at: unknown
    stale: unknown
  }>`
    select id, user_id, status, progress_job_id, cancel_requested_at,
      case
        when status = 'running' then updated_at < now() - make_interval(secs => ${CONTACT_IMPORT_RUNNING_ABANDON_SECONDS})
        else created_at < now() - make_interval(secs => ${CONTACT_IMPORT_QUEUED_ABANDON_SECONDS})
      end as stale
    from channel_ms365_contact_imports
    where tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      ${userPredicate}
      and status in ('queued', 'running')
    order by updated_at asc, id asc
    limit ${limit}`
    .execute(em.getKysely())
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    status: row.status,
    progressJobId: row.progress_job_id ?? null,
    cancelRequestedAt: toDate(row.cancel_requested_at),
    stale: toBoolean(row.stale),
  }))
}

/**
 * Reconciliation compare-and-set for a dead row: `updated_at` bounds a running
 * row (5 minutes), `created_at` a queued row (24 hours).
 */
export async function abandonContactImport(
  em: EntityManager,
  input: ContactImportRef & { seenStatus: ContactImportActiveStatus; jobCancelRequested: boolean },
): Promise<ContactImportAbandonResult> {
  const boundSeconds = abandonBoundSeconds(input.seenStatus)
  const jobCancelRequested = input.jobCancelRequested === true
  const { rows } = await sql<{ status: 'failed' | 'cancelled'; progress_job_id: string | null }>`
    update channel_ms365_contact_imports
    set status = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then 'cancelled' else 'failed' end,
      error_code = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then null else 'abandoned' end,
      request_items = null, attempt_id = null, completed_at = now(), updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and status = ${input.seenStatus}
      and ${abandonBoundColumn(input.seenStatus)} < now() - make_interval(secs => ${boundSeconds})
    returning status, progress_job_id`
    .execute(em.getKysely())
  const row = rows[0]
  return row ? { status: row.status, progressJobId: row.progress_job_id ?? null } : null
}

/**
 * `onJobAbandoned` compare-and-set: the queue gave up on the row's job, so it
 * is ended without waiting for its bound, provided neither its status nor its
 * attempt changed since it was read.
 */
export async function abandonContactImportAtOnce(
  em: EntityManager,
  input: ContactImportRef & {
    seenStatus: ContactImportActiveStatus
    seenAttemptId: string | null
    jobCancelRequested: boolean
  },
): Promise<ContactImportAbandonResult> {
  const jobCancelRequested = input.jobCancelRequested === true
  const { rows } = await sql<{ status: 'failed' | 'cancelled'; progress_job_id: string | null }>`
    update channel_ms365_contact_imports
    set status = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then 'cancelled' else 'failed' end,
      error_code = case when cancel_requested_at is not null or ${jobCancelRequested}::boolean
          then null else 'abandoned' end,
      request_items = null, attempt_id = null, completed_at = now(), updated_at = now()
    where id = ${input.importId}
      and tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and status = ${input.seenStatus}
      and attempt_id is not distinct from ${input.seenAttemptId}
    returning status, progress_job_id`
    .execute(em.getKysely())
  const row = rows[0]
  return row ? { status: row.status, progressJobId: row.progress_job_id ?? null } : null
}

export async function purgeExpiredContactImportsBatch(
  em: EntityManager,
  scope: ContactImportScope,
  options?: ContactImportRetentionBatchOptions,
): Promise<number> {
  const batchSize = resolveBatchSize(options)
  const { rows } = await sql<IdRow>`
    with expired as materialized (
      select id
      from channel_ms365_contact_imports
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and status in ('completed', 'failed', 'cancelled')
        and updated_at < now() - make_interval(days => ${CONTACT_IMPORT_TERMINAL_RETENTION_DAYS})
      order by updated_at asc, id asc
      limit ${batchSize}
      for update skip locked
    )
    delete from channel_ms365_contact_imports
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and status in ('completed', 'failed', 'cancelled')
      and id in (select id from expired)
    returning id`
    .execute(em.getKysely())
  return rows.length
}

export async function purgeExpiredPendingContactImportLinksBatch(
  em: EntityManager,
  scope: ContactImportScope,
  options?: ContactImportRetentionBatchOptions,
): Promise<number> {
  const batchSize = resolveBatchSize(options)
  const { rows } = await sql<IdRow>`
    with expired as materialized (
      select id
      from channel_ms365_contact_import_links
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and state = 'pending'
        and updated_at < now() - make_interval(days => ${CONTACT_IMPORT_PENDING_LINK_RETENTION_DAYS})
      order by updated_at asc, id asc
      limit ${batchSize}
      for update skip locked
    )
    delete from channel_ms365_contact_import_links
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and state = 'pending'
      and id in (select id from expired)
    returning id`
    .execute(em.getKysely())
  return rows.length
}

export async function purgeExpiredContactImportData(
  em: EntityManager,
  scope: ContactImportScope,
  options: ContactImportRetentionBatchOptions & { maxBatches: number },
): Promise<{ importsDeleted: number; linksDeleted: number }> {
  const batchSize = resolveBatchSize(options)
  if (!Number.isInteger(options.maxBatches) || options.maxBatches < 1) {
    throw new Error('[internal] contact import retention maxBatches must be a positive integer')
  }
  let importsDeleted = 0
  for (let batch = 0; batch < options.maxBatches; batch += 1) {
    const deleted = await purgeExpiredContactImportsBatch(em, scope, { batchSize })
    importsDeleted += deleted
    if (deleted < batchSize) break
  }
  let linksDeleted = 0
  for (let batch = 0; batch < options.maxBatches; batch += 1) {
    const deleted = await purgeExpiredPendingContactImportLinksBatch(em, scope, { batchSize })
    linksDeleted += deleted
    if (deleted < batchSize) break
  }
  return { importsDeleted, linksDeleted }
}

/**
 * `customers.person.deleted`: hard-delete the person's links in one statement
 * (served by the links person index). Import rows are not touched, because
 * `result_items` never holds a Graph contact id.
 */
export async function deleteContactImportLinksForPerson(
  em: EntityManager,
  input: ContactImportScope & { personEntityId: string },
): Promise<number> {
  const { rows } = await sql<IdRow>`
    delete from channel_ms365_contact_import_links
    where tenant_id = ${input.tenantId}
      and organization_id = ${input.organizationId}
      and person_entity_id = ${input.personEntityId}
    returning id`
    .execute(em.getKysely())
  return rows.length
}
