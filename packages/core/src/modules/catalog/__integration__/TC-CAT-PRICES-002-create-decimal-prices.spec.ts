import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';

/**
 * TC-CAT-PRICES-002: Product create form accepts decimal prices.
 *
 * The variant price inputs on `/backend/catalog/products/create` are plain
 * text inputs (`inputMode="decimal"`), matching the variant edit page's price
 * input. They used to be `type="number"`, which silently dropped the `,`
 * keystroke in a dot-locale browser, corrupting Polish-style decimal input
 * (`12,50` -> `1250`, issue #9250) before any JS ever ran. Malformed/negative
 * input is now rejected at submit time via the shared
 * `validateCatalogPriceAmountInput` rule fed by the locale-aware
 * `parseNumericInput` helper, instead of relying on native number-input
 * constraint validation.
 *
 * Self-contained: creates its own regular + sale price kinds (and product
 * fixtures where needed) and deletes everything in `afterAll`.
 */
const PRICE_KINDS_PATH = '/api/catalog/price-kinds';
const PRICES_PATH = '/api/catalog/prices';
const PRODUCT_ID_URL = /\/backend\/catalog\/products\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const DESCRIPTION = 'Decimal price regression product with a description long enough for the SEO helper.';

type PriceKindFixture = { id: string; title: string };
type PriceRow = {
  id: string;
  variant_id?: string | null;
  price_kind_id?: string | null;
  unit_price_net?: number | string | null;
};

function uniqueStamp(): string {
  return `${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

async function createPriceKindFixture(
  request: APIRequestContext,
  token: string,
  input: { code: string; title: string; isPromotion?: boolean },
): Promise<PriceKindFixture> {
  const response = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
    token,
    data: {
      code: input.code,
      title: input.title,
      displayMode: 'excluding-tax',
      currencyCode: 'USD',
      isPromotion: input.isPromotion ?? false,
    },
  });
  expect(response.status(), `price-kind fixture ${input.code} should be created`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'price-kind fixture should return an id');
  return { id, title: input.title };
}

async function listProductPrices(request: APIRequestContext, token: string, productId: string): Promise<PriceRow[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${PRICES_PATH}?productId=${encodeURIComponent(productId)}&page=1&pageSize=100`,
    { token },
  );
  expect(response.status(), 'product prices should be readable').toBe(200);
  return (await readJsonSafe<{ items?: PriceRow[] }>(response))?.items ?? [];
}

function netAmountsFor(prices: PriceRow[], priceKindId: string): number[] {
  return prices
    .filter((price) => price.price_kind_id === priceKindId)
    .map((price) => Number(price.unit_price_net))
    .sort((left, right) => left - right);
}

async function openCreateForm(page: Page, title: string): Promise<void> {
  await login(page, 'admin');
  await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
  const titleInput = page.getByRole('textbox', { name: 'e.g., Summer sneaker' });
  const descriptionInput = page.getByRole('textbox', { name: 'Describe the product...' });
  await expect(async () => {
    await titleInput.fill(title);
    await descriptionInput.fill(DESCRIPTION);
    await expect(titleInput).toHaveValue(title, { timeout: 2_000 });
  }).toPass({ timeout: 30_000, intervals: [500, 1_000, 2_000] });
}

async function openVariantsStep(page: Page, kinds: PriceKindFixture[]): Promise<void> {
  await expect(async () => {
    await page.getByRole('button', { name: 'Variants' }).click();
    for (const kind of kinds) {
      await expect(page.getByRole('columnheader', { name: new RegExp(`Price ${kind.title}`) })).toBeVisible({
        timeout: 5_000,
      });
    }
  }).toPass({ timeout: 30_000, intervals: [500, 1_000, 2_000] });
}

async function priceInput(page: Page, kind: PriceKindFixture, rowIndex: number): Promise<Locator> {
  const headers = await page.locator('table thead th').allInnerTexts();
  const columnIndex = headers.findIndex((text) => text.includes(`Price ${kind.title}`));
  expect(columnIndex, `price column for ${kind.title} should exist`).toBeGreaterThanOrEqual(0);
  return page.locator('table tbody tr').nth(rowIndex).locator('td').nth(columnIndex).locator('input');
}

async function fillPrice(input: Locator, value: string): Promise<void> {
  await input.fill(value);
  await expect(input).toHaveValue(value);
  const validity = await input.evaluate((element) => {
    const state = (element as HTMLInputElement).validity;
    return { valid: state.valid, stepMismatch: state.stepMismatch, message: (element as HTMLInputElement).validationMessage };
  });
  expect(validity, `price ${value} should pass native validation`).toEqual({ valid: true, stepMismatch: false, message: '' });
}

async function submitAndReadProductId(page: Page): Promise<string> {
  await page
    .locator('button[type="submit"]')
    .filter({ hasText: /^Create product$/ })
    .first()
    .click();
  await expect(page).toHaveURL(PRODUCT_ID_URL, { timeout: 30_000 });
  const match = PRODUCT_ID_URL.exec(page.url());
  return expectId(match?.[1], 'created product id should be in the URL');
}

test.describe('TC-CAT-PRICES-002: product create form accepts decimal prices', () => {
  test.describe.configure({ timeout: 120_000 });

  let token: string | null = null;
  let regular: PriceKindFixture | null = null;
  let sale: PriceKindFixture | null = null;
  const productIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    const stamp = uniqueStamp();
    token = await getAuthToken(request, 'admin');
    regular = await createPriceKindFixture(request, token, {
      code: `qa_dec_reg_${stamp}`,
      title: `QA Decimal Regular ${stamp}`,
    });
    sale = await createPriceKindFixture(request, token, {
      code: `qa_dec_sale_${stamp}`,
      title: `QA Decimal Sale ${stamp}`,
      isPromotion: true,
    });
  });

  test.afterAll(async ({ request }) => {
    for (const productId of productIds) {
      await deleteCatalogProductIfExists(request, token, productId);
    }
    await deleteGeneralEntityIfExists(request, token, PRICE_KINDS_PATH, sale?.id ?? null);
    await deleteGeneralEntityIfExists(request, token, PRICE_KINDS_PATH, regular?.id ?? null);
  });

  test('creates a simple product with a decimal regular price', async ({ page, request }) => {
    await openCreateForm(page, `QA Decimal Simple ${uniqueStamp()}`);
    await openVariantsStep(page, [regular!]);
    await fillPrice(await priceInput(page, regular!, 0), '19.95');

    const productId = await submitAndReadProductId(page);
    productIds.push(productId);

    const prices = await listProductPrices(request, token!, productId);
    expect(netAmountsFor(prices, regular!.id)).toEqual([19.95]);
  });

  test('creates a configurable product with decimal regular and sale prices on every variant', async ({ page, request }) => {
    await openCreateForm(page, `QA Decimal Configurable ${uniqueStamp()}`);
    await openVariantsStep(page, [regular!, sale!]);

    const hasVariantsToggle = page.getByLabel('Yes, this is a product with variants');
    await hasVariantsToggle.click();
    await expect(hasVariantsToggle).toBeChecked();
    await page.getByRole('button', { name: 'Add option' }).click();
    await page.getByPlaceholder('e.g., Color').fill('Size');
    const valuesInput = page.getByPlaceholder('Type a value and press Enter');
    await expect(async () => {
      for (const label of ['Small', 'Large']) {
        const chip = page.getByRole('button', { name: `Remove ${label}` });
        if (await chip.count()) continue;
        await valuesInput.fill(label);
        await valuesInput.press('Enter');
        await expect(chip).toBeVisible({ timeout: 5_000 });
      }
      await expect(page.locator('table tbody tr')).toHaveCount(2, { timeout: 5_000 });
    }).toPass({ timeout: 30_000, intervals: [500, 1_000, 2_000] });

    await fillPrice(await priceInput(page, regular!, 0), '39.99');
    await fillPrice(await priceInput(page, sale!, 0), '29.95');
    await fillPrice(await priceInput(page, regular!, 1), '49.5');
    await fillPrice(await priceInput(page, sale!, 1), '0.01');

    const productId = await submitAndReadProductId(page);
    productIds.push(productId);

    const prices = await listProductPrices(request, token!, productId);
    expect(netAmountsFor(prices, regular!.id)).toEqual([39.99, 49.5]);
    expect(netAmountsFor(prices, sale!.id)).toEqual([0.01, 29.95]);
    const variantIds = new Set(prices.map((price) => price.variant_id));
    expect(variantIds.size, 'prices should be spread across both variants').toBe(2);
  });

  test('still accepts whole-number prices', async ({ page, request }) => {
    await openCreateForm(page, `QA Decimal Whole ${uniqueStamp()}`);
    await openVariantsStep(page, [regular!, sale!]);
    await fillPrice(await priceInput(page, regular!, 0), '20');
    await fillPrice(await priceInput(page, sale!, 0), '0');

    const productId = await submitAndReadProductId(page);
    productIds.push(productId);

    const prices = await listProductPrices(request, token!, productId);
    expect(netAmountsFor(prices, regular!.id)).toEqual([20]);
    expect(netAmountsFor(prices, sale!.id)).toEqual([0]);
  });

  test('rejects negative and malformed prices and keeps precise ones exact', async ({ page, request }) => {
    await openCreateForm(page, `QA Decimal Invalid ${uniqueStamp()}`);
    await openVariantsStep(page, [regular!]);
    const input = await priceInput(page, regular!, 0);

    await input.fill('-5');
    await expect(input, 'negative input is discarded by the form').toHaveValue('');

    const productPosts: string[] = [];
    page.on('request', (outgoing) => {
      if (outgoing.method() === 'POST' && /\/api\/catalog\/products(\?|$)/.test(outgoing.url())) {
        productPosts.push(outgoing.url());
      }
    });
    for (const malformed of ['abc', '12,3,4']) {
      await input.fill(malformed);
      await page
        .locator('button[type="submit"]')
        .filter({ hasText: /^Create product$/ })
        .first()
        .click();
      await expect(page.getByText('Provide a valid non-negative price.').first(), `price "${malformed}" should be refused`).toBeVisible({
        timeout: 10_000,
      });
      await expect(page).toHaveURL(/\/backend\/catalog\/products\/create$/);
    }
    expect(productPosts, 'malformed prices are rejected before anything is created').toEqual([]);

    const productId = await createProductFixture(request, token!, {
      title: `QA Decimal Invalid API ${uniqueStamp()}`,
      sku: `QA-DEC-INV-${Date.now()}`,
    });
    productIds.push(productId);
    for (const unitPriceNet of [-1, 'abc', '1,5']) {
      const response = await apiRequest(request, 'POST', PRICES_PATH, {
        token: token!,
        data: { productId, priceKindId: regular!.id, currencyCode: 'USD', unitPriceNet },
      });
      expect(response.status(), `price ${String(unitPriceNet)} should be rejected`).toBe(400);
    }
    expect(await listProductPrices(request, token!, productId)).toEqual([]);

    const precise = await apiRequest(request, 'POST', PRICES_PATH, {
      token: token!,
      data: { productId, priceKindId: regular!.id, currencyCode: 'USD', unitPriceNet: '1.23456' },
    });
    expect(precise.status(), 'a price with more than 4 decimals is accepted').toBe(201);
    const stored = await listProductPrices(request, token!, productId);
    expect(stored.map((price) => price.unit_price_net), 'the entered price round-trips unchanged').toEqual(['1.23456']);
  });

  test('preserves Polish decimal-comma price magnitudes', async ({ page, request }) => {
    await openCreateForm(page, `QA Decimal Comma ${uniqueStamp()}`);
    await openVariantsStep(page, [regular!, sale!]);
    const regularInput = await priceInput(page, regular!, 0);
    const saleInput = await priceInput(page, sale!, 0);

    for (const [input, amount] of [[regularInput, '12,50'], [saleInput, '2,50']] as const) {
      await input.click();
      await expect(input).toBeFocused();
      await input.evaluate((element) => {
        const node = element as HTMLInputElement;
        const entries: Array<Record<string, unknown>> = [];
        Reflect.set(window, 'catalogPriceTypingTrace', entries);
        const reactPropsKey = Object.getOwnPropertyNames(node).find((key) => key.startsWith('__reactProps$'));
        const observe = (event: Event) => {
          if (event.target !== node) return;
          entries.push({
            type: event.type,
            phase: event.eventPhase,
            key: event instanceof KeyboardEvent ? event.key : undefined,
            data: event instanceof InputEvent ? event.data : undefined,
            defaultPrevented: event.defaultPrevented,
            active: document.activeElement === node,
            selectionStart: node.selectionStart,
            selectionEnd: node.selectionEnd,
            value: node.value,
            committed: reactPropsKey
              ? (Reflect.get(node, reactPropsKey) as { value?: string } | undefined)?.value
              : undefined,
            time: performance.now(),
          });
        };
        for (const type of ['keydown', 'beforeinput', 'input', 'keyup']) {
          window.addEventListener(type, observe, true);
          window.addEventListener(type, observe);
        }
      });
      await input.pressSequentially(amount, { delay: 50 });
      const entries = await page.evaluate(() => Reflect.get(window, 'catalogPriceTypingTrace'));
      console.info('CATALOG_PRICE_TYPING_TRACE', JSON.stringify({ amount, entries }));
      await expect(input, 'comma decimal is not swallowed character-by-character').toHaveValue(amount);
    }

    const productId = await submitAndReadProductId(page);
    productIds.push(productId);

    const prices = await listProductPrices(request, token!, productId);
    expect(netAmountsFor(prices, regular!.id)).toEqual([12.5]);
    expect(netAmountsFor(prices, sale!.id)).toEqual([2.5]);
  });

  test('variant edit page still updates an existing price to a decimal', async ({ page, request }) => {
    const stamp = uniqueStamp();
    const productId = await createProductFixture(request, token!, {
      title: `QA Decimal Variant Edit ${stamp}`,
      sku: `QA-DEC-VE-${Date.now()}`,
    });
    productIds.push(productId);
    const variantId = await createVariantFixture(request, token!, {
      productId,
      name: `QA Decimal Variant ${stamp}`,
      sku: `QA-DEC-VE-V-${Date.now()}`,
      isDefault: true,
    });
    const seeded = await apiRequest(request, 'POST', PRICES_PATH, {
      token: token!,
      data: { productId, variantId, priceKindId: regular!.id, currencyCode: 'USD', unitPriceNet: 10 },
    });
    expect(seeded.ok(), `seed price should be created: ${seeded.status()}`).toBeTruthy();

    await login(page, 'admin');
    await page.goto(`/backend/catalog/products/${productId}/variants/${variantId}`, { waitUntil: 'domcontentloaded' });
    const card = page
      .locator('div')
      .filter({ has: page.getByText(regular!.title, { exact: true }) })
      .filter({ has: page.getByPlaceholder('0.00') })
      .last();
    const input = card.getByPlaceholder('0.00');
    await expect(input).toHaveValue(/^10(\.0+)?$/, { timeout: 20_000 });
    await input.fill('12.34');
    await expect(input).toHaveValue('12.34');
    await page.getByRole('button', { name: 'Save changes' }).last().click();

    await expect
      .poll(async () => netAmountsFor(await listProductPrices(request, token!, productId), regular!.id), {
        timeout: 20_000,
      })
      .toEqual([12.34]);
  });
});
