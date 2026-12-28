import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportFileRef,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  FormAccessAudit,
  FormAttachment,
  FormConsentRecord,
  FormInvitation,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
} from '../data/entities'
import { ANONYMIZED_FIELD_TOKEN } from '../services/anonymize-service'
import type { EncryptionService } from '../services/encryption-service'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function inferSubjectKindFromSubmissionType(subjectType: string): string | null {
  const normalized = subjectType.trim().toLowerCase()
  if (normalized === 'customers:person' || normalized === 'person' || normalized === 'customer' || normalized === 'patient') {
    return 'customers:person'
  }
  if (normalized === 'customer_accounts:user' || normalized === 'portal_user' || normalized === 'customer_user') {
    return 'customer_accounts:user'
  }
  if (normalized === 'auth:user' || normalized === 'user' || normalized === 'staff') {
    return 'auth:user'
  }
  return null
}

/**
 * Checks whether a submission's polymorphic `subject_type` can validly identify
 * the given canonical privacy subject kind. Notably, portal self-submissions
 * bind `subject_type = 'customer'` to `customer_accounts:user` (`auth.sub`),
 * per `lib/portal-subject-policy.ts`, while CRM records may also use `customer`
 * with a `customers:person` UUID.
 */
function matchesSubmissionSubjectKind(subjectType: string, subjectKind: string): boolean {
  const normalized = subjectType.trim().toLowerCase()
  if (subjectKind === 'customers:person') {
    return (
      normalized === 'customers:person'
      || normalized === 'customer:person'
      || normalized === 'person'
      || normalized === 'customer'
      || normalized === 'patient'
    )
  }
  if (subjectKind === 'customer_accounts:user') {
    return (
      normalized === 'customer_accounts:user'
      || normalized === 'portal_user'
      || normalized === 'customer_user'
      || normalized === 'customer'
    )
  }
  if (subjectKind === 'auth:user') {
    return normalized === 'auth:user' || normalized === 'user' || normalized === 'staff'
  }
  return false
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInvitationOwnedByRequest(
  invitation: FormInvitation,
  matchedInvitationIds: ReadonlySet<string>,
  normalizedLookupEmails: ReadonlySet<string>,
  subject?: PrivacySubject,
  submissionAnonymizedAt?: Date | null,
): boolean {
  if (looksLikeEncryptedPayload(invitation.recipientEmail)) return false
  if (matchedInvitationIds.has(invitation.id)) return true
  if (typeof invitation.recipientEmail === 'string' && invitation.recipientEmail.trim().length > 0) {
    return normalizedLookupEmails.has(invitation.recipientEmail.trim().toLowerCase())
  }
  if (subject && invitation.recipientRef === subject.id && !invitation.recipientEmail) {
    return true
  }
  if (
    submissionAnonymizedAt
    && !invitation.recipientEmail
    && !invitation.recipientName
    && !invitation.recipientRef
  ) {
    return true
  }
  return false
}

function addBreakdown(
  map: Map<string, PrivacyEraseTableBreakdown>,
  entry: PrivacyEraseTableBreakdown,
): void {
  if (entry.count <= 0) return
  const key = `${entry.table}\0${entry.action}\0${entry.reason ?? ''}`
  const existing = map.get(key)
  if (!existing) {
    map.set(key, { ...entry })
  } else {
    existing.count += entry.count
  }
}

function groupBySubmissionId<T extends { submissionId?: string | null }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    if (!row.submissionId) continue
    const list = grouped.get(row.submissionId)
    if (list) list.push(row)
    else grouped.set(row.submissionId, [row])
  }
  return grouped
}

function tombstoneAllFields(decoded: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(decoded)) {
    result[key] = ANONYMIZED_FIELD_TOKEN
  }
  return result
}

async function scanInvitationsByEmails(
  em: EntityManager,
  scope: PrivacyScope,
  emails: readonly string[],
  opts?: PrivacyFindSubjectsOptions,
): Promise<FormInvitation[]> {
  if (emails.length === 0) return []
  const emailSet = new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))
  if (emailSet.size === 0) return []

  const base = scopeWhere(scope)
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
  const matched: FormInvitation[] = []
  let lastId: string | null = null
  const markIncomplete = () => {
    if (!opts?.markScanIncomplete) {
      throw new Error('[internal] Forms invitation privacy scan did not complete')
    }
    opts.markScanIncomplete()
  }

  for (;;) {
    if (Date.now() >= deadline) {
      markIncomplete()
      break
    }
    const batch: FormInvitation[] = await findWithDecryption(
      em,
      FormInvitation,
      {
        ...base,
        recipientEmail: { $ne: null },
        ...(lastId ? { id: { $gt: lastId } } : {}),
      },
      { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
      decryptScope,
    )
    if (Date.now() >= deadline) {
      markIncomplete()
      break
    }
    if (batch.length === 0) break
    for (const invitation of batch) {
      lastId = invitation.id
      if (looksLikeEncryptedPayload(invitation.recipientEmail)) {
        markIncomplete()
        continue
      }
      const value = typeof invitation.recipientEmail === 'string'
        ? invitation.recipientEmail.trim().toLowerCase()
        : ''
      if (value && emailSet.has(value)) {
        matched.push(invitation)
      }
    }
    if (batch.length < SCAN_BATCH_SIZE) break
  }

  return matched
}

type ResolvedFormsRecords = {
  submissions: FormSubmission[]
  revisions: FormSubmissionRevision[]
  actors: FormSubmissionActor[]
  attachments: FormAttachment[]
  accessAudits: FormAccessAudit[]
  invitations: FormInvitation[]
  consentRecords: FormConsentRecord[]
  matchedInvitationIds: Set<string>
  normalizedLookupEmails: Set<string>
  foreignAuthoredSubmissionIds: Set<string>
}

export function createFormsPrivacyHandler(
  em: EntityManager,
  encryptionService?: EncryptionService | (() => EncryptionService | null) | null,
): PrivacyHandler {
  const readRevisionAnswers = async (enc: EncryptionService, revision: FormSubmissionRevision) => {
    const plaintext = await enc.decrypt(revision.organizationId, revision.data)
    const parsed: unknown = JSON.parse(plaintext.toString('utf-8'))
    if (!isPlainRecord(parsed)) {
      throw new Error('[internal] Forms revision payload is not a JSON object')
    }
    return parsed
  }
  const inspectFallbackRevisions = async (
    revisions: readonly FormSubmissionRevision[],
  ): Promise<{ ok: true; answersByRevisionId: Map<string, Record<string, unknown>> } | { ok: false }> => {
    if (revisions.length === 0) {
      return { ok: true, answersByRevisionId: new Map() }
    }
    let service: EncryptionService | null | undefined
    try {
      service = typeof encryptionService === 'function' ? encryptionService() : encryptionService
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, {
        module: 'forms',
        code: 'forms.privacy_fallback_encryption_unavailable',
      })
      return { ok: false }
    }
    if (!service) return { ok: false }

    const answersByRevisionId = new Map<string, Record<string, unknown>>()
    for (const revision of revisions) {
      try {
        const answers = await readRevisionAnswers(service, revision)
        answersByRevisionId.set(revision.id, answers)
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'forms',
          code: 'forms.privacy_fallback_revision_unreadable',
        })
        return { ok: false }
      }
    }
    return { ok: true, answersByRevisionId }
  }
  const withRevisionEncryption = async <Result>(
    code: string,
    operation: (service: EncryptionService) => Promise<Result>,
  ): Promise<Result> => {
    try {
      const service = typeof encryptionService === 'function' ? encryptionService() : encryptionService
      if (!service) throw new Error('[internal] Forms revision encryption is unavailable')
      return await operation(service)
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'forms', code })
      throw error
    }
  }
  const resolveSubjectRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
    lockSubmissions = false,
  ): Promise<ResolvedFormsRecords> => {
    const empty: ResolvedFormsRecords = {
      submissions: [],
      revisions: [],
      actors: [],
      attachments: [],
      accessAudits: [],
      invitations: [],
      consentRecords: [],
      matchedInvitationIds: new Set<string>(),
      normalizedLookupEmails: new Set<string>(),
      foreignAuthoredSubmissionIds: new Set<string>(),
    }
    if (!request.scope.tenantId) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subject = request.subject
    const submissionOptions = lockSubmissions ? { lockMode: LockMode.PESSIMISTIC_WRITE as const } : undefined
    const emails = getLookupValuesByKind(request.lookup, 'email')
    const normalizedLookupEmails = new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))

    const submissionMap = new Map<string, FormSubmission>()
    const invitationMap = new Map<string, FormInvitation>()
    const matchedInvitationIds = new Set<string>()
    const actorMap = new Map<string, FormSubmissionActor>()
    const accessAuditMap = new Map<string, FormAccessAudit>()
    const consentMap = new Map<string, FormConsentRecord>()
    const foreignAuthoredSubmissionIds = new Set<string>()

    if (subject && UUID_RE.test(subject.id)) {
      const directSubmissions = await targetEm.find(FormSubmission, {
        ...base,
        subjectId: subject.id,
      }, submissionOptions)
      for (const submission of directSubmissions) {
        submissionMap.set(submission.id, submission)
      }

      const directConsents = await targetEm.find(FormConsentRecord, {
        ...base,
        subjectId: subject.id,
      })
      for (const consent of directConsents) {
        consentMap.set(consent.id, consent)
      }

      if (subject.kind === 'auth:user' || subject.kind === 'customer_accounts:user') {
        const directActors = await targetEm.find(FormSubmissionActor, {
          userId: subject.id,
          ...(request.scope.organizationId ? { organizationId: request.scope.organizationId } : {}),
        })
        if (directActors.length > 0) {
          const actorSubmissionIds = Array.from(new Set(directActors.map((actor) => actor.submissionId)))
          const scopedActorSubmissions = await targetEm.find(
            FormSubmission,
            { ...base, id: { $in: actorSubmissionIds } },
            { fields: ['id'] },
          )
          const allowedSubmissionIds = new Set(scopedActorSubmissions.map((sub) => sub.id))
          for (const actor of directActors) {
            if (allowedSubmissionIds.has(actor.submissionId)) {
              actorMap.set(actor.id, actor)
            }
          }
        }

        const directAudits = await targetEm.find(FormAccessAudit, {
          accessedBy: subject.id,
          ...(request.scope.organizationId ? { organizationId: request.scope.organizationId } : {}),
        })
        if (directAudits.length > 0) {
          const auditSubmissionIds = Array.from(new Set(directAudits.map((audit) => audit.submissionId)))
          const scopedAuditSubmissions = await targetEm.find(
            FormSubmission,
            { ...base, id: { $in: auditSubmissionIds } },
            { fields: ['id'] },
          )
          const allowedSubmissionIds = new Set(scopedAuditSubmissions.map((sub) => sub.id))
          for (const audit of directAudits) {
            if (allowedSubmissionIds.has(audit.submissionId)) {
              accessAuditMap.set(audit.id, audit)
            }
          }
        }
      }
    }

    if (emails.length > 0) {
      const emailInvitations = await scanInvitationsByEmails(targetEm, request.scope, emails)
      const linkedSubmissionIds: string[] = []
      for (const invitation of emailInvitations) {
        invitationMap.set(invitation.id, invitation)
        matchedInvitationIds.add(invitation.id)
        if (invitation.submissionId && !submissionMap.has(invitation.submissionId)) {
          linkedSubmissionIds.push(invitation.submissionId)
        }
      }
      if (linkedSubmissionIds.length > 0) {
        const linkedSubmissions = await targetEm.find(FormSubmission, {
          ...base,
          id: { $in: linkedSubmissionIds },
        }, submissionOptions)
        for (const submission of linkedSubmissions) {
          submissionMap.set(submission.id, submission)
        }
      }
    }

    if (subject && UUID_RE.test(subject.id) && (subject.kind === 'auth:user' || subject.kind === 'customer_accounts:user')) {
      const foreignActorSubmissionIds = Array.from(
        new Set(
          Array.from(actorMap.values())
            .map((actor) => actor.submissionId)
            .filter((submissionId) => !submissionMap.has(submissionId)),
        ),
      )
      if (foreignActorSubmissionIds.length > 0) {
        const foreignSet = new Set(foreignActorSubmissionIds)
        const orgFilter = request.scope.organizationId ? { organizationId: request.scope.organizationId } : {}
        const [foreignRevisions, foreignAttachments] = await Promise.all([
          targetEm.find(
            FormSubmissionRevision,
            { submissionId: { $in: foreignActorSubmissionIds }, savedBy: subject.id, ...orgFilter },
            { fields: ['submissionId', 'savedBy'] },
          ),
          targetEm.find(
            FormAttachment,
            { submissionId: { $in: foreignActorSubmissionIds }, uploadedBy: subject.id, ...orgFilter },
            { fields: ['submissionId', 'uploadedBy'] },
          ),
        ])
        for (const rev of foreignRevisions) {
          if (foreignSet.has(rev.submissionId) && rev.savedBy === subject.id) {
            foreignAuthoredSubmissionIds.add(rev.submissionId)
          }
        }
        for (const att of foreignAttachments) {
          if (foreignSet.has(att.submissionId) && att.uploadedBy === subject.id) {
            foreignAuthoredSubmissionIds.add(att.submissionId)
          }
        }
      }
    }

    const submissions = Array.from(submissionMap.values())
    const submissionIds = submissions.map((submission) => submission.id)

    let revisions: FormSubmissionRevision[] = []
    let attachments: FormAttachment[] = []

    if (submissionIds.length > 0) {
      const childScope = {
        submissionId: { $in: submissionIds },
        organizationId: { $in: Array.from(new Set(submissions.map((submission) => submission.organizationId))) },
      }
      const [
        subRevisions,
        subActors,
        subAttachments,
        subAudits,
        subInvitations,
        subConsents,
      ] = await Promise.all([
        targetEm.find(
          FormSubmissionRevision,
          childScope,
          { orderBy: { revisionNumber: 'asc' } },
        ),
        targetEm.find(FormSubmissionActor, childScope),
        targetEm.find(FormAttachment, childScope),
        targetEm.find(FormAccessAudit, childScope),
        findWithDecryption(
          targetEm,
          FormInvitation,
          { ...base, submissionId: { $in: submissionIds } },
          undefined,
          decryptScope,
        ),
        targetEm.find(FormConsentRecord, { ...base, submissionId: { $in: submissionIds } }),
      ])

      revisions = subRevisions
      attachments = subAttachments
      for (const actor of subActors) actorMap.set(actor.id, actor)
      for (const audit of subAudits) accessAuditMap.set(audit.id, audit)
      for (const invitation of subInvitations) invitationMap.set(invitation.id, invitation)
      for (const consent of subConsents) consentMap.set(consent.id, consent)
    }

    return {
      submissions,
      revisions,
      actors: Array.from(actorMap.values()),
      attachments,
      accessAudits: Array.from(accessAuditMap.values()),
      invitations: Array.from(invitationMap.values()),
      consentRecords: Array.from(consentMap.values()),
      matchedInvitationIds,
      normalizedLookupEmails,
      foreignAuthoredSubmissionIds,
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => {
        found.set(`${kind}:${id}`, { kind, id })
      }

      const idLookups: Array<{ kind: string; ids: string[] }> = [
        { kind: 'customer_accounts:user', ids: getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id)) },
        { kind: 'auth:user', ids: getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id)) },
        { kind: 'customers:person', ids: getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)) },
      ]

      for (const entry of idLookups) {
        if (entry.ids.length === 0) continue
        const [subs, consents] = await Promise.all([
          em.find(FormSubmission, { ...base, subjectId: { $in: entry.ids } }, { fields: ['subjectId'] }),
          em.find(FormConsentRecord, { ...base, subjectId: { $in: entry.ids } }, { fields: ['subjectId'] }),
        ])
        for (const sub of subs) add(entry.kind, sub.subjectId)
        for (const consent of consents) add(entry.kind, consent.subjectId)

        if (entry.kind === 'auth:user' || entry.kind === 'customer_accounts:user') {
          const actors = await em.find(
            FormSubmissionActor,
            {
              userId: { $in: entry.ids },
              ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
            },
            { fields: ['userId', 'submissionId'] },
          )
          if (actors.length > 0) {
            const subIds = Array.from(new Set(actors.map((actor) => actor.submissionId)))
            const scopedSubs = await em.find(FormSubmission, { ...base, id: { $in: subIds } }, { fields: ['id'] })
            const allowed = new Set(scopedSubs.map((sub) => sub.id))
            for (const actor of actors) {
              if (allowed.has(actor.submissionId)) add(entry.kind, actor.userId)
            }
          }
        }
      }

      const emails = getLookupValuesByKind(lookup, 'email')
      if (emails.length > 0) {
        const invitations = await scanInvitationsByEmails(em, scope, emails, opts)
        const submissionIds = Array.from(
          new Set(
            invitations
              .map((inv) => inv.submissionId)
              .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)),
          ),
        )
        if (submissionIds.length > 0) {
          const submissions = await em.find(
            FormSubmission,
            { ...base, id: { $in: submissionIds } },
            { fields: ['subjectType', 'subjectId'] },
          )
          for (const submission of submissions) {
            const inferred = inferSubjectKindFromSubmissionType(submission.subjectType)
            if (inferred && UUID_RE.test(submission.subjectId)) {
              add(inferred, submission.subjectId)
            }
          }
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveSubjectRecords(em, request)
      const fileIds = new Set<string>()
      for (const attachment of records.attachments) {
        if (attachment.fileId) fileIds.add(attachment.fileId)
      }

      const sections = [
        ...(records.submissions.length > 0 ? [{ key: 'submissions', records: records.submissions.length }] : []),
        ...(records.revisions.length > 0 ? [{ key: 'revisions', records: records.revisions.length }] : []),
        ...(records.actors.length > 0 ? [{ key: 'actors', records: records.actors.length }] : []),
        ...(records.attachments.length > 0 ? [{ key: 'attachments', records: records.attachments.length }] : []),
        ...(records.accessAudits.length > 0 ? [{ key: 'access_audits', records: records.accessAudits.length }] : []),
        ...(records.invitations.length > 0 ? [{ key: 'invitations', records: records.invitations.length }] : []),
        ...(records.consentRecords.length > 0 ? [{ key: 'consent_records', records: records.consentRecords.length }] : []),
      ]

      return { sections, files: fileIds.size }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveSubjectRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []
      const files: PrivacyExportFileRef[] = []
      const seenFiles = new Set<string>()

      if (records.submissions.length > 0) {
        sections.push({
          key: 'submissions',
          records: records.submissions.map((sub) => ({
            id: sub.id,
            organizationId: sub.organizationId,
            formVersionId: sub.formVersionId,
            subjectType: sub.subjectType,
            subjectId: sub.subjectId,
            status: sub.status,
            currentRevisionId: sub.currentRevisionId ?? null,
            firstSavedAt: toIso(sub.firstSavedAt),
            submittedAt: toIso(sub.submittedAt),
            anonymizedAt: toIso(sub.anonymizedAt),
            createdAt: toIso(sub.createdAt),
            updatedAt: toIso(sub.updatedAt),
          })),
        })
      }

      if (records.revisions.length > 0) {
        const revisionExports: Array<Record<string, unknown>> = []
        const answersByRevision = await withRevisionEncryption('forms.privacy_export_revision_failed', (enc) =>
          Promise.all(records.revisions.map((revision) => readRevisionAnswers(enc, revision))),
        )
        for (const [index, revision] of records.revisions.entries()) {
          const answers = answersByRevision[index]
          revisionExports.push({
            id: revision.id,
            submissionId: revision.submissionId,
            revisionNumber: revision.revisionNumber,
            savedAt: toIso(revision.savedAt),
            savedBy: revision.savedBy,
            savedByRole: revision.savedByRole,
            changeSource: revision.changeSource,
            changedFieldKeys: revision.changedFieldKeys,
            changeSummary: revision.changeSummary ?? null,
            anonymizedAt: toIso(revision.anonymizedAt),
            answers,
          })
        }
        sections.push({ key: 'revisions', records: revisionExports })
      }

      if (records.actors.length > 0) {
        sections.push({
          key: 'actors',
          records: records.actors.map((actor) => ({
            id: actor.id,
            submissionId: actor.submissionId,
            userId: actor.userId,
            role: actor.role,
            assignedAt: toIso(actor.assignedAt),
            revokedAt: toIso(actor.revokedAt),
          })),
        })
      }

      if (records.attachments.length > 0) {
        sections.push({
          key: 'attachments',
          records: records.attachments.map((att) => {
            if (att.fileId && !seenFiles.has(att.fileId)) {
              seenFiles.add(att.fileId)
              files.push({
                attachmentId: att.fileId,
                fileName: att.filename
                  ?? (att.kind === 'snapshot' ? `submission-${att.submissionId}.pdf` : `attachment-${att.id}`),
              })
            }
            return {
              id: att.id,
              submissionId: att.submissionId,
              fieldKey: att.fieldKey,
              kind: att.kind,
              fileId: att.fileId ?? null,
              filename: att.filename ?? null,
              contentType: att.contentType ?? null,
              sizeBytes: att.sizeBytes ?? null,
              uploadedAt: toIso(att.uploadedAt),
              removedAt: toIso(att.removedAt),
            }
          }),
        })
      }

      if (records.accessAudits.length > 0) {
        sections.push({
          key: 'access_audits',
          records: records.accessAudits.map((audit) => ({
            id: audit.id,
            submissionId: audit.submissionId,
            accessedBy: audit.accessedBy,
            accessedAt: toIso(audit.accessedAt),
            accessPurpose: audit.accessPurpose,
            ip: audit.ip ?? null,
            ua: audit.ua ?? null,
          })),
        })
      }

      if (records.invitations.length > 0) {
        sections.push({
          key: 'invitations',
          records: records.invitations.map((inv) => ({
            id: inv.id,
            distributionId: inv.distributionId,
            submissionId: inv.submissionId ?? null,
            recipientEmail: inv.recipientEmail ?? null,
            recipientName: inv.recipientName ?? null,
            status: inv.status,
            sentAt: toIso(inv.sentAt),
            openedAt: toIso(inv.openedAt),
            submittedAt: toIso(inv.submittedAt),
          })),
        })
      }

      if (records.consentRecords.length > 0) {
        sections.push({
          key: 'consent_records',
          records: records.consentRecords.map((consent) => ({
            id: consent.id,
            formId: consent.formId,
            formVersionId: consent.formVersionId,
            versionNumber: consent.versionNumber,
            submissionId: consent.submissionId,
            consentFieldKey: consent.consentFieldKey,
            clauseSha256: consent.clauseSha256,
            signedAt: toIso(consent.signedAt),
            status: consent.status,
          })),
        })
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveSubjectRecords(ownerEm, request, !opts.dryRun)
        const subject = request.subject
        const effectiveMode = resolveEffectiveEraseMode(opts)
        const fallbackToAnonymize = opts.fallbackToAnonymize === true

        const retained: PrivacyEraseResult['retained'] = records.consentRecords.length > 0
          ? [
              {
                table: 'forms_consent_record',
                count: records.consentRecords.length,
                reason: 'legal_retention',
                retainedUntil: null,
                disposition: 'independent_evidence',
                ...(subject ? { subject } : {}),
              },
            ]
          : []

        const revisionsBySub = groupBySubmissionId(records.revisions)
        const actorsBySub = groupBySubmissionId(records.actors)
        const attachmentsBySub = groupBySubmissionId(records.attachments)
        const auditsBySub = groupBySubmissionId(records.accessAudits)
        const invitationsBySub = groupBySubmissionId(records.invitations)
        const consentsBySub = groupBySubmissionId(records.consentRecords)

        type DirectSubmissionPlan = {
          submission: FormSubmission
          allowedPrincipals: Set<string>
          revisions: FormSubmissionRevision[]
          actors: FormSubmissionActor[]
          attachments: FormAttachment[]
          audits: FormAccessAudit[]
          invitations: FormInvitation[]
        }
        type FallbackSubmissionPlan = {
          submission: FormSubmission
          allowedPrincipals: Set<string>
          revisions: FormSubmissionRevision[]
          targetedActors: FormSubmissionActor[]
          attachments: FormAttachment[]
          targetedAudits: FormAccessAudit[]
          invitations: FormInvitation[]
          decodedAnswers: Map<string, Record<string, unknown>>
        }

        const directSubmissions: DirectSubmissionPlan[] = []
        const safeFallbackSubmissions: FallbackSubmissionPlan[] = []
        const unsafeSubmissions: FormSubmission[] = []

        for (const submission of records.submissions) {
          const subRevisions = revisionsBySub.get(submission.id) ?? []
          const subActors = actorsBySub.get(submission.id) ?? []
          const subAttachments = attachmentsBySub.get(submission.id) ?? []
          const subAudits = auditsBySub.get(submission.id) ?? []
          const subInvitations = invitationsBySub.get(submission.id) ?? []
          const subConsents = consentsBySub.get(submission.id) ?? []

          const isDirectSubject = Boolean(
            subject
            && submission.subjectId === subject.id
            && matchesSubmissionSubjectKind(submission.subjectType, subject.kind),
          )
          const isMatchedPublicInvitation =
            submission.subjectType.trim().toLowerCase() === 'forms_invitation'
            && records.matchedInvitationIds.has(submission.subjectId)
            && subInvitations.length > 0
            && subInvitations.every((inv) => records.matchedInvitationIds.has(inv.id))

          if (!isDirectSubject && !isMatchedPublicInvitation) {
            unsafeSubmissions.push(submission)
            continue
          }

          const allowedPrincipals = new Set<string>(
            isDirectSubject
              ? [subject!.id]
              : [submission.subjectId, ...(subject ? [subject.id] : [])],
          )

          const hasOtherStarter =
            typeof submission.startedBy === 'string'
            && submission.startedBy.length > 0
            && !allowedPrincipals.has(submission.startedBy)
          const hasOtherSubmitter =
            typeof submission.submittedBy === 'string'
            && submission.submittedBy.length > 0
            && !allowedPrincipals.has(submission.submittedBy)
          const hasOtherActor = subActors.some((actor) => !allowedPrincipals.has(actor.userId))
          const hasOtherRevisionSaver = subRevisions.some(
            (rev) => typeof rev.savedBy === 'string' && rev.savedBy.length > 0 && !allowedPrincipals.has(rev.savedBy),
          )
          const hasOtherAttachmentUploader = subAttachments.some(
            (att) => typeof att.uploadedBy === 'string' && att.uploadedBy.length > 0 && !allowedPrincipals.has(att.uploadedBy),
          )
          const hasOtherInvitation = subInvitations.some(
            (inv) => !isInvitationOwnedByRequest(
              inv,
              records.matchedInvitationIds,
              records.normalizedLookupEmails,
              subject,
              submission.anonymizedAt,
            ),
          )
          const hasOtherConsentSubject = subConsents.some(
            (consent) => consent.subjectId !== submission.subjectId || consent.subjectType !== submission.subjectType,
          )

          if (
            hasOtherStarter
            || hasOtherSubmitter
            || hasOtherActor
            || hasOtherRevisionSaver
            || hasOtherAttachmentUploader
            || hasOtherInvitation
            || hasOtherConsentSubject
          ) {
            unsafeSubmissions.push(submission)
            continue
          }

          const targetedAudits = subAudits.filter((audit) => allowedPrincipals.has(audit.accessedBy))
          const otherAudits = subAudits.filter((audit) => !allowedPrincipals.has(audit.accessedBy))
          const targetedActors = subActors.filter((actor) => allowedPrincipals.has(actor.userId))

          if (isDirectSubject && otherAudits.length === 0) {
            directSubmissions.push({
              submission,
              allowedPrincipals,
              revisions: subRevisions,
              actors: subActors,
              attachments: subAttachments,
              audits: subAudits,
              invitations: subInvitations,
            })
            continue
          }

          // Public invitation submissions (`subject_type = 'forms_invitation'`) and direct submissions
          // carrying another party's access-audit trail cannot be hard-deleted without dropping
          // subject-identity separation or another party's audit evidence, but CAN fall back to
          // per-subject anonymization once every revision is proven decryptable as a JSON object.
          if (effectiveMode === 'hard_delete') {
            const inspected = await inspectFallbackRevisions(subRevisions)
            if (!inspected.ok) {
              unsafeSubmissions.push(submission)
              continue
            }
            safeFallbackSubmissions.push({
              submission,
              allowedPrincipals,
              revisions: subRevisions,
              targetedActors,
              attachments: subAttachments,
              targetedAudits,
              invitations: subInvitations,
              decodedAnswers: inspected.answersByRevisionId,
            })
          } else {
            safeFallbackSubmissions.push({
              submission,
              allowedPrincipals,
              revisions: subRevisions,
              targetedActors,
              attachments: subAttachments,
              targetedAudits,
              invitations: subInvitations,
              decodedAnswers: new Map(),
            })
          }
        }

        const unsafeCount = unsafeSubmissions.length + records.foreignAuthoredSubmissionIds.size
        if (unsafeCount > 0) {
          const blockedCount =
            effectiveMode === 'hard_delete' && !fallbackToAnonymize
              ? unsafeCount + safeFallbackSubmissions.length
              : unsafeCount
          return {
            deleted: 0,
            anonymized: 0,
            retained,
            touched: [],
            filesToDelete: [],
            deletedRefs: [],
            anonymizedRefs: [],
            blockers: [{
              table: 'forms_form_submission',
              count: blockedCount,
              reason: 'other_party',
              canFallbackAnonymize: false,
              ...(subject ? { subject, requiresRootRef: subject } : {}),
            }],
            tableBreakdown: [{
              table: 'forms_form_submission',
              action: 'blocked',
              count: blockedCount,
              reason: 'other_party',
            }],
          }
        }

        const submissionIdSet = new Set(records.submissions.map((submission) => submission.id))
        const standaloneInvitations = records.invitations.filter(
          (inv) => !inv.submissionId || !submissionIdSet.has(inv.submissionId),
        )
        const standaloneActors = records.actors.filter(
          (actor) => !submissionIdSet.has(actor.submissionId) && Boolean(subject && actor.userId === subject.id),
        )
        const standaloneAudits = records.accessAudits.filter(
          (audit) => !submissionIdSet.has(audit.submissionId),
        )

        if (effectiveMode === 'hard_delete' && !fallbackToAnonymize) {
          if (safeFallbackSubmissions.length > 0 || standaloneAudits.length > 0) {
            const blockers: PrivacyEraseBlocker[] = []
            const tableBreakdown: PrivacyEraseTableBreakdown[] = []
            if (safeFallbackSubmissions.length > 0) {
              blockers.push({
                table: 'forms_form_submission',
                count: safeFallbackSubmissions.length,
                reason: 'other_party',
                canFallbackAnonymize: true,
                ...(subject ? { subject, requiresRootRef: subject } : {}),
              })
              tableBreakdown.push({
                table: 'forms_form_submission',
                action: 'blocked',
                count: safeFallbackSubmissions.length,
                reason: 'other_party',
              })
            }
            if (standaloneAudits.length > 0) {
              blockers.push({
                table: 'forms_form_access_audit',
                count: standaloneAudits.length,
                reason: 'other_party',
                canFallbackAnonymize: true,
                ...(subject ? { subject, requiresRootRef: subject } : {}),
              })
              tableBreakdown.push({
                table: 'forms_form_access_audit',
                action: 'blocked',
                count: standaloneAudits.length,
                reason: 'other_party',
              })
            }
            return {
              deleted: 0,
              anonymized: 0,
              retained,
              touched: [],
              filesToDelete: [],
              deletedRefs: [],
              anonymizedRefs: [],
              blockers,
              tableBreakdown,
            }
          }
        }

        const submissionsToDelete: FormSubmission[] = []
        const revisionsToDelete: FormSubmissionRevision[] = []
        const actorsToDelete: FormSubmissionActor[] = []
        const attachmentsToDelete: FormAttachment[] = []
        const auditsToDelete: FormAccessAudit[] = []
        const invitationsToDelete: FormInvitation[] = []

        const submissionsToAnonymize: FormSubmission[] = []
        const revisionsToAnonymize: FormSubmissionRevision[] = []
        const attachmentsToAnonymize: FormAttachment[] = []
        const auditsToAnonymize: FormAccessAudit[] = []
        const invitationsToAnonymize: FormInvitation[] = []
        const decodedAnswersByRevisionId = new Map<string, Record<string, unknown>>()

        if (effectiveMode === 'hard_delete') {
          for (const plan of directSubmissions) {
            revisionsToDelete.push(...plan.revisions)
            actorsToDelete.push(...plan.actors)
            attachmentsToDelete.push(...plan.attachments)
            auditsToDelete.push(...plan.audits)
            invitationsToDelete.push(...plan.invitations)
            submissionsToDelete.push(plan.submission)
          }
          invitationsToDelete.push(...standaloneInvitations)
          actorsToDelete.push(...standaloneActors)

          for (const plan of safeFallbackSubmissions) {
            submissionsToAnonymize.push(plan.submission)
            revisionsToAnonymize.push(...plan.revisions)
            attachmentsToAnonymize.push(...plan.attachments)
            invitationsToAnonymize.push(...plan.invitations)
            auditsToAnonymize.push(...plan.targetedAudits)
            actorsToDelete.push(...plan.targetedActors)
            for (const [revId, answers] of plan.decodedAnswers.entries()) {
              decodedAnswersByRevisionId.set(revId, answers)
            }
          }
          auditsToAnonymize.push(...standaloneAudits)
        } else {
          for (const plan of directSubmissions) {
            submissionsToAnonymize.push(plan.submission)
            revisionsToAnonymize.push(...plan.revisions)
            attachmentsToAnonymize.push(...plan.attachments)
            invitationsToAnonymize.push(...plan.invitations)
            auditsToAnonymize.push(...plan.audits)
            actorsToDelete.push(...plan.actors.filter((actor) => plan.allowedPrincipals.has(actor.userId)))
          }
          for (const plan of safeFallbackSubmissions) {
            submissionsToAnonymize.push(plan.submission)
            revisionsToAnonymize.push(...plan.revisions)
            attachmentsToAnonymize.push(...plan.attachments)
            invitationsToAnonymize.push(...plan.invitations)
            auditsToAnonymize.push(...plan.targetedAudits)
            actorsToDelete.push(...plan.targetedActors)
          }
          invitationsToAnonymize.push(...standaloneInvitations)
          auditsToAnonymize.push(...standaloneAudits)
          actorsToDelete.push(...standaloneActors)
        }

        const filesToDeleteSet = new Set<string>()
        for (const attachment of [...attachmentsToDelete, ...attachmentsToAnonymize]) {
          if (attachment.fileId) filesToDeleteSet.add(attachment.fileId)
        }
        const filesToDelete = Array.from(filesToDeleteSet).sort((a, b) => a.localeCompare(b))

        const deletionGroups = [
          { entity: FormSubmissionRevision, kind: 'form_submission_revision', table: 'forms_form_submission_revision', rows: revisionsToDelete },
          { entity: FormSubmissionActor, kind: 'form_submission_actor', table: 'forms_form_submission_actor', rows: actorsToDelete },
          { entity: FormAttachment, kind: 'form_attachment', table: 'forms_form_attachment', rows: attachmentsToDelete },
          { entity: FormAccessAudit, kind: 'form_access_audit', table: 'forms_form_access_audit', rows: auditsToDelete },
          { entity: FormInvitation, kind: 'form_invitation', table: 'forms_invitation', rows: invitationsToDelete },
          { entity: FormSubmission, kind: 'form_submission', table: 'forms_form_submission', rows: submissionsToDelete },
        ] as const

        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        const breakdownMap = new Map<string, PrivacyEraseTableBreakdown>()

        for (const { kind, table, rows } of deletionGroups) {
          if (rows.length === 0) continue
          for (const row of rows) {
            deletedRefs.push({ entityType: `forms:${kind}`, recordId: row.id, organizationId: row.organizationId })
          }
          addBreakdown(breakdownMap, { table, action: 'delete', count: rows.length })
        }

        for (const sub of submissionsToAnonymize) {
          anonymizedRefs.push({ entityType: 'forms:form_submission', recordId: sub.id, organizationId: sub.organizationId })
        }
        for (const rev of revisionsToAnonymize) {
          anonymizedRefs.push({ entityType: 'forms:form_submission_revision', recordId: rev.id, organizationId: rev.organizationId })
        }
        for (const att of attachmentsToAnonymize) {
          anonymizedRefs.push({ entityType: 'forms:form_attachment', recordId: att.id, organizationId: att.organizationId })
        }
        for (const inv of invitationsToAnonymize) {
          anonymizedRefs.push({ entityType: 'forms:form_invitation', recordId: inv.id, organizationId: inv.organizationId })
        }
        for (const audit of auditsToAnonymize) {
          anonymizedRefs.push({ entityType: 'forms:form_access_audit', recordId: audit.id, organizationId: audit.organizationId })
        }

        addBreakdown(breakdownMap, { table: 'forms_form_submission', action: 'anonymize', count: submissionsToAnonymize.length })
        addBreakdown(breakdownMap, { table: 'forms_form_submission_revision', action: 'anonymize', count: revisionsToAnonymize.length })
        addBreakdown(breakdownMap, { table: 'forms_form_attachment', action: 'anonymize', count: attachmentsToAnonymize.length })
        addBreakdown(breakdownMap, { table: 'forms_invitation', action: 'anonymize', count: invitationsToAnonymize.length })
        addBreakdown(breakdownMap, { table: 'forms_form_access_audit', action: 'anonymize', count: auditsToAnonymize.length })
        for (const entry of retained) {
          addBreakdown(breakdownMap, { table: entry.table, action: 'retain', count: entry.count, reason: entry.reason })
        }

        const touched: PrivacyRecordRef[] = [...deletedRefs, ...anonymizedRefs]
        const tableBreakdown = Array.from(breakdownMap.values())
        const result: PrivacyEraseResult = {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained,
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }

        if (opts.dryRun) {
          return result
        }

        const now = new Date()

        if (revisionsToAnonymize.length > 0) {
          const encryptedTombstones = await withRevisionEncryption('forms.privacy_erase_revision_failed', async (enc) =>
            Promise.all(revisionsToAnonymize.map(async (revision) => {
              const answers = decodedAnswersByRevisionId.get(revision.id) ?? await readRevisionAnswers(enc, revision)
              const data = await enc.encrypt(
                revision.organizationId,
                Buffer.from(JSON.stringify(tombstoneAllFields(answers)), 'utf-8'),
              )
              const keyVersion = await enc.currentKeyVersion(revision.organizationId)
              return { revision, data, keyVersion }
            })),
          )
          for (const { revision, data, keyVersion } of encryptedTombstones) {
            revision.data = data
            revision.encryptionKeyVersion = keyVersion
            revision.changeSummary = null
            revision.anonymizedAt = now
          }
        }

        for (const attachment of attachmentsToAnonymize) {
          attachment.removedAt = attachment.removedAt ?? now
          attachment.payloadInline = null
          attachment.fileId = null
          attachment.contentType = null
          attachment.filename = null
          attachment.sizeBytes = null
          attachment.uploadedBy = null
        }

        for (const invitation of invitationsToAnonymize) {
          invitation.recipientEmail = null
          invitation.recipientName = null
          invitation.recipientRef = null
          invitation.lastError = null
          invitation.tokenHash = null
        }

        for (const audit of auditsToAnonymize) {
          audit.ip = null
          audit.ua = null
        }

        for (const submission of submissionsToAnonymize) {
          submission.anonymizedAt = now
          submission.erasedAt = submission.erasedAt ?? now
          submission.pdfSnapshotAttachmentId = null
          submission.submitMetadata = {
            anonymized_at: now.toISOString(),
            erasure_mode: 'erasure',
          }
        }

        for (const { entity, rows } of deletionGroups) {
          if (rows.length === 0) continue
          await ownerEm.nativeDelete<{ id: string }>(entity, { id: { $in: rows.map((row) => row.id) } })
        }

        if (anonymizedRefs.length > 0) {
          await ownerEm.flush()
        }

        return result
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return opts.dryRun ? runErase(em) : em.transactional(runErase)
    },
  }
}
