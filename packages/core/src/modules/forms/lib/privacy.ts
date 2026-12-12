import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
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
}

export function createFormsPrivacyHandler(
  em: EntityManager,
  encryptionService?: EncryptionService | (() => EncryptionService | null) | null,
): PrivacyHandler {
  const readRevisionAnswers = async (enc: EncryptionService, revision: FormSubmissionRevision) => {
    const plaintext = await enc.decrypt(revision.organizationId, revision.data)
    return JSON.parse(plaintext.toString('utf-8')) as Record<string, unknown>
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
    }
    if (!request.scope.tenantId) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subject = request.subject
    const submissionOptions = lockSubmissions ? { lockMode: LockMode.PESSIMISTIC_WRITE as const } : undefined
    const emails = getLookupValuesByKind(request.lookup, 'email')

    const submissionMap = new Map<string, FormSubmission>()
    const invitationMap = new Map<string, FormInvitation>()
    const actorMap = new Map<string, FormSubmissionActor>()
    const accessAuditMap = new Map<string, FormAccessAudit>()
    const consentMap = new Map<string, FormConsentRecord>()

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
      for (const submission of records.submissions) {
        if (submission.pdfSnapshotAttachmentId) fileIds.add(submission.pdfSnapshotAttachmentId)
      }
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
          records: records.submissions.map((sub) => {
            if (sub.pdfSnapshotAttachmentId && !seenFiles.has(sub.pdfSnapshotAttachmentId)) {
              seenFiles.add(sub.pdfSnapshotAttachmentId)
              files.push({
                attachmentId: sub.pdfSnapshotAttachmentId,
                fileName: `submission-${sub.id}.pdf`,
              })
            }
            return {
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
            }
          }),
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
                fileName: att.filename ?? `attachment-${att.id}`,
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
        const filesToDeleteSet = new Set<string>()
        for (const submission of records.submissions) {
          if (submission.pdfSnapshotAttachmentId) filesToDeleteSet.add(submission.pdfSnapshotAttachmentId)
        }
        for (const attachment of records.attachments) {
          if (attachment.fileId) filesToDeleteSet.add(attachment.fileId)
        }
        const filesToDelete = Array.from(filesToDeleteSet)

        const retained: PrivacyEraseResult['retained'] = records.consentRecords.length > 0
          ? [
              {
                table: 'forms_consent_record',
                count: records.consentRecords.length,
                reason: 'legal_retention',
                retainedUntil: null,
                disposition: 'independent_evidence',
                ...(request.subject ? { subject: request.subject } : {}),
              },
            ]
          : []

        if (resolveEffectiveEraseMode(opts) === 'hard_delete') {
          const subject = request.subject
          const sharedSubmissionIds = new Set([
            ...records.actors.filter((actor) => actor.userId !== subject?.id).map((actor) => actor.submissionId),
            ...records.accessAudits.filter((audit) => audit.accessedBy !== subject?.id).map((audit) => audit.submissionId),
          ])
          const sharedSubmissions = records.submissions.filter((submission) =>
            !subject
            || submission.subjectId !== subject.id
            || inferSubjectKindFromSubmissionType(submission.subjectType) !== subject.kind
            || sharedSubmissionIds.has(submission.id),
          )
          if (sharedSubmissions.length > 0) {
            return {
              deleted: 0,
              anonymized: 0,
              retained,
              touched: [],
              filesToDelete: [],
              blockers: [{
                table: 'forms_form_submission',
                count: sharedSubmissions.length,
                reason: 'other_party',
                canFallbackAnonymize: false,
                ...(subject ? { subject, requiresRootRef: subject } : {}),
              }],
              tableBreakdown: [{
                table: 'forms_form_submission',
                action: 'blocked',
                count: sharedSubmissions.length,
                reason: 'other_party',
              }],
            }
          }
          const deletionGroups = [
            { entity: FormSubmissionRevision, kind: 'form_submission_revision', table: 'forms_form_submission_revision', rows: records.revisions },
            { entity: FormSubmissionActor, kind: 'form_submission_actor', table: 'forms_form_submission_actor', rows: records.actors },
            { entity: FormAttachment, kind: 'form_attachment', table: 'forms_form_attachment', rows: records.attachments },
            { entity: FormAccessAudit, kind: 'form_access_audit', table: 'forms_form_access_audit', rows: records.accessAudits },
            { entity: FormInvitation, kind: 'form_invitation', table: 'forms_invitation', rows: records.invitations },
            { entity: FormSubmission, kind: 'form_submission', table: 'forms_form_submission', rows: records.submissions },
          ] as const
          const deletedRefs: PrivacyRecordRef[] = []
          const tableBreakdown: PrivacyEraseTableBreakdown[] = []
          for (const { entity, kind, table, rows } of deletionGroups) {
            if (rows.length === 0) continue
            for (const row of rows) {
              deletedRefs.push({ entityType: `forms:${kind}`, recordId: row.id, organizationId: row.organizationId })
            }
            tableBreakdown.push({ table, action: 'delete', count: rows.length })
            if (!opts.dryRun) await ownerEm.nativeDelete<{ id: string }>(entity, { id: { $in: rows.map((row) => row.id) } })
          }
          tableBreakdown.push(...retained.map(({ table, count, reason }) => ({ table, action: 'retain' as const, count, reason })))
          return {
            deleted: deletedRefs.length,
            anonymized: 0,
            retained,
            touched: deletedRefs,
            filesToDelete,
            deletedRefs,
            anonymizedRefs: [],
            blockers: [],
            tableBreakdown,
          }
        }

        const actorIdsToDelete = records.actors
          .filter((actor) => request.subject && actor.userId === request.subject.id)
          .map((actor) => actor)

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []

        for (const sub of records.submissions) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_submission',
            recordId: sub.id,
            organizationId: sub.organizationId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const rev of records.revisions) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_submission_revision',
            recordId: rev.id,
            organizationId: rev.organizationId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const att of records.attachments) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_attachment',
            recordId: att.id,
            organizationId: att.organizationId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const inv of records.invitations) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_invitation',
            recordId: inv.id,
            organizationId: inv.organizationId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const audit of records.accessAudits) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_access_audit',
            recordId: audit.id,
            organizationId: audit.organizationId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const actor of actorIdsToDelete) {
          const ref: PrivacyRecordRef = {
            entityType: 'forms:form_submission_actor',
            recordId: actor.id,
            organizationId: actor.organizationId,
          }
          touched.push(ref)
          deletedRefs.push(ref)
        }

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.submissions.length > 0 ? [{ table: 'forms_form_submission', action: 'anonymize' as const, count: records.submissions.length }] : []),
          ...(records.revisions.length > 0 ? [{ table: 'forms_form_submission_revision', action: 'anonymize' as const, count: records.revisions.length }] : []),
          ...(records.attachments.length > 0 ? [{ table: 'forms_form_attachment', action: 'anonymize' as const, count: records.attachments.length }] : []),
          ...(records.invitations.length > 0 ? [{ table: 'forms_invitation', action: 'anonymize' as const, count: records.invitations.length }] : []),
          ...(records.accessAudits.length > 0 ? [{ table: 'forms_form_access_audit', action: 'anonymize' as const, count: records.accessAudits.length }] : []),
          ...(actorIdsToDelete.length > 0 ? [{ table: 'forms_form_submission_actor', action: 'delete' as const, count: actorIdsToDelete.length }] : []),
          ...(records.consentRecords.length > 0
            ? [{ table: 'forms_consent_record', action: 'retain' as const, count: records.consentRecords.length, reason: 'legal_retention' as const }]
            : []),
        ]

        const anonymizedCount =
          records.submissions.length
          + records.revisions.length
          + records.attachments.length
          + records.invitations.length
          + records.accessAudits.length
        const deletedCount = actorIdsToDelete.length

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched,
            filesToDelete,
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const now = new Date()

        if (records.revisions.length > 0) {
          const encryptedTombstones = await withRevisionEncryption('forms.privacy_erase_revision_failed', async (enc) =>
            Promise.all(records.revisions.map(async (revision) => {
              const answers = await readRevisionAnswers(enc, revision)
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

        for (const attachment of records.attachments) {
          attachment.removedAt = attachment.removedAt ?? now
          attachment.payloadInline = null
          attachment.fileId = null
          attachment.contentType = null
          attachment.filename = null
          attachment.sizeBytes = null
          attachment.uploadedBy = null
        }

        for (const invitation of records.invitations) {
          invitation.recipientEmail = null
          invitation.recipientName = null
          invitation.recipientRef = null
        }

        for (const audit of records.accessAudits) {
          audit.ip = null
          audit.ua = null
        }

        for (const submission of records.submissions) {
          submission.anonymizedAt = now
          submission.pdfSnapshotAttachmentId = null
          submission.submitMetadata = {
            anonymized_at: now.toISOString(),
            erasure_mode: 'erasure',
          }
        }

        if (actorIdsToDelete.length > 0) {
          await ownerEm.nativeDelete(FormSubmissionActor, {
            id: { $in: actorIdsToDelete.map((actor) => actor.id) },
          })
        }

        await ownerEm.flush()

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return opts.dryRun ? runErase(em) : em.transactional(runErase)
    },
  }
}
