import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createInteractionFixture,
  escapeRegExp,
  INTERACTIONS_PATH,
  mondayWeekRange,
  waitForCalendarLoaded,
} from './helpers/calendarFixtures';

/**
 * TC-CAL-8878: Calendar week-view polish (#8878).
 *
 * Covers:
 * - F3: 30-minute compact blocks truncate cleanly on one line (no clipped 2nd line).
 * - F4: "+N more" overflow tiles on different days expose distinct accessible names
 *   including the weekday/date in both EN and PL.
 * - F5: Keyboard focus on the overflow tile displays a high-contrast ring (not the
 *   faint shadow-focus halo).
 * - F6: At 900 px viewport width, overflow tile headers never truncate mid-word
 *   (no "+4 wi…" or "+4 mo…").
 * - F7: Polish conflict badge uses proper Polish pluralization ("3 konflikty", not
 *   "3 konfliktów").
 */
test.describe('TC-CAL-8878: Calendar week-view compact blocks, overflow names, narrow width, and Polish plurals', () => {
  test('compact 30-min blocks truncate cleanly on one line without clipping a second line', async ({ page, request }) => {
    test.slow();
    const stamp = Date.now();
    const titles = [
      `Design Review ${stamp}`,
      `Solar Audit ${stamp}`,
      `Analytics Sync ${stamp}`,
    ];
    let adminToken: string | null = null;
    let personId: string | null = null;
    const meetingIds: string[] = [];

    const monday = mondayWeekRange(new Date()).from;
    const slotHour = 9 + (test.info().retry % 3);
    const start = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate(), slotHour, 0, 0, 0);

    try {
      adminToken = await getAuthToken(request, 'admin');
      const scope = getTokenScope(adminToken);
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Cal8878',
        lastName: `Compact${stamp}`,
        displayName: `Cal8878 Compact ${stamp}`,
      });
      for (const title of titles) {
        meetingIds.push(await createInteractionFixture(request, adminToken, {
          entityId: personId,
          interactionType: 'meeting',
          title,
          status: 'planned',
          scheduledAt: start,
          durationMinutes: 30,
          ownerUserId: scope.userId,
        }));
      }

      await page.setViewportSize({ width: 1920, height: 900 });
      await login(page, 'admin');
      await page.goto('/backend/calendar');
      await waitForCalendarLoaded(page);
      const searchInput = page.locator('[data-calendar-search]');
      await searchInput.fill(String(stamp));
      await searchInput.blur();

      for (const title of titles) {
        const block = page.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)}, `) });
        await expect(block).toBeVisible();
        await block.scrollIntoViewIfNeeded();
        const metrics = await block.evaluate((button, text) => {
          const spans = Array.from(button.querySelectorAll('span'));
          const titleSpan = spans.find((span) => span.children.length === 0 && span.textContent?.trim() === text);
          if (!titleSpan) return null;
          const style = window.getComputedStyle(titleSpan);
          return {
            whiteSpace: style.whiteSpace,
            textOverflow: style.textOverflow,
            scrollHeight: titleSpan.scrollHeight,
            clientHeight: titleSpan.clientHeight,
            buttonWidth: button.getBoundingClientRect().width,
            buttonHeight: button.getBoundingClientRect().height,
          };
        }, title);
        expect(metrics, `title span should render for "${title}"`).not.toBeNull();
        expect(metrics!.whiteSpace).toBe('nowrap');
        expect(metrics!.textOverflow).toBe('ellipsis');
        expect(metrics!.scrollHeight).toBeLessThanOrEqual(metrics!.clientHeight + 1);
      }
    } finally {
      for (const meetingId of meetingIds) {
        await deleteEntityIfExists(request, adminToken, INTERACTIONS_PATH, meetingId);
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId);
    }
  });

  test('overflow tiles include day names, stay untruncated at 900 px, show a visible focus ring, and pluralize Polish conflicts', async ({ page, request }) => {
    test.slow();
    const stamp = Date.now();
    const monday = mondayWeekRange(new Date()).from;
    const thursday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3, 10, 0, 0, 0);
    const friday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 4, 10, 0, 0, 0);
    const fridayConflictStart = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 4, 14, 0, 0, 0);

    let adminToken: string | null = null;
    let personId: string | null = null;
    const meetingIds: string[] = [];

    try {
      adminToken = await getAuthToken(request, 'admin');
      const scope = getTokenScope(adminToken);
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Cal8878',
        lastName: `Overflow${stamp}`,
        displayName: `Cal8878 Overflow ${stamp}`,
      });

      // Five overlapping meetings on Thursday and five on Friday (10:00-11:00) → "+4 more" tile per day.
      for (let index = 0; index < 5; index += 1) {
        meetingIds.push(await createInteractionFixture(request, adminToken, {
          entityId: personId,
          interactionType: 'meeting',
          title: `Thu ${stamp} #${index + 1}`,
          status: 'planned',
          scheduledAt: thursday,
          durationMinutes: 60,
          ownerUserId: null,
        }));
        meetingIds.push(await createInteractionFixture(request, adminToken, {
          entityId: personId,
          interactionType: 'meeting',
          title: `Fri ${stamp} #${index + 1}`,
          status: 'planned',
          scheduledAt: friday,
          durationMinutes: 60,
          ownerUserId: null,
        }));
      }

      // Three overlapping meetings sharing owner on Friday afternoon → "3 konflikty" in PL.
      for (let index = 0; index < 3; index += 1) {
        meetingIds.push(await createInteractionFixture(request, adminToken, {
          entityId: personId,
          interactionType: 'meeting',
          title: `FriConflict ${stamp} #${index + 1}`,
          status: 'planned',
          scheduledAt: fridayConflictStart,
          durationMinutes: 60,
          ownerUserId: scope.userId,
        }));
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, 'admin');
      await page.goto('/backend/calendar');
      await waitForCalendarLoaded(page);
      const searchInput = page.locator('[data-calendar-search]');
      await searchInput.fill(String(stamp));
      await searchInput.blur();

      const thuOverflow = page.getByRole('button', { name: /4 more events, .*Thursday/ });
      const friOverflow = page.getByRole('button', { name: /4 more events, .*Friday/ });
      await expect(thuOverflow).toHaveCount(1);
      await expect(friOverflow).toHaveCount(1);
      const [thuName, friName] = await Promise.all([
        thuOverflow.getAttribute('aria-label'),
        friOverflow.getAttribute('aria-label'),
      ]);
      expect(thuName).not.toBe(friName);

      // Keyboard focus renders a visible ring instead of the faint shadow-focus halo.
      await thuOverflow.scrollIntoViewIfNeeded();
      await thuOverflow.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(thuOverflow).toBeFocused();
      const focusClasses = await thuOverflow.getAttribute('class');
      expect(focusClasses).toContain('focus-visible:ring-2');
      expect(focusClasses).toContain('focus-visible:ring-primary');

      // At 900 px the EN overflow header never truncates mid-word.
      await page.setViewportSize({ width: 900, height: 800 });
      await expect(thuOverflow).toBeVisible();
      await expect.poll(async () => {
        const info = await thuOverflow.evaluate((button) => {
          const span = button.querySelector('span');
          if (!span) return null;
          return {
            text: span.textContent?.trim() ?? '',
            scrollWidth: span.scrollWidth,
            clientWidth: span.clientWidth,
          };
        });
        return Boolean(info && /^(\+4 more|\+4)$/.test(info.text) && info.scrollWidth <= info.clientWidth + 1);
      }, { message: 'EN overflow header should fit without mid-word truncation at 900 px' }).toBe(true);

      // Switch to Polish locale and verify F4, F6 at 900 px, and F7 plural badge ("3 konflikty").
      const origin = new URL(page.url()).origin;
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: origin }]);
      await page.goto('/backend/calendar');
      const plSearch = page.locator('[data-calendar-search]');
      await expect(plSearch).toBeVisible();
      await expect(page.getByText('Wczytywanie kalendarza…')).toBeHidden();
      await plSearch.fill(String(stamp));
      await plSearch.blur();

      const thuPl = page.getByRole('button', { name: /Więcej wydarzeń: 4, .*czwartek/ });
      const friPl = page.getByRole('button', { name: /Więcej wydarzeń: 4, .*piątek/ });
      await expect(thuPl).toHaveCount(1);
      await expect(friPl).toHaveCount(1);

      await expect.poll(async () => {
        const info = await thuPl.evaluate((button) => {
          const span = button.querySelector('span');
          if (!span) return null;
          return {
            text: span.textContent?.trim() ?? '',
            scrollWidth: span.scrollWidth,
            clientWidth: span.clientWidth,
          };
        });
        return Boolean(info && /^(\+4 więcej|\+4)$/.test(info.text) && info.scrollWidth <= info.clientWidth + 1);
      }, { message: 'PL overflow header should fit without mid-word truncation at 900 px' }).toBe(true);

      await expect(page.getByText('3 konflikty')).toBeVisible();
      await expect(page.getByText('3 konfliktów')).toHaveCount(0);
    } finally {
      await page.context().clearCookies({ name: 'locale' }).catch(() => {});
      for (const meetingId of meetingIds) {
        await deleteEntityIfExists(request, adminToken, INTERACTIONS_PATH, meetingId);
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId);
    }
  });
});
