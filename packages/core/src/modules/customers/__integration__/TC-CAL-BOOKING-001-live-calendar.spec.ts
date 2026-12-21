import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { INTERACTIONS_PATH, localTimeAt, waitForCalendarLoaded } from './helpers/calendarFixtures';

async function createBooking(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  input: { personId: string; title: string; scheduledAt: Date; source: string },
): Promise<string> {
  const response = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
    token,
    data: {
      entityId: input.personId,
      interactionType: 'meeting',
      title: input.title,
      status: 'planned',
      scheduledAt: input.scheduledAt.toISOString(),
      durationMinutes: 30,
      source: input.source,
    },
  });
  expect(response.status()).toBe(201);
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(typeof body?.id).toBe('string');
  return body!.id!;
}

async function readInteractionStatus(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string,
): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `${INTERACTIONS_PATH}?ids=${encodeURIComponent(id)}&pageSize=1`, { token });
  const body = await readJsonSafe<{ items?: Array<{ id: string; status?: string }> }>(response);
  return body?.items?.find((item) => item.id === id)?.status ?? null;
}

/**
 * TC-CAL-BOOKING-001: calendar day view for externally created bookings.
 *
 * Covers the guided-tour anchors (day view, event block with id/time params, source badge,
 * cancel action, person upcoming/tasks sections), live refresh through the
 * `customers.calendar.changed` DOM-bridge signal (a booking created by API appears without a
 * reload), and the cancel action going through POST /api/customers/interactions/cancel so the
 * `customers.interaction.canceled` lifecycle event is emitted.
 */
test('TC-CAL-BOOKING-001: day view anchors, live refresh and cancel through the cancel command', async ({ page, request }) => {
  const stamp = Date.now();
  const titlePrefix = `QA Voice Booking ${stamp}`;
  const interactionIds: string[] = [];
  let token: string | null = null;
  let personId: string | null = null;

  try {
    token = await getAuthToken(request, 'admin');
    personId = await createPersonFixture(request, token, {
      firstName: 'Voice',
      lastName: `Caller${stamp}`,
      displayName: `${titlePrefix} Caller`,
    });
    const firstId = await createBooking(request, token, {
      personId,
      title: `${titlePrefix} first`,
      scheduledAt: localTimeAt(0, 12),
      source: 'voice_agent',
    });
    interactionIds.push(firstId);

    await login(page, 'admin');
    await page.goto('/backend/calendar?view=day');
    await waitForCalendarLoaded(page);
    await page.locator('[data-calendar-search]').fill(titlePrefix);
    await page.locator('[data-calendar-search]').blur();

    await expect(page.locator('[data-tour="customers.calendar.day-view"]')).toBeVisible();
    const firstBlock = page.locator(`[data-tour="customers.calendar.event"][data-tour-params*="${firstId}"]`);
    await expect(firstBlock).toBeVisible();
    const params = JSON.parse((await firstBlock.getAttribute('data-tour-params')) ?? '{}') as { id?: string; time?: string };
    expect(params.id).toBe(firstId);
    expect(params.time).toMatch(/^\d{2}:\d{2}$/);

    const secondId = await createBooking(request, token, {
      personId,
      title: `${titlePrefix} second`,
      scheduledAt: localTimeAt(0, 14),
      source: 'voice_agent',
    });
    interactionIds.push(secondId);
    await expect(
      page.locator(`[data-tour="customers.calendar.event"][data-tour-params*="${secondId}"]`),
      'a booking created elsewhere appears without reloading the page',
    ).toBeVisible({ timeout: 20_000 });

    await firstBlock.click();
    const sourceBadge = page.locator('[data-tour="customers.calendar.event-source"]');
    await expect(sourceBadge).toBeVisible();
    await expect(sourceBadge).toContainText('voice_agent');

    const cancelRequest = page.waitForRequest((candidate) =>
      candidate.method() === 'POST' && new URL(candidate.url()).pathname === `${INTERACTIONS_PATH}/cancel`);
    await page.locator('[data-tour="customers.calendar.event-cancel"]').click();
    const sent = await cancelRequest;
    expect(sent.postDataJSON()).toEqual({ id: firstId });
    await expect.poll(() => readInteractionStatus(request, token!, firstId)).toBe('canceled');

    await page.goto(`/backend/customers/people-v2/${personId}`);
    await expect(page.locator('[data-tour="customers.person.upcoming"]')).toBeVisible();
  } finally {
    for (const id of interactionIds) {
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, id);
    }
    await deleteEntityIfExists(request, token, '/api/customers/people', personId);
  }
});
