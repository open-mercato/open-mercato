import { test, type APIRequestContext } from '@playwright/test';
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  RequestCostUnavailableError,
  expectWithinBudget,
  measureRequest,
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
// Measured warm on 2026-12-01. `statements` excludes encryption-policy reads and is exact;
// `encryptionPolicyReads` is the highest count seen, because it varies by one between runs.
const BUDGETS = {
  // The one schema probe is the per-request `search_tokens` table check in
  // `packages/shared/src/lib/search/availability.ts`; #8991 removes it, then this drops to 0.
  list: { statements: 20, encryptionPolicyReads: 21, containers: 3, schemaProbes: 1 },
  lookup: { statements: 36, encryptionPolicyReads: 26, containers: 3 },
  create: { statements: 54, encryptionPolicyReads: 30, containers: 3 },
  update: { statements: 57, encryptionPolicyReads: 39, containers: 3 },
} satisfies Record<string, RequestBudget>;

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

  test.beforeEach(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
  });

  test('company list stays within its budget', async ({ request }) => {
    try {
      for (let index = 0; index < 3; index += 1) {
        createdIds.push(await createCompanyFixture(request, token, `QA Budget List ${Date.now()}-${index}`));
      }
      const cost = await measureOrSkip('GET /api/customers/companies', () =>
        apiRequest(request, 'GET', `${COMPANIES_PATH}?page=1&pageSize=10`, { token }),
      );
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
      expectWithinBudget('POST /api/customers/companies', cost, BUDGETS.create);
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
      expectWithinBudget('PUT /api/customers/companies', cost, BUDGETS.update);
    } finally {
      await cleanup(request);
    }
  });
});
