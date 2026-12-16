import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createCurrencyFixture, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

export const integrationMeta = { dependsOnModules: ['currencies', 'ledger', 'audit_logs'] };

/**
 * TC-CUR-022: the base currency cannot change once the organization has ledger
 * postings — on every write path (PUT promotion, POST create with isBase, undo,
 * redo, CLI seed), not just in the UI.
 *
 * Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
 * reporting pilot" → "Currency and pagination". Before the first posting every
 * path may change the base. After it every path is refused with 409
 * `base_currency_locked` and the base stays put; a refused change still
 * invalidates outstanding trial-balance page tokens (409 `report_changed`) and
 * the original base keeps working on a fresh page one. A base changed past the
 * fence (direct SQL) makes both reports withhold figures
 * (422 `accounting_policy_unavailable`). Non-base currency edits and an
 * untouched second organization are unaffected.
 */

type Operation = { id: string; undoToken: string };
type Body = { error?: string; code?: string; reportVersion?: string; currencyId?: string; balance?: MoneyInput };

const appDir = path.resolve(process.cwd(), 'apps/mercato');

function readOperation(res: APIResponse): Operation {
  const header = res.headers()['x-om-operation'] ?? '';
  const encoded = header.startsWith('omop:') ? header.slice('omop:'.length) : header;
  const payload = JSON.parse(decodeURIComponent(encoded)) as { id?: string; undoToken?: string };
  return { id: payload.id as string, undoToken: payload.undoToken as string };
}

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  expect(response.status()).toBe(201);
  return ((await readJsonSafe<{ id?: string }>(response))?.id) as string;
}

function runCli(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync('yarn', ['mercato', ...args], { cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

test.describe('TC-CUR-022: base currency fenced by ledger postings', () => {
  test('every base-change path is allowed before the first posting and refused after it', async ({ request }) => {
    test.setTimeout(240_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let otherOrganizationId: string | null = null;

    try {
      tenantId = await createTenant(request, token, `QA TC-CUR-022 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-CUR-022 Organization ${stamp}`, tenantId });
      otherOrganizationId = await createOrganizationFixture(request, token, { name: `QA TC-CUR-022 Other ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      const headers = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}` };
      const otherHeaders = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(otherOrganizationId)}` };

      const currency = (name: string, requestHeaders = headers, organization = organizationId as string) =>
        createCurrencyFixture(request, token, { code: generateUniqueCurrencyCode(), name, organizationId: organization, tenantId: tenantId as string, headers: requestHeaders });
      const promote = (id: string, requestHeaders = headers) =>
        apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers: requestHeaders, data: { id, isBase: true } });
      const undo = (undoToken: string) => apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', { token, headers, data: { undoToken } });
      const redo = (logId: string) => apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/redo', { token, headers, data: { logId } });
      const liveBases = async (organization = organizationId as string) => withClient(async (client) => {
        const result = await client.query<{ id: string }>(
          'select id from currencies where tenant_id = $1 and organization_id = $2 and is_base = true and deleted_at is null order by id',
          [tenantId, organization],
        );
        return result.rows.map((row) => row.id);
      });
      const expectLocked = async (response: APIResponse, label: string) => {
        expect(response.status(), label).toBe(409);
        const body = (await readJsonSafe<Body>(response)) ?? {};
        expect(body.code, label).toBe('base_currency_locked');
        expect(typeof body.error, `${label}: localized message`).toBe('string');
      };

      const currencyCode = generateUniqueCurrencyCode();
      const baseA = await createCurrencyFixture(request, token, { code: currencyCode, name: 'QA base A', ...scope, headers });
      const baseB = await currency('QA base B');

      // Before the first posting every path may change the base.
      expect((await promote(baseA)).status()).toBe(200);
      expect((await promote(baseB)).status()).toBe(200);
      expect(await liveBases()).toEqual([baseB]);
      const promoteBackToA = await promote(baseA);
      expect(promoteBackToA.status()).toBe(200);
      const promoteBackToAOperation = readOperation(promoteBackToA);
      const createdBase = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token, headers, data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA created as base', isBase: true },
      });
      expect(createdBase.status()).toBe(201);
      const createdBaseOperation = readOperation(createdBase);
      expect((await undo(createdBaseOperation.undoToken)).status(), 'undo of a base create before posting').toBe(200);
      expect(await liveBases()).toEqual([baseA]);

      // First posting, in base A.
      await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2025-01-01', endDate: '2025-01-31' }, { headers });
      const febId = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2025-02-01', endDate: '2025-02-28' }, { headers });
      const assetType = await createAccountTypeFixture(request, token, { ...scope, number: '101', name: 'QA assets', normalBalance: 'DEBIT' }, { headers });
      const equityType = await createAccountTypeFixture(request, token, { ...scope, number: '801', name: 'QA equity', normalBalance: 'CREDIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '101-1', accountTypeId: assetType, description: 'QA cash' }, { headers });
      const equity = await createAccountFixture(request, token, { ...scope, number: '801-1', accountTypeId: equityType, description: 'QA equity' }, { headers });
      await seedJournalEntryInDb({
        ...scope, currencyId: baseA, operationDate: '2025-01-10', sequenceNumber: 1,
        lines: [{ accountId: cash, debit: '10.0000', credit: '0' }, { accountId: equity, debit: '0', credit: '10.0000' }],
      });
      await setLedgerScopeStateInDb({ ...scope, idempotencyKeyRequired: true });

      // The seed bypasses postJournalEntry, so the pre-fence history is attested by the operator CLI.
      const attest = runCli(['ledger', 'attest-base-currency', '--tenant', tenantId, '--org', organizationId]);
      expect(attest.status, attest.output).toBe(0);
      expect(attest.output).toContain(`"baseCurrencyId":"${baseA}"`);

      const trialPage = async (page: number, reportVersion?: string) => {
        const query = new URLSearchParams({ periodId: febId, page: String(page), pageSize: '2' });
        if (reportVersion) query.set('reportVersion', reportVersion);
        const response = await apiRequest(request, 'GET', `/api/ledger/reports/trial-balance?${query}`, { token, headers });
        return { status: response.status(), body: ((await readJsonSafe<Body>(response)) ?? {}) as Body };
      };
      const pageOne = await trialPage(1);
      expect(pageOne.status).toBe(200);
      expect(pageOne.body.currencyId).toBe(baseA);

      // After the first posting every path is refused and the base stays A.
      await expectLocked(await promote(baseB), 'PUT promotion');
      await expectLocked(
        await apiRequest(request, 'POST', '/api/currencies/currencies', {
          token, headers, data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA late base', isBase: true },
        }),
        'POST create with isBase',
      );
      const undoResponse = await undo(promoteBackToAOperation.undoToken);
      expect(undoResponse.status(), 'undo of the pre-posting promotion would restore B').toBe(409);
      expect(((await readJsonSafe<Body>(undoResponse)) ?? {}).code).toBe('base_currency_locked');
      const redoResponse = await redo(createdBaseOperation.id);
      expect(redoResponse.status(), 'redo of the undone base create would promote it again').toBe(409);
      expect(((await readJsonSafe<Body>(redoResponse)) ?? {}).code).toBe('base_currency_locked');
      expect(await liveBases()).toEqual([baseA]);

      // A refused change still invalidates outstanding page tokens; a fresh page one keeps base A.
      expect((await trialPage(2, pageOne.body.reportVersion)).status).toBe(409);
      const fresh = await trialPage(1);
      expect(fresh.status).toBe(200);
      expect(fresh.body.currencyId).toBe(baseA);

      // Edits that do not touch the base are unaffected.
      expect((await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: baseA, name: 'QA base A renamed' } })).status()).toBe(200);
      expect((await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token, headers, data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA another non-base' },
      })).status()).toBe(201);

      // The CLI seed path: with the base lost (direct SQL) the seed would make USD the base — refused, nothing written.
      await withClient((client) => client.query('update currencies set is_base = false where id = $1', [baseA]));
      const seed = runCli(['currencies', 'seed', '--tenant', tenantId, '--org', organizationId]);
      expect(seed.status, seed.output).not.toBe(0);
      expect(seed.output).toMatch(/base currency cannot be changed|base_currency_locked/i);
      expect(await liveBases()).toEqual([]);

      // A base changed past the fence: both reports withhold figures.
      await withClient((client) => client.query('update currencies set is_base = true where id = $1', [baseB]));
      const balance = await apiRequest(request, 'GET', `/api/ledger/accounts/${cash}/balance?asOf=2025-02-28`, { token, headers });
      expect(balance.status()).toBe(422);
      expect(((await readJsonSafe<Body>(balance)) ?? {}).error).toBe('accounting_policy_unavailable');
      expect((await trialPage(1)).body.error).toBe('accounting_policy_unavailable');
      await withClient((client) => client.query('update currencies set is_base = (id = $1) where id in ($1, $2)', [baseA, baseB]));
      const restored = await apiRequest(request, 'GET', `/api/ledger/accounts/${cash}/balance?asOf=2025-02-28`, { token, headers });
      expect(restored.status()).toBe(200);
      expect(((await readJsonSafe<Body>(restored)) ?? {}).balance).toEqual({ amount: '10.0000', currencyCode });

      // A second organization of the same tenant, without postings, can still change its base.
      const otherA = await currency('QA other A', otherHeaders, otherOrganizationId);
      const otherB = await currency('QA other B', otherHeaders, otherOrganizationId);
      expect((await promote(otherA, otherHeaders)).status()).toBe(200);
      expect((await promote(otherB, otherHeaders)).status()).toBe(200);
      expect(await liveBases(otherOrganizationId)).toEqual([otherB]);
    } finally {
      await deleteOrganizationIfExists(request, token, otherOrganizationId);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
