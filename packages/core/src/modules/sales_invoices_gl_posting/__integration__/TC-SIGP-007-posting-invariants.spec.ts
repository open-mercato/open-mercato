import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-SIGP-007: posting invariants on a real database. After N postings the
 * receivable account balance equals the sum of the invoices' gross totals
 * (Invariant 2). A failure while writing the posting rows rolls back the
 * journal entry too and leaves the ledger sequence without a gap. Two
 * simultaneous posts of one invoice create one journal entry and answer one
 * 200 and one 409, never a 500.
 */

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  };
}

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return body?.id as string;
}

async function createCurrency(
  request: APIRequestContext,
  token: string,
  scope: { tenantId: string; organizationId: string },
  headers: Record<string, string>,
  isBase: boolean,
): Promise<{ id: string; code: string }> {
  const code = generateUniqueCurrencyCode();
  const response = await apiRequest(request, 'POST', '/api/currencies/currencies', {
    token,
    headers,
    data: { ...scope, code, name: `QA TC-SIGP-007 ${code}`, symbol: null, isBase },
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.ok(), `Failed to create currency ${code}: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return { id: body?.id as string, code };
}

async function createInvoice(
  request: APIRequestContext,
  token: string,
  headers: Record<string, string>,
  input: { currencyCode: string; issueDate: string; invoiceNumber: string },
): Promise<{ id: string; lineIds: string[] }> {
  const line = (name: string) => ({
    name,
    kind: 'product',
    quantity: 1,
    currencyCode: input.currencyCode,
    unitPriceNet: 100,
    unitPriceNetExact: '100.00',
    taxRate: 23,
    taxAmount: 23,
    taxAmountExact: '23.00',
    totalNetAmount: 100,
    totalNetAmountExact: '100.00',
    totalGrossAmount: 123,
    totalGrossAmountExact: '123.00',
  });
  const response = await apiRequest(request, 'POST', '/api/sales/invoices', {
    token,
    headers,
    data: {
      invoiceNumber: input.invoiceNumber,
      issueDate: input.issueDate,
      currencyCode: input.currencyCode,
      lines: [line('QA product A'), line('QA product B')],
      subtotalNetAmountExact: '200.00',
      subtotalNetAmount: 200,
      taxTotalAmountExact: '46.00',
      taxTotalAmount: 46,
      grandTotalNetAmountExact: '200.00',
      grandTotalNetAmount: 200,
      grandTotalGrossAmountExact: '246.00',
      grandTotalGrossAmount: 246,
    },
  });
  const body = await readJsonSafe<{ invoiceId?: string }>(response);
  expect(response.status(), `Failed to create invoice: ${response.status()} ${JSON.stringify(body)}`).toBe(201);
  const id = body?.invoiceId as string;
  const lineIds = await withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from sales_invoice_lines where invoice_id = $1 order by line_number asc, id asc',
      [id],
    );
    return result.rows.map((row) => row.id);
  });
  return { id, lineIds };
}

test.describe('TC-SIGP-007: posting invariants on a real database', () => {
  test('keeps the receivable balance, rolls back atomically and lets one of two simultaneous posts win', async ({ request }) => {
    test.setTimeout(180_000);
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    const accountIds: string[] = [];
    let accountTypeId: string | null = null;
    let headers: Record<string, string> | undefined;

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-007 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-007 Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const base = await createCurrency(request, superadminToken, scope, headers, true);
      await createFiscalPeriodFixture(request, superadminToken, { ...scope, startDate: '2035-03-01', endDate: '2035-03-31' }, { headers });
      accountTypeId = await createAccountTypeFixture(
        request,
        superadminToken,
        { ...scope, number: randomSlug('qa-sigp-007-type'), name: 'QA Type', normalBalance: 'DEBIT' },
        { headers },
      );
      for (const label of ['receivable', 'vat', 'revenue']) {
        accountIds.push(
          await createAccountFixture(
            request,
            superadminToken,
            { ...scope, number: randomSlug(`qa-sigp-007-${label}`), accountTypeId },
            { headers },
          ),
        );
      }
      const [receivableId, vatId, revenueId] = accountIds;
      const settingsResponse = await apiRequest(request, 'PUT', '/api/sales_invoices_gl_posting/settings', {
        token: superadminToken,
        headers,
        data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: null },
      });
      expect(settingsResponse.status(), 'PUT settings').toBe(200);

      const post = (invoice: { id: string; lineIds: string[] }) =>
        apiRequest(request, 'POST', `/api/sales_invoices_gl_posting/postings/${invoice.id}/post`, {
          token: superadminToken,
          headers,
          data: { lineAccounts: invoice.lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: revenueId })) },
        });
      const newInvoice = (suffix: string, day: string) =>
        createInvoice(request, superadminToken, headers as Record<string, string>, {
          currencyCode: base.code,
          issueDate: `2035-03-${day}T00:00:00.000Z`,
          invoiceNumber: `QA/SIGP/007/${suffix}/${stamp.slice(0, 8)}`,
        });
      const receivableBalance = () =>
        withClient(async (client) =>
          (
            await client.query<{ balance: string }>(
              'select coalesce(sum(debit - credit), 0)::numeric(18,4)::text as balance from journal_entry_lines where account_id = $1',
              [receivableId],
            )
          ).rows[0].balance,
        );
      const lastSequence = () =>
        withClient(async (client) =>
          Number(
            (
              await client.query<{ n: string | null }>(
                'select max(sequence_number)::text as n from journal_entries where tenant_id = $1 and organization_id = $2',
                [tenantId, organizationId],
              )
            ).rows[0].n ?? 0,
          ),
        );

      const invoices = [];
      for (let index = 0; index < 5; index += 1) {
        invoices.push(await newInvoice(`N${index}`, String(10 + index)));
      }
      for (const invoice of invoices) {
        const response = await post(invoice);
        expect(response.status(), `post ${invoice.id}: ${JSON.stringify(await readJsonSafe(response))}`).toBe(200);
      }
      expect(await receivableBalance(), 'Invariant 2: the receivable balance equals the sum of gross totals').toBe('1230.0000');

      const sequenceBefore = await lastSequence();
      const broken = await newInvoice('ATOMIC', '20');
      await withClient((client) =>
        client.query(
          'insert into sales_invoice_line_revenue_accounts (organization_id, tenant_id, sales_invoice_line_id, account_id, created_at) values ($1, $2, $3, $4, now())',
          [organizationId, tenantId, broken.lineIds[1], revenueId],
        ),
      );
      const failed = await post(broken);
      // Deliberately injected failure (revenue row inserted up front); the status is not part of the contract, the database and sequence assertions below are.
      expect(failed.status(), 'a failure while writing the posting rows is not a success').toBeGreaterThanOrEqual(400);
      const leftovers = await withClient(async (client) => ({
        entries: (await client.query('select count(*)::int as n from journal_entries where reference_id = $1', [broken.id])).rows[0].n as number,
        postings: (await client.query('select count(*)::int as n from sales_invoice_gl_postings where sales_invoice_id = $1', [broken.id])).rows[0].n as number,
        revenueRows: (
          await client.query('select count(*)::int as n from sales_invoice_line_revenue_accounts where sales_invoice_line_id = any($1::uuid[])', [broken.lineIds])
        ).rows[0].n as number,
      }));
      expect(leftovers, 'the journal entry and the posting rows roll back together').toEqual({ entries: 0, postings: 0, revenueRows: 1 });
      expect(await receivableBalance()).toBe('1230.0000');

      const next = await newInvoice('NEXT', '21');
      const nextResponse = await post(next);
      expect(nextResponse.status(), `post after the rollback: ${JSON.stringify(await readJsonSafe(nextResponse))}`).toBe(200);
      expect(await lastSequence(), 'the rolled-back posting leaves no gap in the ledger sequence').toBe(sequenceBefore + 1);

      const raced = await newInvoice('RACE', '22');
      const [first, second] = await Promise.all([post(raced), post(raced)]);
      const statuses = [first.status(), second.status()].sort();
      expect(statuses, 'two simultaneous posts: one 200 and one 409').toEqual([200, 409]);
      const loser = first.status() === 409 ? first : second;
      expect(await readJsonSafe<{ code?: string }>(loser)).toMatchObject({ code: 'ALREADY_POSTED' });
      const racedEntries = await withClient((client) =>
        client.query('select count(*)::int as n from journal_entries where reference_id = $1', [raced.id]),
      );
      expect(racedEntries.rows[0].n, 'one journal entry for the raced invoice').toBe(1);
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from sales_invoice_line_revenue_accounts where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoice_gl_postings where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoice_lines where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoices where tenant_id = $1', [tenantId]);
          await client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['sales_invoices_gl_posting', tenantId]);
        });
      }
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', accountId, { headers });
      }
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeId, { headers });
      await deleteOrganizationIfExists(request, superadminToken, organizationId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId);
    }
  });
});
