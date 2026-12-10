import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * TC-AUTH-002: Login Failure with Invalid Credentials
 * Source: .ai/qa/scenarios/TC-AUTH-002-user-login-invalid-credentials.md
 */
test.describe('TC-AUTH-002: Login Failure with Invalid Credentials', () => {
  test('should reject invalid credentials with a generic error', async ({ page, request }) => {
    const token = await getAuthToken(request);
    const { organizationId } = getTokenContext(token);
    const fixtureId = randomUUID();
    const knownEmail = `auth-002-${fixtureId}@example.com`;
    const unknownEmail = `unknown-${fixtureId}@example.com`;
    let userId: string | null = null;
    try {
      userId = await createUserFixture(request, token, {
        email: knownEmail,
        password: `QaValid1!${fixtureId}`,
        organizationId,
        roles: [],
      });
      await acknowledgeGlobalNotices(page);

      for (const email of [knownEmail, unknownEmail]) {
        await page.goto('/login');
        const form = page.locator('form[data-auth-ready="1"]');
        await expect(form).toBeVisible();
        await form.getByLabel('Email').fill(email);
        const passwordInput = form.getByLabel('Password', { exact: true });
        await passwordInput.fill('wrong-password');
        const [response] = await Promise.all([
          page.waitForResponse((response) =>
            response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/auth/login',
          ),
          passwordInput.press('Enter'),
        ]);
        expect(response.status()).toBe(401);
        await expect(page).toHaveURL(/\/login$/);
        await expect(form.getByRole('alert')).toHaveText('Invalid email or password');
      }
    } finally {
      await deleteUserIfExists(request, token, userId);
    }
  });
});
