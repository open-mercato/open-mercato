import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

export const integrationMeta = { dependsOnModules: ['sales', 'customers', 'customer_groups'] }

type AcceptResponse = { orderId?: string; orderNumber?: string; error?: string; code?: string }
type Scope = { tenantId: string; organizationId: string; userId: string }
type ApprovalStatus = 'approved' | 'pending'

const QUOTED_DELIVERY = '5.00'
const REFUSAL_TEXT = 'This quote needs approval for its current total before it can be accepted. Please contact the seller.'

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

async function createQuote(
  request: APIRequestContext,
  token: string,
  marker: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    data: {
      currencyCode: 'USD',
      metadata: { qaMarker: marker },
      lines: [{ name: marker, currencyCode: 'USD', quantity: 1, unitPriceNet: 100, unitPriceGross: 100 }],
      ...extra,
    },
  })
  expect(response.status(), 'quote fixture should be created').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'quote create response should contain an id')
}

async function markSent(quoteId: string, publicToken: string): Promise<void> {
  await withClient(async (client) => {
    const result = await client.query(
      `update sales_quotes set acceptance_token = $2, status = 'sent', updated_at = now() where id = $1`,
      [quoteId, hashAuthToken(publicToken)],
    )
    expect(result.rowCount, 'quote fixture should receive a public token').toBe(1)
  })
}

async function seedApproval(input: {
  quoteId: string
  tenantId: string
  organizationId: string
  customerId: string
  requestedBy: string
  subjectId: string
  status: ApprovalStatus
  amountBelowQuoteTotal: string
}): Promise<string> {
  const decision = input.status === 'approved' ? 'approved' : 'pending'
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into customer_purchase_approvals
        (organization_id, tenant_id, customer_id, requested_by_actor_type, requested_by_actor_id,
         subject_type, subject_id, amount_gross_amount, amount_gross_currency_code, amount_gross_currency_decimal_places,
         approval_policy, status, buyer_decision, merchant_decision, merchant_decided_at, decided_at,
         expires_at, created_at, updated_at)
       select $1, $2, $3, 'staff_user', $4, 'cart', $5, q.grand_total_gross_amount - $6::numeric, 'USD', 2,
         'merchant', $7, 'not_required', $8,
         case when $7 = 'approved' then now() else null end, case when $7 = 'approved' then now() else null end,
         now() + interval '14 days', now(), now()
       from sales_quotes q where q.id = $9
       returning id`,
      [
        input.organizationId,
        input.tenantId,
        input.customerId,
        input.requestedBy,
        input.subjectId,
        input.amountBelowQuoteTotal,
        input.status,
        decision,
        input.quoteId,
      ],
    )
    expect(result.rowCount, 'approval fixture should be inserted').toBe(1)
    return result.rows[0].id
  })
}

async function approve(approvalId: string): Promise<void> {
  await withClient(async (client) => {
    const result = await client.query(
      `update customer_purchase_approvals
         set status = 'approved', merchant_decision = 'approved', merchant_decided_at = now(), decided_at = now(), updated_at = now()
       where id = $1 and status = 'pending'`,
      [approvalId],
    )
    expect(result.rowCount, 'approval fixture should move to approved').toBe(1)
  })
}

async function bindRequirement(input: { quoteId: string; approvalId: string; subjectId: string; companyId: string }): Promise<void> {
  const requirement = {
    required: true,
    approvalId: input.approvalId,
    approvalSubjectType: 'cart',
    approvalSubjectId: input.subjectId,
    approvalCustomerId: input.companyId,
    buyerCustomerEntityId: input.companyId,
    quotedShippingGross: { amount: QUOTED_DELIVERY, currencyCode: 'USD', currencyDecimalPlaces: 2 },
    recordedAt: new Date().toISOString(),
  }
  await withClient(async (client) => {
    const result = await client.query(
      `update sales_quotes set approval_requirement = $2::jsonb, updated_at = now() where id = $1`,
      [input.quoteId, JSON.stringify(requirement)],
    )
    expect(result.rowCount, 'quote fixture should receive an approval requirement').toBe(1)
  })
}

async function readQuoteState(quoteId: string): Promise<{ status: string | null; approval_requirement: unknown } | null> {
  return withClient(async (client) => {
    const result = await client.query<{ status: string | null; approval_requirement: unknown }>(
      'select status, approval_requirement from sales_quotes where id = $1 and deleted_at is null',
      [quoteId],
    )
    return result.rows[0] ?? null
  })
}

async function deleteApprovals(ids: string[]): Promise<void> {
  if (!ids.length) return
  await withClient(async (client) => {
    await client.query('delete from customer_purchase_approvals where id = any($1::uuid[])', [ids])
  })
}

async function acceptPublicly(request: APIRequestContext, publicToken: string) {
  return request.fetch(`${appBaseUrl()}/api/sales/quotes/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: appBaseUrl() },
    data: { token: publicToken },
  })
}

type GatedQuote = { quoteId: string; approvalId: string; publicToken: string }

async function createGatedQuote(
  request: APIRequestContext,
  token: string,
  scope: Scope,
  companyId: string,
  approval: { status: ApprovalStatus; amountBelowQuoteTotal: string; tenantId?: string; organizationId?: string },
  track: { quotes: string[]; approvals: string[] },
): Promise<GatedQuote> {
  const marker = `qa-sa3-${randomUUID()}`
  const publicToken = randomUUID()
  const subjectId = randomUUID()
  const quoteId = await createQuote(request, token, marker, { customerEntityId: companyId })
  track.quotes.push(quoteId)
  const approvalId = await seedApproval({
    quoteId,
    tenantId: approval.tenantId ?? scope.tenantId,
    organizationId: approval.organizationId ?? scope.organizationId,
    customerId: companyId,
    requestedBy: scope.userId,
    subjectId,
    status: approval.status,
    amountBelowQuoteTotal: approval.amountBelowQuoteTotal,
  })
  track.approvals.push(approvalId)
  await bindRequirement({ quoteId, approvalId, subjectId, companyId })
  await markSent(quoteId, publicToken)
  return { quoteId, approvalId, publicToken }
}

async function expectRefused(request: APIRequestContext, gated: GatedQuote): Promise<void> {
  const response = await acceptPublicly(request, gated.publicToken)
  const body = await readJsonSafe<AcceptResponse>(response)
  expect(response.status(), JSON.stringify(body)).toBe(409)
  expect(body?.code).toBe('quote_requires_approval')
  expect(body?.error).toBe(REFUSAL_TEXT)
  expect(body?.orderId).toBeUndefined()
  expect((await readQuoteState(gated.quoteId))?.status, 'a refused quote stays sent and unconverted').toBe('sent')
}

/**
 * TC-SALES-R5-SA3: a quote's approval verdict binds only through the protected requirement,
 * and public acceptance re-checks it against the real `customer_groups` approval.
 *
 * Covers:
 * - POST /api/sales/quotes + GET /api/sales/quotes?id=: a staff `approvalClaim` binds nothing and
 *   `metadata` (including a `pendingApproval` key) round-trips untouched
 * - POST /api/sales/quotes/accept with a persisted `approval_requirement` read through the
 *   registered `customerPurchaseApprovalServiceFactory`: approved at the ceiling (approved amount plus
 *   the quoted delivery) accepts; pending, one minor unit over the ceiling, and an approval from another
 *   tenant or organization answer `409 quote_requires_approval`, the quote stays `sent`
 * - /quote/[token]: the page shows the 409 refusal, then accepts after the approval is approved
 */
test.describe('TC-SALES-R5-SA3: quote approval binding', () => {
  test('a staff approvalClaim binds nothing and metadata round-trips untouched', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa3-${randomUUID()}`
    const publicToken = randomUUID()
    const metadata = { qaMarker: marker, pendingApproval: { required: true, approvalId: randomUUID() } }
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      quoteId = await createQuote(request, token, marker, {
        metadata,
        approvalClaim: { required: true, approvalId: randomUUID() },
      })

      const read = await apiRequest(request, 'GET', `/api/sales/quotes?id=${quoteId}`, { token })
      expect(read.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(read)
      const quote = body?.items.find((item) => item.id === quoteId)
      expect(quote?.metadata).toEqual(metadata)
      expect((await readQuoteState(quoteId))?.approval_requirement).toBeNull()

      await markSent(quoteId, publicToken)
      const accepted = await acceptPublicly(request, publicToken)
      const acceptBody = await readJsonSafe<AcceptResponse>(accepted)
      orderId = acceptBody?.orderId ?? null
      expect(accepted.status(), JSON.stringify(acceptBody)).toBe(200)
      expect(orderId).toBeTruthy()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('a persisted requirement gates public acceptance against the real approval', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const track = { quotes: [] as string[], approvals: [] as string[] }
    let companyId: string | null = null
    let orderId: string | null = null
    try {
      companyId = await createCompanyFixture(request, token, `QA SA3 ${randomUUID().slice(0, 8)}`)

      const pending = await createGatedQuote(request, token, scope, companyId, { status: 'pending', amountBelowQuoteTotal: QUOTED_DELIVERY }, track)
      await expectRefused(request, pending)

      const overCeiling = await createGatedQuote(request, token, scope, companyId, { status: 'approved', amountBelowQuoteTotal: '5.01' }, track)
      await expectRefused(request, overCeiling)

      const otherTenant = await createGatedQuote(
        request, token, scope, companyId,
        { status: 'approved', amountBelowQuoteTotal: QUOTED_DELIVERY, tenantId: randomUUID(), organizationId: randomUUID() },
        track,
      )
      await expectRefused(request, otherTenant)

      const otherOrganization = await createGatedQuote(
        request, token, scope, companyId,
        { status: 'approved', amountBelowQuoteTotal: QUOTED_DELIVERY, organizationId: randomUUID() },
        track,
      )
      await expectRefused(request, otherOrganization)

      const atCeiling = await createGatedQuote(request, token, scope, companyId, { status: 'approved', amountBelowQuoteTotal: QUOTED_DELIVERY }, track)
      const accepted = await acceptPublicly(request, atCeiling.publicToken)
      const acceptBody = await readJsonSafe<AcceptResponse>(accepted)
      orderId = acceptBody?.orderId ?? null
      expect(accepted.status(), JSON.stringify(acceptBody)).toBe(200)
      expect(orderId).toBeTruthy()
      expect((await readQuoteState(atCeiling.quoteId))?.status).not.toBe('sent')
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      for (const quoteId of track.quotes) await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteApprovals(track.approvals)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })

  test('the public quote page shows the approval refusal and accepts once the approval is approved', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const track = { quotes: [] as string[], approvals: [] as string[] }
    let companyId: string | null = null
    let orderId: string | null = null
    try {
      companyId = await createCompanyFixture(request, token, `QA SA3 ${randomUUID().slice(0, 8)}`)
      const gated = await createGatedQuote(request, token, scope, companyId, { status: 'pending', amountBelowQuoteTotal: QUOTED_DELIVERY }, track)

      await page.goto(`/quote/${gated.publicToken}`, { waitUntil: 'domcontentloaded' })
      const accept = page.getByRole('button', { name: 'Accept quote' })
      await expect(accept).toBeVisible({ timeout: 60_000 })

      await accept.click()
      await expect(page.getByText(REFUSAL_TEXT, { exact: true })).toBeVisible()
      await expect(page.getByText('Failed to accept quote.', { exact: true })).toHaveCount(0)
      expect((await readQuoteState(gated.quoteId))?.status).toBe('sent')

      await approve(gated.approvalId)
      const acceptResponse = page.waitForResponse((response) => response.url().endsWith('/api/sales/quotes/accept'))
      await accept.click()
      const acceptBody = (await (await acceptResponse).json()) as AcceptResponse
      orderId = acceptBody?.orderId ?? null
      await expect(page.getByRole('heading', { name: 'Quote accepted' })).toBeVisible()
      expect(orderId).toBeTruthy()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      for (const quoteId of track.quotes) await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteApprovals(track.approvals)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
