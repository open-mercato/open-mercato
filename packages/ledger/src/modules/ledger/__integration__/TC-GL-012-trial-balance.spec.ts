import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCurrencyFixture,
  generateUniqueCurrencyCode,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-012: `GET /api/ledger/reports/trial-balance` (Phase 1 pilot).
 *
 * Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
 * reporting pilot" → Acceptance. Covers: type summaries and analytical rows,
 * opening / period / year-to-date / closing figures, the go-live period
 * refusal (working rule (a)), the fiscal year from the organization's periods
 * (working rule (c)), recovering the whole report from pages without double
 * counting, debits = credits for the whole report and for every period, and
 * the continuation token: a posting, a chart change or an account deletion
 * after page one gives `409 report_changed`; a posting still in flight while
 * a page is read stays invisible and the page stays consistent; posting or
 * creating an account concurrently with page traversal yields either 409 or a
 * consistent report.
 *
 * Postings are seeded through the DB with explicit, increasing sequence
 * numbers (there is no posting route in Phase 1).
 */

type Row = {
  rowKind: 'type' | 'account';
  accountTypeId: string;
  accountTypeNumber: string;
  accountId: string | null;
  accountNumber: string | null;
  parentAccountId: null;
  openingBalance: MoneyInput;
  periodDebit: MoneyInput;
  periodCredit: MoneyInput;
  ytdDebit: MoneyInput;
  ytdCredit: MoneyInput;
  closingBalance: MoneyInput;
};

type Report = {
  periodStart: string;
  periodEnd: string;
  fiscalYearStart: string;
  fiscalYearEnd: string;
  goLiveDate: string;
  currencyId: string;
  reportVersion: string;
  zeroSumCheck: boolean;
  totals: { periodDebit: MoneyInput; periodCredit: MoneyInput; ytdDebit: MoneyInput; ytdCredit: MoneyInput };
  rows: Row[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  error?: string;
};

const YEAR = 2025;

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status()).toBe(201);
  return body?.id as string;
}

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  };
}

const toUnits = ({ amount: value }: MoneyInput): bigint => {
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = value.replace('-', '').split('.');
  const units = BigInt(whole) * BigInt(10000) + BigInt(fraction.padEnd(4, '0'));
  return negative ? -units : units;
};
const sumUnits = (rows: Row[], key: keyof Report['totals'] | 'openingBalance' | 'closingBalance') => rows.reduce((total, row) => total + toUnits(row[key]), BigInt(0));

test.describe('TC-GL-012: trial balance', () => {
  test('reports type summaries and accounts, reconciles to the journal and invalidates stale pages', async ({ request }) => {
    test.setTimeout(180_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let currencyId: string | null = null;
    let headers: Record<string, string> = {};
    let sequence = 900;
    const nextSequence = () => (sequence += 1);

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-012 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-012 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const currencyCode = generateUniqueCurrencyCode();
      const money = (amount: string): MoneyInput => ({ amount, currencyCode });
      currencyId = await createCurrencyFixture(request, token, {
        code: currencyCode, name: 'QA TC-GL-012 Base', organizationId, tenantId, headers,
      });
      const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: currencyId, isBase: true } });
      expect(promote.status()).toBe(200);

      const periodIds: string[] = [];
      for (let month = 1; month <= 12; month += 1) {
        const start = new Date(Date.UTC(YEAR, month - 1, 1)).toISOString().slice(0, 10);
        const end = new Date(Date.UTC(YEAR, month, 0)).toISOString().slice(0, 10);
        periodIds.push(await createFiscalPeriodFixture(request, token, { ...scope, startDate: start, endDate: end }, { headers }));
      }
      const [jan, feb, mar] = periodIds;

      const type = (number: string, name: string, normalBalance: 'DEBIT' | 'CREDIT') =>
        createAccountTypeFixture(request, token, { ...scope, number, name, normalBalance }, { headers });
      const account = (number: string, accountTypeId: string, description: string) =>
        createAccountFixture(request, token, { ...scope, number, accountTypeId, description }, { headers });
      const cashType = await type('101', 'QA cash', 'DEBIT');
      const payablesType = await type('201', 'QA payables', 'CREDIT');
      const expenseType = await type('401', 'QA expenses', 'DEBIT');
      const capitalType = await type('801', 'QA capital', 'CREDIT');
      const cash1 = await account('101-1', cashType, 'QA cash 1');
      const cash2 = await account('101-2', cashType, 'QA cash 2');
      const cash3 = await account('101-3', cashType, 'QA cash 3');
      const payable = await account('201-1', payablesType, 'QA supplier');
      const expense = await account('401-1', expenseType, 'QA materials');
      const capital = await account('801-1', capitalType, 'QA share capital');

      const post = (operationDate: string, lines: Array<{ accountId: string; debit: string; credit: string }>, opts?: Parameters<typeof seedJournalEntryInDb>[1]) =>
        seedJournalEntryInDb({ organizationId: organizationId as string, tenantId: tenantId as string, currencyId: currencyId as string, operationDate, sequenceNumber: nextSequence(), lines }, opts);

      // Go-live: opening balances on 2 January, then ordinary movements.
      await post(`${YEAR}-01-02`, [
        { accountId: cash1, debit: '1000.0000', credit: '0' },
        { accountId: cash2, debit: '500.0000', credit: '0' },
        { accountId: capital, debit: '0', credit: '1500.0000' },
      ]);
      await post(`${YEAR}-02-10`, [
        { accountId: expense, debit: '200.0000', credit: '0' },
        { accountId: cash1, debit: '0', credit: '200.0000' },
      ]);
      await post(`${YEAR}-03-05`, [
        { accountId: cash3, debit: '300.5000', credit: '0' },
        { accountId: payable, debit: '0', credit: '300.5000' },
      ]);
      await post(`${YEAR}-03-31`, [
        { accountId: payable, debit: '100.0000', credit: '0' },
        { accountId: cash2, debit: '0', credit: '100.0000' },
      ]);

      const fetchPage = async (periodId: string, page: number, pageSize: number, reportVersion?: string) => {
        const query = new URLSearchParams({ periodId, page: String(page), pageSize: String(pageSize) });
        if (reportVersion) query.set('reportVersion', reportVersion);
        const response = await apiRequest(request, 'GET', `/api/ledger/reports/trial-balance?${query}`, { token, headers });
        return { status: response.status(), body: ((await readJsonSafe<Report>(response)) ?? {}) as Report };
      };
      const traverse = async (periodId: string, pageSize: number) => {
        const first = await fetchPage(periodId, 1, pageSize);
        if (first.status !== 200) return { status: first.status, rows: [] as Row[], first: first.body };
        const rows = [...first.body.rows];
        for (let page = 2; page <= first.body.totalPages; page += 1) {
          const next = await fetchPage(periodId, page, pageSize, first.body.reportVersion);
          if (next.status !== 200) return { status: next.status, rows, first: first.body };
          expect(next.body.totals).toEqual(first.body.totals);
          rows.push(...next.body.rows);
        }
        return { status: 200, rows, first: first.body };
      };

      // Reports stay disabled until the organization requires Idempotency-Key on account creates.
      const gated = await fetchPage(mar, 1, 3);
      expect(gated.status).toBe(503);
      expect(gated.body.error).toBe('reporting_not_activated');
      expect(gated.body).not.toHaveProperty('rows');
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, idempotencyKeyRequired: true, attestBaseCurrency: true });

      // Working rule (a): the period containing go-live is refused, with no figures.
      const january = await fetchPage(jan, 1, 100);
      expect(january.status).toBe(422);
      expect(january.body.error).toBe('go_live_reporting_unsupported');
      expect(january.body).not.toHaveProperty('rows');

      // March, read three rows at a time: 4 types + 6 accounts over 4 pages.
      const march = await traverse(mar, 3);
      expect(march.status).toBe(200);
      expect(march.first).toMatchObject({
        periodStart: `${YEAR}-03-01`, periodEnd: `${YEAR}-03-31`,
        fiscalYearStart: `${YEAR}-01-01`, fiscalYearEnd: `${YEAR}-12-31`,
        goLiveDate: `${YEAR}-01-02`, currencyId, total: 10, totalPages: 4, zeroSumCheck: true,
        totals: { periodDebit: money('400.5000'), periodCredit: money('400.5000'), ytdDebit: money('2100.5000'), ytdCredit: money('2100.5000') },
      });
      expect(march.rows.map((row) => row.accountNumber ?? row.accountTypeNumber)).toEqual([
        '101', '101-1', '101-2', '101-3', '201', '201-1', '401', '401-1', '801', '801-1',
      ]);
      expect(new Set(march.rows.map((row) => row.accountId ?? `type:${row.accountTypeId}`)).size).toBe(10);
      const byNumber = Object.fromEntries(march.rows.map((row) => [row.accountNumber ?? row.accountTypeNumber, row]));
      expect(byNumber['101-1']).toMatchObject({ openingBalance: money('800.0000'), periodDebit: money('0.0000'), periodCredit: money('0.0000'), ytdDebit: money('1000.0000'), ytdCredit: money('200.0000'), closingBalance: money('800.0000') });
      expect(byNumber['101-2']).toMatchObject({ openingBalance: money('500.0000'), periodCredit: money('100.0000'), ytdDebit: money('500.0000'), ytdCredit: money('100.0000'), closingBalance: money('400.0000') });
      expect(byNumber['101-3']).toMatchObject({ openingBalance: money('0.0000'), periodDebit: money('300.5000'), closingBalance: money('300.5000') });
      expect(byNumber['201-1']).toMatchObject({ openingBalance: money('0.0000'), periodDebit: money('100.0000'), periodCredit: money('300.5000'), closingBalance: money('200.5000') });
      expect(byNumber['401-1']).toMatchObject({ openingBalance: money('200.0000'), closingBalance: money('200.0000'), ytdDebit: money('200.0000') });
      expect(byNumber['801-1']).toMatchObject({ openingBalance: money('1500.0000'), closingBalance: money('1500.0000'), ytdCredit: money('1500.0000') });
      expect(byNumber['101']).toMatchObject({
        rowKind: 'type', accountId: null, parentAccountId: null,
        openingBalance: money('1300.0000'), periodDebit: money('300.5000'), periodCredit: money('100.0000'), closingBalance: money('1500.5000'),
      });

      // Every type row equals the sum of its accounts; account rows reconcile to the journal once.
      const accountRows = march.rows.filter((row) => row.rowKind === 'account');
      for (const typeRow of march.rows.filter((row) => row.rowKind === 'type')) {
        const members = accountRows.filter((row) => row.accountTypeId === typeRow.accountTypeId);
        for (const key of ['periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit', 'openingBalance', 'closingBalance'] as const) {
          expect(toUnits(typeRow[key]), `${typeRow.accountTypeNumber} ${key}`).toBe(sumUnits(members, key));
        }
      }
      expect(sumUnits(accountRows, 'periodDebit')).toBe(toUnits(march.first.totals.periodDebit));
      expect(sumUnits(accountRows, 'ytdCredit')).toBe(toUnits(march.first.totals.ytdCredit));

      // Debits equal credits in the whole report and in every reportable period.
      for (const periodId of periodIds.slice(1)) {
        const report = await traverse(periodId, 4);
        expect(report.status, `period ${periodId}`).toBe(200);
        const rows = report.rows.filter((row) => row.rowKind === 'account');
        expect(sumUnits(rows, 'periodDebit')).toBe(sumUnits(rows, 'periodCredit'));
        expect(sumUnits(rows, 'ytdDebit')).toBe(sumUnits(rows, 'ytdCredit'));
        expect(sumUnits(rows, 'periodDebit')).toBe(toUnits(report.first.totals.periodDebit));
        expect(report.first.totals.periodDebit).toEqual(report.first.totals.periodCredit);
        expect(report.first.totals.ytdDebit).toEqual(report.first.totals.ytdCredit);
        expect(report.first.zeroSumCheck).toBe(true);
        const signed = rows.reduce((total, row) => {
          const closing = toUnits(row.closingBalance);
          const isCredit = ['201', '801'].includes(row.accountNumber?.split('-')[0] ?? '');
          return total + (isCredit ? -closing : closing);
        }, BigInt(0));
        expect(signed, 'closing balances net to zero').toBe(BigInt(0));
      }

      // February: the first eligible period; its opening carries the go-live balances.
      const february = await traverse(feb, 100);
      expect(february.status).toBe(200);
      const febCash1 = february.rows.find((row) => row.accountId === cash1);
      expect(febCash1).toMatchObject({ openingBalance: money('1000.0000'), periodCredit: money('200.0000'), ytdDebit: money('1000.0000'), closingBalance: money('800.0000') });

      // Continuation: malformed or missing tokens.
      const page1 = await fetchPage(mar, 1, 3);
      expect(page1.status).toBe(200);
      expect((await fetchPage(mar, 2, 3)).status, 'page 2 without a version').toBe(400);
      expect((await fetchPage(mar, 2, 3, 'garbage.token')).body.error).toBe('report_changed');
      expect((await fetchPage(mar, 2, 4, page1.body.reportVersion)).status, 'token bound to its page size').toBe(409);
      expect((await fetchPage(feb, 2, 3, page1.body.reportVersion)).status, 'token bound to its period').toBe(409);
      expect((await fetchPage(mar, 2, 3, page1.body.reportVersion)).status, 'unchanged report continues').toBe(200);

      // A posting in flight is invisible to the page being read; once committed, the old token is stale.
      let inFlightPage: { status: number; body: Report } | null = null;
      await post(`${YEAR}-03-20`, [
        { accountId: expense, debit: '10.0000', credit: '0' },
        { accountId: cash1, debit: '0', credit: '10.0000' },
      ], {
        whileOpen: async () => {
          inFlightPage = await fetchPage(mar, 2, 3, page1.body.reportVersion);
        },
      });
      expect(inFlightPage!.status, 'uncommitted posting does not change the snapshot').toBe(200);
      expect(inFlightPage!.body.totals).toEqual(page1.body.totals);
      const afterCommit = await fetchPage(mar, 3, 3, page1.body.reportVersion);
      expect(afterCommit.status).toBe(409);
      expect(afterCommit.body.error).toBe('report_changed');
      expect(afterCommit.body).not.toHaveProperty('rows');
      expect(afterCommit.body).not.toHaveProperty('totals');

      // A posting outside the reported range also invalidates (the token tracks the scope's latest posting).
      // The head moves from 999 to 1000 here: the fingerprint must compare sequence numbers numerically.
      sequence = 998;
      await post(`${YEAR}-08-01`, [
        { accountId: expense, debit: '2.0000', credit: '0' },
        { accountId: cash1, debit: '0', credit: '2.0000' },
      ]);
      const restart = await fetchPage(mar, 1, 3);
      await post(`${YEAR}-09-15`, [
        { accountId: expense, debit: '1.0000', credit: '0' },
        { accountId: cash1, debit: '0', credit: '1.0000' },
      ]);
      expect((await fetchPage(mar, 2, 3, restart.body.reportVersion)).status).toBe(409);

      // A new scope epoch (published after a restore or failover) invalidates outstanding tokens.
      const beforeEpoch = await fetchPage(mar, 1, 3);
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, bumpEpoch: true });
      expect((await fetchPage(mar, 2, 3, beforeEpoch.body.reportVersion)).status).toBe(409);

      // So does a report revision bump (writers that leave no other durable trace).
      const beforeRevision = await fetchPage(mar, 1, 3);
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, bumpReportRevision: true });
      expect((await fetchPage(mar, 2, 3, beforeRevision.body.reportVersion)).status).toBe(409);

      // Switching the cutover flag off disables the reports again.
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, idempotencyKeyRequired: false });
      expect((await fetchPage(mar, 1, 3)).body.error).toBe('reporting_not_activated');
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, idempotencyKeyRequired: true });

      // A report-visible chart change without posting: renaming a displayed type.
      const beforeRename = await fetchPage(mar, 1, 3);
      const rename = await apiRequest(request, 'PUT', '/api/ledger/account-types', { token, headers, data: { id: expenseType, name: 'QA expenses (renamed)' } });
      expect(rename.status()).toBe(200);
      expect((await fetchPage(mar, 2, 3, beforeRename.body.reportVersion)).status).toBe(409);

      // Archiving an empty account included in the report.
      const spare = await account('101-9', cashType, 'QA spare');
      const beforeDelete = await fetchPage(mar, 1, 3);
      expect(beforeDelete.body.total).toBe(11);
      const remove = await apiRequest(request, 'DELETE', `/api/ledger/accounts?id=${spare}`, { token, headers });
      expect(remove.status()).toBe(200);
      expect((await fetchPage(mar, 2, 3, beforeDelete.body.reportVersion)).status).toBe(409);

      // Race: postings committed while pages are being traversed give 409 or a consistent report, never a mix.
      const settled = await traverse(mar, 3);
      expect(settled.status).toBe(200);
      const outcomes: number[] = [];
      for (let round = 0; round < 8; round += 1) {
        const [traversal] = await Promise.all([
          traverse(mar, 1),
          new Promise((resolve) => setTimeout(resolve, 30 + round * 40)).then(() =>
            post(`${YEAR}-03-${String(10 + round).padStart(2, '0')}`, [
              { accountId: expense, debit: '0.0001', credit: '0' },
              { accountId: cash1, debit: '0', credit: '0.0001' },
            ])),
        ]);
        outcomes.push(traversal.status);
        if (traversal.status === 200) {
          const rows = traversal.rows.filter((row) => row.rowKind === 'account');
          expect(traversal.rows).toHaveLength(traversal.first.total);
          expect(sumUnits(rows, 'periodDebit')).toBe(toUnits(traversal.first.totals.periodDebit));
          expect(sumUnits(rows, 'periodCredit')).toBe(toUnits(traversal.first.totals.periodCredit));
          expect(traversal.first.totals.periodDebit).toEqual(traversal.first.totals.periodCredit);
        } else {
          expect(traversal.status).toBe(409);
        }
      }
      test.info().annotations.push({ type: 'race-outcomes', description: outcomes.join(',') });
      expect(outcomes.every((status) => status === 200 || status === 409)).toBe(true);

      // Race: accounts created while pages are being traversed give 409 or a complete report, never a mix of charts.
      const chartOutcomes: number[] = [];
      for (let round = 0; round < 4; round += 1) {
        const [traversal] = await Promise.all([
          traverse(mar, 1),
          new Promise((resolve) => setTimeout(resolve, 30 + round * 60)).then(() =>
            account(`101-${20 + round}`, cashType, `QA chart race ${round}`)),
        ]);
        chartOutcomes.push(traversal.status);
        if (traversal.status === 200) {
          expect(traversal.rows).toHaveLength(traversal.first.total);
          const rowKeys = traversal.rows.map((row) => `${row.rowKind}:${row.rowKind === 'account' ? row.accountId : row.accountTypeId}`);
          expect(new Set(rowKeys).size, 'no row is repeated or taken from another chart').toBe(rowKeys.length);
        } else {
          expect(traversal.status).toBe(409);
        }
      }
      test.info().annotations.push({ type: 'chart-race-outcomes', description: chartOutcomes.join(',') });
      expect(chartOutcomes.every((status) => status === 200 || status === 409)).toBe(true);
    } finally {
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
