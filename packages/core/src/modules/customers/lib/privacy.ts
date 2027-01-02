import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  normalizePrivacyIdentifierValue,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEntitySubjectLink,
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
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import type { AttachmentService } from '../../attachments/lib/attachment-service'
import {
  CustomerActivity,
  CustomerAddress,
  CustomerComment,
  CustomerCompanyProfile,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealLineCreateReceipt,
  CustomerDealLineItem,
  CustomerDealPersonLink,
  CustomerDealStageTransition,
  CustomerEmailConversationShare,
  CustomerEmailThreadSummary,
  CustomerEntity,
  CustomerEntityRole,
  CustomerInteraction,
  CustomerLabelAssignment,
  CustomerPersonCompanyLink,
  CustomerPersonCompanyRole,
  CustomerPersonProfile,
  CustomerTagAssignment,
  CustomerTodoLink,
} from '../data/entities'
import { CUSTOMER_INTERACTION_ENTITY_ID } from './interactionCompatibility'
import { normalizePhoneLookupDigits, personPhoneHashCandidates } from './personPhoneLookup'
import { applyRelationshipHealth } from './relationshipHealth'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

/** Files of an interaction are stored under its own entity id or under the former activity entity id. */
function timelineAttachmentRefs(
  activities: ReadonlyArray<{ id: string }>,
  interactions: ReadonlyArray<{ id: string }>,
): Array<{ entityType: string; recordId: string }> {
  return [
    ...[...activities, ...interactions].map(({ id }) => ({ entityType: 'customers:customer_activity', recordId: id })),
    ...interactions.map(({ id }) => ({ entityType: CUSTOMER_INTERACTION_ENTITY_ID, recordId: id })),
  ]
}

/**
 * An activity that became an interaction shares its id and files with that interaction. The files follow the
 * interaction, so they stay when it is logged on another contact.
 */
async function withoutActivitiesMovedElsewhere<TActivity extends { id: string }>(
  em: EntityManager,
  activities: TActivity[],
  personId: string,
  tenantId: string,
): Promise<TActivity[]> {
  if (activities.length === 0) return activities
  const moved = await em.find(
    CustomerInteraction,
    { tenantId, id: { $in: activities.map(({ id }) => id) }, $or: [{ entity: null }, { entity: { $ne: personId } }] },
    { fields: ['id'] },
  )
  const movedIds = new Set(moved.map(({ id }) => id))
  return activities.filter(({ id }) => !movedIds.has(id))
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

export const customerPersonProfilePrivacyLink: PrivacyEntitySubjectLink = {
  entityId: 'customers:customer_person_profile',
  subjectKind: 'customers:person',
  async resolveRecordIdsForSubject(rawEm: unknown, scope: PrivacyScope, personId: string): Promise<string[]> {
    if (!scope.tenantId || !UUID_RE.test(personId)) return []
    const em = rawEm as EntityManager
    const profiles = await em.find(
      CustomerPersonProfile,
      { entity: personId, ...scopeWhere(scope) },
      { fields: ['id'] },
    )
    return profiles
      .map((profile) => profile.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  },
  async resolveSubjectIdsForRecords(
    rawEm: unknown,
    scope: PrivacyScope,
    recordIds: readonly string[],
  ): Promise<Map<string, string>> {
    const resolved = new Map<string, string>()
    if (!scope.tenantId || recordIds.length === 0) return resolved
    const validIds = Array.from(new Set(recordIds.filter((id) => UUID_RE.test(id))))
    if (validIds.length === 0) return resolved
    const em = rawEm as EntityManager
    const profiles = await em.find(
      CustomerPersonProfile,
      { id: { $in: validIds }, ...scopeWhere(scope) },
      { populate: ['entity'] },
    )
    const unpopulatedEntityIds = new Map<string, string>()
    for (const profile of profiles) {
      if (typeof profile.entity === 'object' && profile.entity) {
        const entity = profile.entity
        if (entity.kind && entity.kind !== 'person') continue
        if (entity.tenantId && entity.tenantId !== scope.tenantId) continue
        if (scope.organizationId && entity.organizationId && entity.organizationId !== scope.organizationId) {
          continue
        }
        if (entity.id) resolved.set(profile.id, entity.id)
      } else if (typeof profile.entity === 'string' && UUID_RE.test(profile.entity)) {
        unpopulatedEntityIds.set(profile.id, profile.entity)
      }
    }
    if (unpopulatedEntityIds.size > 0) {
      const entities = await em.find(
        CustomerEntity,
        {
          id: { $in: Array.from(new Set(unpopulatedEntityIds.values())) },
          kind: 'person',
          ...scopeWhere(scope),
        },
        { fields: ['id'] },
      )
      const validEntityIds = new Set(entities.map((entity) => entity.id))
      for (const [profileId, entityId] of unpopulatedEntityIds.entries()) {
        if (validEntityIds.has(entityId)) resolved.set(profileId, entityId)
      }
    }
    return resolved
  },
}

export function createCustomersPrivacyHandler(
  em: EntityManager,
  attachmentService?: AttachmentService | null,
  cache?: CacheStrategy | null,
): PrivacyHandler {
  const findScopedPerson = async (scope: PrivacyScope, personId: string, targetEm: EntityManager = em): Promise<CustomerEntity | null> => {
    if (!UUID_RE.test(personId)) return null
    return findOneWithDecryption(
      targetEm,
      CustomerEntity,
      { id: personId, kind: 'person', ...scopeWhere(scope) },
      undefined,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      const emails = getLookupValuesByKind(lookup, 'email')
      const phones = getLookupValuesByKind(lookup, 'phone')
      const taxIds = getLookupValuesByKind(lookup, 'tax_id')

      if (personIds.length === 0 && emails.length === 0 && phones.length === 0 && taxIds.length === 0) {
        return []
      }

      const found = new Map<string, PrivacySubject>()
      const baseScope = scopeWhere(scope)
      const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

      if (personIds.length > 0) {
        const direct = await findWithDecryption(
          em,
          CustomerEntity,
          { id: { $in: personIds }, kind: 'person', ...baseScope },
          undefined,
          decryptScope,
        )
        for (const entity of direct) {
          found.set(entity.id, { kind: 'customers:person', id: entity.id })
        }
      }

      if (emails.length > 0) {
        const emailSet = new Set(emails)
        const hashes = Array.from(new Set(emails.flatMap((email) => lookupHashCandidates(email))))
        const indexedMatches = await findWithDecryption(
          em,
          CustomerEntity,
          {
            ...baseScope,
            kind: 'person',
            $or: [
              { primaryEmail: { $in: emails } },
              ...(hashes.length > 0 ? [{ primaryEmailHash: { $in: hashes } }] : []),
            ],
          },
          undefined,
          decryptScope,
        )
        for (const entity of indexedMatches) {
          if (looksLikeEncryptedPayload(entity.primaryEmail)) {
            opts?.markScanIncomplete?.()
            continue
          }
          const decrypted = typeof entity.primaryEmail === 'string' ? entity.primaryEmail.trim().toLowerCase() : ''
          if (emailSet.has(decrypted)) {
            found.set(entity.id, { kind: 'customers:person', id: entity.id })
          }
        }

        // Decrypting scan fallback for rows without an email blind index (for example
        // pre-0.11 organizations whose encryption map lacks primary_email_hash) or
        // unindexed mixed-case emails.
        let lastId: string | null = null
        for (;;) {
          if (Date.now() >= deadline) {
            opts?.markScanIncomplete?.()
            break
          }
          const batch: CustomerEntity[] = await findWithDecryption(
            em,
            CustomerEntity,
            {
              ...baseScope,
              kind: 'person' as const,
              primaryEmail: { $ne: null },
              primaryEmailHash: null,
              ...(lastId ? { id: { $gt: lastId } } : {}),
            },
            { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
            decryptScope,
          )
          if (batch.length === 0) break
          for (const entity of batch) {
            lastId = entity.id
            if (looksLikeEncryptedPayload(entity.primaryEmail)) {
              opts?.markScanIncomplete?.()
              continue
            }
            const decrypted = typeof entity.primaryEmail === 'string' ? entity.primaryEmail.trim().toLowerCase() : ''
            if (decrypted && emailSet.has(decrypted)) {
              found.set(entity.id, { kind: 'customers:person', id: entity.id })
            }
          }
          if (batch.length < SCAN_BATCH_SIZE) break
        }
      }

      if (phones.length > 0) {
        const phoneDigitSet = new Set(phones.map((p) => normalizePhoneLookupDigits(p)).filter((d) => d.length > 0))
        if (phoneDigitSet.size > 0) {
          if (scope.organizationId) {
            const phoneHashes = Array.from(
              new Set(
                Array.from(phoneDigitSet).flatMap((digits) =>
                  personPhoneHashCandidates(digits, scope.organizationId!),
                ),
              ),
            )
            if (phoneHashes.length > 0) {
              const indexed = await findWithDecryption(
                em,
                CustomerEntity,
                { ...baseScope, kind: 'person', primaryPhoneDigitsHash: { $in: phoneHashes } },
                undefined,
                decryptScope,
              )
              for (const entity of indexed) {
                if (looksLikeEncryptedPayload(entity.primaryPhone)) {
                  opts?.markScanIncomplete?.()
                  continue
                }
                const digits = normalizePhoneLookupDigits(entity.primaryPhone)
                if (phoneDigitSet.has(digits)) {
                  found.set(entity.id, { kind: 'customers:person', id: entity.id })
                }
              }
            }
          }

          // Decrypting scan fallback for rows without blind index or cross-org tenant scans
          let lastId: string | null = null
          for (;;) {
            if (Date.now() >= deadline) {
              opts?.markScanIncomplete?.()
              break
            }
            const batch: CustomerEntity[] = await findWithDecryption(
              em,
              CustomerEntity,
              {
                ...baseScope,
                kind: 'person' as const,
                primaryPhone: { $ne: null },
                ...(scope.organizationId ? { primaryPhoneDigitsHash: null } : {}),
                ...(lastId ? { id: { $gt: lastId } } : {}),
              },
              { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
              decryptScope,
            )
            if (batch.length === 0) break
            for (const entity of batch) {
              lastId = entity.id
              if (looksLikeEncryptedPayload(entity.primaryPhone)) {
                opts?.markScanIncomplete?.()
                continue
              }
              const digits = normalizePhoneLookupDigits(entity.primaryPhone)
              if (digits && phoneDigitSet.has(digits)) {
                found.set(entity.id, { kind: 'customers:person', id: entity.id })
              }
            }
            if (batch.length < SCAN_BATCH_SIZE) break
          }
        }
      }

      if (taxIds.length > 0) {
        const taxSet = new Set(taxIds)
        const matchedCompanyEntityIds: string[] = []
        let lastId: string | null = null
        for (;;) {
          if (Date.now() >= deadline) {
            opts?.markScanIncomplete?.()
            break
          }
          const batch: CustomerCompanyProfile[] = await findWithDecryption(
            em,
            CustomerCompanyProfile,
            {
              ...baseScope,
              taxId: { $ne: null },
              ...(lastId ? { id: { $gt: lastId } } : {}),
            },
            { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE, populate: ['entity'] },
            decryptScope,
          )
          if (batch.length === 0) break
          for (const company of batch) {
            lastId = company.id
            if (looksLikeEncryptedPayload(company.taxId)) {
              opts?.markScanIncomplete?.()
              continue
            }
            const normalizedTax =
              typeof company.taxId === 'string' ? normalizePrivacyIdentifierValue(company.taxId, 'upper_alnum') : ''
            if (normalizedTax && taxSet.has(normalizedTax)) {
              const entityId = typeof company.entity === 'string' ? company.entity : company.entity?.id
              if (entityId) matchedCompanyEntityIds.push(entityId)
            }
          }
          if (batch.length < SCAN_BATCH_SIZE) break
        }

        if (matchedCompanyEntityIds.length > 0) {
          const links = await findWithDecryption(
            em,
            CustomerPersonCompanyLink,
            { ...baseScope, company: { $in: matchedCompanyEntityIds } },
            { populate: ['person'] },
            decryptScope,
          )
          for (const link of links) {
            const personId = typeof link.person === 'string' ? link.person : link.person?.id
            if (personId) {
              found.set(personId, { kind: 'customers:person', id: personId })
            }
          }
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'customers:person') {
        return { sections: [], files: 0 }
      }
      const person = await findScopedPerson(request.scope, request.subject.id)
      if (!person) return { sections: [], files: 0 }

      const base = scopeWhere(request.scope)
      const [
        profiles,
        addresses,
        comments,
        activities,
        interactions,
        tagAssignments,
        labelAssignments,
        companyLinks,
        companyRoles,
        entityRoles,
        todoLinks,
        conversationShares,
        dealLinks,
      ] = await Promise.all([
        em.count(CustomerPersonProfile, { entity: person.id, ...base }),
        em.count(CustomerAddress, { entity: person.id, ...base }),
        em.count(CustomerComment, { entity: person.id, ...base }),
        em.count(CustomerActivity, { entity: person.id, ...base }),
        em.count(CustomerInteraction, { entity: person.id, ...base }),
        em.count(CustomerTagAssignment, { entity: person.id, ...base }),
        em.count(CustomerLabelAssignment, { entity: person.id, ...base }),
        em.count(CustomerPersonCompanyLink, { person: person.id, ...base }),
        em.count(CustomerPersonCompanyRole, { personEntity: person.id, ...base }),
        em.count(CustomerEntityRole, { entityId: person.id, ...base }),
        em.count(CustomerTodoLink, { entity: person.id, ...base }),
        em.count(CustomerEmailConversationShare, { personEntity: person.id, ...base }),
        em.count(CustomerDealPersonLink, { person: person.id }),
      ])
      const emailThreadSummaries = await em.count(CustomerEmailThreadSummary, { entityId: person.id, ...base })

      const sections = [
        { key: 'person', records: 1 },
        ...(profiles > 0 ? [{ key: 'profile', records: profiles }] : []),
        ...(addresses > 0 ? [{ key: 'addresses', records: addresses }] : []),
        ...(comments > 0 ? [{ key: 'comments', records: comments }] : []),
        ...(activities > 0 ? [{ key: 'activities', records: activities }] : []),
        ...(interactions > 0 ? [{ key: 'interactions', records: interactions }] : []),
        ...(tagAssignments > 0 ? [{ key: 'tags', records: tagAssignments }] : []),
        ...(labelAssignments > 0 ? [{ key: 'labels', records: labelAssignments }] : []),
        ...(companyLinks > 0 ? [{ key: 'company_links', records: companyLinks }] : []),
        ...(companyRoles > 0 ? [{ key: 'company_roles', records: companyRoles }] : []),
        ...(entityRoles > 0 ? [{ key: 'entity_roles', records: entityRoles }] : []),
        ...(todoLinks > 0 ? [{ key: 'todo_links', records: todoLinks }] : []),
        ...(conversationShares > 0 ? [{ key: 'email_conversation_shares', records: conversationShares }] : []),
        ...(emailThreadSummaries > 0 ? [{ key: 'email_thread_summaries', records: emailThreadSummaries }] : []),
        ...(dealLinks > 0 ? [{ key: 'deals', records: dealLinks }] : []),
      ]

      let files = 0
      let bytes = 0
      if (attachmentService?.listByRecordRefs) {
        const attachmentRefs = [{ entityType: 'customers:customer_entity', recordId: person.id }]
        if (typeof em.find === 'function') {
          const owned = { entity: person.id, ...base }
          const [profileRows, activityRows, interactionRows] = await Promise.all([
            profiles > 0 ? em.find(CustomerPersonProfile, owned, { fields: ['id'] }) : [],
            activities > 0 ? em.find(CustomerActivity, owned, { fields: ['id'] }) : [],
            interactions > 0 ? em.find(CustomerInteraction, owned, { fields: ['id'] }) : [],
          ])
          for (const profileRow of profileRows) {
            if (profileRow.id) {
              attachmentRefs.push({ entityType: 'customers:customer_person_profile', recordId: profileRow.id })
            }
          }
          const ownActivityRows = await withoutActivitiesMovedElsewhere(em, activityRows, person.id, request.scope.tenantId)
          attachmentRefs.push(...timelineAttachmentRefs(ownActivityRows, interactionRows))
        }
        const attachments = await attachmentService.listByRecordRefs(request.scope, attachmentRefs)
        files = attachments.length
        bytes = attachments.reduce((sum, item) => sum + item.fileSize, 0)
      }

      return { sections, files, bytes }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'customers:person') {
        return { sections: [] }
      }
      const person = await findScopedPerson(request.scope, request.subject.id)
      if (!person) return { sections: [] }

      const base = scopeWhere(request.scope)
      const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }

      const [
        profiles,
        addresses,
        comments,
        activities,
        interactions,
        tagAssignments,
        labelAssignments,
        companyLinks,
        companyRoles,
        entityRoles,
        todoLinks,
        conversationShares,
        dealLinks,
      ] = await Promise.all([
        findWithDecryption(em, CustomerPersonProfile, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerAddress, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerComment, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerActivity, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerInteraction, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerTagAssignment, { entity: person.id, ...base }, { populate: ['tag'] }, decryptScope),
        findWithDecryption(em, CustomerLabelAssignment, { entity: person.id, ...base }, { populate: ['label'] }, decryptScope),
        findWithDecryption(em, CustomerPersonCompanyLink, { person: person.id, ...base }, { populate: ['company'] }, decryptScope),
        findWithDecryption(em, CustomerPersonCompanyRole, { personEntity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerEntityRole, { entityId: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerTodoLink, { entity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerEmailConversationShare, { personEntity: person.id, ...base }, undefined, decryptScope),
        findWithDecryption(em, CustomerDealPersonLink, { person: person.id }, { populate: ['deal'] }, decryptScope),
      ])

      const sections: PrivacyExportResult['sections'] = [
        {
          key: 'person',
          records: [
            {
              id: person.id,
              tenantId: person.tenantId,
              organizationId: person.organizationId,
              kind: person.kind,
              displayName: person.displayName,
              description: person.description ?? null,
              primaryEmail: person.primaryEmail ?? null,
              primaryPhone: person.primaryPhone ?? null,
              status: person.status ?? null,
              lifecycleStage: person.lifecycleStage ?? null,
              source: person.source ?? null,
              relationshipHealth: person.relationshipHealth ?? null,
              isActive: person.isActive,
              createdAt: toIso(person.createdAt),
              updatedAt: toIso(person.updatedAt),
              deletedAt: toIso(person.deletedAt),
            },
          ],
        },
      ]

      if (profiles.length > 0) {
        sections.push({
          key: 'profile',
          records: profiles.map((p) => ({
            id: p.id,
            firstName: p.firstName ?? null,
            lastName: p.lastName ?? null,
            preferredName: p.preferredName ?? null,
            jobTitle: p.jobTitle ?? null,
            department: p.department ?? null,
            seniority: p.seniority ?? null,
            timezone: p.timezone ?? null,
            linkedInUrl: p.linkedInUrl ?? null,
            twitterUrl: p.twitterUrl ?? null,
            doNotContact: p.doNotContact === true,
            doNotEmail: p.doNotEmail === true,
            createdAt: toIso(p.createdAt),
            updatedAt: toIso(p.updatedAt),
          })),
        })
      }

      if (addresses.length > 0) {
        sections.push({
          key: 'addresses',
          records: addresses.map((a) => ({
            id: a.id,
            name: a.name ?? null,
            purpose: a.purpose ?? null,
            companyName: a.companyName ?? null,
            addressLine1: a.addressLine1,
            addressLine2: a.addressLine2 ?? null,
            city: a.city ?? null,
            region: a.region ?? null,
            postalCode: a.postalCode ?? null,
            country: a.country ?? null,
            buildingNumber: a.buildingNumber ?? null,
            flatNumber: a.flatNumber ?? null,
            recipientName: a.recipientName ?? null,
            phone: a.phone ?? null,
            isPrimary: a.isPrimary,
            createdAt: toIso(a.createdAt),
            updatedAt: toIso(a.updatedAt),
          })),
        })
      }

      if (comments.length > 0) {
        sections.push({
          key: 'comments',
          records: comments.map((c) => ({
            id: c.id,
            body: c.body,
            authorUserId: c.authorUserId ?? null,
            createdAt: toIso(c.createdAt),
            updatedAt: toIso(c.updatedAt),
            deletedAt: toIso(c.deletedAt),
          })),
        })
      }

      if (activities.length > 0) {
        sections.push({
          key: 'activities',
          records: activities.map((a) => ({
            id: a.id,
            activityType: a.activityType,
            subject: a.subject ?? null,
            body: a.body ?? null,
            occurredAt: toIso(a.occurredAt),
            createdAt: toIso(a.createdAt),
            updatedAt: toIso(a.updatedAt),
          })),
        })
      }

      if (interactions.length > 0) {
        sections.push({
          key: 'interactions',
          records: interactions.map((i) => ({
            id: i.id,
            interactionType: i.interactionType,
            title: i.title ?? null,
            body: i.body ?? null,
            status: i.status,
            scheduledAt: toIso(i.scheduledAt),
            occurredAt: toIso(i.occurredAt),
            priority: i.priority ?? null,
            createdAt: toIso(i.createdAt),
            updatedAt: toIso(i.updatedAt),
            deletedAt: toIso(i.deletedAt),
          })),
        })
      }

      if (tagAssignments.length > 0) {
        sections.push({
          key: 'tags',
          records: tagAssignments.map((entry) => ({
            id: entry.id,
            tagId: typeof entry.tag === 'string' ? entry.tag : entry.tag?.id ?? null,
            label: typeof entry.tag === 'object' && entry.tag ? entry.tag.label ?? null : null,
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (labelAssignments.length > 0) {
        sections.push({
          key: 'labels',
          records: labelAssignments.map((entry) => ({
            id: entry.id,
            labelId: typeof entry.label === 'string' ? entry.label : entry.label?.id ?? null,
            label: typeof entry.label === 'object' && entry.label ? entry.label.label ?? null : null,
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      if (companyLinks.length > 0) {
        sections.push({
          key: 'company_links',
          records: companyLinks.map((link) => ({
            id: link.id,
            companyId: typeof link.company === 'string' ? link.company : link.company?.id ?? null,
            companyDisplayName:
              typeof link.company === 'object' && link.company ? link.company.displayName ?? null : null,
            employmentStatus: link.employmentStatus,
            employmentEndedOn: link.employmentEndedOn ?? null,
            isPrimary: link.isPrimary,
            createdAt: toIso(link.createdAt),
          })),
        })
      }

      if (companyRoles.length > 0) {
        sections.push({
          key: 'company_roles',
          records: companyRoles.map((role) => ({
            id: role.id,
            roleValue: role.roleValue,
            createdAt: toIso(role.createdAt),
          })),
        })
      }

      if (entityRoles.length > 0) {
        sections.push({
          key: 'entity_roles',
          records: entityRoles.map((role) => ({
            id: role.id,
            entityType: role.entityType,
            userId: role.userId,
            roleType: role.roleType,
            createdAt: toIso(role.createdAt),
          })),
        })
      }

      if (todoLinks.length > 0) {
        sections.push({
          key: 'todo_links',
          records: todoLinks.map((todo) => ({
            id: todo.id,
            todoId: todo.todoId,
            todoSource: todo.todoSource,
            createdAt: toIso(todo.createdAt),
          })),
        })
      }

      if (conversationShares.length > 0) {
        sections.push({
          key: 'email_conversation_shares',
          records: conversationShares.map((share) => ({
            id: share.id,
            ownerUserId: share.ownerUserId,
            sharedByUserId: share.sharedByUserId,
            createdAt: toIso(share.createdAt),
            deletedAt: toIso(share.deletedAt),
          })),
        })
      }

      const emailThreadSummaries = await findWithDecryption(
        em,
        CustomerEmailThreadSummary,
        { entityId: person.id, ...base },
        undefined,
        decryptScope,
      )
      if (emailThreadSummaries.length > 0) {
        sections.push({
          key: 'email_thread_summaries',
          records: emailThreadSummaries.map((row) => ({
            id: row.id,
            entityId: row.entityId,
            locale: row.locale,
            summary: row.summary,
            sentiment: row.sentiment,
            messageCount: row.messageCount,
            createdAt: toIso(row.createdAt),
          })),
        })
      }

      const dealIds = dealLinks
        .map((link) => (typeof link.deal === 'string' ? link.deal : link.deal?.id))
        .filter((id): id is string => Boolean(id))

      if (dealIds.length > 0) {
        const deals = await findWithDecryption(
          em,
          CustomerDeal,
          { id: { $in: dealIds }, ...base },
          undefined,
          decryptScope,
        )
        if (deals.length > 0) {
          sections.push({
            key: 'deals',
            records: deals.map((deal) => ({
              id: deal.id,
              title: deal.title,
              description: deal.description ?? null,
              status: deal.status,
              pipelineStage: deal.pipelineStage ?? null,
              valueAmount: deal.valueAmount ?? null,
              valueCurrency: deal.valueCurrency ?? null,
              probability: deal.probability ?? null,
              expectedCloseAt: toIso(deal.expectedCloseAt),
              createdAt: toIso(deal.createdAt),
              updatedAt: toIso(deal.updatedAt),
              deletedAt: toIso(deal.deletedAt),
            })),
          })
        }
      }

      const files: PrivacyExportFileRef[] = []
      if (attachmentService?.listByRecordRefs) {
        const attachmentRefs = [
          { entityType: 'customers:customer_entity', recordId: person.id },
          ...profiles
            .filter((profile) => Boolean(profile.id))
            .map((profile) => ({ entityType: 'customers:customer_person_profile', recordId: profile.id })),
          ...timelineAttachmentRefs(
            await withoutActivitiesMovedElsewhere(em, activities, person.id, request.scope.tenantId),
            interactions,
          ),
        ]
        const attachments = await attachmentService.listByRecordRefs(request.scope, attachmentRefs)
        for (const item of attachments) {
          files.push({ attachmentId: item.attachmentId, fileName: item.fileName })
        }
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        const emptyResult: PrivacyEraseResult = {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          deletedRefs: [],
          anonymizedRefs: [],
          blockers: [],
          tableBreakdown: [],
        }

        if (!request.subject || request.subject.kind !== 'customers:person') {
          return emptyResult
        }
        const person = await findScopedPerson(request.scope, request.subject.id, ownerEm)
        if (!person) return emptyResult

        const mode = resolveEffectiveEraseMode(opts, 'delete')
        const fallbackToAnonymize = opts.fallbackToAnonymize === true
        const base = scopeWhere(request.scope)
        const orgId = person.organizationId ?? null

        const [
          profiles,
          addresses,
          comments,
          activities,
          interactions,
          tagAssignments,
          labelAssignments,
          companyLinks,
          companyRoles,
          entityRoles,
          todoLinks,
          conversationShares,
          dealLinks,
        ] = await Promise.all([
          ownerEm.find(CustomerPersonProfile, { entity: person.id, ...base }),
          ownerEm.find(CustomerAddress, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerComment, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerActivity, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerInteraction, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerTagAssignment, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerLabelAssignment, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerPersonCompanyLink, { person: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerPersonCompanyRole, { personEntity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerEntityRole, { entityId: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerTodoLink, { entity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerEmailConversationShare, { personEntity: person.id, ...base }, { fields: ['id'] }),
          ownerEm.find(CustomerDealPersonLink, { person: person.id }),
        ])

        const linkedDealIds = Array.from(
          new Set(
            dealLinks
              .map((link) => (typeof link.deal === 'string' ? link.deal : link.deal?.id))
              .filter((id): id is string => Boolean(id)),
          ),
        )

        const soleDealIds: string[] = []
        const sharedDealIds: string[] = []

        if (linkedDealIds.length > 0) {
          const scopedDeals = await ownerEm.find(CustomerDeal, { id: { $in: linkedDealIds }, ...base }, { fields: ['id'] })
          const validDealIds = scopedDeals.map((d) => d.id)
          if (validDealIds.length > 0) {
            const [otherPeople, linkedCompanies] = await Promise.all([
              ownerEm.find(CustomerDealPersonLink, { deal: { $in: validDealIds }, person: { $ne: person.id } }, { fields: ['deal'] }),
              ownerEm.find(CustomerDealCompanyLink, { deal: { $in: validDealIds } }, { fields: ['deal'] }),
            ])
            const sharedIds = new Set(
              [...otherPeople, ...linkedCompanies].map((link) => typeof link.deal === 'string' ? link.deal : link.deal.id),
            )
            for (const dealId of validDealIds) {
              (sharedIds.has(dealId) ? sharedDealIds : soleDealIds).push(dealId)
            }
          }
        }

        const filesToDelete: string[] = []
        if (attachmentService?.listByRecordRefs) {
          const otherSoleDealActivities = mode === 'hard_delete' && sharedDealIds.length === 0 && soleDealIds.length > 0
            ? await ownerEm.find(
                CustomerActivity,
                { deal: { $in: soleDealIds }, entity: { $ne: person.id }, ...base },
                { fields: ['id'] },
              )
            : []
          const erasedActivities = await withoutActivitiesMovedElsewhere(
            ownerEm, [...activities, ...otherSoleDealActivities], person.id, request.scope.tenantId,
          )
          const attachmentRefs = [
            { entityType: 'customers:customer_entity', recordId: person.id },
            ...profiles.map((profile) => ({ entityType: 'customers:customer_person_profile', recordId: profile.id })),
            ...soleDealIds.map((dealId) => ({ entityType: 'customers:customer_deal', recordId: dealId })),
            ...timelineAttachmentRefs(erasedActivities, interactions),
          ]
          const attachments = await attachmentService.listByRecordRefs(request.scope, attachmentRefs)
          for (const item of attachments) {
            filesToDelete.push(item.attachmentId)
          }
        }

        const blockers: PrivacyEraseBlocker[] = []
        if (mode === 'hard_delete' && sharedDealIds.length > 0 && !fallbackToAnonymize) {
          blockers.push({
            table: 'customer_deals',
            count: sharedDealIds.length,
            reason: 'other_party',
            subject: request.subject,
            retainedUntil: null,
            canFallbackAnonymize: true,
            requiresRootRef: request.subject,
            detailKey: 'data_exit.erasure.blockers.sharedDeals',
          })
        }

        const effectiveRootMode =
          mode === 'hard_delete' && sharedDealIds.length > 0 && fallbackToAnonymize
            ? 'anonymize'
            : mode

        const childCounts: Array<[string, number]> = [
          ['customer_addresses', addresses.length],
          ['customer_comments', comments.length],
          ['customer_activities', activities.length],
          ['customer_interactions', interactions.length],
          ['customer_tag_assignments', tagAssignments.length],
          ['customer_label_assignments', labelAssignments.length],
          ['customer_person_company_links', companyLinks.length],
          ['customer_person_company_roles', companyRoles.length],
          ['customer_entity_roles', entityRoles.length],
          ['customer_todo_links', todoLinks.length],
          ['customer_email_conversation_shares', conversationShares.length],
        ]

        const soleDealChildren = { dealId: { $in: soleDealIds }, ...base }
        if (!opts.dryRun && soleDealIds.length > 0) {
          await findWithDecryption(ownerEm, CustomerDeal, { id: { $in: soleDealIds }, ...base }, {
            fields: ['id'], orderBy: { id: 'asc' }, lockMode: LockMode.PESSIMISTIC_WRITE,
          }, base)
        }
        const dealLines = soleDealIds.length > 0
          ? await findWithDecryption(ownerEm, CustomerDealLineItem, soleDealChildren, { fields: ['id'] }, base)
          : []
        const dealLineReceiptCount = soleDealIds.length > 0
          ? await ownerEm.count(CustomerDealLineCreateReceipt, soleDealChildren)
          : 0
        if (dealLineReceiptCount > 0) childCounts.push(['customer_deal_line_create_receipts', dealLineReceiptCount])

        const childDeletedCount = childCounts.reduce((sum, [, count]) => sum + count, 0)
        const tableBreakdown: PrivacyEraseTableBreakdown[] = []

        for (const [table, count] of childCounts) {
          if (count > 0) tableBreakdown.push({ table, action: 'delete', count })
        }

        const retained: PrivacyEraseResult['retained'] = []
        if (sharedDealIds.length > 0) {
          if (blockers.length > 0) {
            tableBreakdown.push({
              table: 'customer_deals',
              action: 'blocked',
              count: sharedDealIds.length,
              reason: 'other_party',
            })
          } else {
            retained.push({
              table: 'customer_deals',
              count: sharedDealIds.length,
              reason: 'other_party',
              retainedUntil: null,
              subject: request.subject,
              disposition: 'retained_personal_data',
              requiresRootRef: request.subject,
            })
            tableBreakdown.push({
              table: 'customer_deals',
              action: 'retain',
              count: sharedDealIds.length,
              reason: 'other_party',
            })
          }
        }

        const personRef: PrivacyRecordRef = {
          entityType: 'customers:customer_entity',
          recordId: person.id,
          organizationId: orgId,
        }
        const profileRefs: PrivacyRecordRef[] = profiles.map((profile) => ({
          entityType: 'customers:customer_person_profile',
          recordId: profile.id,
          organizationId: orgId,
        }))
        const soleDealRefs: PrivacyRecordRef[] = soleDealIds.map((dealId) => ({
          entityType: 'customers:customer_deal',
          recordId: dealId,
          organizationId: orgId,
        }))
        const dealLineRefs: PrivacyRecordRef[] = dealLines.map((line) => ({
          entityType: 'customers:customer_deal_line_item',
          recordId: line.id,
          organizationId: orgId,
        }))
        const childDeletedRefs: PrivacyRecordRef[] = [
          ...addresses.map((row) => ({ entityType: 'customers:customer_address', recordId: row.id, organizationId: orgId })),
          ...comments.map((row) => ({ entityType: 'customers:customer_comment', recordId: row.id, organizationId: orgId })),
          ...activities.map((row) => ({ entityType: 'customers:customer_activity', recordId: row.id, organizationId: orgId })),
          ...interactions.map((row) => ({ entityType: 'customers:customer_interaction', recordId: row.id, organizationId: orgId })),
        ]

        let deletedTotal = childDeletedCount
        let anonymizedTotal = 0
        const deletedRefs: PrivacyRecordRef[] = [...childDeletedRefs]
        const anonymizedRefs: PrivacyRecordRef[] = []

        if (effectiveRootMode === 'hard_delete') {
          if (dealLinks.length > 0) {
            tableBreakdown.push({ table: 'customer_deal_people', action: 'delete', count: dealLinks.length })
            deletedTotal += dealLinks.length
          }
          if (soleDealIds.length > 0) {
            tableBreakdown.push({ table: 'customer_deals', action: 'delete', count: soleDealIds.length })
            deletedTotal += soleDealIds.length
            deletedRefs.push(...soleDealRefs)
          }
          if (dealLines.length > 0) {
            tableBreakdown.push({ table: 'customer_deal_line_items', action: 'delete', count: dealLines.length })
            deletedTotal += dealLines.length
            deletedRefs.push(...dealLineRefs)
          }
          if (profiles.length > 0) {
            tableBreakdown.push({ table: 'customer_people', action: 'delete', count: profiles.length })
            deletedTotal += profiles.length
            deletedRefs.push(...profileRefs)
          }
          tableBreakdown.push({ table: 'customer_entities', action: 'delete', count: 1 })
          deletedTotal += 1
          deletedRefs.push(personRef)
        } else {
          if (soleDealIds.length > 0) {
            tableBreakdown.push({ table: 'customer_deals', action: 'anonymize', count: soleDealIds.length })
            anonymizedTotal += soleDealIds.length
            anonymizedRefs.push(...soleDealRefs)
          }
          if (dealLines.length > 0) {
            tableBreakdown.push({ table: 'customer_deal_line_items', action: 'anonymize', count: dealLines.length })
            anonymizedTotal += dealLines.length
            anonymizedRefs.push(...dealLineRefs)
          }
          if (profiles.length > 0) {
            tableBreakdown.push({ table: 'customer_people', action: 'anonymize', count: profiles.length })
            anonymizedTotal += profiles.length
            anonymizedRefs.push(...profileRefs)
          }
          tableBreakdown.push({ table: 'customer_entities', action: 'anonymize', count: 1 })
          anonymizedTotal += 1
          anonymizedRefs.push(personRef)
        }

        const touched = [...deletedRefs, ...anonymizedRefs]

        if (opts.dryRun || blockers.length > 0) {
          return {
            deleted: blockers.length > 0 ? 0 : deletedTotal,
            anonymized: blockers.length > 0 ? 0 : anonymizedTotal,
            retained,
            touched,
            filesToDelete,
            deletedRefs,
            anonymizedRefs,
            blockers,
            tableBreakdown,
          }
        }

        const now = new Date()
        const mutate = async (tx: EntityManager) => {
          await tx.nativeDelete(CustomerAddress, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerComment, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerActivity, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerInteraction, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerTagAssignment, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerLabelAssignment, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerPersonCompanyRole, { personEntity: person.id, ...base })
          await tx.nativeDelete(CustomerPersonCompanyLink, { person: person.id, ...base })
          await tx.nativeDelete(CustomerEntityRole, { entityId: person.id, ...base })
          await tx.nativeDelete(CustomerTodoLink, { entity: person.id, ...base })
          await tx.nativeDelete(CustomerEmailConversationShare, { personEntity: person.id, ...base })

          if (soleDealIds.length > 0) await tx.nativeDelete(CustomerDealLineCreateReceipt, soleDealChildren)

          if (effectiveRootMode === 'hard_delete') {
            await tx.nativeDelete(CustomerDealPersonLink, { person: person.id })
            if (soleDealIds.length > 0) {
              await tx.nativeDelete(CustomerDealLineItem, soleDealChildren)
              await tx.nativeDelete(CustomerDealStageTransition, { deal: { $in: soleDealIds }, ...base })
              await tx.nativeDelete(CustomerActivity, { deal: { $in: soleDealIds }, ...base })
              await tx.nativeDelete(CustomerComment, { deal: { $in: soleDealIds }, ...base })
              await tx.nativeDelete(CustomerDeal, { id: { $in: soleDealIds }, ...base })
            }
            await tx.nativeDelete(CustomerPersonProfile, { entity: person.id, ...base })
            await tx.nativeDelete(CustomerEntity, { id: person.id, kind: 'person', ...base })
          } else {
            if (soleDealIds.length > 0) {
              const soleDeals = await tx.find(CustomerDeal, { id: { $in: soleDealIds }, ...base })
              for (const deal of soleDeals) {
                deal.title = 'Anonymized deal'
                deal.description = null
                deal.lossNotes = null
              }
              const managedLines = await findWithDecryption(tx, CustomerDealLineItem, soleDealChildren, undefined, base)
              for (const line of managedLines) {
                line.name = 'Anonymized line'
                line.sku = null
              }
            }
            const managedProfiles = await tx.find(CustomerPersonProfile, { entity: person.id, ...base })
            for (const profile of managedProfiles) {
              profile.firstName = null
              profile.lastName = null
              profile.preferredName = null
              profile.jobTitle = null
              profile.department = null
              profile.seniority = null
              profile.timezone = null
              profile.linkedInUrl = null
              profile.twitterUrl = null
              profile.company = null
            }
            const managedEntity = await tx.findOne(CustomerEntity, { id: person.id, kind: 'person', ...base })
            if (managedEntity) {
              managedEntity.displayName = 'Anonymized person'
              managedEntity.description = null
              managedEntity.primaryEmail = null
              managedEntity.primaryEmailHash = null
              applyRelationshipHealth(managedEntity, null)
              managedEntity.primaryPhone = null
              managedEntity.primaryPhoneDigitsHash = null
              managedEntity.nextInteractionName = null
              managedEntity.nextInteractionRefId = null
              managedEntity.isActive = false
              managedEntity.anonymizedAt = now
            }
            await tx.flush()
          }
        }
        await mutate(ownerEm)

        return {
          deleted: deletedTotal,
          anonymized: anonymizedTotal,
          retained,
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }
      const withReceipt = opts.execution?.withReceipt
      const result = opts.dryRun
        ? await erase()
        : withReceipt ? await withReceipt('erase', erase) : await em.fork().transactional(erase)
      const rootRef = opts.dryRun || request.subject?.kind !== 'customers:person'
        ? undefined
        : result.touched.find((ref) => ref.entityType === 'customers:customer_entity' && ref.recordId === request.subject?.id)
      if (cache && rootRef && !result.blockers?.length) {
        await invalidateCrudCache(
          { resolve: () => cache } as never,
          'customers.person',
          { id: rootRef.recordId, organizationId: rootRef.organizationId, tenantId: request.scope.tenantId },
          request.scope.tenantId,
          'privacy_erase',
          [
            'customers.people',
            'customers.address',
            'customers.comment',
            'customers.activity',
            'customers.interaction',
            'customers.deal',
          ],
        ).catch((error: unknown) => {
          getTelemetryRuntime()?.reportError(error, {
            module: 'customers',
            code: 'customers.privacy_cache_invalidation_failed',
          })
        })
      }

      return result
    },
  }
}
