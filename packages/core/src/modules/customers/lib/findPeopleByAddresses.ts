import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedPayloadShape, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { resolveServiceCurrentReadDek, resolveServiceReadDeks, type TenantKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerEntity } from '../data/entities'
import { findBlindIndexMatches, MATCH_CANDIDATE_LIMIT, normalizedPlaintextFilter } from './findBlindIndexMatches'

export { MATCH_CANDIDATE_LIMIT }

/**
 * Lower-cases, trims, and dedupes a list of email-shaped strings.
 * Rejects anything that doesn't look like `x@y` (single `@`, not at the start
 * or end, no consecutive `@`).
 */
export function normalizeAddresses(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of input) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim().toLowerCase()
    if (!trimmed) continue
    const at = trimmed.indexOf('@')
    if (at <= 0 || at === trimmed.length - 1 || trimmed.lastIndexOf('@') !== at) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export interface MatchedPerson {
  /** customer_entities.id (the anchor for customer_interactions.entity_id). */
  id: string
  /** Lowercased email address. */
  email: string
}

/**
 * Resolves scoped person emails through the blind index, then plaintext equality
 * and a bounded scan of recent records during backfill.
 */
export async function findPeopleByAddresses(
  em: EntityManager,
  addresses: string[],
  tenantId: string,
  organizationId: string | null = null,
): Promise<MatchedPerson[]> {
  const values = normalizeAddresses(addresses)
  if (!organizationId || values.length === 0) return []

  const scope = { tenantId, organizationId }
  const where = { ...scope, kind: 'person' as const, deletedAt: null }
  const rows = await findBlindIndexMatches(
    em,
    scope,
    { entityId: 'customers:customer_entity', column: 'primary_email' },
    values,
    {
      byHash: (hashes) => findWithDecryption(
        em, CustomerEntity, { ...where, primaryEmailHash: { $in: hashes } }, undefined, scope,
      ),
      byPlaintext: (emails) => findWithDecryption(
        em, CustomerEntity, { ...where, ...normalizedPlaintextFilter('primary_email', emails) }, undefined, scope,
      ),
      recent: () => findWithDecryption(em, CustomerEntity, where, {
        limit: MATCH_CANDIDATE_LIMIT,
        orderBy: { createdAt: 'DESC' },
      }, scope),
      id: (row) => row.id,
      value: (row) => row.primaryEmail,
      normalize: (email) => email.trim().toLowerCase(),
    },
  )
  return rows.map(({ id, value }) => ({ id, email: value }))
}

export async function findUniquePersonByAddress(
  em: EntityManager,
  address: string,
  scope: { tenantId: string; organizationId: string },
): Promise<{ personEntityId: string | null; matchCount: number }> {
  let personEntityId: string | null = null
  let matchCount = 0
  for await (const id of findCustomerIdsByAddress(em, address, scope, 'person')) {
    personEntityId = id
    matchCount += 1
  }
  return { personEntityId: matchCount === 1 ? personEntityId : null, matchCount }
}

/**
 * Enumerate every exact match, including duplicates and records awaiting hash
 * backfill. The caller must enforce record and field access before disclosure.
 */
export async function* findCustomerIdsByAddress(
  em: EntityManager,
  address: string,
  scope: { tenantId: string; organizationId: string },
  kind: 'person' | 'company',
): AsyncGenerator<string> {
  const [email] = normalizeAddresses([address])
  if (!email || !scope.tenantId || !scope.organizationId) return
  const hashes = lookupHashCandidates(email)
  let cursor: string | undefined
  while (true) {
    const customers = await findWithDecryption(
      em,
      CustomerEntity,
      {
        ...scope,
        kind,
        deletedAt: null,
        primaryEmail: { $ne: null },
        $or: [{ primaryEmailHash: { $in: hashes } }, { primaryEmailHash: null }],
        ...(cursor ? { id: { $gt: cursor } } : {}),
      },
      {
        fields: ['id', 'tenantId', 'organizationId', 'primaryEmail'],
        orderBy: { id: 'asc' },
        limit: MATCH_CANDIDATE_LIMIT,
        disableIdentityMap: true,
      },
      scope,
    )
    for (const customer of customers) {
      if (isEncryptedPayloadShape(customer.primaryEmail)) {
        throw new Error(`[internal] Cannot confirm a unique CRM ${kind} while candidate addresses are unreadable`)
      }
      if (normalizeAddresses([customer.primaryEmail])[0] === email) yield customer.id
    }
    if (customers.length < MATCH_CANDIDATE_LIMIT) break
    cursor = customers.at(-1)?.id
  }
}

const INBOUND_EMAIL_CONTACT_PAGE_SIZE = 100
const logger = createLogger('customers').child({ component: 'inbound-email-contact-lookup' })

type ContactEmailEncryption = Pick<TenantDataEncryptionService, 'getEncryptedFieldNames'> & TenantKeyService

type ContactScope = { tenantId: string; organizationId: string | null }

export function createInboundEmailContactLookup(em: EntityManager, encryption?: ContactEmailEncryption) {
  const contactsByScope = new Map<string, Promise<Map<string, string>>>()

  return async (email: string, { tenantId, organizationId }: ContactScope): Promise<string | undefined> => {
    const [address] = normalizeAddresses([email])
    if (!address || !organizationId) return undefined

    const key = JSON.stringify([tenantId, organizationId])
    let contacts = contactsByScope.get(key)
    if (!contacts) {
      contacts = loadInboundEmailContacts(em, { tenantId, organizationId }, encryption).catch((error: unknown) => {
        contactsByScope.delete(key)
        throw error
      })
      contactsByScope.set(key, contacts)
    }
    return (await contacts).get(address)
  }
}

async function hasCurrentReadDek(encryption: TenantKeyService, tenantId: string): Promise<boolean> {
  const readDeks = await resolveServiceReadDeks(encryption, tenantId)
  if (!readDeks.length) return false
  if (typeof encryption.getCurrentReadDek !== 'function') return true
  return Boolean(await resolveServiceCurrentReadDek(encryption, tenantId))
}

async function loadInboundEmailContacts(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  encryption?: ContactEmailEncryption,
): Promise<Map<string, string>> {
  const contacts = new Map<string, string>()
  let lastPersonId: string | undefined
  let firstUnreadablePersonId: string | undefined
  let unreadableCount = 0

  while (true) {
    const people = await findWithDecryption(
      em,
      CustomerEntity,
      {
        ...scope,
        kind: 'person',
        deletedAt: null,
        primaryEmail: { $ne: null },
        ...(lastPersonId ? { id: { $gt: lastPersonId } } : {}),
      },
      {
        fields: ['id', 'tenantId', 'organizationId', 'primaryEmail'],
        orderBy: { id: 'ASC' },
        limit: INBOUND_EMAIL_CONTACT_PAGE_SIZE,
        disableIdentityMap: true,
      },
      scope,
    )
    for (const person of people) {
      if (isEncryptedPayloadShape(person.primaryEmail)) {
        if (unreadableCount === 0) {
          const fields = encryption
            ? await encryption.getEncryptedFieldNames('customers:customer_entity', scope.tenantId, scope.organizationId, { em, ignoreRuntimeHealth: true })
            : []
          const hasEmailPolicy = fields.includes('primary_email') || fields.includes('primaryEmail')
          if (!hasEmailPolicy || !encryption || !(await hasCurrentReadDek(encryption, scope.tenantId))) {
            throw new Error('[internal] CRM contact email decryption is unavailable')
          }
          firstUnreadablePersonId = person.id
        }
        unreadableCount += 1
        continue
      }
      const [address] = normalizeAddresses([person.primaryEmail])
      if (address && !contacts.has(address)) contacts.set(address, person.id)
    }
    if (people.length < INBOUND_EMAIL_CONTACT_PAGE_SIZE) break
    lastPersonId = people.at(-1)?.id
  }

  if (unreadableCount > 0) {
    const attributes = { ...scope, unreadableCount, firstUnreadablePersonId }
    const error = new Error('[internal] CRM contact rows contain unreadable email addresses')
    logger.warn(error.message, attributes)
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.inbound_email_decryption_failed', attributes })
  }
  return contacts
}
