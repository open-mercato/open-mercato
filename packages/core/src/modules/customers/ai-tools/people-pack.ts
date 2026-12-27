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
 * in bounded windows and passed through the route's `ids` filter.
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
import { CustomerEntity } from '../data/entities'
import { withActiveCustomerPersonCompanyLinkFilter } from '../lib/personCompanyLinkTable'
import { assertTenantScope, type CustomersAiToolDefinition } from './types'
import { readCustomerPage, selectedCustomerIds } from './intake-selection'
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
    companyWindow: z.number().int().min(0).max(7_000_000).optional().describe('Only for companyId. Copy from nextPage together with offset and keep all other filters unchanged.'),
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
  nextPage?: { companyWindow: number; offset: number }
}

// Bound affiliation work independently of the size of the company. Page over
// unique people in the database, then let the route apply search, tags, field
// policies and record access to at most three batches. No unprojected IDs
// are ever returned to the caller as cursors.
const COMPANY_WINDOW = 3 * MAX_PEOPLE_PAGE_SIZE

async function activeCompanyPersonIds(ctx: AiToolExecutionContext, companyId: string, window: number, selected?: string[]) {
  const requiredFeatures = ['customers.people.view', 'customers.companies.view']
  const empty = { ids: [], more: false }
  if (!authorizeFeatures(requiredFeatures, { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })) return empty
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures } })
  if (scope.denyAll) return empty
  const access = resolveAiToolRecordReadGuard(ctx, requiredFeatures)
  if (!(await canReadCustomerParents(access, { entityId: companyId }))) return empty
  const em = resolveEm(ctx)
  const company = { ...scope.where, company: companyId }
  const active = await withActiveCustomerPersonCompanyLinkFilter(em, company, 'customers.list_people')
  const rows = await findWithDecryption(em, CustomerEntity, {
    ...scope.where,
    kind: 'person',
    deletedAt: null,
    ...(selected ? { id: { $in: selected } } : {}),
    $or: [
      { personCompanyLinks: { $some: active } },
      {
        personProfile: company,
        personCompanyLinks: { $none: { ...company, deletedAt: null, employmentStatus: 'ended' } },
      },
    ],
  }, {
    fields: ['id', 'tenantId', 'organizationId'],
    orderBy: { id: 'asc' }, offset: window * COMPANY_WINDOW, limit: COMPANY_WINDOW + 1,
  }, scope)
  const ids = rows.slice(0, COMPANY_WINDOW)
    .filter((row) => row.id && isInAiToolScope(row, scope) && (!selected || selected.includes(row.id.toLowerCase())))
    .map((row) => row.id)
  return { ids, more: rows.length > COMPANY_WINDOW }
}

async function listPeoplePage(ctx: AiToolExecutionContext, input: ListPeopleInput, limit: number, offset: number): Promise<ListPeopleApiResponse & Pick<ListPeopleOutput, 'nextPage'>> {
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
  if (!input.companyId) return readCustomerPage((page) => readPage(selected, page, limit), offset, limit)
  const companyWindow = input.companyWindow ?? 0
  const { ids, more } = await activeCompanyPersonIds(ctx, input.companyId, companyWindow, selected)
  if (!more && !companyWindow && ids.length <= MAX_IDS_PER_REQUEST) {
    return readCustomerPage((page) => readPage(ids, page, limit), offset, limit)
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
  const nextPage = offset + limit < total
    ? { companyWindow, offset: offset + limit }
    : more ? { companyWindow: companyWindow + 1, offset: Math.max(0, offset - total) } : undefined
  return { items, total, totalIsCapped: totalIsCapped || more || companyWindow > 0, ...(nextPage && { nextPage }) }
}

const listPeopleTool = defineAiTool<ListPeopleInput, ListPeopleOutput>({
  name: 'customers.list_people',
  displayName: 'List people',
  description:
    'Search / list people (CRM persons) for the caller tenant + organization. Returns { items, total, totalIsCapped, limit, offset }. For large company lists, copy nextPage into the same query even after a short or empty page. When totalIsCapped is true, total is a lower bound for this window. For other lists continue until a short page.',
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
      ...(data.nextPage && { nextPage: data.nextPage }),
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
