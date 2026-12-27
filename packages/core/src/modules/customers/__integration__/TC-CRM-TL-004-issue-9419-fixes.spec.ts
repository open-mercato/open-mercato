import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { addBuckets, addDays, toUtcDateKey } from '@open-mercato/core/modules/customers/lib/dealsTimeline';
import {
  addTimelineDeal,
  cleanupTimelineScope,
  createTimelineScope,
  installDevNoticeHandler,
  openTimeline,
  timelineCard,
  timelineCell,
  type TimelineFixtureScope,
} from './helpers/timelineFixtures';
import { pickCalendarDate } from './helpers/timelineUi';

/**
 * TC-CRM-TL-004: Deals timeline accessibility, error surfacing, and closing modal labels (#9419)
 *
 * Covers all four sub-items reported in #9419:
 * 1. Current-period column header text and pill meet WCAG AA contrast (>= 4.5:1) across week/month/quarter views.
 * 2. "+N more" cell popover dialog exposes a non-empty accessible name via aria-labelledby.
 * 3. Rescheduling error from TimelineDealDrawer surfaces the specific server/guard error message instead of
 *    swallowing it behind the generic "Could not change the close date." fallback.
 * 4. Marking a deal won or lost from TimelineDealDrawer labels the back action "Back to timeline" and keeps
 *    the user on the timeline when clicked.
 */

export const integrationMeta = { dependsOnModules: ['customers', 'dictionaries'] };

type DictionarySummary = { id: string; key: string; isInherited?: boolean };

function todayKey(): string {
  return toUtcDateKey(new Date()) as string;
}

async function ensureLossReasonFixture(
  request: APIRequestContext,
  token: string,
  stamp: number,
): Promise<{ dictionaryId: string; entryId: string | null; updatedAt: string | null; label: string }> {
  const dictionariesResponse = await apiRequest(request, 'GET', '/api/dictionaries', { token });
  expect(dictionariesResponse.ok(), `GET /api/dictionaries: ${dictionariesResponse.status()}`).toBeTruthy();
  const dictionaries = await readJsonSafe<{ items?: DictionarySummary[] }>(dictionariesResponse);
  const dictionary = dictionaries?.items?.find(
    (item) => item.key === 'sales.deal_loss_reason' && item.isInherited !== true,
  );
  expect(dictionary, 'sales.deal_loss_reason dictionary exists').toBeDefined();
  const dictionaryId = dictionary!.id;

  const value = `tl9419_reason_${stamp}`;
  const label = `TL9419 Reason ${stamp}`;
  const createResponse = await apiRequest(request, 'POST', `/api/dictionaries/${dictionaryId}/entries`, {
    token,
    data: { value, label },
  });
  expect(createResponse.status(), await createResponse.text()).toBe(201);
  const created = await readJsonSafe<{
    id?: string;
    updatedAt?: string;
    entry?: { id?: string; updatedAt?: string };
  }>(createResponse);
  return {
    dictionaryId,
    entryId: created?.id ?? created?.entry?.id ?? null,
    updatedAt: created?.updatedAt ?? created?.entry?.updatedAt ?? null,
    label,
  };
}

async function measureCurrentHeaderContrast(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('[role="columnheader"][data-current-column="true"]');
    if (!header) return null;

    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const toSrgb = (cssColor: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3] / 255];
    };

    const compositeBackground = (element: HTMLElement): [number, number, number] => {
      const chain: HTMLElement[] = [];
      let cursor: HTMLElement | null = element;
      while (cursor) {
        chain.push(cursor);
        cursor = cursor.parentElement;
      }
      chain.reverse();
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 1, 1);
      for (const node of chain) {
        const bg = getComputedStyle(node).backgroundColor;
        if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') continue;
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, 1, 1);
      }
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2]];
    };

    const luminance = ([r, g, b]: [number, number, number]): number => {
      const channel = (value: number) => {
        const s = value / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };

    const contrastRatio = (fg: [number, number, number], bg: [number, number, number]): number => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const results: Array<{ text: string; ratio: number; fg: string; bg: string }> = [];
    const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
    const seen = new Set<HTMLElement>();
    let currentNode = walker.nextNode();
    while (currentNode) {
      const text = currentNode.textContent?.trim() ?? '';
      const parent = currentNode.parentElement;
      if (text && parent && !seen.has(parent) && !parent.classList.contains('sr-only')) {
        seen.add(parent);
        const rect = parent.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const style = getComputedStyle(parent);
          const bg = compositeBackground(parent);
          const [fr, fgG, fb, fa] = toSrgb(style.color);
          const fg: [number, number, number] = [
            Math.round(fr * fa + bg[0] * (1 - fa)),
            Math.round(fgG * fa + bg[1] * (1 - fa)),
            Math.round(fb * fa + bg[2] * (1 - fa)),
          ];
          results.push({
            text,
            ratio: Number(contrastRatio(fg, bg).toFixed(2)),
            fg: `rgb(${fg.join(', ')})`,
            bg: `rgb(${bg.join(', ')})`,
          });
        }
      }
      currentNode = walker.nextNode();
    }
    return results;
  });
}

test.describe('TC-CRM-TL-004: deals timeline contrast, named popover, drawer error surfacing, and Back to timeline', () => {
  test('current-period column header meets AA contrast and +N more popover has an accessible name', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    const token = await getAuthToken(request, 'admin');
    const adminUserId = getTokenScope(token).userId;
    const today = todayKey();
    let scope: TimelineFixtureScope | null = null;
    try {
      scope = await createTimelineScope(request, token, 'TC-CRM-TL-004-A11Y');
      for (let index = 0; index < 5; index += 1) {
        await addTimelineDeal(request, token, scope, {
          title: `TL004 Deal ${index} ${scope.stamp}`,
          date: today,
          ownerUserId: adminUserId,
          valueAmount: 2500 + index * 100,
        });
      }

      await installDevNoticeHandler(page);
      await login(page, 'admin');

      for (const bucket of ['week', 'month', 'quarter'] as const) {
        await openTimeline(page, `pipelineId=${scope.pipelineId}&bucket=${bucket}`);
        const measurements = await measureCurrentHeaderContrast(page);
        expect(measurements, `current column header exists in ${bucket} view`).not.toBeNull();
        expect(measurements!.length, `current column header has visible text in ${bucket} view`).toBeGreaterThan(0);
        for (const item of measurements!) {
          expect(
            item.ratio,
            `contrast in ${bucket} view for "${item.text}" (${item.fg} on ${item.bg}) must meet WCAG AA 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      await openTimeline(page, `pipelineId=${scope.pipelineId}&bucket=week`);
      const thisWeekCell = timelineCell(page, adminUserId, 1);
      const moreButton = thisWeekCell.getByRole('button', { name: /\+2 more/i });
      await expect(moreButton).toBeVisible();
      const moreContrast = await moreButton.evaluate((el) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        const chain: HTMLElement[] = [];
        let cursor: HTMLElement | null = el as HTMLElement;
        while (cursor) {
          chain.push(cursor);
          cursor = cursor.parentElement;
        }
        chain.reverse();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 1, 1);
        for (const node of chain) {
          const bg = getComputedStyle(node).backgroundColor;
          if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') continue;
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, 1, 1);
        }
        const bgData = ctx.getImageData(0, 0, 1, 1).data;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = getComputedStyle(el).color;
        ctx.fillRect(0, 0, 1, 1);
        const fgData = ctx.getImageData(0, 0, 1, 1).data;
        const alpha = fgData[3] / 255;
        const fg: [number, number, number] = [
          Math.round(fgData[0] * alpha + bgData[0] * (1 - alpha)),
          Math.round(fgData[1] * alpha + bgData[1] * (1 - alpha)),
          Math.round(fgData[2] * alpha + bgData[2] * (1 - alpha)),
        ];
        const bg: [number, number, number] = [bgData[0], bgData[1], bgData[2]];
        const lum = ([r, g, b]: [number, number, number]) => {
          const ch = (v: number) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
        };
        const l1 = lum(fg);
        const l2 = lum(bg);
        return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
      });
      expect(moreContrast ?? 0, '+2 more button in current column meets WCAG AA 4.5:1').toBeGreaterThanOrEqual(4.5);
      await moreButton.click();
      const namedDialog = page.getByRole('dialog', { name: /Week \d+/i }).last();
      await expect(namedDialog).toBeVisible();
      const labelledBy = await namedDialog.getAttribute('aria-labelledby');
      expect(labelledBy, 'popover dialog uses aria-labelledby').toBeTruthy();
      await page.keyboard.press('Escape');
      await expect(namedDialog).toBeHidden();
    } finally {
      await cleanupTimelineScope(request, token, scope);
    }
  });

  test('drawer surfaces specific reschedule error message and labels closing modals Back to timeline', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    const token = await getAuthToken(request, 'admin');
    const adminUserId = getTokenScope(token).userId;
    const today = todayKey();
    const targetDate = addDays(addBuckets(today, 'week', 1), 1);
    let scope: TimelineFixtureScope | null = null;
    let lossReason: { dictionaryId: string; entryId: string | null; updatedAt: string | null; label: string } | null = null;

    try {
      scope = await createTimelineScope(request, token, 'TC-CRM-TL-004-Drawer');
      lossReason = await ensureLossReasonFixture(request, token, scope.stamp);
      const wonDealId = await addTimelineDeal(request, token, scope, {
        title: `TL004 Won ${scope.stamp}`,
        date: today,
        ownerUserId: adminUserId,
        valueAmount: 5000,
      });
      const lostDealId = await addTimelineDeal(request, token, scope, {
        title: `TL004 Lost ${scope.stamp}`,
        date: today,
        ownerUserId: adminUserId,
        valueAmount: 3200,
      });

      await installDevNoticeHandler(page);
      await login(page, 'admin');
      await openTimeline(page, `pipelineId=${scope.pipelineId}`);

      // 1. Verify specific reschedule error is surfaced instead of swallowed into the generic message
      await timelineCard(page, wonDealId).click();
      const drawer = page.getByTestId('timeline-deal-drawer');
      await expect(drawer).toBeVisible();

      const customError = 'Record conflict detected';
      const interceptPut = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().method() === 'PUT') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({ error: customError }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/customers/deals', interceptPut);
      try {
        await drawer.getByRole('button', { name: 'Change close date' }).click();
        const closeDateDialog = page.getByRole('dialog').filter({ has: page.locator('[data-slot="date-picker-trigger"]') });
        await expect(closeDateDialog).toBeVisible();
        await pickCalendarDate(page, closeDateDialog.locator('[data-slot="date-picker-trigger"]'), targetDate);
        await closeDateDialog.getByRole('button', { name: 'Save' }).click();
        await expect(page.getByText(customError).first()).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText('Could not change the close date.')).toHaveCount(0);
        await closeDateDialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(closeDateDialog).toBeHidden();
      } finally {
        await page.unroute('**/api/customers/deals', interceptPut);
      }

      // 2. Mark won -> modal shows "Back to timeline" (not "Back to pipeline") and keeps user on timeline
      await drawer.getByRole('button', { name: 'Mark won' }).click();
      const backToTimelineWon = page.getByRole('button', { name: 'Back to timeline' });
      await expect(backToTimelineWon).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('button', { name: 'Back to pipeline' })).toHaveCount(0);
      await backToTimelineWon.click();
      await expect(backToTimelineWon).toBeHidden();
      await expect(page).toHaveURL(/\/backend\/customers\/deals\/timeline/);
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();

      // 3. Mark lost -> summary modal also shows "Back to timeline" (not "Back to pipeline")
      await timelineCard(page, lostDealId).click();
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: 'Mark lost' }).click();
      const confirmLostDialog = page.getByRole('dialog').filter({ hasText: /Mark deal as Lost/i });
      await expect(confirmLostDialog).toBeVisible();
      await confirmLostDialog.getByRole('button', { name: /Select loss reason/i }).click();
      await confirmLostDialog.getByRole('button', { name: new RegExp(lossReason.label) }).click();
      await confirmLostDialog.getByRole('button', { name: 'Mark as Lost' }).click();

      const backToTimelineLost = page.getByRole('button', { name: 'Back to timeline' });
      await expect(backToTimelineLost).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('button', { name: 'Back to pipeline' })).toHaveCount(0);
      await backToTimelineLost.click();
      await expect(backToTimelineLost).toBeHidden();
      await expect(page).toHaveURL(/\/backend\/customers\/deals\/timeline/);
    } finally {
      if (lossReason?.entryId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/dictionaries/${lossReason.dictionaryId}/entries/${lossReason.entryId}`,
          {
            token,
            headers: lossReason.updatedAt
              ? { 'x-om-ext-optimistic-lock-expected-updated-at': lossReason.updatedAt }
              : undefined,
          },
        ).catch(() => undefined);
      }
      await cleanupTimelineScope(request, token, scope);
    }
  });
});
