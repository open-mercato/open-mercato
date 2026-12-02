import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-SIGP-006: a posting and an edit of the same sales invoice that run at the
 * same time on the real database. The posted-invoice guard takes the invoice
 * posting lock, so an edit that arrives while a posting is in flight waits for
 * it and is then refused (409 INVOICE_POSTED), and an edit that cannot get the
 * lock in time is refused (503 INVOICE_POSTING_IN_PROGRESS) instead of passing
 * unchecked. The interleavings are forced with row locks held by the test, so
 * every run takes the same path.
 */

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;
const POSTING_LOCK_PREFIX = 'sales_invoices_gl_posting:invoice:';

type Scope = { tenantId: string; organizationId: string };

type Fixture = {
  scope: Scope;
  headers: Record<string, string>;
  currencyCode: string;
  fiscalPeriodId: string;
  accountTypeId: string;
  accountIds: string[];
  receivableId: string;
  revenueId: string;
};

function scopedHeaders(scope: Scope): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  };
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
    issueDate: '2035-05-10T00:00:00.000Z',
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

const GROSS_CHANGE = { grandTotalGrossAmount: 300, grandTotalGrossAmountExact: '300.00' };

async function setUp(request: APIRequestContext, token: string, stamp: string): Promise<Fixture> {
  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name: `QA TC-SIGP-006 Tenant ${stamp}` },
  });
  expect(tenantResponse.status()).toBe(201);
  const tenantId = (await readJsonSafe<{ id?: string }>(tenantResponse))?.id as string;
  const organizationId = await createOrganizationFixture(request, token, { name: `QA TC-SIGP-006 Organization ${stamp}`, tenantId });
  const scope = { tenantId, organizationId };
  const headers = scopedHeaders(scope);
  const currencyCode = generateUniqueCurrencyCode();
  const currency = await apiRequest(request, 'POST', '/api/currencies/currencies', {
    token,
    headers,
    data: { ...scope, code: currencyCode, name: `QA TC-SIGP-006 ${currencyCode}`, symbol: null, isBase: true },
  });
  expect(currency.ok(), `base currency: ${currency.status()}`).toBeTruthy();
  const fiscalPeriodId = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2035-05-01', endDate: '2035-05-31' }, { headers });
  const accountTypeId = await createAccountTypeFixture(
    request,
    token,
    { ...scope, number: randomSlug('qa-sigp-006-type'), name: 'QA Type', normalBalance: 'DEBIT' },
    { headers },
  );
  const accountIds: string[] = [];
  for (const label of ['receivable', 'vat', 'revenue']) {
    accountIds.push(await createAccountFixture(request, token, { ...scope, number: randomSlug(`qa-sigp-006-${label}`), accountTypeId }, { headers }));
  }
  const [receivableId, vatId, revenueId] = accountIds;
  const settings = await apiRequest(request, 'PUT', '/api/sales_invoices_gl_posting/settings', {
    token,
    headers,
    data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: null },
  });
  expect(settings.status()).toBe(200);
  return { scope, headers, currencyCode, fiscalPeriodId, accountTypeId, accountIds, receivableId, revenueId };
}

async function tearDown(request: APIRequestContext, token: string, fixture: Fixture | null) {
  if (!fixture) return;
  const { tenantId, organizationId } = fixture.scope;
  await withClient(async (client) => {
    await client.query('delete from sales_invoice_line_revenue_accounts where tenant_id = $1', [tenantId]);
    await client.query('delete from sales_invoice_gl_postings where tenant_id = $1', [tenantId]);
    await client.query('delete from sales_invoice_lines where tenant_id = $1', [tenantId]);
    await client.query('delete from sales_invoices where tenant_id = $1', [tenantId]);
    await client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['sales_invoices_gl_posting', tenantId]);
  });
  for (const accountId of fixture.accountIds) {
    await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers: fixture.headers });
  }
  await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', fixture.accountTypeId, { headers: fixture.headers });
  await deleteOrganizationIfExists(request, token, organizationId);
  await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
}

async function createInvoice(request: APIRequestContext, token: string, fixture: Fixture, label: string) {
  const created = await apiRequest(request, 'POST', '/api/sales/invoices', {
    token,
    headers: fixture.headers,
    data: invoiceBody(fixture.currencyCode, `QA/SIGP/006/${label}/${randomUUID().slice(0, 8)}`),
  });
  expect(created.status()).toBe(201);
  const invoiceId = (await readJsonSafe<{ invoiceId?: string }>(created))?.invoiceId as string;
  const lineIds = await withClient(async (client) =>
    (await client.query<{ id: string }>('select id from sales_invoice_lines where invoice_id = $1 order by line_number asc, id asc', [invoiceId])).rows.map(
      (row) => row.id,
    ),
  );
  return { invoiceId, lineIds };
}

async function waitForLockWaiter(tableName: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const waiting = await withClient(async (client) =>
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query ilike $1 and pid <> pg_backend_pid()`,
          [`%${tableName}%`],
        )
      ).rows[0]?.n ?? 0,
    );
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`[internal] no request started waiting on a row lock of ${tableName}`);
}

async function postedState(invoiceId: string) {
  return withClient(async (client) => {
    const invoice = (
      await client.query<{ gross: string }>('select grand_total_gross_amount::text as gross from sales_invoices where id = $1', [invoiceId])
    ).rows[0];
    const posting = (
      await client.query<{ journal_entry_id: string }>('select journal_entry_id from sales_invoice_gl_postings where sales_invoice_id = $1', [invoiceId])
    ).rows[0];
    const debit = posting
      ? (
          await client.query<{ debit: string }>(
            'select coalesce(sum(debit), 0)::text as debit from journal_entry_lines where journal_entry_id = $1',
            [posting.journal_entry_id],
          )
        ).rows[0]?.debit
      : null;
    return { gross: invoice?.gross ?? null, posted: Boolean(posting), journalDebit: debit };
  });
}

function sameAmount(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return Number(left) === Number(right);
}

test.describe('TC-SIGP-006: posting and editing the same sales invoice at the same time', () => {
  test.setTimeout(120_000);

  test('an edit that arrives while the posting is in flight waits for it and is refused', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin');
    let fixture: Fixture | null = null;
    try {
      fixture = await setUp(request, token, randomUUID());
      const { invoiceId, lineIds } = await createInvoice(request, token, fixture, 'A');
      const headers = fixture.headers;

      await withClient(async (blocker: IntegrationDbClient) => {
        await blocker.query('begin');
        await blocker.query('select id from fiscal_periods where id = $1 for update', [fixture!.fiscalPeriodId]);

        const postPromise = apiRequest(request, 'POST', `/api/sales_invoices_gl_posting/postings/${invoiceId}/post`, {
          token,
          headers,
          data: { lineAccounts: lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: fixture!.revenueId })) },
        });
        await waitForLockWaiter('fiscal_periods');

        let editSettled = false;
        const editPromise = apiRequest(request, 'PUT', '/api/sales/invoices', {
          token,
          headers,
          data: { id: invoiceId, ...GROSS_CHANGE },
        }).finally(() => {
          editSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(editSettled, 'the edit waits while the posting holds the invoice posting lock').toBe(false);

        await blocker.query('commit');
        const posted = await postPromise;
        expect(posted.status(), `post: ${JSON.stringify(await readJsonSafe(posted))}`).toBe(200);
        const edit = await editPromise;
        expect(edit.status(), `edit: ${JSON.stringify(await readJsonSafe(edit))}`).toBe(409);
        expect(await readJsonSafe<{ code?: string; fields?: string[] }>(edit)).toMatchObject({
          code: 'INVOICE_POSTED',
          fields: ['grandTotalGrossAmount'],
        });
      });

      const state = await postedState(invoiceId);
      expect(state.posted).toBe(true);
      expect(sameAmount(state.gross, '246')).toBe(true);
      expect(sameAmount(state.journalDebit, state.gross), 'the posted entry matches the stored invoice').toBe(true);
    } finally {
      await tearDown(request, token, fixture);
    }
  });

  test('an edit that cannot get the posting lock in time is refused with 503, not let through', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin');
    let fixture: Fixture | null = null;
    try {
      fixture = await setUp(request, token, randomUUID());
      const { invoiceId } = await createInvoice(request, token, fixture, 'B');
      const headers = fixture.headers;

      await withClient(async (holder: IntegrationDbClient) => {
        await holder.query('begin');
        await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${POSTING_LOCK_PREFIX}${invoiceId}`]);
        const edit = await apiRequest(request, 'PUT', '/api/sales/invoices', {
          token,
          headers,
          data: { id: invoiceId, dueDate: '2035-06-10T00:00:00.000Z' },
        });
        expect(edit.status(), `edit under a held lock: ${JSON.stringify(await readJsonSafe(edit))}`).toBe(503);
        expect(await readJsonSafe<{ code?: string }>(edit)).toMatchObject({ code: 'INVOICE_POSTING_IN_PROGRESS' });
        await holder.query('commit');
      });

      const retry = await apiRequest(request, 'PUT', '/api/sales/invoices', {
        token,
        headers,
        data: { id: invoiceId, dueDate: '2035-06-10T00:00:00.000Z' },
      });
      expect(retry.status(), 'the same edit passes once the lock is free').toBe(200);
    } finally {
      await tearDown(request, token, fixture);
    }
  });

  test('an edit checked before the posting and written after it does not change the posted invoice silently', async ({ request }) => {
    test.fail(
      true,
      'Known gap of the lock-in-guard design: the guard check and the sales write are separate steps, and command interceptors run outside the sales transaction. ' +
        'An edit whose check passes before the posting and whose write commits after it changes a posted invoice. Closing it needs the check inside the sales write ' +
        '(see ar-3-isolation-plan.md). Remove this marker once it is closed.',
    );
    const token = await getAuthToken(request, 'superadmin');
    let fixture: Fixture | null = null;
    try {
      fixture = await setUp(request, token, randomUUID());
      const { invoiceId, lineIds } = await createInvoice(request, token, fixture, 'C');
      const headers = fixture.headers;

      await withClient(async (blocker: IntegrationDbClient) => {
        await blocker.query('begin');
        await blocker.query('select id from sales_invoices where id = $1 for update', [invoiceId]);

        const editPromise = apiRequest(request, 'PUT', '/api/sales/invoices', {
          token,
          headers,
          data: { id: invoiceId, ...GROSS_CHANGE },
        });
        await waitForLockWaiter('sales_invoices');

        const posted = await apiRequest(request, 'POST', `/api/sales_invoices_gl_posting/postings/${invoiceId}/post`, {
          token,
          headers,
          data: { lineAccounts: lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: fixture!.revenueId })) },
        });
        await blocker.query('commit');
        const edit = await editPromise;
        const postedOk = posted.status() === 200;
        const editOk = edit.status() === 200;
        expect(postedOk && editOk, `post ${posted.status()}, edit ${edit.status()}: one of them must be refused or the posting must see the edit`).toBe(false);
      });

      const state = await postedState(invoiceId);
      if (state.posted) {
        expect(sameAmount(state.journalDebit, state.gross), 'the posted entry matches the stored invoice').toBe(true);
      }
    } finally {
      await tearDown(request, token, fixture);
    }
  });
});
