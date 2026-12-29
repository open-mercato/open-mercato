import { type Page, expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteCodeIfExists, uniqueStamp } from './helpers';
import { openSelectUntilExpanded } from './helpers/selectOption';

// `CrudForm` field labels are plain sibling text nodes next to the control, never a
// semantic `<label for>`/`aria-labelledby` association — `getByLabel` hangs forever
// waiting for a match that never resolves (confirmed against this exact page: see the
// lesson this spec's own first failed run recorded). Every field wrapper DOES carry a
// stable `data-crud-field-id` attribute (`CrudForm.tsx`'s `renderField`), so address a
// text/number field through that instead.
function crudTextField(page: Page, fieldId: string) {
  return page.locator(`[data-crud-field-id="${fieldId}"]`).locator('input, textarea').first();
}

async function gotoCodesAndSearch(page: Page, term: string): Promise<void> {
  const initialList = page.waitForResponse(
    (response) =>
      response.url().includes('/api/promotions/codes')
      && response.request().method() === 'GET'
      && response.ok(),
  );
  await page.goto('/backend/codes', { waitUntil: 'domcontentloaded' });
  await initialList;
  const searchInput = page.getByPlaceholder('Search promotional codes...');
  await expect(searchInput).toBeVisible();
  await searchInput.fill(term);
  await expect(searchInput).toHaveValue(term);
}

/**
 * TC-PROM-083: the codes backend pages (`/backend/codes`, `/backend/codes/create`,
 * `/backend/codes/[id]`, Release 4 PLAN.md Step 6.6) through a real browser session —
 * the first automated test for this UI; Step 6.6's own dispatch only did a manual
 * browser click-through (PLAN.md's own note), never an executable spec.
 *
 * Covers the list → create → detail-edit → delete round trip for a static code, plus
 * the dynamic-code generation action from the detail page, reading `codeFormFields.tsx`'s
 * real field labels rather than guessing selectors.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Backend Routes
 * "Promotional Codes (`/backend/codes`)" + §Implementation Plan Phase 3 step 6.6/6.8.
 */
test.describe('TC-PROM-083: codes backend pages', () => {
  test('create, edit, generate, and delete a promotional code through the real UI', async ({ page, request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const staticName = `QA PROM 083 Static ${stamp}`;
    const staticCode = `QA-PROM-083-${stamp}`.toUpperCase();
    const renamedStaticName = `QA PROM 083 Static Renamed ${stamp}`;
    const dynamicName = `QA PROM 083 Dynamic ${stamp}`;

    let staticCodeId: string | null = null;
    let dynamicCodeId: string | null = null;

    try {
      await login(page, 'admin');

      // --- Create a static code through the real form ------------------------
      await page.goto('/backend/codes', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Promotional codes' })).toBeVisible();
      await page.getByRole('link', { name: 'Create code' }).click();
      await page.waitForURL('**/backend/codes/create');

      await expect(page.getByRole('heading', { name: 'Create promotional code' })).toBeVisible();
      await crudTextField(page, 'name').fill(staticName);
      // Type defaults to "Static" (the create page's own `initialValues`), so only the
      // Code field needs filling.
      await crudTextField(page, 'code').fill(staticCode);
      await expect(crudTextField(page, 'name')).toHaveValue(staticName);
      await expect(crudTextField(page, 'code')).toHaveValue(staticCode);
      await page.getByRole('button', { name: 'Save code' }).first().click();

      await page.waitForURL('**/backend/codes/**', { timeout: 20_000 });
      await expect(page.getByRole('heading', { name: staticName })).toBeVisible();
      const staticUrl = page.url();
      staticCodeId = staticUrl.split('/backend/codes/')[1]?.split(/[?#]/)[0] ?? null;
      expect(staticCodeId, 'detail page URL must carry the new code id').toBeTruthy();

      // --- It shows up in the list, searchable by name -----------------------
      await gotoCodesAndSearch(page, staticName);
      await expect(page.getByRole('link', { name: staticName })).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/backend/codes' && url.searchParams.get('search') === staticName);

      // --- Edit it from the detail page ---------------------------------------
      await page.getByRole('link', { name: staticName }).click();
      await page.waitForURL('**/backend/codes/**');
      await crudTextField(page, 'name').fill(renamedStaticName);
      await page.getByRole('button', { name: 'Save code' }).first().click();
      await expect(page.getByText('Promotional code saved')).toBeVisible();
      await expect(page.getByRole('heading', { name: renamedStaticName })).toBeVisible();

      // --- Create a dynamic code and trigger generation from the detail page -
      await page.goto('/backend/codes/create', { waitUntil: 'domcontentloaded' });
      // `type` is a Radix `Select` (`codeFormFields.tsx`), not a native <select> — click
      // its combobox trigger then pick the option, same pattern as
      // `customer_groups/__integration__/TC-CGRP-016-group-create-edit-ui.spec.ts`. Switch
      // the type FIRST — selecting it swaps the visible static/dynamic-only fields
      // (`code` vs `prefix`/`suffix`/`length`/`amount`), so filling text fields afterward
      // avoids racing that layout change.
      // Use a CSS selector rather than getByRole('combobox'): once Radix modal Select opens
      // its portal listbox it sets aria-hidden="true" on the background tree, hiding the
      // trigger from role-based locators while polling aria-expanded.
      const typeTrigger = page.locator('[data-crud-field-id="type"] [role="combobox"]');
      await openSelectUntilExpanded(typeTrigger, 'Dynamic — a generated pool of codes', {
        waitForVisible: () => expect(typeTrigger).toBeVisible({ timeout: 15_000 }),
      });
      const dynamicOption = page.getByRole('option', { name: 'Dynamic — a generated pool of codes' });
      await expect(dynamicOption).toBeVisible({ timeout: 10_000 });
      await dynamicOption.click({ timeout: 10_000 });
      await crudTextField(page, 'amount').fill('3');
      await crudTextField(page, 'name').fill(dynamicName);
      await expect(crudTextField(page, 'name')).toHaveValue(dynamicName);
      await expect(crudTextField(page, 'amount')).toHaveValue('3');
      await page.getByRole('button', { name: 'Save code' }).first().click();
      await page.waitForURL('**/backend/codes/**', { timeout: 20_000 });
      await expect(page.getByRole('heading', { name: dynamicName })).toBeVisible();
      const dynamicUrl = page.url();
      dynamicCodeId = dynamicUrl.split('/backend/codes/')[1]?.split(/[?#]/)[0] ?? null;
      expect(dynamicCodeId, 'detail page URL must carry the new dynamic code id').toBeTruthy();

      await expect(page.getByRole('heading', { name: 'Generated codes' })).toBeVisible();

      // `commands/codes.ts`'s own create command ALSO fires `triggerGeneration`
      // automatically for a dynamic code (§API Contracts: "for dynamic type, triggers
      // generation worker"), and this environment's lazy-shared worker (armed by
      // `yarn dev:app`) picks the job up for real — often before this detail page even
      // finishes its first load. So the pool may already read 3 / 3 here; only click the
      // explicit "Generate" action (Step 6.6's own second trigger surface) when the pool
      // genuinely still has room, and either way assert the end state by POLLING rather
      // than racing a one-shot flash message against however fast the real worker is.
      const generateButton = page.getByRole('button', { name: 'Generate' });
      if (await generateButton.isVisible().catch(() => false)) {
        await generateButton.click();
      }
      // Deliberately NOT draining the queue from a second, spawned process here (unlike
      // this suite's other `drainIntegrationQueue` call sites) — `packages/queue/src/
      // strategies/local.ts`'s own header comment states the local queue strategy is
      // "NOT safe — concurrent consumers. `process()` deliberately runs job handlers
      // outside the lock, so two worker processes polling the same queue would both
      // claim the same pending jobs and execute them twice." `ephemeral-integration`
      // already runs the app with its own lazy-shared worker armed (`yarn dev:app`),
      // which is the SAME documented dual-consumer race tracked in #6008 against
      // `catalog-product-bulk-create` (there it corrupts a per-row summary and is
      // absorbed by Playwright's retry). The lazy worker alone, backed by the poll
      // below's generous 30s timeout, is the single-consumer path that avoids that race
      // — a real improvement on its own, though it turned out NOT to be this spec's
      // whole problem; see the poll's own comment just below for the actual fix.

      // Poll the API directly rather than repeatedly reloading the page and re-reading
      // its DOM — a plain `fetch()` GET with no `Cache-Control` response header can be
      // served from the browser's own HTTP cache across a `page.reload()` in this
      // engine, which made an earlier version of this spec poll a stale "0 / 3" DOM
      // forever even though the server-side row had already reached 3 / 3 (confirmed
      // directly against this exact route with `curl` while debugging). Reload the real
      // page only ONCE the API confirms the pool is full, to assert the UI itself
      // reflects it.
      //
      // Polls via `page.evaluate(() => fetch(...))` (in-page, browser-cookie-jar-backed),
      // NOT `page.request.get(...)` — root-caused while stabilizing PR #7592's CI:
      // `page.request`'s own APIRequestContext cookie jar does not apply the "treat
      // 127.0.0.1 as a secure context" exemption browsers give `localhost`/`127.0.0.1`
      // (this app always sets its auth cookies `Secure` under `NODE_ENV=production`,
      // which `ephemeral-integration` runs under, over plain HTTP). The first few
      // `page.request` polls still carried the cookies, then every later one sent none
      // at all and got a bare 401 — confirmed via the Playwright trace's own captured
      // request cookies. An in-page `fetch()` shares the real browser cookie jar instead
      // (same-origin credentials are implicit), so it never loses the session. `cache:
      // 'no-store'` keeps the no-stale-cache guarantee the original `page.request`
      // approach also relied on.
      await expect
        .poll(
          async () => {
            const item = await page.evaluate(async (id: string) => {
              const response = await fetch(`/api/promotions/codes?ids=${id}&page=1&pageSize=1`, { cache: 'no-store' });
              const body = (await response.json().catch(() => null)) as { items?: Array<{ generated?: number; amount?: number }> } | null;
              return body?.items?.[0] ?? null;
            }, dynamicCodeId as string);
            return typeof item?.generated === 'number' && item.generated === item.amount;
          },
          { timeout: 30_000, message: 'pool never reached amount via the API' },
        )
        .toBe(true);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByText(/3 \/ 3/).first()).toBeVisible({ timeout: 10_000 });

      await page.getByRole('button', { name: 'View generated codes' }).click();
      const generatedModal = page.getByRole('dialog');
      await expect(generatedModal).toBeVisible();
      await expect(generatedModal.getByRole('button', { name: 'Copy code' }).first()).toBeVisible();
      await page.keyboard.press('Escape');

      // --- Delete the static code from the list row action -------------------
      await gotoCodesAndSearch(page, renamedStaticName);
      const staticRow = page.getByRole('row', { name: renamedStaticName });
      await expect(staticRow).toBeVisible();
      await staticRow.getByRole('button', { name: 'Open actions' }).click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();
      // `useConfirmDialog`'s own default confirm label ("Confirm") is used here — the
      // page's `confirmDialog(...)` call never overrides `confirmText`.
      await page.getByRole('button', { name: 'Confirm', exact: true }).click();
      await expect(page.getByText('Promotional code deleted')).toBeVisible();
      await expect(page.getByRole('link', { name: renamedStaticName })).toHaveCount(0);
      staticCodeId = null;
    } finally {
      await deleteCodeIfExists(request, token, staticCodeId);
      await deleteCodeIfExists(request, token, dynamicCodeId);
    }
  });
});
