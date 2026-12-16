// Continuation token (`reportVersion`) for the paginated trial balance.
//
// Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
// reporting pilot" → "Currency and pagination" / "Continuation consistency".
//
// ⚠ The fingerprint below is the Commerce Weavers proposal recorded in
// ~/drafts/om-mvp-status/tb-step1.md, not text from the spec: the highest
// `journal_entries.sequence_number` of the scope at page one, plus the scope's
// durable idempotency epoch and report revision (`ledger_scope_states`, see
// lib/scopeState.ts: the epoch is raised after every restore or failover, the
// revision by writers that leave no other trace), plus a digest of the
// report-visible chart, period and base-currency state. Nothing is kept in
// process memory, so a restart or failover cannot lose it.
//
// The token is HMAC-signed and bound to tenant, organization, principal,
// period, page size and contract version. It is never an authorization
// credential: every page re-checks auth, features and scope first. Every
// verification failure (format, signature, binding, expiry, fingerprint)
// maps to the same `report_changed` outcome so a token reveals nothing about
// foreign scopes.

import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { deriveJwtAudienceSecret } from '@open-mercato/shared/lib/auth/jwt'
import type { BalanceScope } from './accountBalances'
import type { ScopeState } from './scopeState'

export const REPORT_TOKEN_CONTRACT_VERSION = 1
export const REPORT_TOKEN_TTL_SECONDS = 60 * 60
export const REPORT_TOKEN_MAX_LENGTH = 2048
const TOKEN_AUDIENCE = 'ledger_report_continuation'

export type ReportTokenBinding = BalanceScope & {
  principal: string
  periodId: string
  pageSize: number
}

type TokenPayload = {
  v: number
  t: string
  o: string
  u: string
  p: string
  s: number
  f: string
  iat: number
}

export type ScopeFingerprintParts = {
  headSequenceNumber: string | null
  scopeEpoch: string
  reportRevision: string
  fencedBaseCurrencyId: string | null
  chart: string
  periods: string
  baseCurrency: string
}

function encode(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url')
}

function sign(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url')
}

export function fingerprintFromParts(parts: ScopeFingerprintParts): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

export function issueReportToken(
  binding: ReportTokenBinding,
  fingerprint: string,
  options: { secret?: string; now?: Date } = {},
): string {
  const secret = options.secret ?? deriveJwtAudienceSecret(TOKEN_AUDIENCE)
  const payload: TokenPayload = {
    v: REPORT_TOKEN_CONTRACT_VERSION,
    t: binding.tenantId,
    o: binding.organizationId,
    u: binding.principal,
    p: binding.periodId,
    s: binding.pageSize,
    f: fingerprint,
    iat: Math.floor((options.now ?? new Date()).getTime() / 1000),
  }
  const body = encode(JSON.stringify(payload))
  return `${body}.${sign(body, secret)}`
}

function parsePayload(body: string): TokenPayload | null {
  try {
    const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<TokenPayload>
    if (
      typeof value.v !== 'number' || typeof value.t !== 'string' || typeof value.o !== 'string'
      || typeof value.u !== 'string' || typeof value.p !== 'string' || typeof value.s !== 'number'
      || typeof value.f !== 'string' || typeof value.iat !== 'number'
    ) {
      return null
    }
    return value as TokenPayload
  } catch {
    return null
  }
}

/**
 * True only when the token is well formed, correctly signed, issued for this
 * exact binding and contract version, not expired, and carries `fingerprint`.
 */
export function verifyReportToken(
  token: string,
  binding: ReportTokenBinding,
  fingerprint: string,
  options: { secret?: string; now?: Date } = {},
): boolean {
  if (token.length > REPORT_TOKEN_MAX_LENGTH) return false
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false
  const [body, signature] = parts
  const secret = options.secret ?? deriveJwtAudienceSecret(TOKEN_AUDIENCE)
  const expected = Buffer.from(sign(body, secret))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false
  const payload = parsePayload(body)
  if (!payload) return false
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000)
  if (payload.iat > nowSeconds + 60 || nowSeconds - payload.iat > REPORT_TOKEN_TTL_SECONDS) return false
  return (
    payload.v === REPORT_TOKEN_CONTRACT_VERSION
    && payload.t === binding.tenantId
    && payload.o === binding.organizationId
    && payload.u === binding.principal
    && payload.p === binding.periodId
    && payload.s === binding.pageSize
    && payload.f === fingerprint
  )
}

type HeadRow = { head_sequence: string | null }
type DigestRow = { digest: string | null }

/**
 * Reads the scope fingerprint inside the caller's report snapshot. The chart,
 * period and currency digests cover every row of the scope including
 * soft-deleted ones, so creating, renaming, renumbering, archiving or
 * deleting a type, account or period changes it, as does a committed change
 * of the base currency.
 */
export async function readScopeFingerprint(
  em: EntityManager,
  scope: BalanceScope,
  state: Pick<ScopeState, 'idempotencyEpoch' | 'reportRevision' | 'postingBaseCurrencyId'>,
): Promise<string> {
  const params = [scope.tenantId, scope.organizationId]
  const head = await em.execute<HeadRow[]>(
    `select je.sequence_number::text as head_sequence
       from journal_entries je
      where je.tenant_id = ? and je.organization_id = ?
      order by je.sequence_number desc
      limit 1`,
    params,
  )
  const chart = await em.execute<DigestRow[]>(
    `select md5(coalesce(string_agg(row_digest, ',' order by row_digest), '')) as digest from (
        select concat_ws('|', 't', id, number, name, normal_balance, account_group_id, updated_at, deleted_at) as row_digest
          from ledger_account_types where tenant_id = ? and organization_id = ?
        union all
        select concat_ws('|', 'a', id, number, account_type_id, currency_id, description, updated_at, deleted_at)
          from ledger_accounts where tenant_id = ? and organization_id = ?
      ) rows`,
    [...params, ...params],
  )
  const periods = await em.execute<DigestRow[]>(
    `select md5(coalesce(string_agg(concat_ws('|', id, start_date, end_date, is_locked, updated_at, deleted_at), ',' order by id), '')) as digest
       from fiscal_periods where tenant_id = ? and organization_id = ?`,
    params,
  )
  const currency = await em.execute<DigestRow[]>(
    `select md5(coalesce(string_agg(concat_ws('|', id, code, is_base, is_active, decimal_places, deleted_at), ',' order by id), '')) as digest
       from currencies where tenant_id = ? and organization_id = ? and is_base = true`,
    params,
  )
  return fingerprintFromParts({
    headSequenceNumber: head[0]?.head_sequence ?? null,
    scopeEpoch: state.idempotencyEpoch,
    reportRevision: state.reportRevision,
    fencedBaseCurrencyId: state.postingBaseCurrencyId,
    chart: chart[0]?.digest ?? '',
    periods: periods[0]?.digest ?? '',
    baseCurrency: currency[0]?.digest ?? '',
  })
}
