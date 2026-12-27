/**
 * `customers.list_people` + `customers.get_person` (Phase 1 WS-C, Step 3.9).
 *
 * Read-only tools scoped to `ctx.tenantId` / `ctx.organizationId` that wrap
 * the existing customers query engine + encryption helpers. Mutation tools
 * are deferred to Step 5.13+ under the pending-action contract.
 *
 * Phase 3a of `.ai/specs/implemented/2026-04-27-ai-tools-api-backed-dry-refactor.md`:
 * `customers.list_people` is now an API-backed wrapper over
 * `GET /api/customers/people`. The `companyId` AI input has no inclusion
 * equivalent on the route (the route exposes `excludeLinkedCompanyId` only)
 * so active affiliations and legacy profile assignments are pre-resolved
 * and threaded through bounded batches of the route's `ids` filter.
 *
 * Phase 3c of the same spec migrates `customers.get_person` to a single
 * in-process call to `GET /api/customers/people/<id>?include=...` (the
 * documented aggregate detail route). Tool name, schema, requiredFeatures,
 * and output shape are unchanged.
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/shared/lib/ai/tool-definition'
import { MAX_IDS_PER_REQUEST } from '@open-mercato/shared/lib/crud/ids'
import {
  createAiApiOperationRunner,
  type AiApiOperationRequest,
  type AiToolExecutionContext,
} from '@open-mercato/shared/lib/ai/api-operation-runner'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { CustomerPersonCompanyLink, CustomerPersonProfile } from '../data/entities'
import { filterActivePersonCompanyLinks, withActiveCustomerPersonCompanyLinkFilter } from '../lib/personCompanyLinkTable'
import { assertTenantScope, type CustomersAiToolDefinition } from './types'
import { selectedCustomerIds } from './intake-selection'
import { buildPersonCitationLabel } from '../lib/recordLinks'
import { registerCitations, registerCustomerListCitations, toCustomerCitation } from './_citations'
import {
  buildRelatedRecords,
  canReadCustomerParents,
  projectCustomerNames,
  resolveEm,
  toCustomerListSummary,
  toIso,
  type CustomerRelatedRecords,
} from './_shared'

const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const MAX_PEOPLE_PAGE_SIZE = 100

const listPeopleInput = z
  .object({
    ids: selectedCustomerIds,
    q: z.string().trim().optional().describe('Optional search text matched against display name / email / phone. Omit or leave empty to list all.'),
    limit: z.number().int().min(1).max(MAX_PEOPLE_PAGE_SIZE).optional().describe('Maximum rows to return (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Number of rows to skip (default 0).'),
    tags: z.array(z.string().uuid()).optional().describe('Restrict to persons carrying at least one of these tag ids.'),
    companyId: z.string().uuid().optional().describe('Restrict to active primary and secondary affiliations, including legacy profile assignments. Requires company view access.'),
  })
  .passthrough()

type ListPeopleInput = z.infer<typeof listPeopleInput>

type ListPeopleApiItem = {
  id?: string
  display_name?: string | null
  displayName?: string | null
  primary_email?: string | null
  primaryEmail?: string | null
  primary_phone?: string | null
  primaryPhone?: string | null
  status?: string | null
  lifecycle_stage?: string | null
  lifecycleStage?: string | null
  source?: string | null
  owner_user_id?: string | null
  ownerUserId?: string | null
  organization_id?: string | null
  organizationId?: string | null
  tenant_id?: string | null
  tenantId?: string | null
  created_at?: string | null
  createdAt?: string | null
}

type ListPeopleApiResponse = {
  items?: ListPeopleApiItem[]
  total?: number
  totalIsCapped?: boolean
}

type ListPeopleOutput = {
  items: Array<Record<string, unknown>>
  total: number
  totalIsCapped: boolean
  limit: number
  offset: number
}

async function activeCompanyPersonIds(ctx: AiToolExecutionContext, companyId: string, selected?: string[]): Promise<string[]> {
  const requiredFeatures = ['customers.people.view', 'customers.companies.view']
  if (!authorizeFeatures(requiredFeatures, { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })) return []
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  if (scope.denyAll) return []
  const access = resolveAiToolRecordReadGuard(ctx, requiredFeatures)
  if (!(await canReadCustomerParents(access, { entityId: companyId }))) return []
  const em = resolveEm(ctx)
  const where = { ...scope.where, company: companyId }
  const active = await withActiveCustomerPersonCompanyLinkFilter(em, {
    ...where,
    ...(selected ? { person: { $in: selected } } : {}),
  }, 'customers.list_people')
  const [profiles, links] = await Promise.all([
    findWithDecryption(em, CustomerPersonProfile, {
      ...where,
      entity: {
        ...(selected ? { id: { $in: selected } } : {}),
        deletedAt: null,
        personCompanyLinks: { $none: { ...where, deletedAt: null, employmentStatus: 'ended' } },
      },
    }, { fields: ['entity', 'tenantId', 'organizationId'] }, scope),
    findWithDecryption(em, CustomerPersonCompanyLink, active, {
      fields: ['person', 'tenantId', 'organizationId', 'employmentStatus', 'deletedAt'],
    }, scope),
  ])
  const ids = new Set<string>()
  const addPerson = (person: string | { id: string } | null | undefined) => {
    const id = typeof person === 'string' ? person : person?.id
    if (id && (!selected || selected.includes(id.toLowerCase()))) ids.add(id)
  }
  for (const profile of profiles) {
    if (isInAiToolScope(profile, scope)) addPerson(profile.entity)
  }
  for (const link of filterActivePersonCompanyLinks(links)) {
    if (isInAiToolScope(link, scope)) addPerson(link.person)
  }
  return [...ids]
}

async function listPeoplePage(ctx: AiToolExecutionContext, input: ListPeopleInput, limit: number, offset: number) {
  const runner = createAiApiOperationRunner(ctx)
  const readPage = async (ids: string[] | undefined, page: number, pageSize: number): Promise<ListPeopleApiResponse> => {
    const query: NonNullable<AiApiOperationRequest['query']> = { page, pageSize }
    if (input.q?.trim()) query.search = input.q.trim()
    if (input.tags?.length) query.tagIds = input.tags.join(',')
    if (ids) query.ids = ids.length ? ids.join(',') : NIL_UUID
    const response = await runner.run<ListPeopleApiResponse>({ method: 'GET', path: '/customers/people', query })
    if (!response.success) throw new Error(response.error ?? 'API operation failed for tool "customers.list_people"')
    return response.data ?? {}
  }
  const selected = selectedCustomerIds.parse(input.ids)
  const ids = input.companyId ? await activeCompanyPersonIds(ctx, input.companyId, selected) : selected
  if (!ids?.length || (ids.length <= MAX_IDS_PER_REQUEST && offset % limit === 0)) {
    return readPage(ids, Math.floor(offset / limit) + 1, limit)
  }

  // The route orders people by ID and caps both page size and incoming IDs.
  // Each batch fits one page. Count only projected matches, and apply the
  // offset once across all batches without retaining every person's data.
  const batchSize = Math.min(MAX_PEOPLE_PAGE_SIZE, MAX_IDS_PER_REQUEST)
  const items: ListPeopleApiItem[] = []
  let total = 0
  let totalIsCapped = false
  ids.sort()
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize)
    const result = await readPage(batch, 1, batchSize)
    totalIsCapped ||= result.totalIsCapped === true
    const matches = new Map(result.items?.map((row) => [row.id, row]))
    for (const id of batch) {
      const row = matches.get(id)
      if (!row) continue
      if (total >= offset && items.length < limit) items.push(row)
      total++
    }
  }
  return { items, total, totalIsCapped }
}

const listPeopleTool = defineAiTool<ListPeopleInput, ListPeopleOutput>({
  name: 'customers.list_people',
  displayName: 'List people',
  description:
    'Search / list people (CRM persons) for the caller tenant + organization. Returns { items, total, totalIsCapped, limit, offset }. When totalIsCapped is true, total is a floor ("at least N", render it as "N+"), and pagination is exhausted only when a page returns fewer than limit items — never when offset reaches total.',
  inputSchema: listPeopleInput,
  requiredFeatures: ['customers.people.view'],
  tags: ['read', 'customers', 'citations'],
  isMutation: false,
  handler: async (input, context) => {
    const ctx = { ...context, tool: listPeopleTool } as AiToolExecutionContext
    assertTenantScope(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const data = await listPeoplePage(ctx, input, limit, offset)
    const rawItems: ListPeopleApiItem[] = Array.isArray(data.items) ? data.items : []
    await registerCustomerListCitations(
      ctx,
      'person',
      rawItems.map((row) => ({ id: row.id ?? null, label: buildPersonCitationLabel(row) })),
    )
    return {
      items: rawItems.map((row) => toCustomerListSummary(row)),
      total: typeof data.total === 'number' ? data.total : 0,
      // A capped count reports a floor: phrase the total as "at least N" and
      // never treat it as proof that pagination is exhausted.
      totalIsCapped: data.totalIsCapped === true,
      limit,
      offset,
    }
  },
}) as unknown as CustomersAiToolDefinition

const getPersonInput = z.object({
  personId: z.string().uuid().describe('Person entity id (UUID).'),
  includeRelated: z
    .boolean()
    .optional()
    .describe('When true, include notes, activities, deals, addresses, tasks, and tags (each capped at 100).'),
})

type GetPersonInput = z.infer<typeof getPersonInput>

type ApiPersonDetailRow = Record<string, unknown> | null | undefined

const getPersonTool: CustomersAiToolDefinition = {
  name: 'customers.get_person',
  displayName: 'Get person',
  description:
    'Fetch a person by id with profile fields, visible primary and secondary company affiliations, custom fields and optionally notes, activities, deals, addresses, tasks and tags. Returns { found: false } outside tenant/org scope or when missing.',
  inputSchema: getPersonInput,
  requiredFeatures: ['customers.people.view'],
  tags: ['read', 'customers', 'citations'],
  handler: async (rawInput, ctx) => {
    const { tenantId } = assertTenantScope(ctx)
    const input: GetPersonInput = getPersonInput.parse(rawInput)
    const includeRelated = !!input.includeRelated

    const operation: AiApiOperationRequest = {
      method: 'GET',
      path: `/customers/people/${input.personId}`,
    }
    if (includeRelated) {
      operation.query = { include: 'addresses,comments,activities,interactions,deals,todos' }
    }

    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
    const response = await runner.run<Record<string, unknown>>(operation)
    if (!response.success) {
      if (response.statusCode === 404 || response.statusCode === 403) {
        return { found: false as const, personId: input.personId }
      }
      throw new Error(response.error ?? `Failed to fetch person ${input.personId}`)
    }
    const data = (response.data ?? {}) as Record<string, unknown>
    const personRow = (data.person ?? null) as ApiPersonDetailRow
    if (!personRow) {
      return { found: false as const, personId: input.personId }
    }
    const profileRow = (data.profile ?? null) as ApiPersonDetailRow
    const customFields = (data.customFields ?? {}) as Record<string, unknown>
    const companies: Array<{ id: string; displayName: string | null; isPrimary: boolean }> =
      Array.isArray(data.companies) ? data.companies : []
    const access = resolveAiToolRecordReadGuard(ctx, getPersonTool.requiredFeatures)
    const names = await projectCustomerNames(access, companies)

    let related: CustomerRelatedRecords | null = null
    if (includeRelated) {
      related = buildRelatedRecords(data)
    }

    const customerId = typeof personRow.id === 'string' ? personRow.id : null
    const profileId = typeof profileRow?.id === 'string' ? profileRow.id : null
    if (customerId && profileId) {
      registerCitations(ctx, [
        toCustomerCitation('person', {
          customerId,
          profileId,
          label: buildPersonCitationLabel({ ...profileRow, displayName: personRow.displayName }),
        }),
      ])
    }

    return {
      found: true as const,
      person: {
        id: personRow.id,
        displayName: personRow.displayName ?? null,
        description: personRow.description ?? null,
        primaryEmail: personRow.primaryEmail ?? null,
        primaryPhone: personRow.primaryPhone ?? null,
        status: personRow.status ?? null,
        lifecycleStage: personRow.lifecycleStage ?? null,
        source: personRow.source ?? null,
        ownerUserId: personRow.ownerUserId ?? null,
        organizationId: personRow.organizationId ?? null,
        tenantId: personRow.tenantId ?? null,
        createdAt: toIso(personRow.createdAt),
        updatedAt: toIso(personRow.updatedAt),
      },
      profile: profileRow
        ? {
            id: profileRow.id,
            firstName: profileRow.firstName ?? null,
            lastName: profileRow.lastName ?? null,
            preferredName: profileRow.preferredName ?? null,
            jobTitle: profileRow.jobTitle ?? null,
            department: profileRow.department ?? null,
            seniority: profileRow.seniority ?? null,
            timezone: profileRow.timezone ?? null,
            linkedInUrl: profileRow.linkedInUrl ?? null,
            twitterUrl: profileRow.twitterUrl ?? null,
            companyEntityId: profileRow.companyEntityId ?? null,
          }
        : null,
      customFields,
      companies: companies.map(({ id, isPrimary }) => ({ id, displayName: names.get(id) ?? null, isPrimary })),
      related,
    }
  },
}

export const peopleAiTools: CustomersAiToolDefinition[] = [listPeopleTool, getPersonTool]

export default peopleAiTools
