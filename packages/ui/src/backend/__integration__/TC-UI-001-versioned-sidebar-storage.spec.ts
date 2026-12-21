import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';

const OPEN_GROUPS_KEY = 'om:sidebarOpenGroups';
const COLLAPSED_KEY = 'om:sidebarCollapsed';

type SidebarGroupsPreference = {
  v: number;
  data: Record<string, boolean>;
};

test.afterEach(async ({ page }) => {
  if (page.isClosed()) return;
  await page.evaluate(({ openGroupsKey, collapsedKey }) => {
    localStorage.removeItem(openGroupsKey);
    localStorage.removeItem(collapsedKey);
    document.cookie = 'om_sidebar_collapsed=; path=/; max-age=0';
  }, { openGroupsKey: OPEN_GROUPS_KEY, collapsedKey: COLLAPSED_KEY }).catch(() => {});
});

test('TC-UI-001: sidebar storage preserves versioned groups, raw flags, and legacy preferences', async ({ page, request, baseURL }) => {
  const readGroups = async (): Promise<SidebarGroupsPreference | null> => {
    const stored = await page.evaluate((key) => localStorage.getItem(key), OPEN_GROUPS_KEY);
    return stored === null ? null : JSON.parse(stored);
  };
  const sidebar = page.getByTestId('sidebar');
  const toggleSidebar = page.getByRole('button', { name: 'Toggle sidebar', exact: true });

  const token = await getAuthToken(request, 'admin');
  await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' });
  await page.goto('/backend', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });

  // Pick an expanded group that does not contain the active /backend link,
  // because AppShell auto-expands the active route's group on navGroups refresh.
  const expandedGroups = sidebar.getByRole('button', { expanded: true });
  await expect(expandedGroups.first()).toBeVisible();
  const groupName = await expandedGroups.evaluateAll((buttons) => {
    const nonActive = buttons.find((button) => {
      const container = button.parentElement;
      return container ? !container.querySelector('a[href="/backend"]') : true;
    });
    return ((nonActive ?? buttons[0])?.textContent ?? '').trim();
  });
  const group = sidebar.getByRole('button', { name: groupName, exact: true });
  const groupKey = await test.step('Persist a collapsed group in a versioned envelope and restore it on reload', async () => {
    await group.click();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => Object.values((await readGroups())?.data ?? {}), { timeout: 5_000 }).toContain(false);

    const preference = await readGroups();
    expect(preference).toEqual({ v: 1, data: expect.any(Object) });
    const closedGroupKeys = Object.entries(preference?.data ?? {})
      .filter(([, isOpen]) => isOpen === false)
      .map(([key]) => key);
    expect(closedGroupKeys).toHaveLength(1);
    const [closedGroupKey] = closedGroupKeys;

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(readGroups, { timeout: 5_000 }).toEqual({ v: 1, data: expect.objectContaining({ [closedGroupKey]: false }) });
    return closedGroupKey;
  });

  await test.step('Keep the sidebar collapse preference as a raw scalar', async () => {
    await toggleSidebar.click();
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), COLLAPSED_KEY), { timeout: 5_000 }).toBe('1');
    await expect(group).toBeHidden();

    await toggleSidebar.click();
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), COLLAPSED_KEY), { timeout: 5_000 }).toBe('0');
    await expect(group).toBeVisible();
  });

  await test.step('Migrate a legacy bare group map without discarding its closed state', async () => {
    await group.click();
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(readGroups, { timeout: 5_000 }).toEqual({ v: 1, data: expect.objectContaining({ [groupKey]: true }) });

    await page.evaluate(({ key, groupKey }) => {
      localStorage.setItem(key, JSON.stringify({ [groupKey]: false }));
    }, { key: OPEN_GROUPS_KEY, groupKey });
    await page.reload({ waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });
    await expect(group).toBeVisible();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(readGroups, { timeout: 5_000 }).toEqual({ v: 1, data: expect.objectContaining({ [groupKey]: false }) });

    await group.click();
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(readGroups, { timeout: 5_000 }).toEqual({ v: 1, data: expect.objectContaining({ [groupKey]: true }) });
  });
});
