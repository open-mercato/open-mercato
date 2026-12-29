import type { EntityManager } from '@mikro-orm/postgresql'
import { raw, type EntityClass } from '@mikro-orm/core'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ExtractedParticipant } from '../data/entities'

export interface MatchedContact {
  contactId: string
  contactType: 'person' | 'company'
  contactName: string
  confidence: number
}

export interface ContactMatchResult {
  participant: ExtractedParticipant
  match: MatchedContact | null
  ambiguous?: boolean
  nameOnly?: boolean
}

interface MatcherScope {
  tenantId: string
  organizationId: string
  encryptionService?: unknown
}

export interface CustomerEntityLike {
  id: string
  kind: string
  displayName: string
  primaryEmail?: string | null
  primaryEmailHash?: string | null
  tenantId?: string
  organizationId?: string
  deletedAt?: Date | null
  createdAt?: Date
}

export async function matchContacts(
  em: EntityManager,
  participants: { name: string; email: string; role: string }[],
  scope: MatcherScope,
  deps?: { customerEntityClass: EntityClass<CustomerEntityLike> },
  cache: { recent?: CustomerEntityLike[] } = {},
): Promise<ContactMatchResult[]> {
  const entityClass = deps?.customerEntityClass
  const emails = [...new Set(participants.map((p) => p.email.trim().toLowerCase()).filter(Boolean))]
  const lookupScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const byEmail = new Map<string, CustomerEntityLike[]>()
  function indexEmails(rows: CustomerEntityLike[]) {
    for (const row of rows) {
      const key = row.primaryEmail?.trim().toLowerCase()
      if (!key) continue
      const matches = byEmail.get(key) ?? []
      if (!matches.some((m) => m.id === row.id)) matches.push(row)
      byEmail.set(key, matches)
    }
  }

  if (entityClass && emails.length) {
    const hashes = emails.flatMap((email) => lookupHashCandidates(email))
    indexEmails(await findWithDecryption(em, entityClass, {
      ...lookupScope, deletedAt: null,
      $or: [
        { primaryEmailHash: { $in: hashes } },
        { [raw((alias) => `lower(btrim(${alias}."primary_email"))`)]: { $in: emails } },
      ],
    }, undefined, lookupScope))
  }

  // Older encrypted CRM records may not yet have a lookup hash. Share a bounded
  // fallback across header and body participants for the duration of this extraction.
  const needsFallback = emails.some((email) => !byEmail.has(email))
    || participants.some((p) => !p.email && p.name.trim().length >= 2)
  if (entityClass && needsFallback && !cache.recent) {
    cache.recent = await findWithDecryption(em, entityClass, {
      ...lookupScope, deletedAt: null,
    }, { limit: 100, orderBy: { createdAt: 'DESC' } }, lookupScope)
  }
  const recent = cache.recent ?? []
  indexEmails(recent)

  return participants.map((participant) => {
    const email = participant.email.trim().toLowerCase()
    const exact = byEmail.get(email) ?? []
    const candidate = exact.length === 1
      ? { entity: exact[0], score: 1 }
      : exact.length ? null : matchByName(participant.name, recent)
    const match: MatchedContact | null = candidate ? {
      contactId: candidate.entity.id,
      contactType: candidate.entity.kind === 'company' ? 'company' : 'person',
      contactName: candidate.entity.displayName || participant.name,
      confidence: candidate.score,
    } : null
    return {
      participant: {
        name: participant.name,
        email,
        role: participant.role as ExtractedParticipant['role'],
        matchedContactId: match?.contactId || null,
        matchedContactType: match?.contactType || null,
        matchConfidence: match?.confidence,
      },
      match,
      ambiguous: exact.length > 1,
      nameOnly: Boolean(match && !exact.length),
    }
  })
}

function matchByName(name: string, rows: CustomerEntityLike[]) {
  const search = name.toLowerCase().trim()
  if (search.length < 2) return null
  let best: { entity: CustomerEntityLike; score: number } | null = null
  for (const entity of rows) {
    const display = entity.displayName?.toLowerCase().trim()
    if (!display) continue
    const score = display === search ? 1
      : display.startsWith(search) || search.startsWith(display) ? 0.9
        : display.includes(search) || search.includes(display) ? 0.7 : 0
    if (score && (!best || score > best.score)) best = { entity, score }
  }
  return best
}
