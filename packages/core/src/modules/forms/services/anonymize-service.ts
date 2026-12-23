import type { EntityManager } from '@mikro-orm/postgresql'
import {
  FormAccessAudit,
  FormAttachment,
  FormInvitation,
  FormSubmission,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import type { EncryptionService } from './encryption-service'
import type { CompiledFormVersion } from './form-version-compiler'
import type { FormVersionCompiler } from './form-version-compiler'

const ANONYMIZED_TOKEN = '__anonymized__'

/**
 * `Symbol.for` so the brand survives module duplication across bundle
 * boundaries. `instanceof` does NOT: Next can load this module in more than
 * one chunk, and once a second copy of the class exists an error thrown
 * through one copy fails `instanceof` against the other — silently
 * downgrading a mapped domain error to a 500. Mirrors `CrudHttpError`.
 */
const ANONYMIZE_SERVICE_ERROR_MARKER = Symbol.for('@open-mercato/forms/AnonymizeServiceError')

export class AnonymizeServiceError extends Error {
  readonly [ANONYMIZE_SERVICE_ERROR_MARKER] = true
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = 'AnonymizeServiceError'
  }
}

export type AnonymizeServiceOptions = {
  em: EntityManager
  compiler: FormVersionCompiler
  encryption: EncryptionService
}

/**
 * Tenant/organization the caller is acting within. Required, not optional: this
 * operation is irreversible, so every call site must state its scope and the
 * compiler must reject any that does not.
 */
export type AnonymizeScope = {
  tenantId: string
  organizationId: string
}

/**
 * Phase 2b — `submission.anonymize` flow.
 *
 * Walks every revision of a submission, decrypts the payload, replaces the
 * value of any field flagged `x-om-sensitive: true` (per the pinned form
 * version's compiled `fieldIndex`) with a tombstone token, re-encrypts the
 * record, and stamps `anonymized_at`. Clears `submit_metadata` IP/UA on the
 * parent submission and stamps `anonymized_at` on the parent.
 *
 * Idempotency: revisions with `anonymized_at` set are skipped. Re-running
 * the command is safe — it only continues from where the previous run left
 * off.
 *
 * Irreversible per spec — the command surface forbids undo.
 */
export type AnonymizeMode = 'sensitive' | 'erasure'

export type AnonymizeOptions = {
  mode?: AnonymizeMode
}

export class AnonymizeService {
  constructor(private readonly options: AnonymizeServiceOptions) {}

  async anonymize(
    submissionId: string,
    scope: AnonymizeScope,
    options?: AnonymizeOptions,
  ): Promise<{
    revisionsAnonymized: number
    submissionAnonymizedAt: Date
    submissionErasedAt?: Date
    filesToDelete?: string[]
  }> {
    const mode: AnonymizeMode = options?.mode ?? 'sensitive'
    const run = async (em: EntityManager) => {
      const submission = await em.findOne(FormSubmission, {
        id: submissionId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      if (!submission) {
        throw new AnonymizeServiceError('SUBMISSION_NOT_FOUND', 'Submission not found.')
      }
      const revisions = await em.find(
        FormSubmissionRevision,
        { submissionId: submission.id, organizationId: submission.organizationId },
        { orderBy: { revisionNumber: 'asc' } },
      )
      const attachments = await em.find(FormAttachment, {
        submissionId: submission.id,
        organizationId: submission.organizationId,
      })
      const invitations = await em.find(FormInvitation, {
        submissionId: submission.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      const accessAudits =
        mode === 'erasure'
          ? await em.find(FormAccessAudit, {
              submissionId: submission.id,
              organizationId: submission.organizationId,
            })
          : []

      const alreadyFullyErased = mode === 'erasure' && Boolean(submission.erasedAt)
      const pendingRevisions =
        mode === 'erasure'
          ? (alreadyFullyErased ? [] : revisions)
          : revisions.filter((revision) => !revision.anonymizedAt)

      let compiled: CompiledFormVersion | null = null
      if (mode === 'sensitive' && pendingRevisions.length > 0) {
        const formVersion = await em.findOne(FormVersion, {
          id: submission.formVersionId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
        })
        if (!formVersion) {
          throw new AnonymizeServiceError('FORM_VERSION_NOT_FOUND', 'Form version not found.')
        }
        compiled = this.options.compiler.compile({
          id: formVersion.id,
          updatedAt: formVersion.updatedAt,
          schema: formVersion.schema,
          uiSchema: formVersion.uiSchema,
        })
      }

      let anonymizedCount = 0
      const now =
        mode === 'erasure'
          ? (submission.erasedAt ?? new Date())
          : (submission.anonymizedAt ?? new Date())
      const keyVersion =
        pendingRevisions.length > 0 && typeof this.options.encryption.currentKeyVersion === 'function'
          ? await this.options.encryption.currentKeyVersion(submission.organizationId)
          : null

      for (const revision of pendingRevisions) {
        const ciphertext = Buffer.isBuffer(revision.data)
          ? revision.data
          : Buffer.from(revision.data as Uint8Array)
        let plaintext: Buffer
        try {
          plaintext = await this.options.encryption.decrypt(submission.organizationId, ciphertext)
        } catch (error) {
          throw new AnonymizeServiceError(
            'REVISION_DECRYPT_FAILED',
            error instanceof Error ? error.message : 'Failed to decrypt submission revision.',
          )
        }
        let decodedRaw: unknown
        try {
          decodedRaw = JSON.parse(plaintext.toString('utf-8'))
        } catch {
          throw new AnonymizeServiceError(
            'INVALID_REVISION_PAYLOAD',
            'Submission revision payload is not valid JSON.',
          )
        }
        if (typeof decodedRaw !== 'object' || decodedRaw === null || Array.isArray(decodedRaw)) {
          throw new AnonymizeServiceError(
            'INVALID_REVISION_PAYLOAD',
            'Submission revision payload must be a JSON object.',
          )
        }
        const decoded = decodedRaw as Record<string, unknown>
        const tombstoned =
          mode === 'erasure'
            ? applyFullTombstone(decoded)
            : applyTombstone(decoded, compiled as CompiledFormVersion)
        const buffer = Buffer.from(JSON.stringify(tombstoned), 'utf-8')
        const reencrypted = await this.options.encryption.encrypt(submission.organizationId, buffer)
        revision.data = reencrypted
        if (keyVersion !== null) {
          revision.encryptionKeyVersion = keyVersion
        }
        revision.anonymizedAt = now
        if (mode === 'erasure') {
          revision.changeSummary = null
        }
        anonymizedCount += 1
      }

      const fileIdSet = new Set<string>()
      for (const attachment of attachments) {
        if (attachment.fileId) {
          fileIdSet.add(attachment.fileId)
        }
        attachment.removedAt = attachment.removedAt ?? now
        attachment.payloadInline = null
        attachment.fileId = null
        attachment.contentType = null
        attachment.filename = null
        attachment.sizeBytes = null
        attachment.uploadedBy = null
      }

      for (const invitation of invitations) {
        invitation.recipientEmail = null
        invitation.recipientName = null
        invitation.recipientRef = null
        if (mode === 'erasure') {
          invitation.lastError = null
          invitation.tokenHash = null
        }
      }

      for (const audit of accessAudits) {
        audit.ip = null
        audit.ua = null
      }

      const submissionAnonymizedAt =
        mode === 'erasure'
          ? (alreadyFullyErased ? (submission.anonymizedAt ?? now) : now)
          : now
      submission.anonymizedAt = submissionAnonymizedAt
      if (mode === 'erasure') {
        submission.erasedAt = submission.erasedAt ?? now
      }
      submission.pdfSnapshotAttachmentId = null
      submission.submitMetadata =
        mode === 'erasure'
          ? {
              anonymized_at: submissionAnonymizedAt.toISOString(),
              erasure_mode: 'erasure',
            }
          : {
              anonymized_at: submissionAnonymizedAt.toISOString(),
            }
      await em.flush()

      return {
        revisionsAnonymized: anonymizedCount,
        submissionAnonymizedAt,
        ...(mode === 'erasure'
          ? {
              submissionErasedAt: submission.erasedAt ?? now,
              filesToDelete: Array.from(fileIdSet),
            }
          : {}),
      }
    }

    if (typeof this.options.em.transactional === 'function') {
      return this.options.em.transactional((txEm) => run(txEm))
    }
    return run(this.options.em)
  }
}

function applyFullTombstone(decoded: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(decoded)) {
    result[key] = ANONYMIZED_TOKEN
  }
  return result
}

function applyTombstone(
  decoded: Record<string, unknown>,
  compiled: CompiledFormVersion,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...decoded }
  for (const [key, descriptor] of Object.entries(compiled.fieldIndex)) {
    if (!descriptor.sensitive) continue
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      result[key] = ANONYMIZED_TOKEN
    }
  }
  return result
}

export const ANONYMIZED_FIELD_TOKEN = ANONYMIZED_TOKEN

/** Brand check for AnonymizeServiceError — use instead of `instanceof`. */
export function isAnonymizeServiceError(error: unknown): error is AnonymizeServiceError {
  return typeof error === 'object' && error !== null && (ANONYMIZE_SERVICE_ERROR_MARKER in error)
}
