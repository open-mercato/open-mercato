// HTTP wrapper of the account-create `Idempotency-Key` protocol
// (lib/idempotency.ts). Kept separate because it depends on `next/server`,
// which command code (also loaded by the CLI and workers) must not import.

import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { BalanceScope } from './accountBalances'
import { readScopeState } from './scopeState'
import {
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_PENDING_WAIT_MS,
  IDEMPOTENCY_REPLAYED_HEADER,
  IDEMPOTENCY_RETRY_AFTER_SECONDS,
  admitIdempotencyKey,
  bindRequest,
  canonicalRequestDigest,
  hashIdempotencyKey,
  loadReceipt,
  parseIdempotencyKey,
  recordReceiptOutcome,
  reserveOrLoad,
  type IdempotencyBinding,
  type IdempotentOperation,
  type ReceiptIdentity,
  type ReceiptRow,
} from './idempotency'

const logger = createLogger('ledger').child({ component: 'lib/idempotencyHttp' })

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function errorJson(status: number, error: string, message: string, extra: Record<string, unknown> = {}, headers?: Record<string, string>) {
  return NextResponse.json({ error, message, ...extra }, { status, headers })
}

function replayResponse(receipt: ReceiptRow): Response {
  return NextResponse.json(receipt.response_body ?? null, {
    status: Number(receipt.response_status ?? 200),
    headers: { [IDEMPOTENCY_REPLAYED_HEADER]: 'true' },
  })
}

async function readBody(text: string): Promise<unknown> {
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * Wraps a covered write route. Without the header the request passes through
 * unchanged, unless the scope has switched to required keys
 * (`428 idempotency_key_required`). With the header it applies the protocol
 * above and hands `handle` a request bound to the reservation.
 */
export async function withIdempotencyKey(
  req: Request,
  options: { operation: IdempotentOperation; handle: (request: Request) => Promise<Response> },
): Promise<Response> {
  const { translate } = await resolveTranslations()
  const rawKey = req.headers.get(IDEMPOTENCY_HEADER)
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.sub || !auth.tenantId) return options.handle(req)
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const tenantId = scope.tenantId ?? auth.tenantId
  const organizationId = scope.selectedId
  const em = container.resolve('em') as EntityManager

  const readStateAndDay = (scopeKey: BalanceScope) =>
    em.fork().transactional(async (tem) => {
      const state = await readScopeState(tem, scopeKey)
      const rows = await tem.execute<Array<{ today: string }>>(`select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') as today`)
      return { state, today: rows[0].today }
    })

  if (rawKey === null) {
    if (organizationId && (!Array.isArray(scope.filterIds) || scope.filterIds.includes(organizationId))) {
      const { state } = await readStateAndDay({ tenantId, organizationId })
      if (state.idempotencyKeyRequired) {
        return errorJson(428, 'idempotency_key_required', translate(
          'ledger.idempotency.errors.keyRequired',
          'This organization requires an Idempotency-Key header for this request.',
        ))
      }
    }
    return options.handle(req)
  }

  if (!organizationId || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId))) {
    return errorJson(400, 'organization_required', translate('ledger.errors.organizationRequired', 'Organization context is required'))
  }
  const key = parseIdempotencyKey(rawKey.trim())
  if (!key) {
    return errorJson(400, 'idempotency_key_invalid', translate(
      'ledger.idempotency.errors.keyInvalid',
      'The Idempotency-Key must have the form <epoch>.<issue date>.<random> with at least 128 random bits.',
    ))
  }
  const scopeKey = { tenantId, organizationId }
  const { state, today } = await readStateAndDay(scopeKey)
  if (admitIdempotencyKey(key, state.idempotencyEpoch, today) === 'unverifiable') {
    return errorJson(409, 'idempotency_key_unverifiable', translate(
      'ledger.idempotency.errors.keyUnverifiable',
      'This Idempotency-Key cannot be verified (old epoch or issue date outside the allowed horizon). Nothing was reserved.',
    ), { currentEpoch: state.idempotencyEpoch })
  }

  const bodyText = await req.text()
  const digest = canonicalRequestDigest(options.operation, await readBody(bodyText))
  const identity: ReceiptIdentity = { ...scopeKey, actorId: auth.sub, operation: options.operation, keyHash: hashIdempotencyKey(rawKey.trim()) }

  const deadline = Date.now() + IDEMPOTENCY_PENDING_WAIT_MS
  let reservation = await reserveOrLoad(em, identity, key, digest)
  while (reservation.kind === 'existing' && reservation.decision === 'wait' && Date.now() < deadline) {
    await sleep(150)
    reservation = await reserveOrLoad(em, identity, key, digest)
  }

  if (reservation.kind === 'existing') {
    const { receipt, decision } = reservation
    if (decision === 'mismatch') {
      return errorJson(422, 'idempotency_key_mismatch', translate(
        'ledger.idempotency.errors.keyMismatch',
        'This Idempotency-Key was already used with a different request.',
      ))
    }
    if (decision === 'replay') return replayResponse(receipt)
    if (decision === 'expired') {
      return errorJson(409, 'idempotency_key_expired', translate(
        'ledger.idempotency.errors.keyExpired',
        'The replay window of this Idempotency-Key has passed. Use the outcome reference to reconcile.',
      ), { outcome: { status: receipt.response_status, reference: receipt.outcome_ref } })
    }
    return errorJson(503, 'idempotency_outcome_unknown', translate(
      'ledger.idempotency.errors.outcomeUnknown',
      'The outcome of the original request is not known yet. Retry later with the same Idempotency-Key.',
    ), {}, { 'Retry-After': String(IDEMPOTENCY_RETRY_AFTER_SECONDS) })
  }

  const binding: IdempotencyBinding = {
    ...scopeKey,
    receiptId: reservation.receiptId,
    attemptId: reservation.attemptId,
    operation: options.operation,
  }
  const bound = bindRequest(new Request(req.url, { method: req.method, headers: req.headers, body: bodyText }), binding)
  const response = await options.handle(bound)

  if (response.status >= 200 && response.status < 300) {
    const after = await em.fork().transactional((tem) => loadReceipt(tem, identity))
    if (after?.status === 'pending' && after.attempt_id === binding.attemptId) {
      logger.warn('ledger idempotency: operation succeeded without completing its receipt in-transaction', {
        operation: options.operation,
      })
      await recordReceiptOutcome(em, binding, response.status, await readBody(await response.clone().text()))
    }
    return response
  }
  if (response.status >= 400 && response.status < 500) {
    await recordReceiptOutcome(em, binding, response.status, await readBody(await response.clone().text()))
  }
  return response
}
