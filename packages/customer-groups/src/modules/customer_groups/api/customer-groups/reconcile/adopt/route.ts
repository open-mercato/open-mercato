import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { canonicalizeResourceTag, invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  resolveAuthorizedMultiOrgScope,
} from '../../../../lib/authorizedOrgScope'
import {
  assertAllOrganizationsAccess,
  resolvePermittedOrganizationIdsForFeature,
} from '../../../../lib/customerScope'
import { adoptOrphanedCustomerGroups, scanOrphanedCustomerGroupReferences } from '../../../../lib/reconcile'

const logger = createLogger('customer_groups')

// A dedicated POST route (rather than an `?adopt=true` query param on the GET
// above) so the read-only scan never carries side effects — a GET request
// MUST NOT mutate state. Reuses the exact same scan the GET route and the
// `customer_groups reconcile --adopt` CLI command use (`lib/reconcile.ts`), so
// "what would be adopted" and "what gets adopted" can never drift apart.
const CUSTOMER_GROUP_RESOURCE_KIND = 'customer_groups.group'

// The group list route's CRUD cache resource kind (events-derived) plus the
// entity-name-derived fallback `makeCrudRoute` uses without an `events` config —
// both flushed so the admin list shows adopted placeholder groups immediately.
const CUSTOMER_GROUP_CACHE_RESOURCE = canonicalizeResourceTag('customer_groups.group') ?? 'customer_groups.group'
const CUSTOMER_GROUP_CACHE_ALIASES = [canonicalizeResourceTag('CustomerGroup') ?? 'customer.group']

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customer_groups.groups.manage'] },
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth) {
      throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })
    }
    const rawOrganizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const authorized = await resolveAuthorizedMultiOrgScope({
      container,
      scope: rawOrganizationScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'forbidden',
    })
    const {
      tenantId,
      scope: organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds,
      scopedAuth,
    } = authorized
    const rawBody = await readJsonSafe<unknown>(req, null)
    assertExplicitBodyScopeMatches(rawBody, {
      tenantId,
      organizationId,
      scope: organizationScope,
    })
    const em = container.resolve<EntityManager>('em')
    const permittedOrgIds = await resolvePermittedOrganizationIdsForFeature(
      {
        container,
        auth: scopedAuth,
        organizationScope,
        organizationIds,
      },
      em,
      'customer_groups.groups.manage',
    )
    assertAllOrganizationsAccess(permittedOrgIds, translate, 'adopt')

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId, organizationId, userId: auth.sub },
      input: {
        resourceKind: CUSTOMER_GROUP_RESOURCE_KIND,
        resourceId: tenantId,
        operation: 'custom',
        mutationPayload: {},
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const orphans = await scanOrphanedCustomerGroupReferences(em, { tenantId })
    const adopted = await adoptOrphanedCustomerGroups(em, orphans)

    for (const group of adopted) {
      await invalidateCrudCache(
        container,
        CUSTOMER_GROUP_CACHE_RESOURCE,
        { id: group.groupId, tenantId: group.tenantId, organizationId: null },
        tenantId,
        'created',
        CUSTOMER_GROUP_CACHE_ALIASES,
      )
    }

    await guardResult.runAfterSuccess()

    return NextResponse.json({ ok: true, adoptedCount: adopted.length, adopted })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    logger.error('customer_groups.groups.reconcile.adopt failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.reconcile_adopt_failed' })
    return NextResponse.json(
      {
        error: translate(
          'customer_groups.errors.reconcile_adopt_failed',
          'Failed to adopt orphaned customer group references',
        ),
      },
      { status: 500 },
    )
  }
}

const adoptedGroupSchema = z.object({
  groupId: z.string().uuid(),
  tenantId: z.string().uuid(),
  code: z.string(),
})
const adoptResponseSchema = z.object({
  ok: z.boolean(),
  adoptedCount: z.number().int().min(0),
  adopted: z.array(adoptedGroupSchema),
})
const adoptErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Adopt orphaned customer-group references',
  methods: {
    POST: {
      summary: 'Adopt orphaned customer-group references',
      description:
        'Creates one inactive placeholder CustomerGroup per orphaned customer_group_id found by the reconciliation scan, reusing that id so existing catalog price / sales tax rate rows resolve.',
      responses: [{ status: 200, description: 'Orphans adopted', schema: adoptResponseSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: adoptErrorSchema },
        { status: 401, description: 'Unauthorized', schema: adoptErrorSchema },
        { status: 403, description: 'Adopting orphaned customer groups requires access to all organizations', schema: adoptErrorSchema },
        {
          status: 409,
          description: 'An orphan id is already used by another group, or no free placeholder code is left',
          schema: adoptErrorSchema,
        },
        { status: 500, description: 'Unexpected failure', schema: adoptErrorSchema },
      ],
    },
  },
}
