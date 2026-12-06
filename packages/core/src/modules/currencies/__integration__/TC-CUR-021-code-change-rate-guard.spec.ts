import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import {
  createRandomCurrencyFixture,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui';
import {
  expectOperation,
  redoByLogId,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness';

/**
 * TC-CUR-021: a currency code that active exchange rates use cannot be changed.
 *
 * Endpoints: POST/PUT/DELETE /api/currencies/currencies, POST/PUT/DELETE /api/currencies/exchange-rates,
 * POST /api/audit_logs/audit-logs/actions/undo and /redo; page /backend/currencies/[id].
 *
 * Exchange rates reference currencies by code, so renaming the code would leave active rates pointing
 * at a code no currency owns. Every fixture is created here and removed in `finally`.
 */

const CURRENCIES_PATH = '/api/currencies/currencies';
const RATES_PATH = '/api/currencies/exchange-rates';
const BLOCKED_MESSAGE = "This currency's code can't be changed while active exchange rates use it.";
const BLOCKED_MESSAGE_PL = 'Nie można zmienić kodu tej waluty, dopóki używają go aktywne kursy wymiany.';
const UNDO_BLOCKED_MESSAGE = "This change can't be undone because exchange rates now use this currency.";

type Fixtures = { currencyIds: string[]; rateIds: string[] };

async function createCurrency(
  request: APIRequestContext,
  token: string,
  fixtures: Fixtures,
): Promise<{ id: string; code: string }> {
  const currency = await createRandomCurrencyFixture(request, token, { name: 'QA TC-CUR-021' });
  fixtures.currencyIds.push(currency.id);
  return currency;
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

      const blockedPl = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: nextCode },
        headers: { 'Accept-Language': 'pl' },
      });
      expect(blockedPl.status(), 'refusal in Polish').toBe(400);
      expect((await readJsonSafe<{ error?: string }>(blockedPl))?.error).toContain(BLOCKED_MESSAGE_PL);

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

  test('undo and redo refuse to vacate a code that active exchange rates use', async ({ request }) => {
    skipIfUndoTestsDisabled();
    const fixtures: Fixtures = { currencyIds: [], rateIds: [] };
    let token: string | null = null;
    try {
      token = await getAuthToken(request, 'admin');
      const from = await createCurrency(request, token, fixtures);
      const target = await createCurrency(request, token, fixtures);
      const nextCode = generateUniqueCurrencyCode();

      const changed = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: nextCode },
      });
      expect(changed.status(), 'code change without rates').toBe(200);
      const operation = expectOperation(changed, 'currency code change');

      const newCodeRateId = await createRate(request, token, fixtures, from.code, nextCode);
      const undoRefused = await undoByToken(request, token, operation.undoToken);
      expect(undoRefused.status(), 'undo is refused while an active rate uses the new code').toBe(409);
      expect((await readJsonSafe<{ error?: string }>(undoRefused))?.error).toContain(UNDO_BLOCKED_MESSAGE);
      expect(await readCurrencyCode(request, token, target.id)).toBe(nextCode);

      const deactivated = await apiRequest(request, 'PUT', RATES_PATH, {
        token,
        data: { id: newCodeRateId, isActive: false },
      });
      expect(deactivated.status(), 'deactivate the rate on the new code').toBe(200);
      await undoOk(request, token, operation.undoToken, 'currency code change undo once the rate is inactive');
      expect(await readCurrencyCode(request, token, target.id)).toBe(target.code);

      await createRate(request, token, fixtures, from.code, target.code);
      const redoRefused = await redoByLogId(request, token, operation.logId);
      expect(redoRefused.status(), 'redo is refused while an active rate uses the restored code').toBe(400);
      expect((await readJsonSafe<{ error?: string }>(redoRefused))?.error).toContain(BLOCKED_MESSAGE);
      expect(await readCurrencyCode(request, token, target.id)).toBe(target.code);
    } finally {
      await cleanup(request, token, fixtures);
    }
  });

  test('reactivating a rate is refused once a successful rename retired its code', async ({ request }) => {
    const fixtures: Fixtures = { currencyIds: [], rateIds: [] };
    let token: string | null = null;
    try {
      token = await getAuthToken(request, 'admin');
      const from = await createCurrency(request, token, fixtures);
      const target = await createCurrency(request, token, fixtures);
      const rateId = await createRate(request, token, fixtures, from.code, target.code);
      const oldCode = target.code;
      const nextCode = generateUniqueCurrencyCode();

      const deactivated = await apiRequest(request, 'PUT', RATES_PATH, {
        token,
        data: { id: rateId, isActive: false },
      });
      expect(deactivated.status(), 'deactivate the rate').toBe(200);

      const renamed = await apiRequest(request, 'PUT', CURRENCIES_PATH, {
        token,
        data: { id: target.id, code: nextCode },
      });
      expect(renamed.status(), 'rename succeeds once the rate is inactive').toBe(200);

      const reactivated = await apiRequest(request, 'PUT', RATES_PATH, {
        token,
        data: { id: rateId, isActive: true },
      });
      expect(reactivated.status(), 'reactivating a rate whose code was retired by the rename is refused').toBe(400);
      expect((await readJsonSafe<{ error?: string }>(reactivated))?.error).toContain(oldCode);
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
