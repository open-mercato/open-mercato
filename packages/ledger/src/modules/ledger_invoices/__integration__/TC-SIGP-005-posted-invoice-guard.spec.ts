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
import { expectOperation, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness';

export const integrationMeta = { dependsOnModules: ['audit_logs'] };

/**
 * TC-SIGP-005: once a sales invoice is posted, the module's command
 * interceptor answers 409 INVOICE_POSTED to a change of a posting amount, the
 * currency or the issue date, to a delete and to the undo of the create, and
 * lets a due-date change through. An unposted invoice stays editable.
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
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return (await readJsonSafe<{ id?: string }>(response))?.id as string;
}

function invoiceBody(currencyCode: string, invoiceNumber: string) {
  const line = (name: string) => ({
    name,
    kind: 'product',
    quantity: 1,
    currencyCode,
    taxRate: 23,
    taxAmount: 23,
    taxAmountExact: '23.00',
    totalNetAmount: 100,
    totalNetAmountExact: '100.00',
    totalGrossAmount: 123,
    totalGrossAmountExact: '123.00',
  });
  return {
    invoiceNumber,
    issueDate: '2035-03-10T00:00:00.000Z',
    currencyCode,
    lines: [line('QA product A'), line('QA product B')],
    subtotalNetAmountExact: '200.00',
    subtotalNetAmount: 200,
    taxTotalAmountExact: '46.00',
    taxTotalAmount: 46,
    grandTotalNetAmountExact: '200.00',
    grandTotalNetAmount: 200,
    grandTotalGrossAmountExact: '246.00',
    grandTotalGrossAmount: 246,
  };
}

test.describe('TC-SIGP-005: a posted sales invoice cannot be changed', () => {
  test('refuses posting-relevant changes, delete and undo, allows the due date', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let accountTypeId: string | null = null;
    const accountIds: string[] = [];
    let headers: Record<string, string> | undefined;

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-005 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-005 Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const code = generateUniqueCurrencyCode();
      const currency = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token: superadminToken,
        headers,
        data: { ...scope, code, name: `QA TC-SIGP-005 ${code}`, symbol: null, isBase: true },
      });
      expect(currency.ok(), `base currency: ${currency.status()}`).toBeTruthy();
      await createFiscalPeriodFixture(request, superadminToken, { ...scope, startDate: '2035-03-01', endDate: '2035-03-31' }, { headers });
      accountTypeId = await createAccountTypeFixture(
        request,
        superadminToken,
        { ...scope, number: randomSlug('qa-sigp-004-type'), name: 'QA Type', normalBalance: 'DEBIT' },
        { headers },
      );
      for (const label of ['receivable', 'vat', 'revenue']) {
        accountIds.push(
          await createAccountFixture(request, superadminToken, { ...scope, number: randomSlug(`qa-sigp-004-${label}`), accountTypeId }, { headers }),
        );
      }
      const [receivableId, vatId, revenueId] = accountIds;
      const settings = await apiRequest(request, 'PUT', '/api/ledger_invoices/settings', {
        token: superadminToken,
        headers,
        data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: null },
      });
      expect(settings.status()).toBe(200);

      const created = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token: superadminToken,
        headers,
        data: invoiceBody(code, `QA/SIGP/004/${stamp.slice(0, 8)}`),
      });
      expect(created.status()).toBe(201);
      const createOperation = undoTestsDisabled() ? null : expectOperation(created, 'create invoice');
      const invoiceId = (await readJsonSafe<{ invoiceId?: string }>(created))?.invoiceId as string;

      const unposted = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token: superadminToken,
        headers,
        data: invoiceBody(code, `QA/SIGP/004/U/${stamp.slice(0, 8)}`),
      });
      const unpostedId = (await readJsonSafe<{ invoiceId?: string }>(unposted))?.invoiceId as string;

      const lineIds = await withClient(async (client) =>
        (await client.query<{ id: string }>('select id from sales_invoice_lines where invoice_id = $1 order by line_number asc, id asc', [invoiceId])).rows.map((row) => row.id),
      );
      const posted = await apiRequest(request, 'POST', `/api/ledger_invoices/postings/${invoiceId}/post`, {
        token: superadminToken,
        headers,
        data: { lineAccounts: lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: revenueId })) },
      });
      expect(posted.status(), `post: ${JSON.stringify(await readJsonSafe(posted))}`).toBe(200);

      const isDeleted = async (id: string) =>
        withClient(async (client) =>
          (await client.query<{ deleted: boolean }>('select deleted_at is not null as deleted from sales_invoices where id = $1', [id])).rows[0]?.deleted,
        );

      if (createOperation) {
        const undo = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
          token: superadminToken,
          headers,
          data: { undoToken: createOperation.undoToken },
        });
        expect(undo.status(), `undo of the create: ${JSON.stringify(await readJsonSafe(undo))}`).toBe(409);
        expect(await readJsonSafe<{ code?: string }>(undo)).toMatchObject({ code: 'INVOICE_POSTED' });
        expect(await isDeleted(invoiceId), 'the posted invoice survives the refused undo').toBe(false);
      }

      const update = (data: Record<string, unknown>) =>
        apiRequest(request, 'PUT', '/api/sales/invoices', { token: superadminToken, headers, data: { id: invoiceId, ...data } });

      for (const change of [
        { grandTotalGrossAmount: 300, grandTotalGrossAmountExact: '300.00' },
        { currencyCode: 'EUR' },
        { issueDate: '2035-03-11T00:00:00.000Z' },
      ]) {
        const refused = await update(change);
        expect(refused.status(), `change ${JSON.stringify(change)}`).toBe(409);
        expect(await readJsonSafe<{ code?: string }>(refused)).toMatchObject({ code: 'INVOICE_POSTED' });
      }

      const dueDate = await update({ dueDate: '2035-04-10T00:00:00.000Z' });
      expect(dueDate.status(), `due date: ${JSON.stringify(await readJsonSafe(dueDate))}`).toBe(200);

      const deleted = await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token: superadminToken, headers });
      expect(deleted.status(), `delete with query.id: ${JSON.stringify(await readJsonSafe(deleted))}`).toBe(409);
      expect(await readJsonSafe<{ code?: string }>(deleted)).toMatchObject({ code: 'INVOICE_POSTED' });
      expect(await isDeleted(invoiceId), 'the posted invoice survives the refused delete').toBe(false);

      const freeChange = await apiRequest(request, 'PUT', '/api/sales/invoices', {
        token: superadminToken,
        headers,
        data: { id: unpostedId, grandTotalGrossAmount: 300, grandTotalGrossAmountExact: '300.00' },
      });
      expect(freeChange.status(), 'an unposted invoice stays editable').toBe(200);
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from sales_invoice_line_revenue_accounts where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoice_gl_postings where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoice_lines where tenant_id = $1', [tenantId]);
          await client.query('delete from sales_invoices where tenant_id = $1', [tenantId]);
          await client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['ledger_invoices', tenantId]);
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
