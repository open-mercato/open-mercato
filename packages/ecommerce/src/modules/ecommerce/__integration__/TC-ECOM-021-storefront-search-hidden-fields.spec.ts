import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  cleanupStorefrontFixture,
  createPriceKindFixture,
  createStorefrontFixture,
  uniqueStamp,
  type StorefrontFixture,
} from './helpers';
import {
  cleanupStorefrontCatalogFixtures,
  createCategoryFixture,
  createPriceRowFixture,
  createProductFixture,
  createStorefrontFixtureTracker,
  getStorefrontSearchSuggest,
} from './storefrontCatalogHelpers';

/**
 * TC-ECOM-021: anonymous storefront search suggest does not confirm non-public product fields.
 * Regression coverage for issue #13949.
 *
 * Creates a product carrying a unique public title/subtitle/SKU and a unique non-public customs
 * code (`hs_code`), waits until both `title` and `hs_code` tokens are indexed in `search_tokens`,
 * then verifies:
 * 1. Querying `<title word> <real hs_code prefix>` yields the exact same response and
 *    `partialMatch` flag as querying `<title word> <bogus string>`.
 * 2. Querying the `hs_code` alone returns no products on the anonymous storefront endpoint.
 * 3. Querying public product fields (`title` + `subtitle`, `title` + `sku`) still matches with
 *    `partialMatch: false`.
 * 4. Staff search (`/api/search/search`) still finds the product by `hs_code`.
 */

const TOKEN_INDEX_TIMEOUT_MS = 60_000;
const MARKER_ALPHABET = 'bcdfghjkmnpqrstvwxz';

function randomMarker(prefix: string, length: number): string {
  let marker = prefix;
  while (marker.length < length) marker += MARKER_ALPHABET[randomInt(MARKER_ALPHABET.length)];
  return marker;
}

async function waitForProductFieldTokens(productId: string, requiredFields: readonly string[]): Promise<boolean> {
  const deadline = Date.now() + TOKEN_INDEX_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const matchedFields = await withClient(async (client) => {
      const result = await client.query<{ field_name: string }>(
        `select distinct f.name as field_name
           from search_tokens st
           join search_token_entity_types et on et.id = st.entity_type
           join search_token_fields f on f.id = st.field
          where et.name = 'catalog:catalog_product'
            and st.entity_id = $1::uuid
            and f.name = any($2::text[])`,
        [productId, Array.from(requiredFields)],
      );
      return result.rows.map((row) => row.field_name);
    });
    if (requiredFields.every((field) => matchedFields.includes(field))) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

test.describe('TC-ECOM-021: storefront search suggest hides non-public product fields (#13949)', () => {
  test.describe.configure({ timeout: 180_000 });

  test('does not confirm hs_code via partialMatch while preserving public storefront and staff search', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    const tracker = createStorefrontFixtureTracker();
    const holder: { store: StorefrontFixture | null } = { store: null };

    try {
      const stamp = uniqueStamp();
      const titleMarker = randomMarker('mrv', 10);
      const subtitleMarker = randomMarker('sub', 10);
      const skuMarker = randomMarker('sku', 10);
      const bogusWord = randomMarker('zqx', 10);
      const hsCode = `8517${randomInt(100000, 999999)}`;
      const hsCodePrefix = hsCode.slice(0, 6);

      const priceKindId = await createPriceKindFixture(request, token, {
        stamp,
        suffix: 'regular',
        displayMode: 'including-tax',
      });
      tracker.priceKindIds.push(priceKindId);

      const categoryId = await createCategoryFixture(request, token, tracker, {
        name: `QA ECOM 021 Cat ${stamp}`,
      });

      const store = await createStorefrontFixture(request, token, {
        stamp,
        channelPriceKindId: priceKindId,
        channelAssortmentScope: { categoryIds: [categoryId] },
      });
      holder.store = store;

      const productId = await createProductFixture(request, token, tracker, {
        title: `QA ECOM 021 ${titleMarker}`,
        subtitle: `Public ${subtitleMarker}`,
        handle: `qa-ecom-021-${stamp}`,
        sku: `QA-${skuMarker}`,
        hsCode,
        categoryIds: [categoryId],
      });
      await createPriceRowFixture(request, token, tracker, {
        productId,
        priceKindId,
        channelId: store.salesChannelId,
        unitPriceNet: 40,
        unitPriceGross: 49.2,
      });

      const indexed = await waitForProductFieldTokens(productId, ['title', 'subtitle', 'sku', 'hs_code']);
      expect(indexed, 'product title, subtitle, sku, and hs_code tokens must be indexed').toBe(true);

      const host = store.hostname;

      // (a) Title + real hs_code prefix must produce the exact same response & partialMatch as title + bogus string.
      const withRealHsPrefix = await getStorefrontSearchSuggest(host, {
        query: { q: `${titleMarker} ${hsCodePrefix}`, limit: '8' },
      });
      const withBogusToken = await getStorefrontSearchSuggest(host, {
        query: { q: `${titleMarker} ${bogusWord}`, limit: '8' },
      });
      expect(withRealHsPrefix.status, withRealHsPrefix.text).toBe(200);
      expect(withBogusToken.status, withBogusToken.text).toBe(200);
      expect(withRealHsPrefix.suggest).toEqual(withBogusToken.suggest);
      expect(withRealHsPrefix.suggest?.partialMatch).toBe(true);
      expect((withRealHsPrefix.suggest?.products ?? []).map((item) => item.id)).toEqual([productId]);

      // Hidden hs_code alone must not match on the public storefront.
      const hsCodeAlone = await getStorefrontSearchSuggest(host, {
        query: { q: hsCode, limit: '8' },
      });
      expect(hsCodeAlone.status, hsCodeAlone.text).toBe(200);
      expect(hsCodeAlone.suggest?.products).toEqual([]);
      expect(hsCodeAlone.suggest?.partialMatch).toBe(false);

      // (b) Public product fields must still match with partialMatch: false.
      const publicSubtitle = await getStorefrontSearchSuggest(host, {
        query: { q: `${titleMarker} ${subtitleMarker}`, limit: '8' },
      });
      expect(publicSubtitle.status, publicSubtitle.text).toBe(200);
      expect((publicSubtitle.suggest?.products ?? []).map((item) => item.id)).toEqual([productId]);
      expect(publicSubtitle.suggest?.partialMatch).toBe(false);

      const publicSku = await getStorefrontSearchSuggest(host, {
        query: { q: `${titleMarker} ${skuMarker.slice(0, 6)}`, limit: '8' },
      });
      expect(publicSku.status, publicSku.text).toBe(200);
      expect((publicSku.suggest?.products ?? []).map((item) => item.id)).toEqual([productId]);
      expect(publicSku.suggest?.partialMatch).toBe(false);

      // Control: staff search still finds the product by its hs_code.
      const staffSearch = await apiRequest(
        request,
        'GET',
        `/api/search/search?q=${encodeURIComponent(hsCode)}&strategies=tokens&entityTypes=catalog:catalog_product`,
        { token },
      );
      expect(staffSearch.status()).toBe(200);
      const staffBody = await readJsonSafe<{ results?: Array<{ recordId?: string }> }>(staffSearch);
      expect((staffBody?.results ?? []).map((item) => item.recordId)).toContain(productId);
    } finally {
      await cleanupStorefrontCatalogFixtures(request, token, tracker);
      await cleanupStorefrontFixture(request, token, holder.store);
    }
  });
});
