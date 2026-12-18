import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyExportSection,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const PORTAL_USER_KIND = 'customer_accounts:user'
const PERSON_KIND = 'customers:person'
const STAFF_USER_KIND = 'auth:user'

const THREADS_SECTION = 'assisted_selling_threads'
const PARTICIPANTS_SECTION = 'assisted_selling_participants'
const MESSAGES_SECTION = 'assisted_selling_messages'
const PROPOSALS_SECTION = 'assisted_selling_proposals'

function scopeWhere(scope: PrivacyScope): { tenantId: string; organizationId?: string } {
  return scope.organizationId
    ? { tenantId: scope.tenantId, organizationId: scope.organizationId }
    : { tenantId: scope.tenantId }
}

function decryptionScope(scope: PrivacyScope) {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function uuids(values: string[]): string[] {
  return [...new Set(values.filter((value) => UUID_RE.test(value)))]
}

function exportThread(thread: AssistedSellingThread): Record<string, unknown> {
  return {
    id: thread.id,
    organizationId: thread.organizationId,
    storeId: thread.storeId,
    buyerCartId: thread.buyerCartId,
    customerId: thread.customerId ?? null,
    customerUserId: thread.customerUserId ?? null,
    status: thread.status,
    modeSnapshot: thread.modeSnapshot,
    assignedActorId: thread.assignedActorId ?? null,
    lastActivityAt: toIso(thread.lastActivityAt),
    closedAt: toIso(thread.closedAt),
    createdAt: toIso(thread.createdAt),
    updatedAt: toIso(thread.updatedAt),
  }
}

function exportParticipant(participant: AssistedSellingParticipant): Record<string, unknown> {
  return {
    id: participant.id,
    organizationId: participant.organizationId,
    threadId: participant.threadId,
    actorType: participant.actorType,
    actorId: participant.actorId ?? null,
    displayName: participant.displayName ?? null,
    joinedAt: toIso(participant.joinedAt),
    leftAt: toIso(participant.leftAt),
    createdAt: toIso(participant.createdAt),
    updatedAt: toIso(participant.updatedAt),
  }
}

function exportMessage(message: AssistedSellingMessage): Record<string, unknown> {
  return {
    id: message.id,
    organizationId: message.organizationId,
    threadId: message.threadId,
    participantId: message.participantId ?? null,
    body: message.body,
    bodyFormat: message.bodyFormat,
    proposalId: message.proposalId ?? null,
    sentAt: toIso(message.sentAt),
    createdAt: toIso(message.createdAt),
    updatedAt: toIso(message.updatedAt),
  }
}

function exportProposal(proposal: AssistedSellingProposal): Record<string, unknown> {
  return {
    id: proposal.id,
    organizationId: proposal.organizationId,
    threadId: proposal.threadId,
    proposalCartId: proposal.proposalCartId,
    targetCartId: proposal.targetCartId,
    authoredByActorType: proposal.authoredByActorType,
    authoredByActorId: proposal.authoredByActorId,
    approvedByActorId: proposal.approvedByActorId ?? null,
    status: proposal.status,
    publishedAt: toIso(proposal.publishedAt),
    expiresAt: toIso(proposal.expiresAt),
    resolvedAt: toIso(proposal.resolvedAt),
    rejectionReason: proposal.rejectionReason ?? null,
    supersededByProposalId: proposal.supersededByProposalId ?? null,
    createdAt: toIso(proposal.createdAt),
    updatedAt: toIso(proposal.updatedAt),
  }
}

function groupByThread<Row extends { threadId: string }>(rows: Row[]): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>()
  for (const row of rows) {
    const list = grouped.get(row.threadId)
    if (list) list.push(row)
    else grouped.set(row.threadId, [row])
  }
  return grouped
}

export function createAssistedSellingPrivacyHandler(em: EntityManager): PrivacyHandler {
  const findThreads = (scope: PrivacyScope, where: Record<string, unknown>) =>
    findWithDecryption(
      em,
      AssistedSellingThread,
      { ...scopeWhere(scope), deletedAt: null, ...where },
      { orderBy: { createdAt: 'asc' } },
      decryptionScope(scope),
    )

  const findParticipants = (scope: PrivacyScope, where: Record<string, unknown>) =>
    findWithDecryption(
      em,
      AssistedSellingParticipant,
      { ...scopeWhere(scope), deletedAt: null, ...where },
      { orderBy: { joinedAt: 'asc' } },
      decryptionScope(scope),
    )

  const findMessages = (scope: PrivacyScope, where: Record<string, unknown>) =>
    findWithDecryption(
      em,
      AssistedSellingMessage,
      { ...scopeWhere(scope), deletedAt: null, ...where },
      { orderBy: { sentAt: 'asc' } },
      decryptionScope(scope),
    )

  const findProposals = (scope: PrivacyScope, where: Record<string, unknown>) =>
    findWithDecryption(
      em,
      AssistedSellingProposal,
      { ...scopeWhere(scope), deletedAt: null, ...where },
      { orderBy: { publishedAt: 'asc' } },
      decryptionScope(scope),
    )

  async function buyerThreads(scope: PrivacyScope, subject: PrivacySubject): Promise<AssistedSellingThread[]> {
    if (subject.kind === PERSON_KIND) return findThreads(scope, { customerId: subject.id })
    const buyerParticipants = await findParticipants(scope, { actorType: 'buyer', actorId: subject.id })
    const participantThreadIds = uuids(buyerParticipants.map((participant) => participant.threadId))
    return findThreads(scope, {
      $or: [
        { customerUserId: subject.id },
        ...(participantThreadIds.length ? [{ id: { $in: participantThreadIds } }] : []),
      ],
    })
  }

  async function staffRows(scope: PrivacyScope, userId: string) {
    const participants = await findParticipants(scope, { actorType: 'rep', actorId: userId })
    const participantIds = participants.map((participant) => participant.id)
    const [messages, threads, proposals] = await Promise.all([
      participantIds.length ? findMessages(scope, { participantId: { $in: participantIds } }) : Promise.resolve([]),
      findThreads(scope, { assignedActorId: userId }),
      findProposals(scope, { $or: [{ authoredByActorId: userId }, { approvedByActorId: userId }] }),
    ])
    return { participants, messages, threads, proposals }
  }

  async function buyerExport(scope: PrivacyScope, subject: PrivacySubject): Promise<PrivacyExportResult> {
    const threads = await buyerThreads(scope, subject)
    if (threads.length === 0) return { sections: [] }
    const threadIds = threads.map((thread) => thread.id)
    const [participants, messages, proposals] = await Promise.all([
      findParticipants(scope, { threadId: { $in: threadIds } }),
      findMessages(scope, { threadId: { $in: threadIds } }),
      findProposals(scope, { threadId: { $in: threadIds } }),
    ])
    const participantsByThread = groupByThread(participants)
    const messagesByThread = groupByThread(messages)
    const proposalsByThread = groupByThread(proposals)
    return {
      sections: [
        {
          key: THREADS_SECTION,
          records: threads.map((thread) => ({
            ...exportThread(thread),
            participants: (participantsByThread.get(thread.id) ?? []).map(exportParticipant),
            messages: (messagesByThread.get(thread.id) ?? []).map(exportMessage),
            proposals: (proposalsByThread.get(thread.id) ?? []).map(exportProposal),
          })),
        },
      ],
    }
  }

  async function staffExport(scope: PrivacyScope, userId: string): Promise<PrivacyExportResult> {
    const { participants, messages, threads, proposals } = await staffRows(scope, userId)
    const sections: PrivacyExportSection[] = [
      { key: PARTICIPANTS_SECTION, records: participants.map(exportParticipant) },
      { key: MESSAGES_SECTION, records: messages.map(exportMessage) },
      { key: THREADS_SECTION, records: threads.map(exportThread) },
      { key: PROPOSALS_SECTION, records: proposals.map(exportProposal) },
    ]
    return { sections: sections.filter((section) => section.records.length > 0) }
  }

  function requestSubject(request: PrivacyRequest): PrivacySubject | null {
    const subject = request.subject
    if (!subject || !request.scope.tenantId || !UUID_RE.test(subject.id)) return null
    if (subject.kind !== PORTAL_USER_KIND && subject.kind !== PERSON_KIND && subject.kind !== STAFF_USER_KIND) return null
    return subject
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const portalUserIds = uuids(getLookupValuesByKind(lookup, 'portal_user_id'))
      const personIds = uuids(getLookupValuesByKind(lookup, 'person_id'))
      const staffUserIds = uuids(getLookupValuesByKind(lookup, 'user_id'))
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      if (portalUserIds.length) {
        const wanted = new Set(portalUserIds)
        const [threads, participants] = await Promise.all([
          findThreads(scope, { customerUserId: { $in: portalUserIds } }),
          findParticipants(scope, { actorType: 'buyer', actorId: { $in: portalUserIds } }),
        ])
        for (const thread of threads) if (thread.customerUserId && wanted.has(thread.customerUserId)) add(PORTAL_USER_KIND, thread.customerUserId)
        for (const participant of participants) if (participant.actorId && wanted.has(participant.actorId)) add(PORTAL_USER_KIND, participant.actorId)
      }
      if (personIds.length) {
        const wanted = new Set(personIds)
        const threads = await findThreads(scope, { customerId: { $in: personIds } })
        for (const thread of threads) if (thread.customerId && wanted.has(thread.customerId)) add(PERSON_KIND, thread.customerId)
      }
      if (staffUserIds.length) {
        const wanted = new Set(staffUserIds)
        const [participants, threads, proposals] = await Promise.all([
          findParticipants(scope, { actorType: 'rep', actorId: { $in: staffUserIds } }),
          findThreads(scope, { assignedActorId: { $in: staffUserIds } }),
          findProposals(scope, {
            $or: [{ authoredByActorId: { $in: staffUserIds } }, { approvedByActorId: { $in: staffUserIds } }],
          }),
        ])
        for (const participant of participants) if (participant.actorId && wanted.has(participant.actorId)) add(STAFF_USER_KIND, participant.actorId)
        for (const thread of threads) if (thread.assignedActorId && wanted.has(thread.assignedActorId)) add(STAFF_USER_KIND, thread.assignedActorId)
        for (const proposal of proposals) {
          if (wanted.has(proposal.authoredByActorId)) add(STAFF_USER_KIND, proposal.authoredByActorId)
          if (proposal.approvedByActorId && wanted.has(proposal.approvedByActorId)) add(STAFF_USER_KIND, proposal.approvedByActorId)
        }
      }
      return [...found.values()]
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const subject = requestSubject(request)
      if (!subject) return { sections: [], files: 0 }
      if (subject.kind === STAFF_USER_KIND) {
        const { participants, messages, threads, proposals } = await staffRows(request.scope, subject.id)
        const sections = [
          { key: PARTICIPANTS_SECTION, records: participants.length },
          { key: MESSAGES_SECTION, records: messages.length },
          { key: THREADS_SECTION, records: threads.length },
          { key: PROPOSALS_SECTION, records: proposals.length },
        ]
        return { sections: sections.filter((section) => section.records > 0), files: 0 }
      }
      const threads = await buyerThreads(request.scope, subject)
      return {
        sections: threads.length ? [{ key: THREADS_SECTION, records: threads.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const subject = requestSubject(request)
      if (!subject) return { sections: [] }
      if (subject.kind === STAFF_USER_KIND) return staffExport(request.scope, subject.id)
      return buyerExport(request.scope, subject)
    },
  }
}
