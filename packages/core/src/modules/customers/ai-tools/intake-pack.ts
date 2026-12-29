import { z } from 'zod'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { companyIdentifierPreviewSchema } from '../data/validators'
import { findCustomerIdsByAddress } from '../lib/findPeopleByAddresses'
import { readLeadAffiliations } from '@open-mercato/core/modules/customers/lib/leadAffiliationBatch'
import { normalizePhoneLookupDigits } from '../lib/personPhoneLookup'
import { filterRowsByCustomerParents, projectCustomerNames, readProjectedString, resolveEm } from './_shared'
import { runCustomerApi } from './api-operation'
import { translateCustomerToolMessage } from './translations'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'
import intakeRecordTools from './intake-records'
import intakeAddressTools from './intake-addresses-tags'
import intakeRelationshipTools from './intake-relationships'

const pageSize = 10
const emailAccessBatchSize = 50
const matchInput = z.strictObject({
  email: z.string().trim().email().max(320).toLowerCase().optional(),
  phone: z.string().trim().max(50).refine((value) => normalizePhoneLookupDigits(value).length >= 4).optional(),
  companyId: z.string().uuid().optional().describe('Known company entity ID. Check both primary and secondary affiliations without discarding conflicting matches.'),
}).refine((input) => Boolean(input.phone || input.email))

type Candidate = {
  id: string
  displayName: string | null
  matchedBy: Array<'email' | 'phone'>
}
type MatchPage = {
  items: Array<{
    id: string
    display_name?: string | null
    displayName?: string | null
    primary_email?: string | null
    primaryEmail?: string | null
    primary_phone?: string | null
    primaryPhone?: string | null
  }>
  total: number
  totalIsCapped?: boolean
}
function matchesProjectedEmail(row: MatchPage['items'][number], email: string) {
  const addresses = [row.primary_email, row.primaryEmail].filter((value) => value !== undefined)
  return addresses.length > 0 && addresses.every((value) => readProjectedString(value)?.trim().toLowerCase() === email)
}

// Plaintext equality on an encrypted primary_email misses existing leads.
// Resolve scoped candidate IDs first, then use the normal lists for projection
// and recheck the returned addresses. Never select a single "best" duplicate.
async function matchEmail(ctx: CustomersToolContext, email: string, access: RecordReadGuard) {
  const scope = await resolveAiToolScope({ ...ctx, tool: matchLead })
  if (scope.denyAll || !scope.organizationId || scope.organizationId !== ctx.organizationId) {
    throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.leadOrganizationRequired', 'Select an authorized organization before checking lead addresses'))
  }
  const org = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const em = resolveEm(ctx)
  const matchLimit = pageSize + 1
  const candidates = async (kind: 'person' | 'company') => {
    const ids: string[] = []
    const batch: string[] = []
    const readBatch = async () => {
      const readable = await filterRowsByCustomerParents(access, batch.splice(0), (entityId) => ({ entityId }))
      ids.push(...readable)
    }
    try {
      for await (const id of findCustomerIdsByAddress(em, email, org, kind)) {
        batch.push(id)
        if (batch.length < emailAccessBatchSize) continue
        await readBatch()
        if (ids.length >= matchLimit) break
      }
    } catch (error) {
      if (batch.length === 0) throw error
      await readBatch()
      if (ids.length < matchLimit) throw error
    }
    await readBatch()
    return ids.slice(0, matchLimit)
  }
  return Promise.all([candidates('person'), candidates('company')])
}

const matchLead: CustomersAiToolDefinition = {
  name: 'customers.match_lead',
  displayName: 'Check lead matches',
  description: 'Find exact primary email and phone candidates before intake. Returns visible active company affiliations and conflicting matches. A phone lookup alone cannot prove uniqueness. An incomplete company phone check sets companyPhoneLookupUnverified and requires review even when no candidates are visible. If needsReview is true, ask the operator before linking, creating or updating.',
  inputSchema: matchInput,
  requiredFeatures: ['customers.people.view', 'customers.companies.view'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const { email, phone, companyId } = matchInput.parse(raw)
    const digits = normalizePhoneLookupDigits(phone)
    const people = new Map<string, Candidate>()
    const companies = new Map<string, Candidate>()
    const add = (target: Map<string, Candidate>, id: string, displayName: string | null, by: 'email' | 'phone') => {
      const current = target.get(id) ?? { id, displayName, matchedBy: [] }
      if (!current.matchedBy.includes(by)) current.matchedBy.push(by)
      target.set(id, current)
    }
    const search = (path: '/customers/people' | '/customers/companies', query: { ids: string } | { search: string }) =>
      runCustomerApi<MatchPage>(ctx, {
        method: 'GET', path, query: { ...query, page: 1, pageSize: 'ids' in query ? pageSize + 1 : pageSize },
      }, matchLead)
    const access = resolveAiToolRecordReadGuard(ctx, matchLead.requiredFeatures)
    const [personIds, companyIds] = email ? await matchEmail(ctx, email, access) : [[], []]
    const [emailPeople, emailCompanies, phoneResult, phonePeople, phoneCompanies] = await Promise.all([
      personIds.length ? search('/customers/people', { ids: personIds.join(',') }) : null,
      companyIds.length ? search('/customers/companies', { ids: companyIds.join(',') }) : null,
      digits && runCustomerApi<{ match: { id: string; displayName: string | null } | null }>(
        ctx, { method: 'GET', path: '/customers/people/check-phone', query: { digits } }, matchLead,
      ),
      digits && search('/customers/people', { search: digits }),
      digits && runCustomerApi<MatchPage>(ctx, {
        method: 'GET', path: '/customers/companies', query: { hasPhone: true, page: 1, pageSize: 100 },
      }, matchLead),
    ])
    const companyPhoneLookupUnverified = Boolean(phoneCompanies && (
      phoneCompanies.totalIsCapped || phoneCompanies.total !== phoneCompanies.items.length
      || phoneCompanies.items.some((row) => !normalizePhoneLookupDigits(row.primary_phone ?? row.primaryPhone))
    ))
    const extraCompanies = companyPhoneLookupUnverified && await search('/customers/companies', { search: digits })
    let truncated = personIds.length > pageSize || companyIds.length > pageSize
    // A missing, masked or changed address on the requested page cannot
    // establish absence. Do not return the unprojected candidate as evidence.
    const unverifiedPeople = new Set(personIds)
    const unverifiedCompanies = new Set(companyIds)
    for (const [page, target, unverified] of [
      [emailPeople, people, unverifiedPeople], [emailCompanies, companies, unverifiedCompanies],
      [phonePeople, people, null], [phoneCompanies, companies, null], [extraCompanies, companies, null],
    ] as const) {
      if (!page) continue
      if (page.totalIsCapped || page.total > page.items.length) truncated = true
      // List endpoints can sort independently. Project the whole bounded
      // window, then restore exact-match order before cutting it to ten.
      const ordered = unverified
        ? [...unverified].flatMap((id) => page.items.find((row) => row.id === id) ?? [])
        : page.items
      for (const row of ordered) {
        const name = row.display_name ?? row.displayName ?? null
        if (email && matchesProjectedEmail(row, email)) {
          unverified?.delete(row.id)
          add(target, row.id, name, 'email')
        }
        if (digits && normalizePhoneLookupDigits(row.primary_phone ?? row.primaryPhone) === digits) add(target, row.id, name, 'phone')
      }
    }
    if (phoneResult && phoneResult.match) {
      const { id } = phoneResult.match
      const names = await projectCustomerNames(access, [phoneResult.match])
      add(people, id, names.get(id) ?? null, 'phone')
    }
    if (people.size > pageSize || companies.size > pageSize) truncated = true
    const selected = [...people.values()].slice(0, pageSize)
    const scope = ctx.tenantId && ctx.organizationId ? { tenantId: ctx.tenantId, organizationId: ctx.organizationId } : null
    const affiliationsByPerson = await readLeadAffiliations(
      selected.map(({ id }) => z.string().uuid().parse(id)),
      scope,
      (path) => runCustomerApi(ctx, { method: 'GET', path }, matchLead),
    )
    // A route extension may supply a different label for the same company
    // on two people. Never copy a per-person override into another result.
    const labels = affiliationsByPerson.map((items) => items.map(({ companyId, displayName }) => ({ id: companyId, displayName })))
    const companyNames = new Map(labels.flat().map(({ id, displayName }) => [id, displayName]))
    const sharedNames = labels.every((group) => group.every(({ id, displayName }) => companyNames.get(id) === displayName))
      ? await projectCustomerNames(access, Array.from(companyNames, ([id, displayName]) => ({ id, displayName })))
      : null
    const candidates = await Promise.all(selected.map(async (person, index) => {
      const items = affiliationsByPerson[index]
      const names = sharedNames ?? await projectCustomerNames(access, labels[index])
      const affiliations = items.map(({ id, companyId, isPrimary }) => ({
        linkId: id, companyId, displayName: names.get(companyId) ?? null, isPrimary,
      }))
      return {
        ...person,
        affiliations,
        ...(companyId ? { matchesCompany: affiliations.some((entry) => entry.companyId === companyId) } : {}),
      }
    }))
    const ambiguous = truncated || people.size + companies.size > 1
    const incomplete = unverifiedPeople.size > 0 || unverifiedCompanies.size > 0 || candidates.some((person) =>
      person.matchesCompany === false || !person.matchedBy.includes('email') || (digits && !person.matchedBy.includes('phone')),
    )
    return {
      people: candidates, companies: [...companies.values()].slice(0, pageSize), truncated,
      needsReview: ambiguous || incomplete || companies.size > 0 || companyPhoneLookupUnverified,
      companyPhoneLookupUnverified,
      phoneUniquenessUnverified: Boolean(digits),
    }
  },
}

const matchCompanyIdentifier: CustomersAiToolDefinition = {
  name: 'customers.match_company_identifier',
  displayName: 'Check company identifier',
  description: 'Preview exact tax or registration identifier duplicates in the active organization. Supply category, type, country and value. Omit companyEntityId for a new company. Review ambiguous or truncated matches before choosing an account.',
  inputSchema: companyIdentifierPreviewSchema,
  requiredFeatures: ['customers.companies.view', 'customers.companies.manage'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const body = companyIdentifierPreviewSchema.parse(raw)
    const { matches, truncated } = await runCustomerApi<{
      matches: Array<{ companyEntityId: string; displayName: string }>
      truncated: boolean
    }>(ctx, { method: 'POST', path: '/customers/company-identifiers/duplicates', body }, matchCompanyIdentifier)
    return { matches, truncated, needsReview: truncated || matches.length > 1 }
  },
}

const ownerInput = z.strictObject({
  search: z.string().trim().max(200).optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

const listAssignableOwners: CustomersAiToolDefinition = {
  name: 'customers.list_assignable_owners',
  displayName: 'Find assignable owners',
  description: 'Find eligible CRM owners or role assignees by name, email or team. Use the returned userId as ownerUserId. Ask which person to use for ambiguous names.',
  inputSchema: ownerInput,
  requiredFeatures: ['customers.interactions.manage'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const { page = 1, pageSize = 20, search } = ownerInput.parse(raw)
    const { items, total } = await runCustomerApi<{
      items: Array<{ userId: string; displayName: string; email?: string | null; teamName?: string | null }>
      total: number
    }>(ctx, { method: 'GET', path: '/staff/team-members/assignable', query: { page, pageSize, search } }, listAssignableOwners)
    return {
      items: items.map(({ userId, displayName, email, teamName }) => ({ userId, displayName, email, teamName })),
      total, page, pageSize,
    }
  },
}

export const intakeAiTools: CustomersAiToolDefinition[] = [
  matchLead,
  matchCompanyIdentifier,
  listAssignableOwners,
  ...intakeRecordTools,
  ...intakeAddressTools,
  ...intakeRelationshipTools,
]

export default intakeAiTools
