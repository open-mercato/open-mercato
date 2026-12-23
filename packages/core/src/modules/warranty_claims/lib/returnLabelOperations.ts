import { createHash, randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  WarrantyClaim,
  WarrantyClaimLine,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import {
  WARRANTY_CLAIM_RESOURCE_KIND,
  enforceWarrantyClaimOptimisticLock,
  requireScopedClaim,
  type WarrantyClaimScope,
} from '../commands/shared'

export const RETURN_LABEL_OPERATION_LEASE_MS = 2 * 60 * 1000
export const RETURN_LABEL_SCOPE_KEY_UNIQUE = 'warranty_claim_rl_ops_scope_key_unique'
export const RETURN_LABEL_ACTIVE_CLAIM_UNIQUE = 'warranty_claim_rl_ops_active_claim_unique'

export type ReturnLabelCreatedPayload = {
  labelUrl?: string
  trackingNumber?: string
  carrier?: string
  externalId?: string
}

export type ReturnLabelReservationOutcome =
  | {
    kind: 'replay'
    response:
      | { status: 'created'; labelUrl: string | null; trackingNumber: string | null; carrier: string | null }
      | { status: 'notConfigured' }
  }
  | {
    kind: 'reserved'
    operationId: string
    idempotencyKey: string
    leaseToken: string
    expectedUpdatedAt: Date | null
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
  }
  | {
    kind: 'recover'
    operationId: string
    idempotencyKey: string
    leaseToken: string
    expectedUpdatedAt: Date | null
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
  }
  | {
    kind: 'attachOnly'
    operationId: string
    idempotencyKey: string
    leaseToken: string
    expectedUpdatedAt: Date | null
    claim: WarrantyClaim
    storedLabel: ReturnLabelCreatedPayload
  }

export type ReserveReturnLabelInput = {
  em: EntityManager
  ctx: CommandRuntimeContext
  scope: WarrantyClaimScope
  claimId: string
  idempotencyKey?: string | null
  expectedUpdatedAt?: string | null
  providerSupportsIdempotency: boolean
  translate: (key: string, fallback?: string) => string
  leaseMs?: number
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function toNormalizedIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  const trimmed = String(value).trim()
  return trimmed.length > 0 ? normalizeIsoToken(trimmed) : null
}

export function computeReturnLabelRequestFingerprint(input: {
  tenantId: string
  organizationId: string
  claimId: string
  expectedUpdatedAt?: string | Date | null
}): string {
  return sha256Hex({
    action: 'generate_return_label',
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    claimId: input.claimId,
    expectedUpdatedAt: toNormalizedIso(input.expectedUpdatedAt),
  })
}

export function computeReturnLabelPayloadFingerprint(input: {
  tenantId: string
  organizationId: string
  claim: WarrantyClaim
  lines: WarrantyClaimLine[]
}): string {
  return sha256Hex({
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    claimId: input.claim.id,
    status: input.claim.status,
    updatedAt: toNormalizedIso(input.claim.updatedAt),
    lineIds: input.lines.map((line) => line.id).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  })
}

export function isClaimReturnLabelGeneratableStatus(status: string | null | undefined): boolean {
  return status === 'approved' || status === 'awaiting_return'
}

export function hasStoredReturnLabelResult(
  operation: Pick<WarrantyClaimReturnLabelOperation, 'labelUrl' | 'trackingNumber'>,
): boolean {
  return Boolean(operation.labelUrl || operation.trackingNumber)
}

export function timestampsMatch(
  left: Date | string | null | undefined,
  right: Date | string | null | undefined,
): boolean {
  const leftMs = left == null ? null : new Date(left).getTime()
  const rightMs = right == null ? null : new Date(right).getTime()
  if (leftMs === null && rightMs === null) return true
  if (leftMs === null || rightMs === null) return false
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs
}

function throwInProgressConflict(translate: ReserveReturnLabelInput['translate']): never {
  throw new CrudHttpError(409, {
    error: translate(
      'warranty_claims.errors.returnLabelInProgress',
      'A return label operation is already in progress for this claim.',
    ),
    code: 'warranty_claims.errors.returnLabelInProgress',
  })
}

function throwReconcilingConflict(
  translate: ReserveReturnLabelInput['translate'],
  operationId: string,
): never {
  throw new CrudHttpError(409, {
    error: translate(
      'warranty_claims.errors.returnLabelReconciling',
      'A previous return label attempt requires reconciliation before creating another label.',
    ),
    code: 'warranty_claims.errors.returnLabelReconciling',
    operationId,
  })
}

function throwIdempotencyConflict(translate: ReserveReturnLabelInput['translate']): never {
  throw new CrudHttpError(409, {
    error: translate(
      'warranty_claims.errors.idempotencyKeyConflict',
      'This idempotency key was already used for a different return label request.',
    ),
    code: 'warranty_claims.errors.idempotencyKeyConflict',
  })
}

function throwInvalidStatus(translate: ReserveReturnLabelInput['translate']): never {
  throw new CrudHttpError(400, {
    error: translate(
      'warranty_claims.errors.returnLabelInvalidStatus',
      'Return labels can only be created for approved claims that are awaiting return.',
    ),
  })
}

function assertExpectedVersionMatchesClaim(
  claim: WarrantyClaim,
  expectedUpdatedAt: Date | null | undefined,
  translate: ReserveReturnLabelInput['translate'],
  operationId: string,
): void {
  if (!isClaimReturnLabelGeneratableStatus(claim.status)) {
    throwReconcilingConflict(translate, operationId)
  }
  if (expectedUpdatedAt && !timestampsMatch(claim.updatedAt, expectedUpdatedAt)) {
    throwReconcilingConflict(translate, operationId)
  }
}

export async function reserveOrReplayReturnLabelOperation(
  input: ReserveReturnLabelInput,
): Promise<ReturnLabelReservationOutcome> {
  const {
    em,
    ctx,
    scope,
    claimId,
    expectedUpdatedAt,
    providerSupportsIdempotency,
    translate,
  } = input
  const requestedKey = input.idempotencyKey?.trim() || null
  const leaseMs = input.leaseMs ?? RETURN_LABEL_OPERATION_LEASE_MS
  const requestFingerprint = computeReturnLabelRequestFingerprint({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    claimId,
    expectedUpdatedAt,
  })

  try {
    return await em.transactional(async (tx) => {
      const claim = await requireScopedClaim(
        tx,
        claimId,
        scope,
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        translate('warranty_claims.errors.notFound', 'Claim not found.'),
      )
      const now = new Date()

      if (requestedKey) {
        const existingByKey = await findOneWithDecryption(
          tx,
          WarrantyClaimReturnLabelOperation,
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            idempotencyKey: requestedKey,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
          scope,
        )
        if (existingByKey) {
          if (
            existingByKey.claimId !== claim.id
            || existingByKey.requestFingerprint !== requestFingerprint
          ) {
            throwIdempotencyConflict(translate)
          }
          if (existingByKey.status === 'completed') {
            return {
              kind: 'replay',
              response: {
                status: 'created',
                labelUrl: existingByKey.labelUrl ?? null,
                trackingNumber: existingByKey.trackingNumber ?? null,
                carrier: existingByKey.carrier ?? null,
              },
            }
          }
          if (existingByKey.status === 'not_configured') {
            return { kind: 'replay', response: { status: 'notConfigured' } }
          }
          if (existingByKey.status === 'superseded') {
            throwIdempotencyConflict(translate)
          }
          const leaseLive = Boolean(
            existingByKey.leaseToken
            && existingByKey.leaseExpiresAt
            && existingByKey.leaseExpiresAt.getTime() > now.getTime(),
          )
          if (leaseLive) {
            throwInProgressConflict(translate)
          }

          if (hasStoredReturnLabelResult(existingByKey)) {
            assertExpectedVersionMatchesClaim(claim, existingByKey.expectedUpdatedAt, translate, existingByKey.id)
            const leaseToken = randomUUID()
            existingByKey.status = 'reconciling'
            existingByKey.leaseToken = leaseToken
            existingByKey.leaseExpiresAt = new Date(now.getTime() + leaseMs)
            existingByKey.updatedAt = now
            await tx.flush()
            return {
              kind: 'attachOnly',
              operationId: existingByKey.id,
              idempotencyKey: existingByKey.idempotencyKey,
              leaseToken,
              expectedUpdatedAt: existingByKey.expectedUpdatedAt ?? null,
              claim,
              storedLabel: {
                ...(existingByKey.labelUrl ? { labelUrl: existingByKey.labelUrl } : {}),
                ...(existingByKey.trackingNumber ? { trackingNumber: existingByKey.trackingNumber } : {}),
                ...(existingByKey.carrier ? { carrier: existingByKey.carrier } : {}),
                ...(existingByKey.externalLabelId ? { externalId: existingByKey.externalLabelId } : {}),
              },
            }
          }

          // Unknown external outcome: never blindly replay a non-idempotent legacy provider.
          if (!existingByKey.providerSupportsIdempotency || !providerSupportsIdempotency) {
            throwReconcilingConflict(translate, existingByKey.id)
          }

          assertExpectedVersionMatchesClaim(claim, existingByKey.expectedUpdatedAt, translate, existingByKey.id)
          const lines = await findWithDecryption(
            tx,
            WarrantyClaimLine,
            { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
            {},
            scope,
          )
          const currentPayloadFingerprint = computeReturnLabelPayloadFingerprint({
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            claim,
            lines,
          })
          if (currentPayloadFingerprint !== existingByKey.payloadFingerprint) {
            throwReconcilingConflict(translate, existingByKey.id)
          }
          const leaseToken = randomUUID()
          existingByKey.status = 'reconciling'
          existingByKey.leaseToken = leaseToken
          existingByKey.leaseExpiresAt = new Date(now.getTime() + leaseMs)
          existingByKey.updatedAt = now
          await tx.flush()
          return {
            kind: 'recover',
            operationId: existingByKey.id,
            idempotencyKey: existingByKey.idempotencyKey,
            leaseToken,
            expectedUpdatedAt: existingByKey.expectedUpdatedAt ?? null,
            claim,
            lines,
          }
        }
      }

      if (!isClaimReturnLabelGeneratableStatus(claim.status)) {
        throwInvalidStatus(translate)
      }
      await enforceWarrantyClaimOptimisticLock(
        ctx,
        claim,
        WARRANTY_CLAIM_RESOURCE_KIND,
        expectedUpdatedAt ?? undefined,
      )

      const activeForClaim = await findOneWithDecryption(
        tx,
        WarrantyClaimReturnLabelOperation,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          claimId: claim.id,
          status: { $in: ['reserved', 'reconciling'] },
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      if (activeForClaim) {
        if (activeForClaim.status === 'reconciling') {
          throwReconcilingConflict(translate, activeForClaim.id)
        }
        throwInProgressConflict(translate)
      }

      const lines = await findWithDecryption(
        tx,
        WarrantyClaimLine,
        { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
        {},
        scope,
      )
      const operationId = randomUUID()
      const idempotencyKey = requestedKey ?? randomUUID()
      const leaseToken = randomUUID()
      const payloadFingerprint = computeReturnLabelPayloadFingerprint({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        claim,
        lines,
      })

      const operation = tx.create(WarrantyClaimReturnLabelOperation, {
        id: operationId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        claimId: claim.id,
        idempotencyKey,
        requestFingerprint,
        payloadFingerprint,
        status: 'reserved',
        providerSupportsIdempotency,
        expectedUpdatedAt: claim.updatedAt ?? null,
        leaseToken,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        createdAt: now,
        updatedAt: now,
      })
      await tx.persist(operation).flush()

      return {
        kind: 'reserved',
        operationId,
        idempotencyKey,
        leaseToken,
        expectedUpdatedAt: claim.updatedAt ?? null,
        claim,
        lines,
      }
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      const constraint = getUniqueViolationConstraint(err)
      if (constraint === RETURN_LABEL_SCOPE_KEY_UNIQUE) {
        throwIdempotencyConflict(translate)
      }
      if (constraint === RETURN_LABEL_ACTIVE_CLAIM_UNIQUE) {
        throwInProgressConflict(translate)
      }
      throwInProgressConflict(translate)
    }
    throw err
  }
}

export async function recordReturnLabelNotConfigured(
  em: EntityManager,
  input: {
    operationId: string
    leaseToken: string
    scope: WarrantyClaimScope
  },
): Promise<boolean> {
  const now = new Date()
  const affected = await em.nativeUpdate(
    WarrantyClaimReturnLabelOperation,
    {
      id: input.operationId,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
      leaseToken: input.leaseToken,
      status: { $in: ['reserved', 'reconciling'] },
    },
    {
      status: 'not_configured',
      leaseToken: null,
      leaseExpiresAt: null,
      lastErrorCode: null,
      completedAt: now,
      updatedAt: now,
    },
  )
  return affected > 0
}

export async function recordReturnLabelReconciling(
  em: EntityManager,
  input: {
    operationId: string
    leaseToken: string
    scope: WarrantyClaimScope
    errorCode: string
    label?: ReturnLabelCreatedPayload | null
  },
): Promise<boolean> {
  const now = new Date()
  const affected = await em.nativeUpdate(
    WarrantyClaimReturnLabelOperation,
    {
      id: input.operationId,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
      leaseToken: input.leaseToken,
      status: { $in: ['reserved', 'reconciling'] },
    },
    {
      status: 'reconciling',
      leaseToken: null,
      leaseExpiresAt: null,
      lastErrorCode: input.errorCode.slice(0, 120),
      updatedAt: now,
      ...(input.label
        ? {
            labelUrl: input.label.labelUrl,
            trackingNumber: input.label.trackingNumber,
            carrier: input.label.carrier,
            ...(input.label.externalId !== undefined ? { externalLabelId: input.label.externalId } : {}),
          }
        : {}),
    },
  )
  return affected > 0
}
