// HTTP wrapper of the account-create `Idempotency-Key` protocol
// (lib/idempotency.ts). Kept separate because it depends on `next/server`,
// which command code (also loaded by the CLI and workers) must not import.

import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { BalanceScope } from './accountBalances'
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  hasSelectedOrganizationCookie,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  isUnrestrictedAllOrganizationsScope,
  normalizeScopeId,
  resolveSuperAdminDefaultOrganizationScope,
  throwIfSelectionRejected,
} from './authorizedOrgScope'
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
 * above and binds the reservation to the CRUD request before continuing.
 */
export async function withIdempotencyKey(
  req: Request,
  options: { operation: IdempotentOperation; ctx: CrudCtx; handle: () => Promise<Response> },
): Promise<Response> {
  const { translate } = await resolveTranslations()
  const rawKey = req.headers.get(IDEMPOTENCY_HEADER)
  const { auth, container, organizationScope: scope } = options.ctx
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    return errorJson(401, 'unauthorized', translate('ledger.errors.unauthorized', 'Unauthorized'))
  }
  let tenantId: string
  try {
    throwIfSelectionRejected(scope, req, translate, { bodyMode: 'report' })
    if (!scope || isUnresolvedScopeSentinel(scope)) {
      return errorJson(
        400,
        'organization_required',
        translate('ledger.errors.organizationRequired', 'Organization context is required'),
        { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
      )
    }
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      return errorJson(403, 'forbidden', translate('api.errors.forbidden', 'Forbidden'))
    }
    tenantId = assertAuthorizedTenantId(scope, auth, translate)
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
  if (isAllOrganizationsCookieSelected(req)) {
    return errorJson(
      400,
      'organization_required',
      translate('ledger.errors.organizationRequired', 'Organization context is required'),
      { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
    )
  }
  let effectiveScope = scope
  let organizationId = normalizeScopeId(scope.selectedId)
  if (
    !organizationId
    && isSuperAdminAuth(auth)
    && isUnrestrictedAllOrganizationsScope(scope)
    && !hasSelectedOrganizationCookie(req)
  ) {
    const rawAuth = (await getAuthFromRequest(req).catch(() => null)) ?? auth
    const superAdminDefault = await resolveSuperAdminDefaultOrganizationScope(
      scope,
      rawAuth,
      tenantId,
      container,
      req,
    )
    if (superAdminDefault) {
      organizationId = superAdminDefault.organizationId
      effectiveScope = superAdminDefault.scope
    }
  }
  if (!organizationId) {
    return errorJson(
      400,
      'organization_required',
      translate('ledger.errors.organizationRequired', 'Organization context is required'),
      { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
    )
  }
  if (!isOrganizationAllowedByScope(effectiveScope, organizationId)) {
    return errorJson(403, 'forbidden', translate('api.errors.forbidden', 'Forbidden'))
  }
  const em = container.resolve('em') as EntityManager

  const readStateAndDay = (scopeKey: BalanceScope) =>
    em.fork().transactional(async (tem) => {
      const state = await readScopeState(tem, scopeKey)
      const rows = await tem.execute<Array<{ today: string }>>(`select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') as today`)
      return { state, today: rows[0].today }
    })

  if (rawKey === null) {
    const state = await readScopeState(em, { tenantId, organizationId })
    if (state.idempotencyKeyRequired) {
      return errorJson(428, 'idempotency_key_required', translate(
        'ledger.idempotency.errors.keyRequired',
        'This organization requires an Idempotency-Key header for this request.',
      ))
    }
    return options.handle()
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

  const bodyText = await req.clone().text()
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
      const status = receipt.response_status
      const rejected = status !== null && status >= 400 && status < 500 && receipt.outcome_ref
      const message = rejected
        ? translate('ledger.idempotency.errors.requestRejected', 'The previous request was rejected. You can start a new one.')
        : translate('ledger.idempotency.errors.keyExpired', 'The replay window of this Idempotency-Key has passed. Use the outcome reference to reconcile.')
      return errorJson(409, 'idempotency_key_expired', message, { outcome: { status, reference: receipt.outcome_ref } })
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
  bindRequest(req, binding)
  const response = await options.handle()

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
