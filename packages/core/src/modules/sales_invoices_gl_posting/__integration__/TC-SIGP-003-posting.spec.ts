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
 * TC-SIGP-003: `POST /api/sales_invoices_gl_posting/postings/:salesInvoiceId/post`
 * posts a base-currency sales invoice as one balanced journal entry, records
 * the posting, refuses a second posting with 409, refuses with 422 while
 * posting is disabled, passes the ledger's 422 through for a locked fiscal
 * period and refuses a foreign-currency invoice with 422 EXCHANGE_RATE_MISSING.
 * `GET …/postings/:salesInvoiceId` returns the record or 404.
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
    data: { ...scope, code, name: `QA TC-SIGP-003 ${code}`, symbol: null, isBase },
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

test.describe('TC-SIGP-003: posting a sales invoice to the General Ledger', () => {
  test('posts once, records it, and refuses disabled posting, a locked period and a foreign currency', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    const accountIds: string[] = [];
    let accountTypeId: string | null = null;
    let headers: Record<string, string> | undefined;

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-003 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-003 Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const base = await createCurrency(request, superadminToken, scope, headers, true);
      const foreign = await createCurrency(request, superadminToken, scope, headers, false);
      const periodId = await createFiscalPeriodFixture(
        request,
        superadminToken,
        { ...scope, startDate: '2034-01-01', endDate: '2034-01-31' },
        { headers },
      );
      await createFiscalPeriodFixture(request, superadminToken, { ...scope, startDate: '2034-02-01', endDate: '2034-02-28' }, { headers });
      accountTypeId = await createAccountTypeFixture(
        request,
        superadminToken,
        { ...scope, number: randomSlug('qa-sigp-003-type'), name: 'QA Type', normalBalance: 'DEBIT' },
        { headers },
      );
      for (const label of ['receivable', 'vat', 'revenue']) {
        accountIds.push(
          await createAccountFixture(
            request,
            superadminToken,
            { ...scope, number: randomSlug(`qa-sigp-003-${label}`), accountTypeId },
            { headers },
          ),
        );
      }
      const [receivableId, vatId, revenueId] = accountIds;

      const settings = async (postingEnabled: boolean, updatedAt: string | null) => {
        const response = await apiRequest(request, 'PUT', '/api/sales_invoices_gl_posting/settings', {
          token: superadminToken,
          headers,
          data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled, updatedAt },
        });
        const body = await readJsonSafe<{ updatedAt?: string }>(response);
        expect(response.status(), `PUT settings: ${JSON.stringify(body)}`).toBe(200);
        return body?.updatedAt ?? null;
      };
      const post = (invoice: { id: string; lineIds: string[] }, operationDate?: string) =>
        apiRequest(request, 'POST', `/api/sales_invoices_gl_posting/postings/${invoice.id}/post`, {
          token: superadminToken,
          headers,
          data: {
            lineAccounts: invoice.lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: revenueId })),
            ...(operationDate ? { operationDate } : {}),
          },
        });
      const entryDates = (journalEntryId: string | undefined) =>
        withClient(async (client) =>
          (
            await client.query<{ operation_date: string; document_date: string }>(
              "select to_char(operation_date, 'YYYY-MM-DD') as operation_date, to_char(document_date, 'YYYY-MM-DD') as document_date from journal_entries where id = $1",
              [journalEntryId],
            )
          ).rows[0],
        );

      const disabledVersion = await settings(false, null);
      const invoice = await createInvoice(request, superadminToken, headers, {
        currencyCode: base.code,
        issueDate: '2034-01-15T00:00:00.000Z',
        invoiceNumber: `QA/SIGP/003/${stamp.slice(0, 8)}`,
      });

      const disabled = await post(invoice);
      expect(disabled.status()).toBe(422);
      expect(await readJsonSafe<{ code?: string }>(disabled)).toMatchObject({ code: 'POSTING_DISABLED' });
      await settings(true, disabledVersion);

      const notPosted = await apiRequest(request, 'GET', `/api/sales_invoices_gl_posting/postings/${invoice.id}`, { token: superadminToken, headers });
      expect(notPosted.status()).toBe(404);

      const posted = await post(invoice);
      const postedBody = await readJsonSafe<{ salesInvoiceId?: string; journalEntryId?: string; postedAt?: string }>(posted);
      expect(posted.status(), `First POST: ${JSON.stringify(postedBody)}`).toBe(200);
      expect(postedBody?.salesInvoiceId).toBe(invoice.id);
      expect(postedBody).toMatchObject({ operationDate: '2034-01-15' });
      expect(await entryDates(postedBody?.journalEntryId), 'an issue date at midnight UTC posts on that day').toEqual({
        operation_date: '2034-01-15',
        document_date: '2034-01-15',
      });

      const entry = await withClient(async (client) => {
        const header = await client.query(
          'select document_type, document_number, reference_type, reference_id, sequence_number from journal_entries where id = $1',
          [postedBody?.journalEntryId],
        );
        const totals = await client.query(
          'select count(*)::int as lines, sum(debit) = sum(credit) as balanced, sum(debit)::text as debit from journal_entry_lines where journal_entry_id = $1',
          [postedBody?.journalEntryId],
        );
        const revenueRows = await client.query('select count(*)::int as n from sales_invoice_line_revenue_accounts where sales_invoice_line_id = any($1::uuid[])', [invoice.lineIds]);
        return { header: header.rows[0], totals: totals.rows[0], revenueRows: revenueRows.rows[0].n as number };
      });
      expect(entry.header).toMatchObject({
        document_type: 'external_own',
        document_number: `QA/SIGP/003/${stamp.slice(0, 8)}`,
        reference_type: 'sales:sales_invoice',
        reference_id: invoice.id,
      });
      expect(entry.totals).toMatchObject({ lines: 4, balanced: true });
      expect(entry.revenueRows).toBe(2);

      const record = await apiRequest(request, 'GET', `/api/sales_invoices_gl_posting/postings/${invoice.id}`, { token: superadminToken, headers });
      expect(record.status()).toBe(200);
      expect(await readJsonSafe(record)).toMatchObject({ salesInvoiceId: invoice.id, journalEntryId: postedBody?.journalEntryId });

      const again = await post(invoice);
      expect(again.status()).toBe(409);
      expect(await readJsonSafe<{ code?: string }>(again)).toMatchObject({ code: 'ALREADY_POSTED' });

      const warsawMidnight = await createInvoice(request, superadminToken, headers, {
        currencyCode: base.code,
        issueDate: '2034-01-16T00:00:00+01:00',
        invoiceNumber: `QA/SIGP/003/D/${stamp.slice(0, 8)}`,
      });
      const ambiguous = await post(warsawMidnight);
      expect(ambiguous.status(), 'an issue moment that is not midnight UTC needs an explicit day').toBe(422);
      expect(await readJsonSafe<{ code?: string }>(ambiguous)).toMatchObject({ code: 'OPERATION_DATE_REQUIRED' });
      const ambiguousRows = await withClient((client) =>
        client.query('select count(*)::int as n from journal_entries where reference_id = $1', [warsawMidnight.id]),
      );
      expect(ambiguousRows.rows[0].n).toBe(0);
      const explicit = await post(warsawMidnight, '2034-01-16');
      const explicitBody = await readJsonSafe<{ journalEntryId?: string; operationDate?: string }>(explicit);
      expect(explicit.status(), `explicit day: ${JSON.stringify(explicitBody)}`).toBe(200);
      expect(explicitBody?.operationDate).toBe('2034-01-16');
      expect(await entryDates(explicitBody?.journalEntryId), 'the explicit day is both operation and document date').toEqual({
        operation_date: '2034-01-16',
        document_date: '2034-01-16',
      });

      const lockResponse = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${periodId}/lock`, { token: superadminToken, headers });
      expect(lockResponse.ok(), `lock period: ${lockResponse.status()}`).toBeTruthy();
      const lockedInvoice = await createInvoice(request, superadminToken, headers, {
        currencyCode: base.code,
        issueDate: '2034-01-20T00:00:00.000Z',
        invoiceNumber: `QA/SIGP/003/L/${stamp.slice(0, 8)}`,
      });
      const locked = await post(lockedInvoice);
      expect(locked.status()).toBe(422);
      const lockedRows = await withClient((client) =>
        client.query('select count(*)::int as n from sales_invoice_gl_postings where sales_invoice_id = $1', [lockedInvoice.id]),
      );
      expect(lockedRows.rows[0].n).toBe(0);

      const foreignInvoice = await createInvoice(request, superadminToken, headers, {
        currencyCode: foreign.code,
        issueDate: '2034-02-10T00:00:00.000Z',
        invoiceNumber: `QA/SIGP/003/F/${stamp.slice(0, 8)}`,
      });
      const foreignResponse = await post(foreignInvoice);
      expect(foreignResponse.status()).toBe(422);
      expect(await readJsonSafe<{ code?: string }>(foreignResponse)).toMatchObject({ code: 'EXCHANGE_RATE_MISSING' });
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
