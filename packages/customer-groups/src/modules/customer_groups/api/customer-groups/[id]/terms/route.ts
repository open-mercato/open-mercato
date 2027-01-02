import { TERMS_RESOURCE_KIND, TERMS_UPSERT_COMMAND_ID, type TermsWriteInput, type TermsWriteResult } from '../../../../commands/groupTerms'
import { attachCustomerGroupOperation } from '../../../../lib/writeOperation'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { CrudHttpError, conflict, isCrudHttpError, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection, type CommandBus } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerGroup, CustomerGroupTerms } from '../../../../data/entities'
import {
  assortmentScopeSchema,
  customerGroupApprovalPolicySchema,
  customerGroupTermsCreateSchema,
} from '../../../../data/validators'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  isAllOrganizationsCookieSelected,
  isUnrestrictedAllOrganizationsScope,
  organizationScopeRequiredError,
  resolveAuthorizedMultiOrgScope,
  type AuthorizedMultiOrgScope,
} from '../../../../lib/authorizedOrgScope'
import {
  normalizeResolvedTerms,
  TERMS_CURRENCY_SOURCE_BASE_CURRENCY,
  type CustomerGroupsService,
} from '../../../../services/customerGroupsService'

const logger = createLogger('customer_groups')

// Terms are a strict 1:1 sub-resource of a group (`customer_group_terms_group_unique`
// is a partial unique index on `group_id`, see `data/entities.ts`) with no independent
// list/pagination/search use case — there is no "list all terms rows" screen, only
// "this group's terms". The spec's own literal path (`GET/PUT
// /api/customer-groups/:id/terms`) nests terms under a specific group, unlike
// `../crud.ts` / `memberships/crud.ts`, which are genuine tenant-wide collections with
// their own list/filter semantics. A `[id]` dynamic segment (id = the GROUP's id) doing
// a plain `findOne`/upsert against `CustomerGroupTerms` is therefore the better fit here
// than a `makeCrudRoute` keyed by `groupId` (Option A from the Step 2.4 task) — the
// latter would need to invent list/create/delete semantics this resource never uses,
// and `makeCrudRoute`'s auto-registered optimistic-lock reader is keyed by the route's
// own resourceKind, not a caller-chosen `groupId` lookup, so it would not save any
// wiring over the explicit optimistic-lock check in the upsert command.
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.terms.view'] },
  PUT: { requireAuth: true, requireFeatures: ['customer_groups.terms.manage'] },
}

// Matches the indexer entityType naming convention already used for the other two
// entities in this module (`customer_groups:customer_group`,
// `customer_groups:customer_group_membership` in `../crud.ts` /
// `memberships/crud.ts`), so `OM_OPTIMISTIC_LOCK`'s allow-list mode can target this
// resource by the same family of names.


const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

type Scope = { tenantId: string; organizationId: string | null }

type Translate = (key: string, fallback?: string) => string

async function resolveGroupId(context: RouteContext, translate: Translate): Promise<string> {
  const raw = await context.params
  const parsed = paramsSchema.safeParse(raw)
  if (!parsed.success) {
    throw notFound(translate('customer_groups.errors.group_not_found', 'Customer group not found'))
  }
  return parsed.data.id
}

type RouteAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

async function resolveAuthorizedTermsContext(
  req: Request,
  translate: Translate,
  options: { resolveSuperAdminDefaultOrgId?: boolean; rejectRestrictedAllOrgs?: boolean } = {},
): Promise<{
  userId: string
  auth: RouteAuth
  container: Awaited<ReturnType<typeof createRequestContainer>>
  authorized: AuthorizedMultiOrgScope
}> {
  const auth = await getAuthFromRequest(req)
  if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })
  const container = await createRequestContainer()
  const rawScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const authorized = await resolveAuthorizedMultiOrgScope({
    container,
    scope: rawScope,
    auth,
    request: req,
    translate,
    emptyScopeBehavior: 'forbidden',
    resolveSuperAdminDefaultOrgId: options.resolveSuperAdminDefaultOrgId === true,
  })
  if (
    options.rejectRestrictedAllOrgs
    && isAllOrganizationsCookieSelected(req)
    && !isUnrestrictedAllOrganizationsScope(authorized.scope)
  ) {
    throw organizationScopeRequiredError(translate)
  }
  return { userId: auth.sub, auth: authorized.scopedAuth, container, authorized }
}

async function loadGroupOrThrow(
  em: EntityManager,
  id: string,
  tenantId: string,
  translate: Translate,
): Promise<CustomerGroup> {
  const group = await em.findOne(CustomerGroup, { id, tenantId, deletedAt: null })
  if (!group) throw notFound(translate('customer_groups.errors.group_not_found', 'Customer group not found'))
  return group
}

// Mirrors `toNumericString` in `catalog/commands/shared.ts` — this module has no
// shared equivalent yet, so a small module-local copy follows the same established
// pattern rather than introducing a new cross-module dependency for one line.
function toNumericString(value: number | string | null | undefined): string | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : null
}

function toNumberOrNull(value: string | null | undefined): number | null {
  if (value == null) return null
  const parsed = Number(value)
  return Number.isNaN(parsed) ? null : parsed
}

function serializeTerms(terms: CustomerGroupTerms) {
  return {
    id: terms.id,
    groupId: terms.groupId,
    organizationId: terms.organizationId ?? null,
    tenantId: terms.tenantId,
    priceKindId: terms.priceKindId ?? null,
    paymentTermsDays: terms.paymentTermsDays ?? null,
    allowPurchaseOnAccount: terms.allowPurchaseOnAccount ?? null,
    defaultCreditLimit: toNumberOrNull(terms.defaultCreditLimit),
    defaultCreditLimitExact: toNumericString(terms.defaultCreditLimit),
    creditCurrencyCode: terms.creditCurrencyCode ?? null,
    approvalRequiredAbove: toNumberOrNull(terms.approvalRequiredAbove),
    approvalRequiredAboveExact: toNumericString(terms.approvalRequiredAbove),
    minOrderValue: toNumberOrNull(terms.minOrderValue),
    minOrderValueExact: toNumericString(terms.minOrderValue),
    termsCurrencyCode: terms.termsCurrencyCode ?? null,
    approvalPolicy: terms.approvalPolicy ?? null,
    allowQuoteRequests: terms.allowQuoteRequests ?? null,
    requiresPoNumber: terms.requiresPoNumber ?? null,
    assortmentScope: terms.assortmentScope ?? null,
    metadata: terms.metadata ?? null,
    createdAt: terms.createdAt.toISOString(),
    updatedAt: terms.updatedAt.toISOString(),
  }
}

// The values a group inherits for its unset terms fields (US-C1): what its parent chain
// resolves to, or the tenant default / organization base currency without a parent.
const INHERITED_TERMS_FIELDS = [
  'paymentTermsDays',
  'allowPurchaseOnAccount',
  'approvalRequiredAbove',
  'minOrderValue',
  'termsCurrencyCode',
  'approvalPolicy',
  'allowQuoteRequests',
  'requiresPoNumber',
] as const

type InheritedTermsField = (typeof INHERITED_TERMS_FIELDS)[number]

type InheritedTermsSource = 'group' | 'tenant_default' | 'base_currency'

type InheritedTermsValue = {
  value: string | number | boolean | null
  source: InheritedTermsSource
  sourceGroup: { id: string; code: string; name: string } | null
}

async function resolveInheritedTerms(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  em: EntityManager,
  group: CustomerGroup,
  scope: Scope,
): Promise<Record<InheritedTermsField, InheritedTermsValue>> {
  const organizationId = scope.organizationId
  const service = container.resolve<CustomerGroupsService>('customerGroupsService')
  const resolved = normalizeResolvedTerms(
    await service.resolveTerms({
      customerId: null,
      tenantId: scope.tenantId,
      groupIds: group.parentId ? [group.parentId] : [],
      ...(organizationId ? { organizationId } : {}),
    }),
  )
  const sourceGroupIds = Array.from(
    new Set(
      INHERITED_TERMS_FIELDS.map((field) => resolved.sources[field]).filter(
        (source): source is string => source != null && source !== TERMS_CURRENCY_SOURCE_BASE_CURRENCY,
      ),
    ),
  )
  const sourceGroups = sourceGroupIds.length
    ? await em.find(CustomerGroup, { id: { $in: sourceGroupIds }, tenantId: scope.tenantId, deletedAt: null })
    : []
  const sourceGroupById = new Map(sourceGroups.map((entry) => [entry.id, entry]))
  return INHERITED_TERMS_FIELDS.reduce<Record<InheritedTermsField, InheritedTermsValue>>((acc, field) => {
    const rawSource = resolved.sources[field]
    const sourceGroup = rawSource ? sourceGroupById.get(rawSource) ?? null : null
    acc[field] = {
      value: resolved[field],
      source: rawSource === TERMS_CURRENCY_SOURCE_BASE_CURRENCY ? 'base_currency' : rawSource ? 'group' : 'tenant_default',
      sourceGroup: sourceGroup ? { id: sourceGroup.id, code: sourceGroup.code, name: sourceGroup.name } : null,
    }
    return acc
  }, {} as Record<InheritedTermsField, InheritedTermsValue>)
}

export async function GET(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const { container, authorized } = await resolveAuthorizedTermsContext(req, translate, {
      resolveSuperAdminDefaultOrgId: true,
    })
    const groupId = await resolveGroupId(context, translate)
    const em = (container.resolve('em') as EntityManager).fork()
    const scope: Scope = {
      tenantId: authorized.tenantId,
      organizationId: authorized.selectedOrganizationId,
    }

    const group = await loadGroupOrThrow(em, groupId, scope.tenantId, translate)

    // No terms row yet is a normal, expected state (spec: "No terms set — inheriting
    // from parent / tenant defaults") — answered as 200 with `terms: null` rather than
    // 404, since the sub-resource's *absence* is itself meaningful data for the caller
    // to render, not an error.
    const terms = await em.findOne(CustomerGroupTerms, { groupId, tenantId: scope.tenantId, deletedAt: null })
    const inherited = await resolveInheritedTerms(container, em, group, scope)
    return NextResponse.json({ terms: terms ? serializeTerms(terms) : null, inherited })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('customer_groups.terms.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.terms_get_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.load_failed', 'Failed to load commercial terms') },
      { status: 500 },
    )
  }
}

const termsBodySchema = z.object({}).passthrough()

export async function PUT(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const { userId, auth, container, authorized } = await resolveAuthorizedTermsContext(req, translate, {
      rejectRestrictedAllOrgs: true,
    })
    const groupId = await resolveGroupId(context, translate)
    const {
      tenantId,
      scope: organizationScope,
      selectedOrganizationId,
      organizationIds,
    } = authorized
    const em = (container.resolve('em') as EntityManager).fork()

    await loadGroupOrThrow(em, groupId, tenantId, translate)

    const rawBody = (await readJsonSafe<Record<string, unknown>>(req, {})) ?? {}
    const rawInput = termsBodySchema.parse(rawBody)
    assertExplicitBodyScopeMatches(rawInput, {
      tenantId,
      organizationId: selectedOrganizationId,
      scope: organizationScope,
    })

    const existing = await em.findOne(CustomerGroupTerms, { groupId, tenantId, deletedAt: null })

    const guarded = await runRouteMutationGuards({
      container,
      req,
      auth: { userId, tenantId, organizationId: selectedOrganizationId },
      input: {
        resourceKind: TERMS_RESOURCE_KIND,
        resourceId: existing?.id ?? groupId,
        operation: existing ? 'update' : 'create',
        mutationPayload: rawInput,
      },
    })
    if (!guarded.ok) return guarded.response

    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result, logEntry } = await commandBus.execute<TermsWriteInput, TermsWriteResult>(TERMS_UPSERT_COMMAND_ID, {
      input: { groupId, observedTermsId: existing?.id ?? null, payload: guarded.modifiedPayload ?? rawInput },
      ctx: { container, auth, organizationScope, organizationIds, selectedOrganizationId, request: req },
    })
    await guarded.runAfterSuccess()
    const response = NextResponse.json({ terms: serializeTerms(result.terms) })
    attachCustomerGroupOperation(response, logEntry)
    return response
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('customer_groups.errors.invalid_input', 'Invalid input') },
        { status: 400 },
      )
    }
    // `customer_group_terms_group_unique` (one live terms row per group): two
    // concurrent first saves for the same group both see "no row yet" and both insert.
    // The loser gets a clean 409 so the client reloads and retries as an update.
    if (isUniqueViolation(err)) {
      const conflictError = conflict(
        translate(
          'customer_groups.errors.terms_conflict',
          'These commercial terms were changed at the same time by someone else. Reload and try again.',
        ),
      )
      return NextResponse.json(conflictError.body, { status: conflictError.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    logger.error('customer_groups.terms.put failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.terms_put_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.save_failed', 'Failed to save commercial terms') },
      { status: 500 },
    )
  }
}

const termsItemSchema = z.object({
  id: z.string().uuid(),
  groupId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  tenantId: z.string().uuid(),
  priceKindId: z.string().uuid().nullable(),
  paymentTermsDays: z.number().int().nullable(),
  allowPurchaseOnAccount: z.boolean().nullable(),
  defaultCreditLimit: z.number().nullable(),
  defaultCreditLimitExact: z.string().nullable(),
  creditCurrencyCode: z.string().nullable(),
  approvalRequiredAbove: z.number().nullable(),
  approvalRequiredAboveExact: z.string().nullable(),
  minOrderValue: z.number().nullable(),
  minOrderValueExact: z.string().nullable(),
  termsCurrencyCode: z.string().nullable(),
  approvalPolicy: customerGroupApprovalPolicySchema.nullable(),
  allowQuoteRequests: z.boolean().nullable(),
  requiresPoNumber: z.boolean().nullable(),
  assortmentScope: assortmentScopeSchema,
  metadata: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const inheritedTermsValueSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  source: z.enum(['group', 'tenant_default', 'base_currency']),
  sourceGroup: z.object({ id: z.string().uuid(), code: z.string(), name: z.string() }).nullable(),
})
const inheritedTermsSchema = z.object({
  paymentTermsDays: inheritedTermsValueSchema,
  allowPurchaseOnAccount: inheritedTermsValueSchema,
  approvalRequiredAbove: inheritedTermsValueSchema,
  minOrderValue: inheritedTermsValueSchema,
  termsCurrencyCode: inheritedTermsValueSchema,
  approvalPolicy: inheritedTermsValueSchema,
  allowQuoteRequests: inheritedTermsValueSchema,
  requiresPoNumber: inheritedTermsValueSchema,
})
const termsGetResponseSchema = z.object({ terms: termsItemSchema.nullable(), inherited: inheritedTermsSchema })
const termsPutResponseSchema = z.object({ terms: termsItemSchema })
const termsErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Commercial terms for a customer group',
  methods: {
    GET: {
      summary: 'Get a customer group’s commercial terms',
      description: 'Returns the group’s own terms row, or `{ terms: null }` when the group has none and inherits from its parent/tenant defaults. `inherited` carries, per field, the value the group inherits when it leaves that field unset and where it comes from (a parent-chain group, the tenant default, or the organization base currency).',
      responses: [{ status: 200, description: 'Terms (or null)', schema: termsGetResponseSchema }],
      errors: [
        { status: 400, description: 'Tenant context is required', schema: termsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: termsErrorSchema },
        { status: 404, description: 'Customer group not found', schema: termsErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: termsErrorSchema },
      ],
    },
    PUT: {
      summary: 'Create or update a customer group’s commercial terms',
      description: 'Upserts the group’s terms row (creates it on first save). Supports optimistic locking via the extension header once a row exists.',
      requestBody: { contentType: 'application/json', schema: customerGroupTermsCreateSchema.partial() },
      responses: [{ status: 200, description: 'Terms created or updated', schema: termsPutResponseSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: termsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: termsErrorSchema },
        { status: 403, description: 'Managing the default customer group requires access to all organizations', schema: termsErrorSchema },
        { status: 404, description: 'Customer group not found', schema: termsErrorSchema },
        { status: 409, description: 'Group has members outside the caller organization scope, or optimistic lock / concurrent-create conflict', schema: termsErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: termsErrorSchema },
      ],
    },
  },
}
