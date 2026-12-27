import { test, expect } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import { deleteEntityIfExists, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures';

/**
 * TC-CRM-031: DataTable Advanced Filter Builder
 * Verifies that the advanced filter builder can add conditions,
 * apply them, and the results are filtered accordingly.
 */
test.describe('TC-CRM-031: DataTable Advanced Filter Builder', () => {
  test('should filter people using advanced filter with contains condition', async ({ page, request }) => {
    test.slow();

    let token: string | null = null;
    let personId: string | null = null;
    const ts = Date.now();
    const uniqueName = `QAFilter TC031${ts}`;

    try {
      token = await getAuthToken(request);

      const createResponse = await apiRequest(request, 'POST', '/api/customers/people', {
        token,
        data: { firstName: 'QAFilter', lastName: `TC031${ts}`, displayName: uniqueName, status: 'active' },
      });
      expect(createResponse.ok(), `Create person failed: ${await createResponse.text()}`).toBeTruthy();
      const body = (await readJsonSafe<{ id?: unknown }>(createResponse)) ?? {};
      personId = typeof body.id === 'string' ? body.id : null;
      expect(personId).toBeTruthy();

      await login(page, 'admin');
      await page.goto('/backend/customers/people', { waitUntil: 'domcontentloaded' });
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      // Wait until the lazy backend chrome has loaded before opening its nested popovers.
      await expect(page.getByRole('button', { name: /^Organization:/ }).first()).toBeVisible();

      const advancedFilterToggle = page.getByTestId('advanced-filter-trigger').first();
      await expect(advancedFilterToggle).toBeVisible();
      await advancedFilterToggle.click();

      const panel = page.locator('[data-testid="advanced-filter-panel"]').first();
      await expect(panel).toBeVisible();

      const addConditionButton = panel.getByRole('button', { name: /add condition/i }).first();
      await addConditionButton.click();

      const searchInput = page.getByPlaceholder(/search field/i).first();
      await expect(searchInput).toBeVisible();
      await searchInput.fill('Name');
      await page.getByRole('option', { name: /^Name$/i }).click();

      const valueInput = page.locator('input[aria-label="Text value"]').first();
      await valueInput.fill(`TC031${ts}`);

      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});

      await expect
        .poll(
          async () => {
            const text = await page.locator('tbody').textContent();
            return text?.includes(`TC031${ts}`) ?? false;
          },
          { timeout: 15000 },
        )
        .toBe(true);
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/people', personId);
    }
  });

  test('should toggle multi-value status options by click and Space without nested controls', async ({ page, request }) => {
    test.slow();

    const ts = Date.now();
    const fixtures: Array<{ id: string; updatedAt: string | null; label: string }> = [];
    let token: string | null = null;
    const nestingWarnings: string[] = [];
    page.on('console', (message) => {
      const text = message.text();
      if (/cannot be a descendant of|cannot contain a nested/i.test(text)) nestingWarnings.push(text);
    });

    try {
      token = await getAuthToken(request);
      const previousTimestamp = ts - 1;
      const entries = [
        // The People filter sorts by label; group fixtures by run before suffix
        // so the keyboard destination is stable when older statuses remain.
        { value: `qa_status_${ts}_a`, label: `QA Status ${ts} A` },
        { value: `qa_status_${ts}_b`, label: `QA Status ${ts} B` },
        // Simulate records left by a previous interrupted test attempt.
        { value: `qa_status_a_${previousTimestamp}`, label: `QA Status A ${previousTimestamp}` },
        { value: `qa_status_b_${previousTimestamp}`, label: `QA Status B ${previousTimestamp}` },
      ];
      for (const data of entries) {
        const { label } = data;
        const response = await apiRequest(request, 'POST', '/api/customers/dictionaries/statuses', { token, data });
        expect(response.status(), await response.text()).toBe(201);
        const created = (await readJsonSafe<{ id?: string; updatedAt?: string }>(response)) ?? {};
        expect(created.id).toBeTruthy();
        fixtures.push({ id: created.id as string, updatedAt: created.updatedAt ?? null, label });
      }
      const [first, second] = fixtures;

      await login(page, 'admin');
      await page.goto('/backend/customers/people', { waitUntil: 'domcontentloaded' });
      await page.getByText('Loading table', { exact: false }).waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      // Wait until the lazy backend chrome has loaded before opening its nested popovers.
      await expect(page.getByRole('button', { name: /^Organization:/ }).first()).toBeVisible();

      await page.getByTestId('advanced-filter-trigger').first().click();
      const panel = page.locator('[data-testid="advanced-filter-panel"]').first();
      await expect(panel).toBeVisible();
      await panel.getByRole('button', { name: /add condition/i }).first().click();

      const searchInput = page.getByPlaceholder(/search field/i).first();
      await expect(searchInput).toBeVisible();
      await searchInput.fill('Status');
      await page.getByRole('option', { name: /^Status$/i }).first().click();

      await panel.getByRole('combobox', { name: /select operator/i }).first().click();
      await page.getByRole('option', { name: /^is any of$/i }).click();

      await panel.getByTestId('multi-value-trigger').first().click();
      const listbox = page.locator('[role="listbox"][aria-multiselectable="true"]');
      await expect(listbox).toBeVisible();
      const firstOption = listbox.getByRole('option', { name: first.label });
      const secondOption = listbox.getByRole('option', { name: second.label });
      await expect(firstOption).toHaveAttribute('aria-selected', 'false');
      await expect(firstOption.locator('[data-state="unchecked"]')).toHaveCount(1);

      await firstOption.click();
      await expect(firstOption).toHaveAttribute('aria-selected', 'true');
      await expect(firstOption.locator('[data-state="checked"]')).toHaveCount(1);

      await firstOption.focus();
      await page.keyboard.press('Space');
      await expect(firstOption).toHaveAttribute('aria-selected', 'false');
      await expect(firstOption.locator('[data-state="unchecked"]')).toHaveCount(1);
      await page.keyboard.press('Space');
      await expect(firstOption).toHaveAttribute('aria-selected', 'true');
      await expect(firstOption).toBeFocused();

      await page.keyboard.press('Tab');
      await expect(secondOption).toBeFocused();
      await page.keyboard.press('Space');
      await expect(secondOption).toHaveAttribute('aria-selected', 'true');
      await expect(secondOption.locator('[data-state="checked"]')).toHaveCount(1);

      await expect(listbox.locator('[role="option"] button, [role="option"] [role="checkbox"]')).toHaveCount(0);
      expect(nestingWarnings).toEqual([]);
    } finally {
      for (const fixture of fixtures) {
        if (!token) break;
        await apiRequest(request, 'DELETE', `/api/customers/dictionaries/statuses/${fixture.id}`, {
          token,
          headers: fixture.updatedAt ? { 'x-om-ext-optimistic-lock-expected-updated-at': fixture.updatedAt } : undefined,
        }).catch(() => {});
      }
    }
  });
});
