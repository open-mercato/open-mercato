import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ConsentEvent, ConsentSubject, UserConsent } from '../data/entities'
import { emitAuthEvent } from '../events'
import {
  computeConsentEventIntegrityHash,
  computeConsentStateIntegrityHash,
  deriveConsentSubjectRef,
  generateConsentSubjectSalt,
} from './consentIntegrity'
import { isKnownConsentType, type ConsentAction } from './consentTypes'

const logger = createLogger('auth').child({ component: 'consent-log' })
const CONSTRAINED_SOURCE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/

export type ConsentDocumentSnapshot = {
  id?: string | null
  kind?: string | null
  version?: number | null
  contentHash?: string | null
}

export class ConsentWithdrawalConflict extends Error {}

export type RecordConsentInput = {
  expectedGrantUpdatedAt?: Date
  userId: string
  tenantId?: string | null
  organizationId?: string | null
  consentType: string
  action: ConsentAction
  occurredAt?: Date
  source?: string | null
  ipAddress?: string | null
  document?: ConsentDocumentSnapshot | null
  label?: { key: string; hash: string } | null
  idempotencyKey: string
}

export type RecordConsentResult = {
  eventId: string
  subjectRef: string
  deduplicated: boolean
}

export type EraseConsentSubjectInput = {
  userId: string
  tenantId: string | null
  tx?: EntityManager
}

export type EraseConsentSubjectResult = {
  found: boolean
  eventsAnonymized: number
  projectionsDeleted: number
  subjectDeleted: boolean
}

export type ConsentLogService = {
  record(input: RecordConsentInput): Promise<RecordConsentResult>
  eraseConsentSubject(input: EraseConsentSubjectInput): Promise<EraseConsentSubjectResult>
  resolveSubjectRef(input: { userId: string; tenantId: string | null }): Promise<string | null>
}

function normalizeSourceTag(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  if (!CONSTRAINED_SOURCE_RE.test(trimmed)) {
    throw new Error(`[consentLogService] Invalid consent source tag "${raw}". Must be a constrained lowercase tag without whitespace.`)
  }
  return trimmed
}

function normalizeIdempotencyKey(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || trimmed.length > 255) {
    throw new Error('[consentLogService] A non-empty idempotencyKey (max 255 chars) is required.')
  }
  return trimmed
}

async function runNestedOrDirect<T>(
  em: EntityManager,
  fn: (txEm: EntityManager) => Promise<T>,
): Promise<T> {
  if (typeof (em as { transactional?: unknown }).transactional === 'function') {
    return em.transactional(fn)
  }
  return fn(em)
}

async function lockConsentSubject(txEm: EntityManager, userId: string, tenantId: string | null): Promise<void> {
  await txEm.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `auth:consent-subject:${tenantId?.toLowerCase() ?? 'instance'}:${userId.toLowerCase()}`,
  ])
}

async function resolveOrCreateSubjectSalt(
  txEm: EntityManager,
  params: { userId: string; tenantId: string | null },
): Promise<string> {
  // ConsentSubject is tenant-scoped (no organization_id column); match resolveSubjectRef / eraseConsentSubject.
  const decryptScope = { tenantId: params.tenantId, organizationId: null }
  const existing = await findOneWithDecryption(
    txEm,
    ConsentSubject,
    { userId: params.userId, tenantId: params.tenantId } as FilterQuery<ConsentSubject>,
    undefined,
    decryptScope,
  )
  if (existing?.subjectSalt) {
    return existing.subjectSalt
  }

  const freshSalt = generateConsentSubjectSalt()
  try {
    await runNestedOrDirect(txEm, async (spEm) => {
      const subject = spEm.create(ConsentSubject, {
        userId: params.userId,
        tenantId: params.tenantId,
        subjectSalt: freshSalt,
        createdAt: new Date(),
      })
      spEm.persist(subject)
      await spEm.flush()
    })
    // Return the plaintext base64 salt captured before flush (flush may encrypt subject.subjectSalt in place).
    return freshSalt
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    const raced = await findOneWithDecryption(
      txEm,
      ConsentSubject,
      { userId: params.userId, tenantId: params.tenantId } as FilterQuery<ConsentSubject>,
      undefined,
      decryptScope,
    )
    if (!raced?.subjectSalt) throw err
    return raced.subjectSalt
  }
}

export function createConsentLogService(em: EntityManager): ConsentLogService {
  const record: ConsentLogService['record'] = async (input) => {
    if (!isKnownConsentType(input.consentType)) {
      throw new Error(`[consentLogService] Unknown consent type "${input.consentType}".`)
    }
    if (input.action !== 'granted' && input.action !== 'withdrawn') {
      throw new Error(`[consentLogService] Invalid consent action "${String(input.action)}".`)
    }
    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey)
    const source = normalizeSourceTag(input.source)
    const userId = input.userId.toLowerCase()
    const tenantId = input.tenantId ?? null
    const organizationId = input.organizationId ?? null
    const occurredAt = input.occurredAt ? new Date(input.occurredAt.getTime()) : new Date()
    const ipAddress = input.ipAddress?.trim() || null
    const docId = input.document?.id ?? null
    const docKind = input.document?.kind ?? null
    const docVersion = typeof input.document?.version === 'number' ? input.document.version : null
    const docHash = input.document?.contentHash ?? null

    const workEm = typeof (em as { fork?: unknown }).fork === 'function'
      ? (em.fork({ useContext: false }) as EntityManager)
      : em

    const txResult = await runNestedOrDirect(workEm, async (txEm) => {
      await lockConsentSubject(txEm, userId, tenantId)
      const subjectSalt = await resolveOrCreateSubjectSalt(txEm, {
        userId,
        tenantId,
      })
      const subjectRef = deriveConsentSubjectRef(subjectSalt, userId)

      const decryptScope = { tenantId, organizationId }
      const existingEvent = await txEm.findOne(ConsentEvent, {
        subjectRef,
        tenantId,
        idempotencyKey,
      } as FilterQuery<ConsentEvent>)
      if (existingEvent) {
        if (input.expectedGrantUpdatedAt) {
          const currentProjection = await findOneWithDecryption(
            txEm,
            UserConsent,
            {
              userId,
              tenantId,
              consentType: input.consentType,
            } as FilterQuery<UserConsent>,
            undefined,
            decryptScope,
          )
          if (
            !currentProjection
            || currentProjection.isGranted
            || currentProjection.deletedAt
            || (currentProjection.organizationId ?? null) !== organizationId
          ) {
            throw new ConsentWithdrawalConflict()
          }
        }
        return {
          eventId: existingEvent.id,
          subjectRef,
          deduplicated: true,
        }
      }

      let projection = await findOneWithDecryption(
        txEm,
        UserConsent,
        {
          userId,
          tenantId,
          consentType: input.consentType,
        } as FilterQuery<UserConsent>,
        undefined,
        decryptScope,
      )

      if (input.expectedGrantUpdatedAt && (
        !projection?.isGranted
        || (projection.organizationId ?? null) !== organizationId
        || (projection.updatedAt ?? projection.createdAt).getTime() !== input.expectedGrantUpdatedAt.getTime()
        || projection.deletedAt
      )) {
        throw new ConsentWithdrawalConflict()
      }

      const eventIntegrityHash = computeConsentEventIntegrityHash({
        subjectRef,
        tenantId,
        consentType: input.consentType,
        action: input.action,
        occurredAt,
        source,
        documentId: docId,
        documentKind: docKind,
        documentVersion: docVersion,
        documentContentHash: docHash,
        labelKey: input.label?.key,
        labelHash: input.label?.hash,
      })

      let insertedEventId: string
      try {
        insertedEventId = await runNestedOrDirect(txEm, async (spEm) => {
          const event = spEm.create(ConsentEvent, {
            subjectRef,
            tenantId,
            organizationId,
            consentType: input.consentType,
            action: input.action,
            occurredAt,
            source,
            ipAddress,
            documentId: docId,
            documentKind: docKind,
            documentVersion: docVersion,
            documentContentHash: docHash,
            labelKey: input.label?.key ?? null,
            labelHash: input.label?.hash ?? null,
            idempotencyKey,
            integrityHash: eventIntegrityHash,
            anonymizedAt: null,
            createdAt: new Date(),
          })
          spEm.persist(event)
          await spEm.flush()
          return event.id
        })
      } catch (err) {
        if (!isUniqueViolation(err)) throw err
        const raced = await txEm.findOne(ConsentEvent, {
          subjectRef,
          tenantId,
          idempotencyKey,
        } as FilterQuery<ConsentEvent>)
        if (!raced) throw err
        return {
          eventId: raced.id,
          subjectRef,
          deduplicated: true,
        }
      }

      const isGranted = input.action === 'granted'
      const grantedAt = isGranted ? occurredAt : (projection?.grantedAt ?? null)
      const withdrawnAt = isGranted ? null : occurredAt
      const stateIntegrityHash = computeConsentStateIntegrityHash({
        userId,
        tenantId,
        consentType: input.consentType,
        isGranted,
        grantedAt,
        withdrawnAt,
        ipAddress,
        source,
        documentId: docId,
        documentKind: docKind,
        documentVersion: docVersion,
        documentContentHash: docHash,
      })

      const now = new Date()
      if (!projection) {
        projection = txEm.create(UserConsent, {
          userId,
          tenantId,
          organizationId,
          consentType: input.consentType,
          isGranted,
          grantedAt,
          withdrawnAt,
          source,
          ipAddress,
          documentId: docId,
          documentKind: docKind,
          documentVersion: docVersion,
          documentContentHash: docHash,
          integrityHash: stateIntegrityHash,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        })
        txEm.persist(projection)
      } else {
        projection.organizationId = organizationId ?? projection.organizationId ?? null
        projection.isGranted = isGranted
        projection.grantedAt = grantedAt
        projection.withdrawnAt = withdrawnAt
        projection.source = source
        projection.ipAddress = ipAddress
        projection.documentId = docId
        projection.documentKind = docKind
        projection.documentVersion = docVersion
        projection.documentContentHash = docHash
        projection.integrityHash = stateIntegrityHash
        projection.deletedAt = null
        projection.updatedAt = now
      }

      await txEm.flush()

      return {
        eventId: insertedEventId,
        subjectRef,
        deduplicated: false,
      }
    })

    if (!txResult.deduplicated) {
      const eventId = input.action === 'granted' ? 'auth.consent.granted' : 'auth.consent.withdrawn'
      try {
        await emitAuthEvent(eventId, {
          eventId: txResult.eventId,
          subjectRef: txResult.subjectRef,
          tenantId,
          organizationId,
          consentType: input.consentType,
          action: input.action,
          occurredAt: occurredAt.toISOString(),
          source,
          documentId: docId,
          documentKind: docKind,
          documentVersion: docVersion,
          documentContentHash: docHash,
        })
      } catch (err) {
        reportTelemetryError(err, { code: 'auth.consent_log.lifecycle_event_failed' })
        logger.warn('Failed to emit consent lifecycle event; persisted consent remains authoritative', {
          eventId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return txResult
  }

  const resolveSubjectRef: ConsentLogService['resolveSubjectRef'] = async ({ userId, tenantId }) => {
    const subject = await findOneWithDecryption(
      em,
      ConsentSubject,
      { userId, tenantId } as FilterQuery<ConsentSubject>,
      undefined,
      { tenantId, organizationId: null },
    )
    if (!subject?.subjectSalt) return null
    return deriveConsentSubjectRef(subject.subjectSalt, userId)
  }

  const eraseConsentSubject: ConsentLogService['eraseConsentSubject'] = async ({ userId, tenantId, tx }) => {
    const normalizedUserId = userId.toLowerCase()
    const executeErase = async (txEm: EntityManager): Promise<EraseConsentSubjectResult> => {
      await lockConsentSubject(txEm, normalizedUserId, tenantId)
      const subject = await findOneWithDecryption(
        txEm,
        ConsentSubject,
        { userId: normalizedUserId, tenantId } as FilterQuery<ConsentSubject>,
        undefined,
        { tenantId, organizationId: null },
      )
      if (!subject?.subjectSalt) {
        return {
          found: false,
          eventsAnonymized: 0,
          projectionsDeleted: 0,
          subjectDeleted: false,
        }
      }

      const subjectRef = deriveConsentSubjectRef(subject.subjectSalt, normalizedUserId)
      const now = new Date()

      // Clear ONLY unsealed columns on retained ledger rows; NEVER modify sealed columns or integrity_hash.
      const eventsAnonymized = await txEm.nativeUpdate(
        ConsentEvent,
        { subjectRef, tenantId } as FilterQuery<ConsentEvent>,
        { ipAddress: null, anonymizedAt: now },
      )
      // Hard-delete projection rows carrying the raw user_id.
      const projectionsDeleted = await txEm.nativeDelete(
        UserConsent,
        { userId: normalizedUserId, tenantId } as FilterQuery<UserConsent>,
      )
      // Hard-delete the salt row so subject_ref becomes permanently unlinkable from user_id.
      const deletedSubjects = await txEm.nativeDelete(
        ConsentSubject,
        { id: subject.id } as FilterQuery<ConsentSubject>,
      )

      return {
        found: true,
        eventsAnonymized,
        projectionsDeleted,
        subjectDeleted: deletedSubjects > 0,
      }
    }

    if (tx) {
      return executeErase(tx)
    }

    const workEm = typeof (em as { fork?: unknown }).fork === 'function'
      ? (em.fork({ useContext: false }) as EntityManager)
      : em

    return runNestedOrDirect(workEm, executeErase)
  }

  return {
    record,
    eraseConsentSubject,
    resolveSubjectRef,
  }
}
