import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { classifyContactsGraphError, resolveContactsAccess } from '../../lib/contacts-access'
import { findActiveContactImportForUser, findContactImportLinksByContactIds } from '../../lib/contact-import-store'
import { mailboxDomains, suggestCompanyName, toContactPreview, toMatchCandidate } from '../../lib/contact-mapping'
import type { GraphContact } from '../../lib/graph-contacts-client'
import { contactsListQuerySchema } from '../../data/validators'
import type { Ms365ContactImportLink } from '../../data/entities'
import {
  CONTACTS_FETCH_RATE_LIMIT,
  CONTACTS_IMPORT_FEATURE,
  CUSTOMERS_COMPANIES_VIEW_FEATURE,
  CUSTOMERS_PEOPLE_VIEW_FEATURE,
  accessGateResponse,
  computeContactsPaging,
  contactsAccessDeps,
  contactsAccessScope,
  contactsErrorResponse,
  decodeContactsCursor,
  enforceContactsRateLimit,
  handleContactsRouteError,
  jsonNoStore,
  reportContactsRouteError,
  resolveContactMatchService,
  resolveContactsRouteContext,
  resolveImportEffectiveStatus,
  resolveProgressService,
  validationErrorResponse,
  type ContactMatchServiceLike,
  type ContactsRouteContext,
  type ContactsRouteHandlerContext,
} from '../../lib/contacts-route-support'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: [CONTACTS_IMPORT_FEATURE, CUSTOMERS_PEOPLE_VIEW_FEATURE, CUSTOMERS_COMPANIES_VIEW_FEATURE],
  },
}

type MatchResult = Awaited<ReturnType<ContactMatchServiceLike['matchContacts']>>[number]

type CompanySuggestion =
  | { type: 'existing'; domain: string; companies: Array<{ entityId: string; displayName: string }> }
  | { type: 'new'; domain: string; suggestedName: string }
  | { type: 'none'; reason: 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain' }

function toCompanySuggestion(contact: GraphContact, match: MatchResult | undefined): CompanySuggestion {
  const company = match?.company
  if (!company) return { type: 'none', reason: 'no_email' }
  if (company.type === 'existing') {
    return {
      type: 'existing',
      domain: company.domain,
      companies: company.companies.map((entry) => ({ entityId: entry.entityId, displayName: entry.displayName })),
    }
  }
  if (company.type === 'new') {
    return { type: 'new', domain: company.domain, suggestedName: suggestCompanyName(contact, company.domain) }
  }
  return { type: 'none', reason: company.reason }
}

/**
 * The caller's queued or running import that the reconciliation rules do not
 * consider dead: its own pending links are work in progress, not crash evidence.
 */
async function findLiveImportId(ctx: ContactsRouteContext, links: Ms365ContactImportLink[]): Promise<string | null> {
  if (!links.some((link) => link.state === 'pending')) return null
  const active = await findActiveContactImportForUser(ctx.em.fork(), {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  })
  if (!active) return null
  const effectiveStatus = await resolveImportEffectiveStatus(resolveProgressService(ctx.container), ctx, active)
  return effectiveStatus === 'queued' || effectiveStatus === 'running' ? active.id : null
}

function toItem(
  contact: GraphContact,
  match: MatchResult | undefined,
  link: Ms365ContactImportLink | undefined,
  livePersonIds: Set<string>,
  liveImportId: string | null,
) {
  const preview = toContactPreview(contact)
  const importedPersonEntityId =
    link && link.state === 'done' && link.personEntityId && livePersonIds.has(link.personEntityId)
      ? link.personEntityId
      : null
  const state = importedPersonEntityId ? 'imported' : match?.state === 'existing' ? 'existing' : 'new'
  return {
    ...preview,
    state,
    existingPeople:
      state === 'existing'
        ? (match?.existingPeople ?? []).map((person) => ({
            entityId: person.entityId,
            displayName: person.displayName,
            email: person.email,
          }))
        : [],
    importedPersonEntityId,
    pendingLink: link?.state === 'pending' && link.importId !== liveImportId,
    company: toCompanySuggestion(contact, match),
  }
}

export async function GET(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context)
    if (ctx instanceof Response) return ctx

    const throttled = await enforceContactsRateLimit(ctx, CONTACTS_FETCH_RATE_LIMIT)
    if (throttled) return throttled

    const url = new URL(req.url)
    const query = contactsListQuerySchema.safeParse(buildQueryParams(url.searchParams))
    if (!query.success) return validationErrorResponse(ctx.translate, query.error)
    const cursor = query.data.cursor ? decodeContactsCursor(query.data.cursor) : { v: 1 as const, offset: 0 }
    if (!cursor) return contactsErrorResponse(ctx.translate, 400, 'invalid_cursor')
    const pageSize = query.data.pageSize

    const matchService = resolveContactMatchService(ctx.container)
    if (!matchService) return contactsErrorResponse(ctx.translate, 409, 'crm_unavailable')

    const access = await resolveContactsAccess(contactsAccessScope(ctx), contactsAccessDeps(ctx))
    if (!access.ok) return accessGateResponse(ctx.translate, access)

    let page: Awaited<ReturnType<typeof access.client.listContacts>>
    try {
      page = await access.withClient((client) =>
        client.listContacts({ skip: cursor.offset, top: pageSize + 1, retry: 'request' }),
      )
    } catch (error) {
      const classified = classifyContactsGraphError(error)
      if (!classified) throw error
      if (classified.code === 'provider_unavailable') {
        reportContactsRouteError(error, 'channel_ms365.contacts_provider_unavailable')
        return contactsErrorResponse(ctx.translate, 503, 'provider_unavailable', {
          ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
        })
      }
      return contactsErrorResponse(ctx.translate, 409, classified.code)
    }

    const paging = computeContactsPaging({
      offset: cursor.offset,
      pageSize,
      fetchedCount: page.contacts.length,
      hasMoreFromGraph: page.hasMoreFromGraph,
    })
    const contacts = page.contacts.slice(0, paging.returnedCount)
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }

    const links = await findContactImportLinksByContactIds(ctx.em, {
      ...scope,
      userId: ctx.userId,
      graphContactIds: contacts.map((contact) => contact.id),
    })
    const linksByContact = new Map(links.map((link) => [link.graphContactId, link]))
    const matches = contacts.length
      ? await matchService.matchContacts(contacts.map(toMatchCandidate), scope, {
          excludeDomains: mailboxDomains(access.mailboxEmails),
        })
      : []
    const matchesByKey = new Map(matches.map((match) => [match.key, match]))
    const linkedPersonIds = Array.from(
      new Set(
        links
          .filter((link) => link.state === 'done' && typeof link.personEntityId === 'string')
          .map((link) => link.personEntityId as string),
      ),
    )
    const livePersonIds = new Set(
      linkedPersonIds.length ? await matchService.filterLivePersonIds(linkedPersonIds, scope) : [],
    )
    const liveImportId = await findLiveImportId(ctx, links)

    return jsonNoStore({
      items: contacts.map((contact) =>
        toItem(contact, matchesByKey.get(contact.id), linksByContact.get(contact.id), livePersonIds, liveImportId),
      ),
      pageSize,
      hasMore: paging.hasMore,
      nextCursor: paging.nextCursor,
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_fetch_failed')
  }
}

const companySuggestionSchema = z.union([
  z.object({
    type: z.literal('existing'),
    domain: z.string(),
    companies: z.array(z.object({ entityId: z.string(), displayName: z.string() })),
  }),
  z.object({ type: z.literal('new'), domain: z.string(), suggestedName: z.string() }),
  z.object({ type: z.literal('none'), reason: z.enum(['free_mail', 'no_email', 'invalid_domain', 'own_domain']) }),
])

const contactItemSchema = z.object({
  contactId: z.string(),
  displayName: z.string().nullable(),
  givenName: z.string().nullable(),
  surname: z.string().nullable(),
  emails: z.array(z.string()),
  phone: z.string().nullable(),
  companyName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  state: z.enum(['new', 'existing', 'imported']),
  needsName: z.boolean(),
  existingPeople: z.array(z.object({ entityId: z.string(), displayName: z.string(), email: z.string() })),
  importedPersonEntityId: z.string().nullable(),
  pendingLink: z
    .boolean()
    .describe('An earlier import left a pending link (outcome unknown); false while the link belongs to the caller\'s own import that is still queued or running'),
  company: companySuggestionSchema,
})

const contactsResponseSchema = z.object({
  items: z.array(contactItemSchema),
  pageSize: z.number(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
})

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  organizationId: z.string().nullable().optional(),
  retryAfterMs: z.number().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts review',
  methods: {
    GET: {
      summary: 'List the caller\'s Outlook contacts with CRM matches',
      description:
        'Reads one page of the caller\'s default Outlook Contacts folder and classifies every contact as new, existing (email already in the CRM) or imported, with a company suggestion from the business email domain. Paging uses the opaque nextCursor.',
      query: contactsListQuerySchema,
      responses: [
        { status: 200, description: 'One page of contacts', schema: contactsResponseSchema },
        { status: 400, description: 'Invalid query or cursor (invalid_cursor), or no single organization selected', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 409, description: 'Access gate, checked in this order (crm_unavailable, contacts_import_disabled, channel_not_connected, channel_without_organization, channel_in_other_organization with organizationId, reauth_required, contacts_scope_missing)', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'Microsoft Graph unavailable (provider_unavailable)', schema: errorSchema },
      ],
    },
  },
}
