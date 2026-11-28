import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui';

/**
 * TC-CUR-021: a currency code that active exchange rates use cannot be changed.
 *
 * Endpoints: POST/PUT/DELETE /api/currencies/currencies, POST/PUT/DELETE /api/currencies/exchange-rates;
 * page /backend/currencies/[id].
 *
 * Exchange rates reference currencies by code, so renaming the code would leave active rates pointing
 * at a code no currency owns. Every fixture is created here and removed in `finally`.
 */

const CURRENCIES_PATH = '/api/currencies/currencies';
const RATES_PATH = '/api/currencies/exchange-rates';
const BLOCKED_MESSAGE = "This currency's code can't be changed while active exchange rates use it.";

type Fixtures = { currencyIds: string[]; rateIds: string[] };

async function createCurrency(
  request: APIRequestContext,
  token: string,
  fixtures: Fixtures,
): Promise<{ id: string; code: string }> {
  const code = generateUniqueCurrencyCode();
  const response = await apiRequest(request, 'POST', CURRENCIES_PATH, {
    token,
    data: { ...getTokenContext(token), code, name: `QA TC-CUR-021 ${code}` },
  });
  expect(response.status(), `POST currency ${code}`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'created currency id');
  fixtures.currencyIds.push(id);
  return { id, code };
}

async function createRate(
  request: APIRequestContext,
  token: string,
  fixtures: Fixtures,
  fromCurrencyCode: string,
  toCurrencyCode: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', RATES_PATH, {
    token,
    data: {
      ...getTokenContext(token),
      fromCurrencyCode,
      toCurrencyCode,
      rate: '1.25',
      date: new Date().toISOString(),
      source: 'QA-TC-CUR-021',
    },
  });
  expect(response.status(), `POST rate ${fromCurrencyCode}->${toCurrencyCode}`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'created rate id');
  fixtures.rateIds.push(id);
  return id;
}

async function readCurrencyCode(request: APIRequestContext, token: string, id: string): Promise<string | undefined> {
  const response = await apiRequest(request, 'GET', `${CURRENCIES_PATH}?id=${encodeURIComponent(id)}&pageSize=1`, { token });
  expect(response.status()).toBe(200);
  const body = await readJsonSafe<{ items?: Array<{ id: string; code: string }> }>(response);
  return body?.items?.find((item) => item.id === id)?.code;
}

async function cleanup(request: APIRequestContext, token: string | null, fixtures: Fixtures): Promise<void> {
  for (const id of fixtures.rateIds) {
    await deleteGeneralEntityIfExists(request, token, RATES_PATH, id);
  }
  for (const id of fixtures.currencyIds) {
    await deleteGeneralEntityIfExists(request, token, CURRENCIES_PATH, id);
  }
}

test.describe('TC-CUR-021: currency code change while active exchange rates use the code', () => {
  test('API refuses the code change until the rate is deactivated', async ({ request }) => {
    const fixtures: Fixtures = { currencyIds: [], rateIds: [] };
    let token: string | null = null;
    try {
      token = await getAuthToken(request, 'admin');
      const from = await createCurrency(request, token, fixtures);
      const target = await createCurrency(request, token, fixtures);
      const rateId = await createRate(request, token, fixtures, from.code, target.code);
      const nextCode = generateUniqueCurrencyCode();

      const blocked = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: nextCode },
      });
      expect(blocked.status(), 'code change with an active rate is refused').toBe(400);
      expect((await readJsonSafe<{ error?: string }>(blocked))?.error).toContain(BLOCKED_MESSAGE);
      expect(await readCurrencyCode(request, token, target.id)).toBe(target.code);

      const renamed = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: target.code, name: `QA TC-CUR-021 ${target.code} renamed` },
      });
      expect(renamed.status(), 'saving other fields with the same code still works').toBe(200);

      const deactivated = await apiRequest(request, 'PUT', RATES_PATH, {
        token,
        data: { id: rateId, isActive: false },
      });
      expect(deactivated.status(), 'deactivate the rate').toBe(200);

      const allowed = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: nextCode },
      });
      expect(allowed.status(), 'code change succeeds once no active rate uses it').toBe(200);
      expect(await readCurrencyCode(request, token, target.id)).toBe(nextCode);
    } finally {
      await cleanup(request, token, fixtures);
    }
  });

  test('edit form shows the translated refusal and keeps the code', async ({ page, request }) => {
    test.setTimeout(60_000);
    const fixtures: Fixtures = { currencyIds: [], rateIds: [] };
    let token: string | null = null;
    try {
      token = await getAuthToken(request, 'admin');
      const from = await createCurrency(request, token, fixtures);
      const target = await createCurrency(request, token, fixtures);
      await createRate(request, token, fixtures, target.code, from.code);

      await login(page, 'admin');
      await page.goto(`/backend/currencies/${target.id}`);
      const codeInput = page.locator('[data-crud-field-id="code"] input').first();
      await expect(codeInput).toBeVisible({ timeout: 15_000 });
      await expect(codeInput).toHaveValue(target.code);

      await fillControlledInput(codeInput, generateUniqueCurrencyCode());
      await codeInput.press('Control+Enter');

      await expect(page.getByText(BLOCKED_MESSAGE, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
      expect(await readCurrencyCode(request, token, target.id)).toBe(target.code);
    } finally {
      await cleanup(request, token, fixtures);
    }
  });
});
