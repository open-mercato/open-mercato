import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { CrudHttpError, badRequest, conflict, isCrudHttpError, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerGroup, CustomerGroupTerms } from '../../../../data/entities'
import type { CustomerGroupApprovalPolicy } from '../../../../data/entities'
import { isPriceKindInTenant } from '../../../../lib/priceKindScope'
import { announceCustomerGroupTermsUpdated } from '../../../../lib/groupEvents'
import { organizationIdsFromScope } from '../../../../lib/customerScope'
import { countPersonMembersWithoutCompany } from '../../../../lib/personBuyerApprovalWarning'
import {
  assortmentScopeSchema,
  customerGroupApprovalPolicySchema,
  customerGroupTermsCreateSchema,
  customerGroupTermsUpdateSchema,
  type CustomerGroupTermsCreateInput,
  type CustomerGroupTermsUpdateInput,
} from '../../../../data/validators'
import { decimalToString, parseDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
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
// wiring over the explicit `enforceCommandOptimisticLock` call used below anyway.
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.terms.view'] },
  PUT: { requireAuth: true, requireFeatures: ['customer_groups.terms.manage'] },
}

// Matches the indexer entityType naming convention already used for the other two
// entities in this module (`customer_groups:customer_group`,
// `customer_groups:customer_group_membership` in `../crud.ts` /
// `memberships/crud.ts`), so `OM_OPTIMISTIC_LOCK`'s allow-list mode can target this
// resource by the same family of names.
const TERMS_RESOURCE_KIND = 'customer_groups:customer_group_terms'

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

async function resolveAuthScope(
  req: Request,
  translate: Translate,
): Promise<{ userId: string; scope: Scope; auth: RouteAuth }> {
  const auth = await getAuthFromRequest(req)
  if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })
  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    throw new CrudHttpError(400, { error: translate('customer_groups.errors.tenant_required', 'Tenant context is required') })
  }
  return { userId: auth.sub, scope: { tenantId, organizationId: auth.orgId ?? null }, auth }
}

async function loadGroupOrThrow(
  em: EntityManager,
  id: string,
  scope: Scope,
  translate: Translate,
): Promise<CustomerGroup> {
  const group = await em.findOne(CustomerGroup, { id, tenantId: scope.tenantId, deletedAt: null })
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

const TERMS_MONEY_FIELDS = ['defaultCreditLimit', 'approvalRequiredAbove', 'minOrderValue'] as const

function exactTermsAmount(input: object, field: (typeof TERMS_MONEY_FIELDS)[number]): number | string | null | undefined {
  const values = input as Record<string, number | string | null | undefined>
  return values[`${field}Exact`] ?? values[field]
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
  organizationId: string | null,
): Promise<Record<InheritedTermsField, InheritedTermsValue>> {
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
    const groupId = await resolveGroupId(context, translate)
    const { scope, auth } = await resolveAuthScope(req, translate)
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()

    const group = await loadGroupOrThrow(em, groupId, scope, translate)

    // No terms row yet is a normal, expected state (spec: "No terms set — inheriting
    // from parent / tenant defaults") — answered as 200 with `terms: null` rather than
    // 404, since the sub-resource's *absence* is itself meaningful data for the caller
    // to render, not an error.
    const terms = await em.findOne(CustomerGroupTerms, { groupId, tenantId: scope.tenantId, deletedAt: null })
    let organizationScope: Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>> | null = null
    let organizationScopeResolutionFailed = false
    try {
      organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    } catch {
      organizationScopeResolutionFailed = true
    }
    const organizationId = organizationScope?.selectedId ?? scope.organizationId
    const inherited = await resolveInheritedTerms(container, em, group, scope, organizationId)
    // A failed scope lookup must never turn into an unrestricted count.
    // Fall back to the authenticated organization, or to no organizations.
    const personCountOrganizationIds = organizationScopeResolutionFailed
      ? (scope.organizationId ? [scope.organizationId] : [])
      : organizationIdsFromScope(organizationScope, scope.organizationId)
    // Always load the read-only count: the user may enter a new threshold
    // in the form without having saved it yet. The UI only displays the warning
    // once an effective threshold exists.
    const personMembersWithoutCompanyCount = await countPersonMembersWithoutCompany({
      em,
      tenantId: scope.tenantId,
      groupId,
      organizationIds: personCountOrganizationIds,
    })
    return NextResponse.json({
      terms: terms ? serializeTerms(terms) : null,
      inherited,
      personMembersWithoutCompanyCount,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    logger.error('customer_groups.terms.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.terms_get_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.load_failed', 'Failed to load commercial terms') },
      { status: 500 },
    )
  }
}

const termsBodySchema = z.object({}).passthrough()

type CustomerGroupTermsEntityData = {
  organizationId: string | null
  tenantId: string
  groupId: string
  priceKindId: string | null
  paymentTermsDays: number | null
  allowPurchaseOnAccount: boolean | null
  defaultCreditLimit: string | null
  creditCurrencyCode: string | null
  approvalRequiredAbove: string | null
  minOrderValue: string | null
  termsCurrencyCode: string | null
  approvalPolicy: CustomerGroupApprovalPolicy | null
  allowQuoteRequests: boolean | null
  requiresPoNumber: boolean | null
  assortmentScope: AssortmentScope | null
  metadata: Record<string, unknown> | null
}

function toEntityData(input: CustomerGroupTermsCreateInput): CustomerGroupTermsEntityData {
  return {
    organizationId: input.organizationId ?? null,
    tenantId: input.tenantId,
    groupId: input.groupId,
    priceKindId: input.priceKindId ?? null,
    paymentTermsDays: input.paymentTermsDays ?? null,
    allowPurchaseOnAccount: input.allowPurchaseOnAccount ?? null,
    defaultCreditLimit: toNumericString(exactTermsAmount(input, 'defaultCreditLimit')),
    creditCurrencyCode: input.creditCurrencyCode ?? null,
    approvalRequiredAbove: toNumericString(exactTermsAmount(input, 'approvalRequiredAbove')),
    minOrderValue: toNumericString(exactTermsAmount(input, 'minOrderValue')),
    termsCurrencyCode: input.termsCurrencyCode ?? null,
    approvalPolicy: input.approvalPolicy ?? null,
    allowQuoteRequests: input.allowQuoteRequests ?? null,
    requiresPoNumber: input.requiresPoNumber ?? null,
    assortmentScope: input.assortmentScope ?? null,
    metadata: input.metadata ?? null,
  }
}

function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

// Scope fields (tenantId/organizationId/groupId) are deliberately excluded — same rule
// as `applyCustomerGroupUpdate` in `../../crud.ts`: a terms row's group/tenant is fixed
// at creation and MUST NOT change on update.
function applyTermsUpdate(entity: CustomerGroupTerms, input: CustomerGroupTermsUpdateInput): void {
  if (hasOwn(input, 'priceKindId')) entity.priceKindId = input.priceKindId ?? null
  if (hasOwn(input, 'paymentTermsDays')) entity.paymentTermsDays = input.paymentTermsDays ?? null
  if (hasOwn(input, 'allowPurchaseOnAccount')) entity.allowPurchaseOnAccount = input.allowPurchaseOnAccount ?? null
  if (hasOwn(input, 'defaultCreditLimit')) entity.defaultCreditLimit = toNumericString(exactTermsAmount(input, 'defaultCreditLimit'))
  if (hasOwn(input, 'creditCurrencyCode')) entity.creditCurrencyCode = input.creditCurrencyCode ?? null
  if (hasOwn(input, 'approvalRequiredAbove')) entity.approvalRequiredAbove = toNumericString(exactTermsAmount(input, 'approvalRequiredAbove'))
  if (hasOwn(input, 'minOrderValue')) entity.minOrderValue = toNumericString(exactTermsAmount(input, 'minOrderValue'))
  if (hasOwn(input, 'termsCurrencyCode')) entity.termsCurrencyCode = input.termsCurrencyCode ?? null
  if (hasOwn(input, 'approvalPolicy')) entity.approvalPolicy = input.approvalPolicy ?? null
  if (hasOwn(input, 'allowQuoteRequests')) entity.allowQuoteRequests = input.allowQuoteRequests ?? null
  if (hasOwn(input, 'requiresPoNumber')) entity.requiresPoNumber = input.requiresPoNumber ?? null
  if (hasOwn(input, 'assortmentScope')) entity.assortmentScope = input.assortmentScope ?? null
  if (hasOwn(input, 'metadata')) entity.metadata = input.metadata ?? null
}

export async function PUT(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const groupId = await resolveGroupId(context, translate)
    const { userId, scope } = await resolveAuthScope(req, translate)
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()

    await loadGroupOrThrow(em, groupId, scope, translate)

    const rawBody = (await readJsonSafe<Record<string, unknown>>(req, {})) ?? {}
    const rawInput = termsBodySchema.parse(rawBody)

    const existing = await em.findOne(CustomerGroupTerms, { groupId, tenantId: scope.tenantId, deletedAt: null })

    const guarded = await runRouteMutationGuards({
      container,
      req,
      auth: { userId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      input: {
        resourceKind: TERMS_RESOURCE_KIND,
        resourceId: existing?.id ?? groupId,
        operation: existing ? 'update' : 'create',
        mutationPayload: rawInput,
      },
    })
    if (!guarded.ok) return guarded.response

    const payload = guarded.modifiedPayload ?? rawInput

    const scopedPayload = { ...payload, groupId, tenantId: scope.tenantId, organizationId: scope.organizationId }

    // Runs on the validated payload only, so a malformed `priceKindId` is a 400 from
    // the schema instead of reaching the uuid column as a raw query.
    const assertPriceKindAllowed = async (priceKindId: string | null | undefined): Promise<void> => {
      if (!priceKindId || priceKindId === existing?.priceKindId) return
      if (await isPriceKindInTenant(em, priceKindId, scope.tenantId)) return
      throw badRequest(
        translate('customer_groups.errors.priceKindNotFound', 'The selected price kind does not exist.'),
      )
    }

    let terms: CustomerGroupTerms
    if (existing) {
      // The terms row has its own `updated_at`, independent of the parent group's —
      // guard THIS row against a concurrent edit of the same terms, not the group.
      // No lock check on creation below: there is nothing to conflict with yet.
      enforceCommandOptimisticLock({
        resourceKind: TERMS_RESOURCE_KIND,
        resourceId: existing.id,
        current: existing.updatedAt,
        request: req,
      })
      const parsed = withExactAmounts(
        customerGroupTermsUpdateSchema.parse({ ...scopedPayload, id: existing.id }),
        payload,
        TERMS_MONEY_FIELDS,
      )
      await assertPriceKindAllowed(parsed.priceKindId)
      applyTermsUpdate(existing, parsed)
      terms = existing
    } else {
      const parsed = withExactAmounts(customerGroupTermsCreateSchema.parse(scopedPayload), payload, TERMS_MONEY_FIELDS)
      await assertPriceKindAllowed(parsed.priceKindId)
      terms = em.create(CustomerGroupTerms, toEntityData(parsed))
      em.persist(terms)
    }

    await em.flush()
    await guarded.runAfterSuccess()
    try {
      await announceCustomerGroupTermsUpdated(container, terms)
    } catch (announceErr) {
      logger.error('customer_groups.terms.put announce failed', { err: announceErr })
      getTelemetryRuntime()?.reportError(announceErr, {
        module: 'customer_groups',
        code: 'customer_groups.terms_announce_failed',
      })
    }

    return NextResponse.json({ terms: serializeTerms(terms) })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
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
        { status: 404, description: 'Customer group not found', schema: termsErrorSchema },
        { status: 409, description: 'Optimistic lock or concurrent-create conflict', schema: termsErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: termsErrorSchema },
      ],
    },
  },
}
