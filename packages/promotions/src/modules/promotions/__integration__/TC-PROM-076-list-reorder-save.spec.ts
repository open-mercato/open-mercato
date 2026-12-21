import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken, apiRequest } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createPromotionFixture, deletePromotionIfExists, PROMOTIONS_PATH, uniqueStamp } from './helpers';

test.describe('TC-PROM-076: promotions list drag-sort and save', () => {
  test('keyboard reorder stays staged and saves alongside settings for the same row', async ({ page, request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const searchFragment = `QA PROM 076 ${stamp}`;
    const names = [`${searchFragment} A`, `${searchFragment} B`];
    const ids: string[] = [];

    const readList = async () => {
      const params = new URLSearchParams({ search: stamp, sortField: 'order', sortDir: 'asc' });
      const response = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}?${params}`, { token });
      expect(response.status()).toBe(200);
      const body = await readJsonSafe<{ items: Array<{ id: string; active: boolean; cumulative: boolean }> }>(response);
      expect(body?.items).toHaveLength(2);
      return body!.items;
    };

    try {
      const first = await createPromotionFixture(request, token, { name: names[0], order: 9001 });
      ids.push(first.id);

      await login(page, 'admin');
      const listUrl = (search: string) => `/backend/promotions?${new URLSearchParams({ search })}`;
      await page.goto(listUrl(stamp), { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');
      const cards = page.locator('[data-slot="card-content"]').filter({ hasText: searchFragment });
      await expect(cards).toHaveCount(1);
      await expect(cards.first().getByRole('button', { name: /^Reorder / })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0);

      const second = await createPromotionFixture(request, token, { name: names[1], order: 9002 });
      ids.push(second.id);
      await page.goto(listUrl(stamp), { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');
      await expect(cards).toHaveCount(2);
      await expect(cards.first()).toContainText(names[0]);
      await expect(cards.first().locator('dl')).toContainText('Uses');
      await expect(page.getByRole('button', { name: /^(Move up|Move down)$/ })).toHaveCount(0);

      const movedCard = cards.filter({ hasText: names[1] });
      const handle = movedCard.getByRole('button', { name: `Reorder ${names[1]}` });
      await handle.focus();
      await page.keyboard.press('Space');
      await expect(handle).toHaveAttribute('aria-pressed', 'true');
      const liveRegion = page.locator('[id^="DndLiveRegion-"]');
      await expect(liveRegion).toContainText(`was moved over droppable area ${ids[1]}`);
      await page.keyboard.press('ArrowUp');
      await expect(liveRegion).toContainText(`was moved over droppable area ${ids[0]}`);
      await page.keyboard.press('Space');

      await expect(cards.first()).toContainText(names[1]);
      await expect(page.getByRole('button', { name: 'Save order', exact: true })).toBeVisible();
      const stagedOrder = await readList();
      expect(stagedOrder.map(({ id }) => id)).toEqual(ids);

      await movedCard.getByRole('switch', { name: 'Active' }).click();
      expect((await readList())[1].active).toBe(false);
      await page.getByRole('button', { name: 'Save list changes', exact: true }).click();
      await expect(page.getByText('Promotions updated').first()).toBeVisible();
      await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0);
      await expect.poll(readList).toEqual([
        expect.objectContaining({ id: ids[1], active: true }),
        expect.objectContaining({ id: ids[0], active: false }),
      ]);

      const cumulative = movedCard.getByRole('switch', { name: 'Cumulative' });
      const previousCumulative = (await readList())[0].cumulative;
      await cumulative.click();
      await page.getByRole('button', { name: 'Save settings', exact: true }).click();
      await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0);
      await expect.poll(async () => (await readList())[0].cumulative).toBe(!previousCumulative);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');
      await expect(cards).toHaveCount(2);
      await expect(cards.first()).toContainText(names[1]);
    } finally {
      for (const id of ids) await deletePromotionIfExists(request, token, id);
    }
  });
});
