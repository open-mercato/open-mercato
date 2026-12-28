import { expect, test, type APIRequestContext } from '@playwright/test';
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  RequestCostUnavailableError,
  expectWithinBudget,
  measureRequest,
  readRequestCost,
  type RequestBudget,
} from '@open-mercato/core/helpers/integration/requestBudget';

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'entities', 'query_index'] };

/**
 * TC-CUSTOMERS-BUDGET-001: request budgets for the company CRUD routes (#8993).
 *
 * Each budget caps what one request may cost: SQL statements, encryption-policy reads
 * (`encryption_maps`, budgeted apart because their count varies by one between runs), DI
 * containers, and `information_schema` probes (none, unless noted). The server reports the cost
 * only in integration mode (`OM_INTEGRATION_TEST`). The spec requires it when that mode is enabled
 * in the runner.
 *
 * Ratchet rule: when a change makes a route cheaper, lower its budget in the same PR. Raise a
 * budget only on purpose, in a reviewed diff that says why the extra statements are needed.
 */
// Measured warm with the OSS modules. `statements` excludes encryption-policy reads;
// `encryptionPolicyReads` is the highest count seen, because it varies by one between runs.
// Company lists always bypass the response cache to keep the VAT mirror fresh.
const crudCacheEnabled = parseBooleanToken(process.env.ENABLE_CRUD_API_CACHE) === true;
const BUDGETS = {
  // The one schema probe is the per-request `search_tokens` table check in
  // `packages/shared/src/lib/search/availability.ts`; #8991 removes it, then this drops to 0.
  list: { statements: 20, encryptionPolicyReads: 21, containers: 3, schemaProbes: 1 },
  lookup: { statements: crudCacheEnabled ? 36 : 43, encryptionPolicyReads: 26, containers: 3 },
  // Raised 56 -> 60 (62 with enterprise hooks): CommandBus write admission checks
  // `audit_log_recovery_namespaces` inside an isolated transaction (BEGIN / SET LOCAL row_security = off /
  // SELECT / COMMIT = +4 statements) when `audit_logs` registers `commandOperationLedger`.
  create: { statements: 60, encryptionPolicyReads: 28, containers: 3 },
  // Raised 60 -> 64 (72 with enterprise hooks): compact_v2 writes require 2 shadow-locked
  // transactions (START / pg_advisory_xact_lock / COMMIT) after folding unchanged compare to 1 query.
  update: { statements: 64, encryptionPolicyReads: 27, containers: 3 },
} satisfies Record<string, RequestBudget>;

async function writeBudget(request: APIRequestContext, token: string, operation: 'create' | 'update'): Promise<RequestBudget> {
  const response = await apiRequest(request, 'GET', '/api/auth/admin/nav', { token });
  expect(response.ok(), `GET /api/auth/admin/nav: HTTP ${response.status()}`).toBeTruthy();
  const nav = await readJsonSafe<{ enabledModuleIds?: string[] }>(response);
  const modules = new Set(nav?.enabledModuleIds);
  const budget = BUDGETS[operation];
  const mfaPolicyRead = modules.has('security') ? 1 : 0;
  const processTriggerRead = modules.has('agent_orchestrator') ? 1 : 0;
  const lockAndAuditReads = operation === 'update' && modules.has('record_locks') ? 6 : 0;
  return { ...budget, statements: budget.statements + mfaPolicyRead + processTriggerRead + lockAndAuditReads };
}

const COMPANIES_PATH = '/api/customers/companies';

async function readCreatedId(response: Awaited<ReturnType<typeof apiRequest>>): Promise<string | null> {
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response);
  return body?.id ?? body?.entityId ?? null;
}

async function measureOrSkip(label: string, send: Parameters<typeof measureRequest>[1]) {
  try {
    return await measureRequest(label, send);
  } catch (error) {
    if (error instanceof RequestCostUnavailableError && parseBooleanToken(process.env.OM_INTEGRATION_TEST) !== true) {
      test.skip(true, error.message);
    }
    throw error;
  }
}

test.describe('TC-CUSTOMERS-BUDGET-001: company route request budgets', () => {
  let token: string;
  const createdIds: string[] = [];

  async function cleanup(request: APIRequestContext) {
    for (const id of createdIds.splice(0)) {
      await deleteEntityIfExists(request, token, COMPANIES_PATH, id);
    }
  }

  test.beforeAll(async ({ request }) => {
    const fixtureToken = await getAuthToken(request, 'admin');
    const name = `QA Budget Profile Warmup ${Date.now()}`;
    const response = await apiRequest(request, 'POST', COMPANIES_PATH, {
      token: fixtureToken,
      data: { displayName: name, legalName: name },
    });
    expect(response.ok(), 'Could not warm the company profile search-token dictionary').toBeTruthy();
    const id = expectId(await readCreatedId(response), 'Expected the profile warm-up company ID');
    await deleteEntityIfExists(request, fixtureToken, COMPANIES_PATH, id);
  });

  test.beforeEach(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
  });

  test('company list stays within its budget', async ({ request }) => {
    try {
      for (let index = 0; index < 3; index += 1) {
        createdIds.push(await createCompanyFixture(request, token, `QA Budget List ${Date.now()}-${index}`));
      }
      const cost = await measureOrSkip('GET /api/customers/companies', async () => {
        const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}?page=1&pageSize=10`, { token });
        expect(response.headers()['x-om-cache']).toBeUndefined();
        expect(readRequestCost(response)?.byTable.customer_company_identifiers ?? 0).toBe(0);
        return response;
      });
      expectWithinBudget('GET /api/customers/companies?pageSize=10', cost, BUDGETS.list);
    } finally {
      await cleanup(request);
    }
  });

  test('company lookup stays within its budget', async ({ request }) => {
    try {
      const id = await createCompanyFixture(request, token, `QA Budget Lookup ${Date.now()}`);
      createdIds.push(id);
      const cost = await measureOrSkip('GET /api/customers/companies/{id}', () =>
        apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}`, { token }),
      );
      expectWithinBudget('GET /api/customers/companies/{id}', cost, BUDGETS.lookup);
    } finally {
      await cleanup(request);
    }
  });

  test('company create stays within its budget', async ({ request }) => {
    try {
      const cost = await measureOrSkip('POST /api/customers/companies', async () => {
        const response = await apiRequest(request, 'POST', COMPANIES_PATH, {
          token,
          data: { displayName: `QA Budget Create ${Date.now()}-${createdIds.length}` },
        });
        const id = await readCreatedId(response);
        if (id) createdIds.push(id);
        return response;
      });
      expectWithinBudget('POST /api/customers/companies', cost, await writeBudget(request, token, 'create'));
    } finally {
      await cleanup(request);
    }
  });

  test('company update stays within its budget', async ({ request }) => {
    try {
      const id = await createCompanyFixture(request, token, `QA Budget Update ${Date.now()}`);
      createdIds.push(id);
      let revision = 0;
      const cost = await measureOrSkip('PUT /api/customers/companies', () => {
        revision += 1;
        return apiRequest(request, 'PUT', COMPANIES_PATH, {
          token,
          data: { id, displayName: `QA Budget Update ${id.slice(0, 8)} r${revision}` },
        });
      });
      expectWithinBudget('PUT /api/customers/companies', cost, await writeBudget(request, token, 'update'));
    } finally {
      await cleanup(request);
    }
  });
});
