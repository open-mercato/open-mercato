import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { LedgerAccount } from '../../data/entities'
import { ledgerAccountCreateSchema, ledgerAccountUpdateSchema } from '../../data/validators'
import { createLedgerCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../openapi'
import { isIdsParamProvided, mergeIdFilter, parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { readQueryParamList } from '@open-mercato/shared/lib/crud/query-params'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
  resolveCrudWriteOrganizationScope,
} from '../../lib/authorizedOrgScope'
import { withIdempotencyKey } from '../../lib/idempotencyHttp'

// `/api/ledger/accounts` — chart-of-accounts CRUD. Hand-written GET mirrors
// currencies/api/currencies/route.ts's reference pattern rather than the
// query-engine-driven `list` config, since `E.ledger.*` entity ids don't
// exist yet in this worktree (populated by `yarn generate`) and this
// module's own commands already accept that dependency for the indexer
// only — the list endpoint doesn't need to.
const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['ledger.accounts.view'] },
  POST: { requireAuth: true, requireFeatures: ['ledger.accounts.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['ledger.accounts.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['ledger.accounts.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).loose()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: LedgerAccount,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: {
    module: 'ledger',
    entity: 'ledger_account',
    persistent: true,
  },
  hooks: {
    aroundCreate: (request, ctx, next) => withIdempotencyKey(request, { operation: 'ledger.accounts.create', ctx, handle: next }),
  },
  actions: {
    create: {
      commandId: 'ledger.createLedgerAccount',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const { organizationId, tenantId } = await resolveCrudWriteOrganizationScope(ctx, translate, parsed)
        return { ...parsed, organizationId, tenantId }
      },
      response: ({ result }) => ({ id: String((result as { ledgerAccountId: string }).ledgerAccountId) }),
      status: 201,
    },
    update: {
      commandId: 'ledger.updateLedgerAccount',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const { organizationId, tenantId } = await resolveCrudWriteOrganizationScope(ctx, translate, parsed)
        return { ...parsed, organizationId, tenantId }
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'ledger.deleteLedgerAccount',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const rawRecord = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const rawBody = (rawRecord.body && typeof rawRecord.body === 'object' ? rawRecord.body : {}) as Record<string, unknown>
        const rawQuery = (rawRecord.query && typeof rawRecord.query === 'object' ? rawRecord.query : {}) as Record<string, unknown>
        const { organizationId, tenantId } = await resolveCrudWriteOrganizationScope(ctx, translate, rawBody)
        assertExplicitBodyScopeMatches(rawQuery, { tenantId, organizationId, scope: ctx.organizationScope })
        return {
          // `id` may arrive as `?id=` (the UI's own delete call) or in the JSON
          // body (the documented OpenAPI contract — `del.schema` describes a
          // `{ id }` body). Query wins when both are sent, matching this
          // route's pre-existing behavior.
          id: (rawQuery.id ?? rawBody.id) as string | undefined,
          organizationId,
          tenantId,
        }
      },
      response: () => ({ ok: true }),
    },
  },
})

const listQuerySchema = z.object({
  id: z.uuid().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  sortField: z.enum(['number', 'createdAt', 'updatedAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  accountTypeId: z.uuid().optional(),
}).loose()

type LedgerAccountRow = {
  id: string
  number: string
  accountTypeId: string
  currencyId: string | null
  description: string | null
  createdAt: string | null
  updatedAt: string | null
  organizationId: string
  tenantId: string
}

const toRow = (account: LedgerAccount): LedgerAccountRow => ({
  id: String(account.id),
  number: String(account.number),
  accountTypeId: String(account.accountTypeId),
  currencyId: account.currencyId ?? null,
  description: account.description ?? null,
  createdAt: account.createdAt ? account.createdAt.toISOString() : null,
  updatedAt: account.updatedAt ? account.updatedAt.toISOString() : null,
  organizationId: String(account.organizationId),
  tenantId: String(account.tenantId),
})

export async function GET(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 401 })
    }

    const url = new URL(req.url)
    const parsed = listQuerySchema.safeParse({
      id: url.searchParams.get('id') ?? undefined,
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      sortField: url.searchParams.get('sortField') ?? undefined,
      sortDir: url.searchParams.get('sortDir') ?? undefined,
      accountTypeId: url.searchParams.get('accountTypeId') ?? undefined,
    })
    if (!parsed.success) {
      return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 400 })
    }

    const { translate } = await resolveTranslations()
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const rawScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const authorizedScope = await resolveAuthorizedMultiOrgScope({
      scope: rawScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })
    const { id, page, pageSize, search, sortField, sortDir, accountTypeId } = parsed.data
    if (authorizedScope.isEmpty || !authorizedScope.tenantId) {
      return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 1 })
    }
    const { tenantId, organizationIds: filterIds } = authorizedScope

    let filter: Record<string, unknown> = {
      tenantId,
      deletedAt: null,
      ...(filterIds ? { organizationId: { $in: filterIds } } : {}),
    }

    if (id) filter.id = id
    // `?ids=` — comma-separated or repeated — documented by the shared OpenAPI
    // factory (withIdsQueryParam) but previously ignored by every ledger GET.
    // Malformed/unknown ids match nothing, never the unfiltered list
    // (mergeIdFilter's own #4143 fail-closed behavior).
    const rawIds = readQueryParamList(url.searchParams, 'ids')
    if (isIdsParamProvided(rawIds)) {
      filter = mergeIdFilter(filter, parseIdsParam(rawIds), { idsParamProvided: true })
    }
    if (accountTypeId) filter.accountTypeId = accountTypeId
    if (search) {
      filter.$or = [
        { number: { $ilike: `%${escapeLikePattern(search)}%` } },
        { description: { $ilike: `%${escapeLikePattern(search)}%` } },
      ]
    }

    const fieldMap: Record<string, string> = {
      number: 'number',
      createdAt: 'createdAt',
      updatedAt: 'updatedAt',
    }
    const orderBy: Record<string, 'ASC' | 'DESC'> = {}
    if (sortField) {
      const mapped = fieldMap[sortField] || 'number'
      orderBy[mapped] = sortDir === 'desc' ? 'DESC' : 'ASC'
    } else {
      orderBy.number = 'ASC'
    }

    const offset = (page - 1) * pageSize
    const [rows, total] = await em.findAndCount(LedgerAccount, filter as FilterQuery<LedgerAccount>, { orderBy, limit: pageSize, offset })
    const items = rows.map(toRow)
    const totalPages = Math.max(1, Math.ceil(total / pageSize))

    return NextResponse.json({ items, total, page, pageSize, totalPages })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const ledgerAccountListItemSchema = z.object({
  id: z.uuid(),
  number: z.string(),
  accountTypeId: z.uuid(),
  currencyId: z.uuid().nullable(),
  description: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  organizationId: z.uuid(),
  tenantId: z.uuid(),
})

export const openApi = createLedgerCrudOpenApi({
  resourceName: 'Ledger account',
  pluralName: 'Ledger accounts',
  querySchema: listQuerySchema,
  listResponseSchema: createPagedListResponseSchema(ledgerAccountListItemSchema),
  create: {
    schema: ledgerAccountCreateSchema,
    description:
      'Creates a new chart-of-accounts account. Optional `Idempotency-Key` header `<epoch>.<issue date YYYY-MM-DD>.<random, 22+ base64url chars>` (epoch from GET /api/ledger/idempotency): a retry with the same key and body replays the original status and body with `Idempotency-Replayed: true`; 503 idempotency_outcome_unknown (Retry-After) while the original is pending; 422 idempotency_key_mismatch for another body; 409 idempotency_key_expired after the 24-hour replay window; 409 idempotency_key_unverifiable for an old epoch or an issue date outside 30 days; 400 idempotency_key_invalid for a malformed key; 428 idempotency_key_required without the header once the organization requires keys.',
  },
  update: {
    schema: ledgerAccountUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Updates an existing account by id. `number` and `accountTypeId` cannot be changed once the account has posted journal entries; the description stays editable. In a Polish group the number must start with its type number.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes an account by id. Blocked while it has posted journal entries.',
  },
})
