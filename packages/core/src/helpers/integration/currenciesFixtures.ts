import { expect, type APIRequestContext } from '@playwright/test';
import { randomInt } from 'node:crypto';
import { resolveIsoCurrencyDecimalPlaces } from '@open-mercato/shared/lib/decimal';
import { apiRequest } from './api';
import { getTokenContext } from './generalFixtures';

export async function createCurrencyFixture(
  request: APIRequestContext,
  token: string,
  input: {
    code: string;
    name: string;
    symbol?: string;
    // Without these, the currency always lands in the caller token's own
    // home (organizationId, tenantId) — wrong when the caller is acting on
    // behalf of a throwaway test tenant/org (e.g. a superadmin token
    // creating fixtures scoped to a QA tenant). Falls back to the token's
    // own scope, so existing callers are unaffected.
    organizationId?: string;
    tenantId?: string;
    headers?: Record<string, string>;
  },
): Promise<string> {
  const tokenScope = getTokenContext(token);
  const organizationId = input.organizationId ?? tokenScope.organizationId;
  const tenantId = input.tenantId ?? tokenScope.tenantId;
  const response = await apiRequest(request, 'POST', '/api/currencies/currencies', {
    token,
    data: { organizationId, tenantId, code: input.code, name: input.name, symbol: input.symbol ?? null },
    headers: input.headers,
  });
  expect(response.ok(), `Failed to create currency fixture: ${response.status()}`).toBeTruthy();
  const body = (await response.json()) as { id?: string };
  expect(typeof body.id === 'string' && body.id.length > 0).toBeTruthy();
  return body.id as string;
}

// Codes seeded by the currencies module (seedExampleCurrencies). Generated test
// codes avoid these so fixtures never collide with seeded rows.
const SEEDED_CURRENCY_CODES = new Set([
  'USD', 'EUR', 'JPY', 'GBP', 'CHF', 'CAD', 'AUD', 'CNY', 'CNH', 'PLN',
]);
// Reserved across the worker so two fixtures never draw the same code in one run.
const reservedCurrencyCodes = new Set<string>();

/** Draws an unused three-letter code without an ISO minor-unit ceiling. */
export function generateUniqueCurrencyCode(): string {
  const letter = () => String.fromCharCode(65 + randomInt(26));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const code = `${letter()}${letter()}${letter()}`;
    if (
      !SEEDED_CURRENCY_CODES.has(code)
      && !reservedCurrencyCodes.has(code)
      && resolveIsoCurrencyDecimalPlaces(code) === null
    ) {
      reservedCurrencyCodes.add(code);
      return code;
    }
  }
  throw new Error('[internal] exhausted unique currency code space');
}

/**
 * Creates a currency with a generated unique code and returns its id and code.
 *
 * Currency DELETE is a soft delete, but the (organization, tenant, code) unique
 * constraint still counts soft-deleted rows — re-using a code an earlier test
 * soft-deleted makes the create fail. Drawing from the three-letter space (minus
 * seeds and ISO codes with a minor-unit ceiling) and retrying with a fresh code
 * on an accidental collision keeps fixture setup deterministic across runs that
 * share a database.
 */
export async function createRandomCurrencyFixture(
  request: APIRequestContext,
  token: string,
  input: { name: string; symbol?: string; isActive?: boolean; decimalPlaces?: number },
): Promise<{ id: string; code: string }> {
  const { organizationId, tenantId } = getTokenContext(token);
  let lastStatus = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = generateUniqueCurrencyCode();
    const data: Record<string, unknown> = {
      organizationId,
      tenantId,
      code,
      name: input.name,
      symbol: input.symbol ?? null,
    };
    if (typeof input.isActive === 'boolean') data.isActive = input.isActive;
    if (typeof input.decimalPlaces === 'number') data.decimalPlaces = input.decimalPlaces;
    const response = await apiRequest(request, 'POST', '/api/currencies/currencies', { token, data });
    if (response.status() === 201) {
      const body = (await response.json()) as { id?: string };
      if (typeof body.id === 'string' && body.id.length > 0) {
        return { id: body.id, code };
      }
    }
    lastStatus = response.status();
  }
  throw new Error(`[internal] failed to create currency fixture after retries (last status ${lastStatus})`);
}

export async function createFetchConfigFixture(
  request: APIRequestContext,
  token: string,
  input: { provider: string; isEnabled: boolean },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/currencies/fetch-configs', {
    token,
    data: input,
  });
  expect(response.ok(), `Failed to create fetch config fixture: ${response.status()}`).toBeTruthy();
  const body = (await response.json()) as { config?: { id?: string } };
  const id = body.config?.id;
  expect(typeof id === 'string' && id.length > 0).toBeTruthy();
  return id as string;
}

export async function deleteCurrenciesEntityIfExists(
  request: APIRequestContext,
  token: string | null,
  path: string,
  id: string | null,
  opts?: { headers?: Record<string, string> },
): Promise<void> {
  if (!token || !id) return;
  try {
    await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, {
      token,
      headers: opts?.headers,
    });
  } catch {
    return;
  }
}
