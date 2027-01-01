import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';

/**
 * TC-INT-006: Embedded Settings Headings on Resource and Team Member Detail
 */
test.describe('TC-INT-006: Embedded Settings Headings on Resource and Team Member Detail', () => {
  test('should render embedded settings sections without the old edit-form header rows', async ({ page, request }) => {
    test.slow();
    const stamp = Date.now();
    const resourceName = `QA Resource ${stamp}`;
    const memberName = `QA Team Member ${stamp}`;

    let token: string | null = null;
    let resourceId: string | null = null;
    let teamMemberId: string | null = null;

    try {
      token = await getAuthToken(request, 'admin');
      await login(page, 'admin');

      const resourceCreateResponse = await apiRequest(request, 'POST', '/api/resources/resources', {
        token,
        data: { name: resourceName },
      });
      expect(resourceCreateResponse.ok(), 'Resource fixture should be created').toBeTruthy();
      const resourceCreateBody = (await resourceCreateResponse.json()) as { id?: string | null };
      resourceId = typeof resourceCreateBody.id === 'string' ? resourceCreateBody.id : null;
      expect(resourceId, 'Resource id should be returned by create response').toBeTruthy();

      const teamMemberCreateResponse = await apiRequest(request, 'POST', '/api/staff/team-members', {
        token,
        data: { displayName: memberName },
      });
      expect(teamMemberCreateResponse.ok(), 'Team member fixture should be created').toBeTruthy();
      const teamMemberCreateBody = (await teamMemberCreateResponse.json()) as { id?: string | null };
      teamMemberId = typeof teamMemberCreateBody.id === 'string' ? teamMemberCreateBody.id : null;
      expect(teamMemberId, 'Team member id should be returned by create response').toBeTruthy();

      await page.goto(`/backend/resources/resources/${encodeURIComponent(resourceId ?? '')}`, { waitUntil: 'domcontentloaded' });
      const resourceSettingsHeading = page.getByRole('heading', {
        name: /resource settings|ressourceneinstellungen|configuración de recurso|ustawienia zasobów|리소스 설정/i,
      });
      await expect(resourceSettingsHeading).toBeVisible();
      // The settings heading and embedded editor share a section, independent of card styling.
      const resourceSection = resourceSettingsHeading.locator('..');
      await expect(resourceSection.locator('button[type="submit"]')).toBeVisible({ timeout: 45_000 });
      await expect(resourceSection.getByText(/edit resource|ressource bearbeiten|editar recurso|edytuj zasób|리소스 편집/i)).toHaveCount(0);

      await page.goto(`/backend/staff/team-members/${encodeURIComponent(teamMemberId ?? '')}`, { waitUntil: 'domcontentloaded' });
      const memberSettingsHeading = page.getByRole('heading', {
        name: /member settings|mitgliedseinstellungen|configuración del miembro|ustawienia członka|팀원 설정/i,
      });
      await expect(memberSettingsHeading).toBeVisible();
      const memberSection = memberSettingsHeading.locator('..');
      await expect(memberSection.locator('button[type="submit"]')).toBeVisible({ timeout: 45_000 });
      await expect(memberSection.getByText(/edit team member|teammitglied bearbeiten|editar miembro|edytuj członka|팀원 수정/i)).toHaveCount(0);
    } finally {
      if (token && resourceId) {
        await apiRequest(request, 'DELETE', `/api/resources/resources?id=${encodeURIComponent(resourceId)}`, {
          token,
        }).catch(() => {});
      }
      if (token && teamMemberId) {
        await apiRequest(request, 'DELETE', `/api/staff/team-members?id=${encodeURIComponent(teamMemberId)}`, {
          token,
        }).catch(() => {});
      }
    }
  });
});
