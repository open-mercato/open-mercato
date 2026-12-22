import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';

type DashboardLayoutItem = {
  id: string;
  widgetId: string;
  order?: number;
  priority?: number;
  size?: 'sm' | 'md' | 'lg';
  settings?: unknown;
};

type DashboardView = { id: string; name: string; items: DashboardLayoutItem[] };

type DashboardLayoutPayload = {
  items: DashboardLayoutItem[];
  preferences?: Record<string, unknown>;
  presets?: DashboardView[];
  activePresetId?: string;
  homeDefault?: string;
};

type DashboardLayoutResponse = {
  layout?: Partial<DashboardLayoutPayload>;
};

type UserWidgetsResponse = {
  mode?: 'inherit' | 'override';
  widgetIds?: string[];
  scope?: {
    tenantId?: string | null;
    organizationId?: string | null;
  };
};

type FeatureCheckResponse = {
  userId?: string | null;
};

function normalizeLayoutPayload(body: DashboardLayoutResponse | null): DashboardLayoutPayload {
  const layout = body?.layout ?? {};
  return {
    items: layout.items ?? [],
    ...(layout.preferences ? { preferences: layout.preferences } : {}),
    presets: layout.presets ?? [],
    ...(layout.activePresetId ? { activePresetId: layout.activePresetId } : {}),
    ...(layout.homeDefault ? { homeDefault: layout.homeDefault } : {}),
  };
}

async function readJsonSafe<T>(response: { text(): Promise<string> }): Promise<T | null> {
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * TC-ADMIN-011: User Widget Override And Dashboard Enablement
 *
 * Verifies that an admin can:
 * 1) enable a widget override for their own user account in Dashboard Widgets
 * 2) add the selected widgets to an empty dashboard view and save it.
 */
test.describe('TC-ADMIN-011: User Widget Override And Dashboard Enablement', () => {
  test('should enable widgets for current admin user and switch them on in dashboard', async ({ page, request }) => {
    test.slow();

    const token = await getAuthToken(request, 'admin');

    let adminUserId: string | null = null;
    let originalWidgetMode: 'inherit' | 'override' = 'inherit';
    let originalWidgetIds: string[] = [];
    let originalTenantId: string | null = null;
    let originalOrganizationId: string | null = null;
    let originalLayout: DashboardLayoutPayload | null = null;

    try {
      const featureCheckResponse = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token,
        data: { features: ['auth.users.edit'] },
      });
      const featureCheckBody = await readJsonSafe<FeatureCheckResponse>(featureCheckResponse);
      adminUserId = typeof featureCheckBody?.userId === 'string' ? featureCheckBody.userId : null;
      expect(adminUserId, 'Current admin user ID should be returned by feature check').toBeTruthy();

      const userWidgetsResponse = await apiRequest(
        request,
        'GET',
        `/api/dashboards/users/widgets?userId=${encodeURIComponent(String(adminUserId))}`,
        { token },
      );
      const userWidgetsBody = await readJsonSafe<UserWidgetsResponse>(userWidgetsResponse);
      originalWidgetMode = userWidgetsBody?.mode === 'override' ? 'override' : 'inherit';
      originalWidgetIds = Array.isArray(userWidgetsBody?.widgetIds) ? userWidgetsBody?.widgetIds : [];
      originalTenantId = userWidgetsBody?.scope?.tenantId ?? null;
      originalOrganizationId = userWidgetsBody?.scope?.organizationId ?? null;

      await apiRequest(request, 'PUT', '/api/dashboards/users/widgets', {
        token,
        data: {
          userId: adminUserId,
          tenantId: originalTenantId,
          organizationId: originalOrganizationId,
          mode: 'inherit',
          widgetIds: [],
        },
      });

      const layoutResponse = await apiRequest(request, 'GET', '/api/dashboards/layout', { token });
      originalLayout = normalizeLayoutPayload(await readJsonSafe<DashboardLayoutResponse>(layoutResponse));

      // The dashboard opens on the caller's default view, so the test works in an empty view of its own.
      const viewId = randomUUID();
      const viewResponse = await apiRequest(request, 'PUT', '/api/dashboards/layout', {
        token,
        data: {
          ...originalLayout,
          items: [],
          presets: [...(originalLayout.presets ?? []), { id: viewId, name: `QA ${viewId.slice(0, 8)}`, items: [] }],
          activePresetId: viewId,
          homeDefault: viewId,
        },
      });
      expect(viewResponse.status()).toBe(200);

      await login(page, 'admin');
      await page.goto(`/backend/users/${encodeURIComponent(String(adminUserId))}/edit`, { waitUntil: 'domcontentloaded' });

      await expect(page.getByText('Dashboard Widgets')).toBeVisible();
      await page.getByRole('radio', { name: 'Override for this user' }).check();
      await page.getByRole('checkbox', { name: /New Orders/i }).check();
      await page.getByRole('checkbox', { name: /New Quotes/i }).check();
      const saveResponse = page.waitForResponse((response) =>
        response.url().includes('/api/dashboards/users/widgets') && response.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save widgets' }).click();
      expect((await saveResponse).ok()).toBe(true);

      await page.goto('/backend', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('button', { name: /^Pick widgets myself$/i })).toBeVisible();

      await page.getByRole('button', { name: /^Pick widgets myself$/i }).click();
      const drawer = page.getByRole('dialog', { name: /^Add widget$/i });
      await expect(drawer).toBeVisible();
      for (const widgetName of ['New Orders', 'New Quotes']) {
        await drawer.getByRole('button', { name: new RegExp(widgetName, 'i') }).click();
      }
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(page.getByRole('heading', { name: 'New Orders' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'New Quotes' })).toBeVisible();
      await page.getByRole('toolbar', { name: /^View tools$/i }).getByRole('button', { name: /^Save$/i }).click();
      await expect(page.getByRole('button', { name: /^Pick widgets myself$/i })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'New Orders' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'New Quotes' })).toBeVisible();
    } finally {
      if (adminUserId) {
        await apiRequest(request, 'PUT', '/api/dashboards/users/widgets', {
          token,
          data: {
            userId: adminUserId,
            tenantId: originalTenantId,
            organizationId: originalOrganizationId,
            mode: originalWidgetMode,
            widgetIds: originalWidgetIds,
          },
        }).catch(() => {});
      }

      if (originalLayout) {
        await apiRequest(request, 'PUT', '/api/dashboards/layout', { token, data: originalLayout }).catch(() => {});
      }
    }
  });
});
