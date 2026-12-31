import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import {
  PROMOTIONS_PATH,
  createPromotionFixture,
  getPromotionDetail,
  uniqueStamp,
} from './helpers';

async function deletePromotionBestEffort(request: APIRequestContext, token: string, promotionId: string | null) {
  if (!promotionId) return;
  try {
    const detail = await getPromotionDetail(request, token, promotionId);
    await apiRequest(request, 'DELETE', `${PROMOTIONS_PATH}?id=${encodeURIComponent(promotionId)}`, {
      token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: detail.updatedAt },
    });
  } catch {
    // Best-effort cleanup so a closed request context never masks the test failure.
  }
}

test.use({ timezoneId: 'Europe/Warsaw' });

test.describe('TC-PROM-9258: promotions list date window display', () => {
  test('shows formatted start and end dates on promotion list cards in English and Polish', async ({
    page,
    request,
    baseURL,
  }) => {
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const ids: string[] = [];

    const endsOnlyName = `QA PROM 9258 EndsOnly ${stamp}`;
    const startsOnlyName = `QA PROM 9258 StartsOnly ${stamp}`;
    const bothDatesName = `QA PROM 9258 BothDates ${stamp}`;
    const noDatesName = `QA PROM 9258 NoDates ${stamp}`;

    try {
      const endsOnly = await createPromotionFixture(request, token, {
        name: endsOnlyName,
        startsAt: null,
        endsAt: '2026-10-31',
      });
      ids.push(endsOnly.id);

      const startsOnly = await createPromotionFixture(request, token, {
        name: startsOnlyName,
        startsAt: '2026-10-01',
        endsAt: null,
      });
      ids.push(startsOnly.id);

      const bothDates = await createPromotionFixture(request, token, {
        name: bothDatesName,
        startsAt: '2026-10-01',
        endsAt: '2026-10-31',
      });
      ids.push(bothDates.id);

      const noDates = await createPromotionFixture(request, token, {
        name: noDatesName,
        startsAt: null,
        endsAt: null,
      });
      ids.push(noDates.id);

      // Verify GET /api/promotions normalizes timestamps to UTC ISO-8601 strings
      const listResponse = await apiRequest(
        request,
        'GET',
        `${PROMOTIONS_PATH}?${new URLSearchParams({ search: stamp, pageSize: '50' })}`,
        { token },
      );
      expect(listResponse.status()).toBe(200);
      const listBody = await readJsonSafe<{
        items?: Array<{ id: string; startsAt: string | null; endsAt: string | null }>;
      }>(listResponse);
      const byId = new Map((listBody?.items ?? []).map((item) => [item.id, item]));
      expect(byId.get(endsOnly.id)).toMatchObject({
        startsAt: null,
        endsAt: '2026-10-31T23:59:59.999Z',
      });
      expect(byId.get(startsOnly.id)).toMatchObject({
        startsAt: '2026-10-01T00:00:00.000Z',
        endsAt: null,
      });
      expect(byId.get(bothDates.id)).toMatchObject({
        startsAt: '2026-10-01T00:00:00.000Z',
        endsAt: '2026-10-31T23:59:59.999Z',
      });
      expect(byId.get(noDates.id)).toMatchObject({
        startsAt: null,
        endsAt: null,
      });

      const listUrl = `/backend/promotions?${new URLSearchParams({ search: stamp })}`;
      const cardFor = (name: string) => page.locator('[data-slot="card-content"]').filter({ hasText: name });

      // 1. Verify English locale
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' });
      await page.goto(listUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

      const enEndsCard = cardFor(endsOnlyName);
      await expect(enEndsCard).toBeVisible();
      await expect(enEndsCard).toContainText(/Ends (?:Oct 31, 2026|10\/31\/2026|31\.10\.2026|2026-10-31)/);
      await expect(enEndsCard).not.toContainText('No date restriction');

      const enStartsCard = cardFor(startsOnlyName);
      await expect(enStartsCard).toBeVisible();
      await expect(enStartsCard).toContainText(/Starts (?:Oct 1, 2026|10\/0?1\/2026|0?1\.10\.2026|2026-10-01)/);
      await expect(enStartsCard).not.toContainText('No date restriction');

      const enBothCard = cardFor(bothDatesName);
      await expect(enBothCard).toBeVisible();
      await expect(enBothCard).toContainText(
        /Starts (?:Oct 1, 2026|10\/0?1\/2026|0?1\.10\.2026|2026-10-01) · Ends (?:Oct 31, 2026|10\/31\/2026|31\.10\.2026|2026-10-31)/,
      );
      await expect(enBothCard).not.toContainText('No date restriction');

      const enNoDatesCard = cardFor(noDatesName);
      await expect(enNoDatesCard).toBeVisible();
      await expect(enNoDatesCard).toContainText('No date restriction');

      // 2. Verify Polish locale (original issue #9258 reproduction)
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.goto(listUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

      const plEndsCard = cardFor(endsOnlyName);
      await expect(plEndsCard).toBeVisible();
      await expect(plEndsCard).toContainText(/Kończy się (?:31 paź 2026|31\.10\.2026|2026-10-31)/);
      await expect(plEndsCard).not.toContainText('Brak ograniczenia dat');

      const plStartsCard = cardFor(startsOnlyName);
      await expect(plStartsCard).toBeVisible();
      await expect(plStartsCard).toContainText(/Zaczyna się (?:1 paź 2026|0?1\.10\.2026|2026-10-01)/);
      await expect(plStartsCard).not.toContainText('Brak ograniczenia dat');

      const plBothCard = cardFor(bothDatesName);
      await expect(plBothCard).toBeVisible();
      await expect(plBothCard).toContainText(
        /Zaczyna się (?:1 paź 2026|0?1\.10\.2026|2026-10-01) · Kończy się (?:31 paź 2026|31\.10\.2026|2026-10-31)/,
      );
      await expect(plBothCard).not.toContainText('Brak ograniczenia dat');

      const plNoDatesCard = cardFor(noDatesName);
      await expect(plNoDatesCard).toBeVisible();
      await expect(plNoDatesCard).toContainText('Brak ograniczenia dat');
    } finally {
      for (const id of ids) {
        await deletePromotionBestEffort(request, token, id);
      }
    }
  });
});
