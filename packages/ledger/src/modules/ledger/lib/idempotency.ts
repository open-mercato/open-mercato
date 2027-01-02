// `Idempotency-Key` for ledger account-create operations.
//
// Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Approved
// account-create migration". Covered operations: `POST /api/ledger/accounts`
// (`ledger.accounts.create`) and the default chart-of-accounts import
// (`ledger.accounts.import_default_chart`, PR 6439), which creates accounts
// without going through `ledger.createLedgerAccount`, and the manual journal
// entry (`ledger.journal_entries.post`, `POST /api/ledger/journal-entries`),
// whose receipt `ledger.postJournalEntry` completes in its own transaction.
//
// Protocol:
// 1. The key has the form `<epoch>.<issue date YYYY-MM-DD>.<random>` with at
//    least 128 random bits (22+ base64url characters). Its epoch must be the
//    scope's current epoch and its issue date within 30 days, checked before
//    any receipt is read or reserved (`409 idempotency_key_unverifiable`).
// 2. In one short transaction holding a transaction-scoped advisory lock on
//    the (scope, actor, operation, key hash) identity, the receipt is read or
//    a `pending` receipt is reserved and committed. Only the key's SHA-256 is
//    stored, with the canonical request digest.
// 3. The operation runs. Its own transaction completes the receipt
//    (`completeIdempotencyReceiptInTransaction`) atomically with its writes,
//    fenced by the reservation's `attempt_id`; a terminal 4xx is recorded by
//    the wrapper afterwards (nothing was written). A 5xx leaves the receipt
//    pending: nothing committed, because completion is atomic with the writes.
// 4. A retry replays the original status and body with
//    `Idempotency-Replayed: true`, waits briefly for a pending attempt, or —
//    once the attempt's lease has passed — reclaims it with a new attempt id.
//    A reclaimed attempt cannot complete: its fenced update finds no row and
//    rolls its writes back. At most one attempt ever commits.
//
// The HTTP wrapper lives in lib/idempotencyHttp.ts so this file stays free of
// `next/server` (commands import it and also run outside Next: CLI, workers).
//
// The binding between the wrapper and the operation's transaction travels on
// the server-side `Request` object under a `Symbol.for` key, which a client
// cannot set.

import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isIsoDate, type BalanceScope } from './accountBalances'

export const IDEMPOTENCY_HEADER = 'Idempotency-Key'
export const IDEMPOTENCY_REPLAYED_HEADER = 'Idempotency-Replayed'
export const IDEMPOTENCY_REPLAY_WINDOW_HOURS = 24
export const IDEMPOTENCY_ISSUE_HORIZON_DAYS = 30
export const IDEMPOTENCY_SPENT_RETENTION_DAYS = 31
export const IDEMPOTENCY_ATTEMPT_LEASE_SECONDS = 30
export const IDEMPOTENCY_PENDING_WAIT_MS = 5000
export const IDEMPOTENCY_RETRY_AFTER_SECONDS = 2

export const IDEMPOTENT_OPERATIONS = ['ledger.accounts.create', 'ledger.accounts.import_default_chart', 'ledger.journal_entries.post'] as const
export type IdempotentOperation = (typeof IDEMPOTENT_OPERATIONS)[number]

const KEY_PATTERN = /^([1-9]\d{0,17})\.(\d{4}-\d{2}-\d{2})\.([A-Za-z0-9_-]{22,128})$/
const BINDING_SYMBOL = Symbol.for('open-mercato.ledger.idempotency-binding')
const DAY_MS = 24 * 60 * 60 * 1000

export type ParsedIdempotencyKey = { epoch: string; issueDate: string; random: string }

export type IdempotencyBinding = BalanceScope & {
  receiptId: string
  attemptId: string
  operation: IdempotentOperation
}

export type ReceiptRow = {
  id: string
  request_digest: string
  status: 'pending' | 'completed'
  attempt_id: string
  attempt_started_at: Date | string
  response_status: number | null
  response_body: unknown
  outcome_ref: string | null
  reserved_at: Date | string
}

export function parseIdempotencyKey(raw: string): ParsedIdempotencyKey | null {
  const match = KEY_PATTERN.exec(raw)
  if (!match || !isIsoDate(match[2])) return null
  return { epoch: match[1], issueDate: match[2], random: match[3] }
}

export function hashIdempotencyKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex')
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

/** SHA-256 of the operation and the canonical JSON of the request body (key order ignored). */
export function canonicalRequestDigest(operation: IdempotentOperation, body: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify([operation, canonicalize(body ?? null)])).digest('hex')
}

/** `unverifiable` when the key's epoch is not the scope's current one or its issue date is outside the horizon. */
export function admitIdempotencyKey(key: ParsedIdempotencyKey, currentEpoch: string, today: string): 'ok' | 'unverifiable' {
  if (key.epoch !== currentEpoch) return 'unverifiable'
  const issued = Date.parse(`${key.issueDate}T00:00:00.000Z`)
  const now = Date.parse(`${today}T00:00:00.000Z`)
  if (issued > now + DAY_MS) return 'unverifiable'
  if (now - issued > IDEMPOTENCY_ISSUE_HORIZON_DAYS * DAY_MS) return 'unverifiable'
  return 'ok'
}

export type ExistingReceiptDecision = 'mismatch' | 'replay' | 'expired' | 'wait' | 'reclaim'

export function decideExistingReceipt(receipt: ReceiptRow, digest: string, now: Date): ExistingReceiptDecision {
  if (receipt.request_digest !== digest) return 'mismatch'
  if (receipt.status === 'completed') {
    const reservedAt = new Date(receipt.reserved_at).getTime()
    return now.getTime() - reservedAt <= IDEMPOTENCY_REPLAY_WINDOW_HOURS * 60 * 60 * 1000 && receipt.response_body !== null
      ? 'replay'
      : 'expired'
  }
  const startedAt = new Date(receipt.attempt_started_at).getTime()
  return now.getTime() - startedAt > IDEMPOTENCY_ATTEMPT_LEASE_SECONDS * 1000 ? 'reclaim' : 'wait'
}

export function getIdempotencyBinding(request: Request | undefined | null): IdempotencyBinding | null {
  if (!request) return null
  const value = (request as unknown as Record<symbol, unknown>)[BINDING_SYMBOL]
  return value && typeof value === 'object' ? (value as IdempotencyBinding) : null
}

export function bindRequest(request: Request, binding: IdempotencyBinding): Request {
  Object.defineProperty(request, BINDING_SYMBOL, { value: binding, enumerable: false })
  return request
}

/**
 * Completes the receipt bound to `request` inside the operation's own
 * transaction (`em` must be the transactional EntityManager), so the outcome
 * commits or rolls back together with the operation's writes. No-op when the
 * request carries no key. Throws `503 idempotency_outcome_unknown` when the
 * reservation was reclaimed by a newer attempt; the caller's transaction then
 * rolls back and nothing is written twice.
 */
export async function completeIdempotencyReceiptInTransaction(
  em: EntityManager,
  request: Request | undefined | null,
  outcome: { status: number; body: unknown; outcomeRef: string },
): Promise<void> {
  const binding = getIdempotencyBinding(request)
  if (!binding) return
  const result = await em.execute<{ affectedRows?: number }>(
    `update ledger_idempotency_receipts
        set status = 'completed', response_status = ?, response_body = ?::jsonb, outcome_ref = ?, completed_at = now()
      where id = ? and attempt_id = ? and status = 'pending' and tenant_id = ? and organization_id = ?`,
    [outcome.status, JSON.stringify(outcome.body), outcome.outcomeRef, binding.receiptId, binding.attemptId, binding.tenantId, binding.organizationId],
    'run',
  )
  if ((result as { affectedRows?: number }).affectedRows !== 1) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(503, {
      error: 'idempotency_outcome_unknown',
      message: translate('ledger.idempotency.errors.outcomeUnknown', 'The outcome of the original request is not known yet. Retry later with the same Idempotency-Key.'),
    })
  }
}

export type ReserveResult =
  | { kind: 'reserved'; receiptId: string; attemptId: string }
  | { kind: 'existing'; receipt: ReceiptRow; decision: Exclude<ExistingReceiptDecision, 'reclaim'> }

const RECEIPT_COLUMNS = `id::text as id, request_digest, status, attempt_id::text as attempt_id, attempt_started_at,
  response_status, response_body, outcome_ref, reserved_at`

export async function loadReceipt(em: EntityManager, identity: ReceiptIdentity): Promise<ReceiptRow | null> {
  const rows = await em.execute<ReceiptRow[]>(
    `select ${RECEIPT_COLUMNS} from ledger_idempotency_receipts
      where tenant_id = ? and organization_id = ? and actor_id = ? and operation = ? and key_hash = ?`,
    [identity.tenantId, identity.organizationId, identity.actorId, identity.operation, identity.keyHash],
  )
  return rows[0] ?? null
}

export type ReceiptIdentity = BalanceScope & { actorId: string; operation: IdempotentOperation; keyHash: string }

export async function reserveOrLoad(
  em: EntityManager,
  identity: ReceiptIdentity,
  key: ParsedIdempotencyKey,
  digest: string,
): Promise<ReserveResult> {
  return em.fork().transactional(async (tem) => {
    await tem.execute(`select pg_advisory_xact_lock(hashtextextended(?, 0))`, [
      ['ledger.idempotency', identity.tenantId, identity.organizationId, identity.actorId, identity.operation, identity.keyHash].join('|'),
    ])
    const existing = await loadReceipt(tem, identity)
    const attemptId = crypto.randomUUID()
    if (!existing) {
      const rows = await tem.execute<Array<{ id: string }>>(
        `insert into ledger_idempotency_receipts
           (tenant_id, organization_id, actor_id, operation, key_hash, key_epoch, key_issue_date, request_digest,
            status, attempt_id, attempt_started_at, reserved_at)
         values (?, ?, ?, ?, ?, ?::bigint, ?::date, ?, 'pending', ?, now(), now())
         returning id::text as id`,
        [identity.tenantId, identity.organizationId, identity.actorId, identity.operation, identity.keyHash, key.epoch, key.issueDate, digest, attemptId],
      )
      return { kind: 'reserved', receiptId: rows[0].id, attemptId }
    }
    const dbNowRows = await tem.execute<Array<{ db_now: Date | string }>>(`select now() as db_now`)
    const dbNow = dbNowRows[0]?.db_now ? new Date(dbNowRows[0].db_now) : new Date()
    const decision = decideExistingReceipt(existing, digest, dbNow)
    if (decision !== 'reclaim') return { kind: 'existing', receipt: existing, decision }
    await tem.execute(
      `update ledger_idempotency_receipts set attempt_id = ?, attempt_started_at = now()
        where id = ? and attempt_id = ? and status = 'pending' and tenant_id = ? and organization_id = ?`,
      [attemptId, existing.id, existing.attempt_id, identity.tenantId, identity.organizationId],
    )
    return { kind: 'reserved', receiptId: existing.id, attemptId }
  })
}

export async function recordReceiptOutcome(em: EntityManager, binding: IdempotencyBinding, status: number, body: unknown): Promise<void> {
  const code = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
    && /^[a-z_]+$/.test((body as { error: string }).error)
    ? (body as { error: string }).error
    : `http_${status}`
  await em.fork().transactional(async (tem) => {
    await tem.execute(
      `update ledger_idempotency_receipts
          set status = 'completed', response_status = ?, response_body = ?::jsonb, outcome_ref = ?, completed_at = now()
        where id = ? and attempt_id = ? and status = 'pending' and tenant_id = ? and organization_id = ?`,
      [status, JSON.stringify(body ?? null), code, binding.receiptId, binding.attemptId, binding.tenantId, binding.organizationId],
    )
  })
}

/**
 * Sweep: drops stored responses after the replay window and deletes
 * spent-key records after the retention period. Pending receipts are never
 * touched. Returns the number of purged responses and deleted records.
 */
export async function sweepIdempotencyReceipts(em: EntityManager): Promise<{ purged: number; deleted: number }> {
  return em.fork().transactional(async (tem) => {
    const purged = await tem.execute<{ affectedRows?: number }>(
      `update ledger_idempotency_receipts set response_body = null, response_purged_at = now()
        where status = 'completed' and response_body is not null
          and reserved_at < now() - (? || ' hours')::interval`,
      [String(IDEMPOTENCY_REPLAY_WINDOW_HOURS)],
      'run',
    )
    const deleted = await tem.execute<{ affectedRows?: number }>(
      `delete from ledger_idempotency_receipts
        where status = 'completed' and reserved_at < now() - (? || ' days')::interval
          and key_issue_date < (now() at time zone 'utc')::date - ?::integer`,
      [String(IDEMPOTENCY_SPENT_RETENTION_DAYS), IDEMPOTENCY_ISSUE_HORIZON_DAYS],
      'run',
    )
    return { purged: Number(purged.affectedRows ?? 0), deleted: Number(deleted.affectedRows ?? 0) }
  })
}

