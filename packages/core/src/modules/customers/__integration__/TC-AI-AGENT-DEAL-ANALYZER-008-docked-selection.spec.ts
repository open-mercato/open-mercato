import { test, expect } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { createDealFixture, deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures';

export const integrationMeta = { dependsOnModules: ['ai_assistant'] };

const DEALS_PAGE = '/backend/customers/deals';

// Exercise the real organization switcher. Only deal rows and the chat response are stubbed.
test('docked Deal Analyzer sends only current selections across organization changes and reloads', async ({ page, request }) => {
  const token = await getAuthToken(request, 'superadmin');
  const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'));
  const stamp = Date.now();
  const name = `Analyzer sibling ${stamp}`;
  const organizationId = await createOrganizationFixture(request, token, { tenantId, name: `Analyzer home ${stamp}` });
  let sibling: string | null = null;
  try {
    sibling = await createOrganizationFixture(request, token, { tenantId, name });
    const cedar = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Cedar', status: 'open' };
    const moss = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Moss', status: 'open' };
    const maple = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: 'Maple', status: 'open' };
    await login(page, 'superadmin');
    await page.setViewportSize({ width: 1440, height: 950 });
    const url = new URL(page.url()).origin;
    await page.context().addCookies([
      { name: 'om_selected_tenant', value: tenantId, url },
      { name: 'om_selected_org', value: organizationId, url },
    ]);
    await page.route('**/api/customers/deals?*', async (route) => {
      const cookies = await page.context().cookies();
      const items = cookies.some((cookie) => cookie.name === 'om_selected_org' && cookie.value === sibling)
        ? [maple] : [cedar, moss];
      await route.fulfill({ json: { items, total: items.length, totalPages: 1 } });
    });
    const contexts: unknown[] = [];
    await page.route('**/api/ai_assistant/ai/chat?*', async (route) => {
      contexts.push(route.request().postDataJSON().pageContext);
      await route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: {"type":"text-delta","delta":"OK"}\n\ndata: [DONE]\n\n',
      });
    });
    await page.goto(DEALS_PAGE, { waitUntil: 'domcontentloaded' });
    const trigger = page.locator('[data-ai-deal-analyzer-trigger]');
    const sheet = page.locator('[data-ai-deal-analyzer-sheet]');
    const dock = page.locator('[data-ai-dock-panel]');
    const suggestions = dock.locator('[data-ai-chat-suggestions] button');
    const row = (title: string) => page.getByRole('row').filter({ hasText: title }).getByRole('checkbox');
    await expect(row('Cedar')).toBeVisible();
    await trigger.press('Enter');
    await expect(sheet.locator('[data-ai-chat-context-item]')).toContainText('2 deals in view');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await row('Cedar').click();
    await row('Moss').click();
    await trigger.click();
    await sheet.locator('[data-ai-deal-analyzer-dock]').click();
    await expect(dock.locator('[data-ai-chat-context-item]')).toContainText('2 deals selected');
    await row('Moss').click();
    await expect(dock.locator('[data-ai-chat-context-item]')).toContainText('1 deal selected');
    await row('Cedar').click();
    await expect(suggestions).toHaveCount(3);
    await row('Cedar').click();
    await expect(suggestions).toHaveCount(2);
    await suggestions.nth(1).click();
    await expect.poll(() => contexts.length, 'selected deal request').toBe(1);
    expect(contexts[0]).toMatchObject({ entityType: 'customers.deal', recordId: cedar.id });
    await expect(dock.getByRole('log')).toContainText('OK');

    await page.getByRole('button', { name: /^Organization:/ }).first().click();
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('button', { name: `Organization: ${name}`, exact: true })).toBeVisible();
    await expect(row('Maple')).toBeVisible();
    await expect(dock.locator('[data-ai-chat-context-item]')).toContainText('1 deal in view');
    await dock.locator('#ai-chat-composer').fill('Review opportunities after switching organizations.');
    await dock.locator('#ai-chat-composer').press('Enter');
    await expect.poll(() => contexts.length, 'request after switching organizations').toBe(2);
    expect(contexts[1]).toMatchObject({ recordId: null });
    await expect(dock.getByRole('log')).toContainText('Review opportunities after switching organizations.');
    await expect(dock.getByRole('log')).toContainText('OK');
    await page.reload({ waitUntil: 'domcontentloaded' });
    // The table can finish loading before the top bar restores the active organization and chat session.
    await expect(page.getByRole('button', { name: `Organization: ${name}`, exact: true })).toBeVisible();
    await expect(row('Maple')).toBeVisible();
    await expect(dock.locator('[data-ai-chat-context-item]')).toContainText('1 deal in view');
    await expect(dock.getByRole('textbox', { name: 'Message composer' })).toBeVisible();
    const notice = page.getByRole('region', { name: 'Enterprise GDPR notice' });
    if (await notice.isVisible()) {
      await notice.getByRole('button', { name: 'Dismiss' }).click();
      await expect(notice).toBeHidden();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await trigger.click();
    await expect(sheet.locator('[data-ai-chat-context-item]')).toContainText('1 deal in view');
    const composer = sheet.getByRole('textbox', { name: 'Message composer' });
    await composer.click();
    await expect(composer).toBeFocused();
    await composer.fill('Review opportunities after reload.');
    const send = sheet.getByRole('button', { name: 'Send message', exact: true });
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(() => contexts.length, 'mobile request after reload').toBe(3);
    expect(contexts[2]).toMatchObject({ recordId: null });
    await expect(sheet.getByRole('log')).toContainText('Review opportunities after reload.');
  } finally {
    await deleteOrganizationIfExists(request, token, sibling);
    await deleteOrganizationIfExists(request, token, organizationId);
  }
});

test('a Polish Deals reader can analyze one deal without Staff or pipeline access', async ({ page, request }) => {
  const admin = await getAuthToken(request, 'admin');
  const actor = await createMinimalRoleUser(request, {
    label: 'analyzer-reader',
    features: ['customers.deals.view', 'ai_assistant.view'],
  });
  let dealId: string | null = null;
  try {
    const title = `Analyzer${Date.now()}`;
    dealId = await createDealFixture(request, admin, { title, status: 'open' });
    await actor.openSession(page, { locale: 'pl' });
    const optionalLookups: string[] = [];
    page.on('request', (req) => {
      const { pathname } = new URL(req.url());
      // Check the resource regardless of which module serves it, including the legacy roster redirect.
      if (/\/(?:team-members\/assignable|assignable-staff|pipelines)\/?$/.test(pathname)) {
        optionalLookups.push(pathname);
      }
    });
    await page.goto(`${DEALS_PAGE}?search=${title}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('row').filter({ hasText: title }).getByRole('checkbox').click();
    await page.locator('[data-ai-deal-analyzer-trigger]').click();
    const sheet = page.locator('[data-ai-deal-analyzer-sheet]');
    await expect(sheet.locator('[data-ai-chat-context-item]')).toContainText('Wybrano 1 szansę');
    expect(optionalLookups).toEqual([]);
  } finally {
    await deleteEntityByBody(request, admin, '/api/customers/deals', dealId);
    await actor.cleanup();
  }
});
