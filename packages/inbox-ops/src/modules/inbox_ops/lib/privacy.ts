import { raw } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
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
  InboxDiscrepancy,
  InboxEmail,
  InboxEmailAttachment,
  InboxProposal,
  InboxProposalAction,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function markScanIncomplete(opts?: PrivacyFindSubjectsOptions): void {
  if (!opts?.markScanIncomplete) {
    throw new Error('[internal] Inbox ops privacy scan did not complete')
  }
  opts.markScanIncomplete()
}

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

function emailMatchesSet(value: string | null | undefined, emailSet: ReadonlySet<string>): boolean {
  if (!value || emailSet.size === 0) return false
  return emailSet.has(value.trim().toLowerCase())
}

function inboxEmailMatchesEmails(
  email: InboxEmail,
  emailSet: ReadonlySet<string>,
  markIncomplete: () => void,
): boolean {
  if (emailSet.size === 0) return false
  for (const candidate of [email.forwardedByAddress, email.toAddress, email.replyTo]) {
    if (candidate && looksLikeEncryptedPayload(candidate)) {
      markIncomplete()
      continue
    }
    if (emailMatchesSet(candidate, emailSet)) return true
  }
  if (looksLikeEncryptedPayload(email.threadMessages)) {
    markIncomplete()
    return false
  }
  if (Array.isArray(email.threadMessages)) {
    for (const msg of email.threadMessages) {
      if (emailMatchesSet(msg.from?.email, emailSet)) return true
      for (const to of msg.to ?? []) {
        if (emailMatchesSet(to?.email, emailSet)) return true
      }
      for (const cc of msg.cc ?? []) {
        if (emailMatchesSet(cc?.email, emailSet)) return true
      }
    }
  }
  return false
}

function proposalMatchesSubject(
  proposal: InboxProposal,
  personIdSet: ReadonlySet<string>,
  emailSet: ReadonlySet<string>,
  markIncomplete: () => void,
): boolean {
  if (looksLikeEncryptedPayload(proposal.participants)) {
    markIncomplete()
    return false
  }
  if (!Array.isArray(proposal.participants)) return false
  for (const participant of proposal.participants) {
    if (participant.matchedContactId && personIdSet.has(participant.matchedContactId)) {
      return true
    }
    if (emailMatchesSet(participant.email, emailSet)) {
      return true
    }
  }
  return false
}

// Files inbox_ops still owns: stored ledger parts and the mirror of a live email. A released
// part's file is gone or was re-pointed to another owner by the release, so it is never ours.
function collectAttachmentIds(records: ResolvedInboxOpsRecords): string[] {
  const ids = new Set<string>()
  for (const email of records.emails) {
    if (email.deletedAt) continue
    for (const attId of email.attachmentIds ?? []) {
      if (attId) ids.add(attId)
    }
  }
  for (const part of records.attachmentParts) {
    if (part.status === 'stored' && part.attachmentId) ids.add(part.attachmentId)
  }
  return Array.from(ids)
}

export type MessagesPrivacyServiceLike = {
  clearBySource?: (
    scope: PrivacyScope,
    sourceEntityType: string,
    sourceIds: readonly string[],
  ) => Promise<PrivacyRecordRef[]>
}

type ResolvedInboxOpsRecords = {
  emails: InboxEmail[]
  attachmentParts: InboxEmailAttachment[]
  proposals: InboxProposal[]
  actions: InboxProposalAction[]
  discrepancies: InboxDiscrepancy[]
}

export function createInboxOpsPrivacyHandler(
  em: EntityManager,
  messagesPrivacyService?: MessagesPrivacyServiceLike | null,
): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<ResolvedInboxOpsRecords> => {
    const empty: ResolvedInboxOpsRecords = {
      emails: [],
      attachmentParts: [],
      proposals: [],
      actions: [],
      discrepancies: [],
    }
    if (!request.scope.tenantId) return empty

    const personIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'person_id').filter((id) => UUID_RE.test(id)),
    )
    if (request.subject?.kind === 'customers:person' && UUID_RE.test(request.subject.id)) {
      personIds.add(request.subject.id)
    }
    const emailSet = new Set(
      getLookupValuesByKind(request.lookup, 'email').map((e) => e.trim().toLowerCase()).filter(Boolean),
    )

    if (personIds.size === 0 && emailSet.size === 0) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const markIncomplete = () => markScanIncomplete(opts)
    const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

    const emailMap = new Map<string, InboxEmail>()
    const proposalMap = new Map<string, InboxProposal>()
    const actionMap = new Map<string, InboxProposalAction>()
    const discrepancyMap = new Map<string, InboxDiscrepancy>()

    if (emailSet.size > 0) {
      let lastId: string | null = null
      for (;;) {
        if (Date.now() >= deadline) {
          markIncomplete()
          break
        }
        const batch: InboxEmail[] = await findWithDecryption(
          targetEm,
          InboxEmail,
          { ...base, ...(lastId ? { id: { $gt: lastId } } : {}) },
          { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
          decryptScope,
        )
        if (batch.length === 0) break
        for (const row of batch) {
          lastId = row.id
          if (inboxEmailMatchesEmails(row, emailSet, markIncomplete)) {
            emailMap.set(row.id, row)
          }
        }
        if (batch.length < SCAN_BATCH_SIZE) break
      }
    }

    // Scan proposals for participant matches by email or matchedContactId
    let lastProposalId: string | null = null
    for (;;) {
      if (Date.now() >= deadline) {
        markIncomplete()
        break
      }
      const batch: InboxProposal[] = await findWithDecryption(
        targetEm,
        InboxProposal,
        { ...base, ...(lastProposalId ? { id: { $gt: lastProposalId } } : {}) },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break
      for (const proposal of batch) {
        lastProposalId = proposal.id
        if (emailMap.has(proposal.inboxEmailId) || proposalMatchesSubject(proposal, personIds, emailSet, markIncomplete)) {
          proposalMap.set(proposal.id, proposal)
        }
      }
      if (batch.length < SCAN_BATCH_SIZE) break
    }

    if (personIds.size > 0) {
      const personIdList = Array.from(personIds)
      const matchedActions = await findWithDecryption(targetEm, InboxProposalAction, {
        ...base,
        $or: [
          { matchedEntityType: 'person', matchedEntityId: { $in: personIdList } },
          { createdEntityType: 'customer_person', createdEntityId: { $in: personIdList } },
        ],
      }, undefined, decryptScope)
      const extraProposalIds = new Set<string>()
      for (const action of matchedActions) {
        actionMap.set(action.id, action)
        if (!proposalMap.has(action.proposalId)) extraProposalIds.add(action.proposalId)
      }
      if (extraProposalIds.size > 0) {
        const extraProposals = await findWithDecryption(
          targetEm,
          InboxProposal,
          { ...base, id: { $in: Array.from(extraProposalIds) } },
          undefined,
          decryptScope,
        )
        for (const proposal of extraProposals) proposalMap.set(proposal.id, proposal)
      }
    }

    // Ensure every matched proposal's parent email is also included
    const missingEmailIds = Array.from(
      new Set(
        Array.from(proposalMap.values())
          .map((p) => p.inboxEmailId)
          .filter((id) => !emailMap.has(id)),
      ),
    )
    if (missingEmailIds.length > 0) {
      const parentEmails = await findWithDecryption(
        targetEm,
        InboxEmail,
        { ...base, id: { $in: missingEmailIds } },
        undefined,
        decryptScope,
      )
      for (const email of parentEmails) emailMap.set(email.id, email)
    }

    // Load all proposals, actions, and discrepancies for matched emails
    const emailIds = Array.from(emailMap.keys())
    let attachmentParts: InboxEmailAttachment[] = []
    if (emailIds.length > 0) {
      const [emailProposals, emailAttachmentParts] = await Promise.all([
        findWithDecryption(
          targetEm,
          InboxProposal,
          { ...base, inboxEmailId: { $in: emailIds } },
          undefined,
          decryptScope,
        ),
        findWithDecryption(
          targetEm,
          InboxEmailAttachment,
          { ...base, inboxEmailId: { $in: emailIds } },
          { orderBy: { inboxEmailId: 'asc', partKey: 'asc' } },
          decryptScope,
        ),
      ])
      for (const proposal of emailProposals) proposalMap.set(proposal.id, proposal)
      attachmentParts = emailAttachmentParts
    }

    const proposalIds = Array.from(proposalMap.keys())
    if (proposalIds.length > 0) {
      const [proposalActions, proposalDiscrepancies] = await Promise.all([
        findWithDecryption(targetEm, InboxProposalAction, { ...base, proposalId: { $in: proposalIds } }, undefined, decryptScope),
        findWithDecryption(targetEm, InboxDiscrepancy, { ...base, proposalId: { $in: proposalIds } }, undefined, decryptScope),
      ])
      for (const action of proposalActions) actionMap.set(action.id, action)
      for (const discrepancy of proposalDiscrepancies) discrepancyMap.set(discrepancy.id, discrepancy)
    }

    return {
      emails: Array.from(emailMap.values()),
      attachmentParts,
      proposals: Array.from(proposalMap.values()),
      actions: Array.from(actionMap.values()),
      discrepancies: Array.from(discrepancyMap.values()),
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const records = await resolveRecords(em, { scope, lookup }, opts)
      const found = new Map<string, PrivacySubject>()
      const addPerson = (id: string) => {
        if (UUID_RE.test(id)) found.set(id, { kind: 'customers:person', id })
      }

      for (const proposal of records.proposals) {
        if (looksLikeEncryptedPayload(proposal.participants)) {
          markScanIncomplete(opts)
          continue
        }
        if (!Array.isArray(proposal.participants)) continue
        for (const participant of proposal.participants) {
          if (participant.matchedContactId && (!participant.matchedContactType || participant.matchedContactType === 'person')) {
            addPerson(participant.matchedContactId)
          }
        }
      }
      for (const action of records.actions) {
        if (action.matchedEntityType === 'person' && action.matchedEntityId) addPerson(action.matchedEntityId)
        if (action.createdEntityType === 'customer_person' && action.createdEntityId) addPerson(action.createdEntityId)
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const sections = [
        ...(records.emails.length > 0 ? [{ key: 'inbox_emails', records: records.emails.length }] : []),
        ...(records.attachmentParts.length > 0 ? [{ key: 'inbox_email_attachments', records: records.attachmentParts.length }] : []),
        ...(records.proposals.length > 0 ? [{ key: 'inbox_proposals', records: records.proposals.length }] : []),
        ...(records.actions.length > 0 ? [{ key: 'inbox_proposal_actions', records: records.actions.length }] : []),
        ...(records.discrepancies.length > 0 ? [{ key: 'inbox_discrepancies', records: records.discrepancies.length }] : []),
      ]
      return { sections, files: collectAttachmentIds(records).length }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []
      const files: PrivacyExportFileRef[] = collectAttachmentIds(records)
        .map((attId) => ({ attachmentId: attId, fileName: `inbox-attachment-${attId}` }))

      if (records.emails.length > 0) {
        sections.push({
          key: 'inbox_emails',
          records: records.emails.map((email) => {
            return {
              id: email.id,
              messageId: email.messageId ?? null,
              forwardedByAddress: email.forwardedByAddress,
              forwardedByName: email.forwardedByName ?? null,
              toAddress: email.toAddress,
              subject: email.subject,
              cleanedText: email.cleanedText ?? null,
              status: email.status,
              receivedAt: toIso(email.receivedAt),
              createdAt: toIso(email.createdAt),
            }
          }),
        })
      }

      if (records.attachmentParts.length > 0) {
        sections.push({
          key: 'inbox_email_attachments',
          records: records.attachmentParts.map((part) => ({
            id: part.id,
            inboxEmailId: part.inboxEmailId,
            fileName: part.fileName ?? null,
            mimeType: part.mimeType ?? part.declaredMimeType ?? null,
            sizeBytes: part.sizeBytes ?? null,
            status: part.status,
            reason: part.reason ?? null,
            attachmentId: part.attachmentId ?? null,
            createdAt: toIso(part.createdAt),
          })),
        })
      }

      if (records.proposals.length > 0) {
        sections.push({
          key: 'inbox_proposals',
          records: records.proposals.map((p) => ({
            id: p.id,
            inboxEmailId: p.inboxEmailId,
            summary: p.summary,
            participants: p.participants,
            category: p.category ?? null,
            status: p.status,
            createdAt: toIso(p.createdAt),
          })),
        })
      }

      if (records.actions.length > 0) {
        sections.push({
          key: 'inbox_proposal_actions',
          records: records.actions.map((a) => ({
            id: a.id,
            proposalId: a.proposalId,
            actionType: a.actionType,
            description: a.description,
            payload: a.payload,
            sourceRefs: a.sourceRefs ?? null,
            status: a.status,
            createdAt: toIso(a.createdAt),
          })),
        })
      }

      if (records.discrepancies.length > 0) {
        sections.push({
          key: 'inbox_discrepancies',
          records: records.discrepancies.map((d) => ({
            id: d.id,
            proposalId: d.proposalId,
            type: d.type,
            severity: d.severity,
            description: d.description,
            expectedValue: d.expectedValue ?? null,
            foundValue: d.foundValue ?? null,
            createdAt: toIso(d.createdAt),
          })),
        })
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)
        const filesToDelete = collectAttachmentIds(records)

        const touched: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []

        for (const email of records.emails) {
          const ref: PrivacyRecordRef = { entityType: 'inbox_ops:inbox_email', recordId: email.id, organizationId: email.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const part of records.attachmentParts) {
          const ref: PrivacyRecordRef = { entityType: 'inbox_ops:inbox_email_attachment', recordId: part.id, organizationId: part.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const proposal of records.proposals) {
          const ref: PrivacyRecordRef = { entityType: 'inbox_ops:inbox_proposal', recordId: proposal.id, organizationId: proposal.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const action of records.actions) {
          const ref: PrivacyRecordRef = { entityType: 'inbox_ops:inbox_proposal_action', recordId: action.id, organizationId: action.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const discrepancy of records.discrepancies) {
          const ref: PrivacyRecordRef = { entityType: 'inbox_ops:inbox_discrepancy', recordId: discrepancy.id, organizationId: discrepancy.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }

        const anonymizedCount =
          records.emails.length
          + records.attachmentParts.length
          + records.proposals.length
          + records.actions.length
          + records.discrepancies.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.emails.length > 0 ? [{ table: 'inbox_emails', action: 'anonymize' as const, count: records.emails.length }] : []),
          ...(records.attachmentParts.length > 0 ? [{ table: 'inbox_email_attachments', action: 'anonymize' as const, count: records.attachmentParts.length }] : []),
          ...(records.proposals.length > 0 ? [{ table: 'inbox_proposals', action: 'anonymize' as const, count: records.proposals.length }] : []),
          ...(records.actions.length > 0 ? [{ table: 'inbox_proposal_actions', action: 'anonymize' as const, count: records.actions.length }] : []),
          ...(records.discrepancies.length > 0 ? [{ table: 'inbox_discrepancies', action: 'anonymize' as const, count: records.discrepancies.length }] : []),
        ]

        const hardDelete = opts.mode === 'hard_delete' || (!opts.mode && opts.prefer === 'delete')
        if (hardDelete) {
          for (const row of tableBreakdown) row.action = 'delete'
        }
        if (opts.dryRun) {
          return {
            deleted: hardDelete ? anonymizedCount : 0,
            anonymized: hardDelete ? 0 : anonymizedCount,
            retained: [],
            touched,
            filesToDelete,
            deletedRefs: hardDelete ? [...touched] : [],
            anonymizedRefs: hardDelete ? [] : anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        // Fence a running attachment ingest before anything else is written, so a claim the worker
        // took after the scan is invalidated too and its next claim-conditional write fails.
        const erasedEmailIds = records.emails.map((email) => email.id)
        if (erasedEmailIds.length > 0) {
          await ownerEm.nativeUpdate(
            InboxEmail,
            { ...scopeWhere(request.scope), id: { $in: erasedEmailIds } },
            {
              attachmentsClaimToken: null,
              attachmentIds: null,
              status: raw(`case when "status" = 'received' and "attachments_status" in ('pending', 'processing') then 'failed' else "status" end`),
              attachmentsStatus: raw(`case when "attachments_status" is null then null else 'completed' end`),
            },
          )
        }

        if (hardDelete) {
          const scopedIds = (rows: { id: string }[]) => ({
            ...scopeWhere(request.scope), id: { $in: rows.map((row) => row.id) },
          })
          const deletedRefs = [...touched]
          if (records.discrepancies.length) await ownerEm.nativeDelete(InboxDiscrepancy, scopedIds(records.discrepancies))
          if (records.actions.length) await ownerEm.nativeDelete(InboxProposalAction, scopedIds(records.actions))
          if (records.proposals.length) await ownerEm.nativeDelete(InboxProposal, scopedIds(records.proposals))
          if (erasedEmailIds.length) {
            const ledgerScope = { ...scopeWhere(request.scope), inboxEmailId: { $in: erasedEmailIds } }
            const stored = await findWithDecryption(ownerEm, InboxEmailAttachment, ledgerScope,
              { fields: ['id', 'attachmentId'] }, request.scope)
            const knownFiles = new Set(filesToDelete)
            for (const part of stored) {
              if (part.attachmentId && !knownFiles.has(part.attachmentId)) {
                filesToDelete.push(part.attachmentId)
                knownFiles.add(part.attachmentId)
              }
            }
            await ownerEm.nativeDelete(InboxEmailAttachment, ledgerScope)
            await ownerEm.nativeDelete(InboxEmail, scopedIds(records.emails))
          }
          const cleared = erasedEmailIds.length && messagesPrivacyService?.clearBySource
            ? await messagesPrivacyService.clearBySource(request.scope, 'inbox_ops:inbox_email', erasedEmailIds)
            : []
          return {
            deleted: deletedRefs.length, anonymized: cleared.length, retained: [], touched: [...touched, ...cleared],
            filesToDelete, deletedRefs, anonymizedRefs: cleared, blockers: [], tableBreakdown,
          }
        }

        // Preserve messageId and contentHash for inbound deduplication
        for (const email of records.emails) {
          email.forwardedByAddress = ''
          email.forwardedByName = null
          email.toAddress = ''
          email.subject = ''
          email.replyTo = null
          email.inReplyTo = null
          email.emailReferences = null
          email.rawText = null
          email.rawHtml = null
          email.cleanedText = null
          email.threadMessages = null
          email.attachmentIds = null
          email.processingError = null
          email.metadata = null
        }

        for (const proposal of records.proposals) {
          proposal.summary = ''
          proposal.participants = []
          proposal.translations = null
          proposal.metadata = null
        }

        for (const action of records.actions) {
          action.description = ''
          action.payload = {}
          action.sourceRefs = null
          action.executionError = null
          action.metadata = null
          if (request.subject && action.matchedEntityId === request.subject.id) {
            action.matchedEntityId = null
          }
          if (request.subject && action.createdEntityId === request.subject.id) {
            action.createdEntityId = null
          }
        }

        for (const discrepancy of records.discrepancies) {
          discrepancy.description = ''
          discrepancy.expectedValue = null
          discrepancy.foundValue = null
          discrepancy.metadata = null
        }

        await ownerEm.flush()

        if (erasedEmailIds.length > 0) {
          const ledgerScope = { ...scopeWhere(request.scope), inboxEmailId: { $in: erasedEmailIds } }
          const storedParts = await findWithDecryption(
            ownerEm,
            InboxEmailAttachment,
            { ...ledgerScope, status: 'stored', attachmentId: { $ne: null } },
            { fields: ['id', 'attachmentId'] },
            { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId },
          )
          const knownFiles = new Set(filesToDelete)
          for (const part of storedParts) {
            if (part.attachmentId && !knownFiles.has(part.attachmentId)) {
              knownFiles.add(part.attachmentId)
              filesToDelete.push(part.attachmentId)
            }
          }
          await ownerEm.nativeUpdate(InboxEmailAttachment, ledgerScope, {
            status: 'released',
            fileName: null,
            contentId: null,
            extractedText: null,
            inFlightAt: null,
            updatedAt: new Date(),
          })
        }

        if (records.emails.length > 0 && messagesPrivacyService?.clearBySource) {
          const clearedMessages = await messagesPrivacyService.clearBySource(
            request.scope,
            'inbox_ops:inbox_email',
            records.emails.map((email) => email.id),
          )
          for (const ref of clearedMessages) {
            touched.push(ref)
            anonymizedRefs.push(ref)
          }
        }

        return {
          deleted: 0,
          anonymized: anonymizedCount,
          retained: [],
          touched,
          filesToDelete,
          deletedRefs: [],
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      if (!opts.dryRun && (opts.mode === 'hard_delete' || (!opts.mode && opts.prefer === 'delete'))) {
        return em.transactional((tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
