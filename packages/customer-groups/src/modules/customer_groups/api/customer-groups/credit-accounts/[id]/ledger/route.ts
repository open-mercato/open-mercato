import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findAndCountWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { moneyInputSchema, serializeMoney } from '@open-mercato/shared/lib/money'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerCreditLedgerEntry } from '../../../../../data/entities'
import { customerCreditLedgerListQuerySchema } from '../../../../../data/validators'
import {
  creditAccountNotFound,
  findCreditAccountInScope,
} from '../../../../../lib/creditAccountScope'
import {
  buildCrudErrorResponse,
  resolveAuthorizedMultiOrgScope,
} from '../../../../../lib/authorizedOrgScope'

const logger = createLogger('customer_groups')

// Read-only ledger of one credit account (spec §9): newest first, paginated. The ledger is
// append-only; corrections are compensating entries written by `/adjust`.
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.credit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

const paramsSchema = z.object({ id: z.string().uuid() })

export function resolveLedgerEntryOrderId(
  entry: CustomerCreditLedgerEntry,
  relatedReserveOrderIds?: ReadonlyMap<string, string | null>,
): string | null {
  if (entry.linkedOrderId) return entry.linkedOrderId
  if (entry.sourceType === 'order' && entry.sourceId) return entry.sourceId
  if (entry.relatedEntryId) return relatedReserveOrderIds?.get(entry.relatedEntryId) ?? null
  return null
}

export async function loadRelatedReserveOrderIds(
  em: EntityManager,
  entries: CustomerCreditLedgerEntry[],
  account: { id: string; tenantId: string; organizationId: string },
): Promise<Map<string, string | null>> {
  const relatedIds = Array.from(
    new Set(
      entries
        .filter((entry) => !entry.linkedOrderId && !(entry.sourceType === 'order' && entry.sourceId) && entry.relatedEntryId)
        .map((entry) => entry.relatedEntryId as string),
    ),
  )
  const orderIds = new Map<string, string | null>()
  if (!relatedIds.length) return orderIds
  const related = await findWithDecryption(
    em,
    CustomerCreditLedgerEntry,
    {
      id: { $in: relatedIds },
      entryType: 'reserve',
      creditAccountId: account.id,
      tenantId: account.tenantId,
      organizationId: account.organizationId,
    },
    undefined,
    { tenantId: account.tenantId, organizationId: account.organizationId },
  )
  for (const reserve of related) {
    orderIds.set(reserve.id, resolveLedgerEntryOrderId(reserve))
  }
  return orderIds
}

export function serializeLedgerEntry(
  entry: CustomerCreditLedgerEntry,
  relatedReserveOrderIds?: ReadonlyMap<string, string | null>,
) {
  return {
    id: entry.id,
    creditAccountId: entry.creditAccountId,
    entryType: entry.entryType,
    amount: serializeMoney(moneyFromColumns(entry.amount)),
    balanceAfter: serializeMoney(moneyFromColumns(entry.balanceAfter)),
    sourceType: entry.sourceType,
    sourceId: entry.sourceId ?? null,
    relatedEntryId: entry.relatedEntryId ?? null,
    linkedOrderId: entry.linkedOrderId ?? null,
    idempotencyKey: entry.idempotencyKey,
    createdByActorType: entry.createdByActorType,
    createdByUserId: entry.createdByUserId ?? null,
    note: entry.note ?? null,
    createdAt: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : null,
    orderId: resolveLedgerEntryOrderId(entry, relatedReserveOrderIds),
  }
}

export async function GET(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await context.params)
    if (!params.success) throw creditAccountNotFound(translate)
    const url = new URL(req.url)
    const query = customerCreditLedgerListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) {
      throw new CrudHttpError(400, { error: translate('customer_groups.errors.invalid_input', 'Invalid input') })
    }

    const auth = await getAuthFromRequest(req)
    if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })
    const container = await createRequestContainer()
    const rawOrganizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const authorized = await resolveAuthorizedMultiOrgScope({
      container,
      scope: rawOrganizationScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })
    const em = (container.resolve('em') as EntityManager).fork()
    const account = await findCreditAccountInScope(em, params.data.id, {
      tenantId: authorized.tenantId,
      organizationIds: authorized.organizationIds,
    })
    if (!account) throw creditAccountNotFound(translate)

    const { page, pageSize } = query.data
    const [entries, total] = await findAndCountWithDecryption(
      em,
      CustomerCreditLedgerEntry,
      { creditAccountId: account.id, tenantId: account.tenantId, organizationId: account.organizationId },
      { orderBy: { createdAt: 'desc', id: 'desc' }, limit: pageSize, offset: (page - 1) * pageSize },
      { tenantId: account.tenantId, organizationId: account.organizationId },
    )
    const relatedReserveOrderIds = await loadRelatedReserveOrderIds(em, entries, account)
    return NextResponse.json({
      items: entries.map((entry) => serializeLedgerEntry(entry, relatedReserveOrderIds)),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('customer_groups.credit.ledger.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.credit_ledger_load_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.creditLedgerLoadFailed', 'Failed to load the credit ledger.') },
      { status: 500 },
    )
  }
}

const ledgerEntrySchema = z.object({
  id: z.string().uuid(),
  creditAccountId: z.string().uuid(),
  entryType: z.enum(['reserve', 'release', 'settle', 'adjust']),
  amount: moneyInputSchema,
  balanceAfter: moneyInputSchema,
  sourceType: z.enum(['checkout', 'order', 'invoice', 'payment', 'manual']),
  sourceId: z.string().uuid().nullable(),
  relatedEntryId: z.string().uuid().nullable(),
  linkedOrderId: z.string().uuid().nullable(),
  idempotencyKey: z.string(),
  createdByActorType: z.enum(['staff_user', 'system']),
  createdByUserId: z.string().uuid().nullable(),
  note: z.string().nullable(),
  createdAt: z.string().nullable(),
  orderId: z.string().uuid().nullable(),
})

const ledgerListResponseSchema = z.object({
  items: z.array(ledgerEntrySchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
})

const ledgerErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Customer credit account ledger',
  methods: {
    GET: {
      summary: 'List the ledger entries of a credit account',
      description:
        'Read-only, newest first, pageSize at most 100. amount and balanceAfter are MoneyInput values in the account currency. orderId is the order an entry belongs to: its linkedOrderId, else sourceId when sourceType is order, else the linkedOrderId of the reservation relatedEntryId names, else null. An account outside the caller\'s organization scope answers 404 with the same body as an unknown id.',
      query: customerCreditLedgerListQuerySchema,
      responses: [{ status: 200, description: 'Ledger page', schema: ledgerListResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: ledgerErrorSchema },
        { status: 401, description: 'Unauthorized', schema: ledgerErrorSchema },
        { status: 404, description: 'Credit account not found', schema: ledgerErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: ledgerErrorSchema },
      ],
    },
  },
}
