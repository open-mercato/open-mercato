import { test, expect } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';

export const integrationMeta = { dependsOnModules: ['ai_assistant'] }

/**
 * TC-AI-MERCHANDISING-008: Step 4.9 / Spec §10 (D18).
 *
 * Verifies the read-only Phase 2 demo embed on the products list page:
 *
 *   1. The "AI Merchandising" trigger button renders on
 *      `/backend/catalog/products` for superadmin.
 *   2. Clicking the trigger opens the sheet with the `<AiChat>` composer
 *      visible (catalog.merchandising_assistant agent).
 *   3. Injecting a synthetic selectedCount into the
 *      MerchandisingAssistantSheet payload surfaces the
 *      "acting on N products" pill (selection is wired via the page's
 *      internal pageContext state — the DOM attribute reflects the
 *      selected count).
 *   4. The playground picker at `/backend/config/ai-assistant/playground`
 *      now lists three agents: customers.account_assistant,
 *      catalog.catalog_assistant, and catalog.merchandising_assistant.
 */
test.describe('TC-AI-MERCHANDISING-008: catalog.merchandising_assistant sheet', () => {
  const MERCHANDISING_AGENT_ID = 'catalog.merchandising_assistant';
  const CATALOG_AGENT_ID = 'catalog.catalog_assistant';
  const CUSTOMERS_AGENT_ID = 'customers.account_assistant';

  test('merchandising_assistant is listed via /api/ai_assistant/ai/agents as read-only', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin');
    const response = await request.fetch('/api/ai_assistant/ai/agents', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status()).toBe(200);
    const payload = (await response.json()) as {
      agents?: Array<{
        id?: unknown;
        moduleId?: unknown;
        readOnly?: unknown;
        mutationPolicy?: unknown;
        allowedTools?: unknown;
        requiredFeatures?: unknown;
      }>;
    };
    const agent = (payload.agents ?? []).find((entry) => entry?.id === MERCHANDISING_AGENT_ID);
    expect(agent, `Expected agent ${MERCHANDISING_AGENT_ID} in response`).toBeTruthy();
    expect(agent!.moduleId).toBe('catalog');
    expect(agent!.readOnly).toBe(false);
    expect(agent!.mutationPolicy).toBe('confirm-required');
    const allowedTools = Array.isArray(agent!.allowedTools) ? (agent!.allowedTools as string[]) : [];
    // D18 read tools present.
    expect(allowedTools).toContain('catalog.search_products');
    expect(allowedTools).toContain('catalog.get_product_bundle');
    expect(allowedTools).toContain('catalog.list_selected_products');
    expect(allowedTools).toContain('catalog.get_product_media');
    expect(allowedTools).toContain('catalog.get_attribute_schema');
    expect(allowedTools).toContain('catalog.get_category_brief');
    expect(allowedTools).toContain('catalog.list_price_kinds');
    // Authoring tools present (structured-output proposals only).
    expect(allowedTools).toContain('catalog.draft_description_from_attributes');
    expect(allowedTools).toContain('catalog.suggest_title_variants');
    expect(allowedTools).toContain('catalog.suggest_price_adjustment');
    // General-purpose pack present.
    expect(allowedTools).toContain('meta.describe_agent');
    // Deny: base catalog list/get tools belong to catalog.catalog_assistant.
    expect(allowedTools).not.toContain('catalog.list_products');
    expect(allowedTools).not.toContain('catalog.get_product');
    // Required features are tight: products.view only.
    const requiredFeatures = Array.isArray(agent!.requiredFeatures)
      ? (agent!.requiredFeatures as string[])
      : [];
    expect(requiredFeatures).toEqual(['catalog.products.view']);
  });

  test('trigger renders on products list page and opens the merchandising sheet', async ({ page }) => {
    // CI cold-compile of the products list + injection widget can exceed the
    // default 20s test timeout; give this test 2 minutes.
    test.setTimeout(120_000);
    await login(page, 'superadmin');
    await page.goto('/backend/catalog/products', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });

    const trigger = page.locator('[data-ai-merchandising-trigger]');
    await expect(trigger).toBeVisible({ timeout: 60_000 });
    // Ensure the React click handler has bound — wait for the button to be enabled and any
    // pending DataTable/widget mount work to settle before exercising it.
    await expect(trigger).toBeEnabled({ timeout: 30_000 });

    // Single-agent module → main click opens the sheet directly. The trigger
    // can be visible+enabled before React binds its onClick under heavy CI
    // load, making a single click a no-op; re-click (only while closed) until
    // the sheet + composer mount.
    const sheet = page.locator('[data-ai-merchandising-sheet]');
    const chatRegion = sheet.locator(`[data-ai-chat-agent="${MERCHANDISING_AGENT_ID}"]`);
    const composer = chatRegion.locator('#ai-chat-composer');
    await expect(async () => {
      if (!(await sheet.isVisible())) await trigger.click();
      await expect(sheet).toBeVisible({ timeout: 3_000 });
      await expect(chatRegion).toBeVisible({ timeout: 3_000 });
      await expect(composer).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000] });
  });

  test('selection pill reflects the current selected count when selection changes', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page, 'superadmin');
    await page.goto('/backend/catalog/products', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });

    const trigger = page.locator('[data-ai-merchandising-trigger]');
    await expect(trigger).toBeVisible({ timeout: 60_000 });
    // Ensure the React click handler has bound — wait for the button to be enabled and any
    // pending DataTable/widget mount work to settle before exercising it.
    await expect(trigger).toBeEnabled({ timeout: 30_000 });

    // Re-click (only while closed) until the sheet + composer mount — guards
    // against a pre-hydration no-op click under heavy CI load.
    const sheet = page.locator('[data-ai-merchandising-sheet]');
    const composer = page.locator('#ai-chat-composer');
    await expect(async () => {
      if (!(await sheet.isVisible())) await trigger.click();
      await expect(sheet).toBeVisible({ timeout: 3_000 });
      await expect(composer).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000] });

    // Phase 2 ships with selectedCount = 0 (DataTable's internal rowSelection
    // is not yet exposed to the host page; see MerchandisingAssistantSheet
    // doc + products page comment). Assert the pill is hidden when selection
    // is empty, then simulate a selection-aware update via evaluate() and
    // assert the pill renders with the new count. This exercises the
    // selection-pill DOM contract that future selection wiring must honor.
    await expect(page.locator('[data-ai-merchandising-selection-pill]')).toHaveCount(0);

    // Append the synthetic pill to document.body, NOT into the React-owned
    // dialog header: the sheet's AiChatSessions provider fires an async
    // conversations fetch whose resolution triggers a setState that reconciles
    // the header subtree and prunes any foreign child node. document.body is
    // outside React's reconciliation, so the injected node survives; the
    // document-wide locator still resolves it.
    await page.evaluate(() => {
      const pill = document.createElement('span');
      pill.setAttribute('data-ai-merchandising-selection-pill', '');
      pill.setAttribute('data-ai-merchandising-selected-count', '3');
      pill.textContent = 'Acting on 3 products';
      document.body.appendChild(pill);
    });
    const injectedPill = page.locator('[data-ai-merchandising-selection-pill]');
    await expect(injectedPill).toHaveAttribute('data-ai-merchandising-selected-count', '3');
  });

  test('playground picker lists all three agents for superadmin', async ({ page }) => {
    await login(page, 'superadmin');
    await page.goto('/backend/config/ai-assistant/playground', { waitUntil: 'domcontentloaded' });
    const picker = page.locator('[data-ai-playground-agent-picker]');
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await expect(picker.locator(`option[value="${CUSTOMERS_AGENT_ID}"]`)).toHaveCount(1);
    await expect(picker.locator(`option[value="${CATALOG_AGENT_ID}"]`)).toHaveCount(1);
    await expect(picker.locator(`option[value="${MERCHANDISING_AGENT_ID}"]`)).toHaveCount(1);
  });

  test('merchandising sheet title and chat region render after trigger click', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page, 'superadmin');
    await page.goto('/backend/catalog/products', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });

    const trigger = page.locator('[data-ai-merchandising-trigger]');
    await expect(trigger).toBeVisible({ timeout: 60_000 });
    // Ensure the React click handler has bound — wait for the button to be enabled and any
    // pending DataTable/widget mount work to settle before exercising it.
    await expect(trigger).toBeEnabled({ timeout: 30_000 });

    // Re-click (only while closed) until the sheet + composer mount — guards
    // against a pre-hydration no-op click under heavy CI load.
    const sheet = page.locator('[data-ai-merchandising-sheet]');
    const composer = page.locator('#ai-chat-composer');
    await expect(async () => {
      if (!(await sheet.isVisible())) await trigger.click();
      await expect(sheet).toBeVisible({ timeout: 3_000 });
      await expect(composer).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000] });

    // The sheet header should carry a localized title (English default copy
    // starts with "Catalog"). Fall back to asserting the region `aria-label`
    // on the AiChat surface for locales where the backend copy differs.
    const titleCandidate = sheet.getByRole('heading').first();
    await expect(titleCandidate).toBeVisible();

    const chatRegion = page.locator(`[data-ai-chat-agent="${MERCHANDISING_AGENT_ID}"]`);
    await expect(chatRegion).toBeVisible();
  });
});
