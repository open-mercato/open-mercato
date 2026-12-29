import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { sql } from 'kysely'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyIdentifier, CustomerEntity } from '../data/entities'
import type { CompanyIdentifierPreviewInput } from '../data/validators'
import { requireIdentifierPreviewAccess } from './companyIdentifierAccess'
import { companyIdentifierHashCandidates } from './companyIdentifierLookup'
import { identifierValues, isIdentifierCiphertext, sameIdentifier } from './companyIdentifierValues'

const MATCH_LIMIT = 20
const PAGE_SIZE = 100
const SCAN_LIMIT = 1000

type Candidate = { id: string; company_entity_id: string; missing_hash: boolean }

export async function previewCompanyIdentifierDuplicates(
  em: EntityManager, ctx: CommandRuntimeContext, input: CompanyIdentifierPreviewInput,
) {
  const { companyEntityId, ...draft } = input
  const { access, scope } = await requireIdentifierPreviewAccess(em, ctx, companyEntityId)
  const { translate } = await resolveTranslations()
  const expected = identifierValues(draft, scope.organizationId, translate)
  const hashes = companyIdentifierHashCandidates(expected.value, scope.organizationId)
  const [companyAccess, identifierAccess, profileAccess] = await Promise.all([
    access.rowPredicate(E.customers.customer_entity, 'company'),
    access.rowPredicate(E.customers.customer_company_identifier, 'identifier'),
    access.rowPredicate(E.customers.customer_company_profile, 'profile'),
  ])
  const filters = [
    sql`identifier.tenant_id = ${scope.tenantId}`,
    sql`identifier.organization_id = ${scope.organizationId}`,
    sql`identifier.deleted_at is null`,
    sql`identifier.category = ${expected.category}`,
    sql`identifier.type = ${expected.type}`,
    sql`identifier.country = ${expected.country}`,
    sql`company.kind = 'company' and company.deleted_at is null`,
  ]
  if (companyEntityId) filters.push(sql`company.id <> ${companyEntityId}`)
  if (hashes.length) filters.push(sql`(identifier.value_hash = any(${hashes}::text[]) or identifier.value_hash is null)`)
  if (companyAccess) filters.push(companyAccess)
  if (identifierAccess) filters.push(identifierAccess)
  if (profileAccess) filters.push(sql`exists (
    select 1 from customer_companies as profile
    where profile.entity_id = company.id and profile.tenant_id = company.tenant_id
      and profile.organization_id = company.organization_id and ${profileAccess}
  )`)

  const matches: { companyEntityId: string; displayName: string }[] = []
  const matchedIds = new Set<string>()
  let cursor: Candidate | undefined
  for (let scanned = 0; scanned < SCAN_LIMIT; scanned += PAGE_SIZE) {
    const after = !cursor ? sql`` : hashes.length
      ? sql`and ((identifier.value_hash is null), identifier.id) > (${cursor.missing_hash}, ${cursor.id})`
      : sql`and identifier.id > ${cursor.id}`
    const result = await sql<Candidate>`
      select identifier.id, identifier.company_entity_id, (identifier.value_hash is null) as missing_hash
      from customer_company_identifiers as identifier
      join customer_entities as company on company.id = identifier.company_entity_id
        and company.tenant_id = identifier.tenant_id and company.organization_id = identifier.organization_id
      where ${sql.join(filters, sql` and `)} ${after}
      order by ${hashes.length ? sql`(identifier.value_hash is null),` : sql``} identifier.id
      limit ${PAGE_SIZE + 1}
    `.execute(em.getKysely())
    const batch = result.rows.slice(0, PAGE_SIZE)
    if (!batch.length) return { matches, truncated: false }
    const candidates = await findWithDecryption(em, CustomerCompanyIdentifier, {
      ...scope, id: { $in: batch.map((row) => row.id) }, deletedAt: null,
    }, { fields: ['id', 'companyEntityId', 'tenantId', 'organizationId', 'category', 'type', 'country', 'value'] }, scope)
    const values = new Map(candidates.map((row) => [row.id, row]))
    const ids = new Set<string>()
    for (const row of batch) {
      const current = values.get(row.id)
      if (!current || current.companyEntityId !== row.company_entity_id || matchedIds.has(current.companyEntityId)) continue
      if (isIdentifierCiphertext(current.value)) throw new EncryptionUnavailableError()
      if (sameIdentifier(current, expected)) ids.add(current.companyEntityId)
    }
    if (ids.size) {
      const companies = await findWithDecryption(em, CustomerEntity, {
        ...scope, id: { $in: [...ids] }, kind: 'company', deletedAt: null,
      }, { fields: ['id', 'tenantId', 'organizationId', 'displayName'] }, scope)
      const projected = await access.projectRows(E.customers.customer_entity,
        companies.map(({ id, displayName }) => ({ id, displayName, display_name: displayName })))
      const names = new Map(projected.map((row) => [row.id, row.displayName]))
      for (const id of ids) {
        const displayName = names.get(id)
        if (typeof displayName !== 'string') continue
        if (isIdentifierCiphertext(displayName)) throw new EncryptionUnavailableError()
        if (matches.length === MATCH_LIMIT) return { matches, truncated: true }
        matches.push({ companyEntityId: id, displayName })
        matchedIds.add(id)
      }
    }
    if (result.rows.length <= PAGE_SIZE) return { matches, truncated: false }
    if (matches.length === MATCH_LIMIT) return { matches, truncated: true }
    cursor = batch.at(-1)
  }
  return { matches, truncated: true }
}
