import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * TC-AUTH-067: `POST /api/auth/logout` revokes the remember-me refresh session even when
 * the access token is expired or absent (#7225).
 *
 * The `auth_token` cookie expires together with the access JWT, while the remember-me
 * `session_token` cookie lives for `REMEMBER_ME_DAYS`. A logout submitted from a stale tab
 * therefore carries only `session_token` (or an access token that no longer verifies). The
 * route used to be gated by `requireAuth: true`, so the dispatcher answered 401 before the
 * handler ran: the refresh session stayed valid in the database, and with no token at all the
 * browser cookie survived too, so the next visit silently signed the user back in.
 *
 * Covers: POST /api/auth/login (remember-me), POST /api/auth/logout, POST /api/auth/session/refresh.
 */
const PASSWORD = 'Logout-Secret-123!';

type LoginBody = { ok?: boolean; refreshToken?: string };

function setCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value);
}

function expectClearedCookie(cookies: string[], name: string): void {
  const cleared = cookies.find((value) => value.startsWith(`${name}=`));
  expect.soft(cleared, `logout must clear the ${name} cookie (set-cookie: ${cookies.join(' | ')})`).toBeTruthy();
  expect.soft(cleared ?? '', `${name} must be emptied`).toMatch(new RegExp(`^${name}=;`));
  expect.soft(cleared ?? '', `${name} must be cleared with Max-Age=0`).toMatch(/max-age=0/i);
}

async function loginWithRememberMe(email: string): Promise<string> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const form = new URLSearchParams({ email, password: PASSWORD, remember: 'on' });
    const response = await isolated.post('/api/auth/login', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      data: form.toString(),
    });
    expect(response.status(), 'remember-me login should succeed').toBe(200);
    const body = await readJsonSafe<LoginBody>(response);
    expect(typeof body?.refreshToken, 'remember-me login should return a refresh token').toBe('string');
    return body?.refreshToken ?? '';
  });
}

async function refreshStatus(refreshToken: string): Promise<number> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.post('/api/auth/session/refresh', {
      headers: { 'content-type': 'application/json' },
      data: { refreshToken },
    });
    return response.status();
  });
}

async function logoutWithCookies(cookieHeader: string): Promise<APIResponse> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.post('/api/auth/logout', {
      headers: { cookie: cookieHeader },
      maxRedirects: 0,
    });
    await response.body();
    return response;
  });
}

async function createLoginUser(request: APIRequestContext, adminToken: string, suffix: string) {
  const { organizationId } = getTokenContext(adminToken);
  const roleId = await createRoleFixture(request, adminToken, { name: `qa-auth-067-${suffix}` });
  const email = `qa-auth-067-${suffix}@example.test`;
  const userId = await createUserFixture(request, adminToken, {
    email,
    password: PASSWORD,
    organizationId,
    roles: [roleId],
  });
  return { roleId, userId, email };
}

test.describe('TC-AUTH-067: logout revokes the refresh session without a valid access token', () => {
  test('a logout carrying only the remember-me session_token revokes it and clears both cookies', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);
    let roleId: string | null = null;
    let userId: string | null = null;
    try {
      const fixture = await createLoginUser(request, adminToken, suffix);
      roleId = fixture.roleId;
      userId = fixture.userId;

      const refreshToken = await loginWithRememberMe(fixture.email);
      expect(await refreshStatus(refreshToken), 'the refresh token should work before logout').toBe(200);

      const response = await logoutWithCookies(`session_token=${encodeURIComponent(refreshToken)}`);
      expect.soft(response.status(), 'logout should redirect to /login instead of answering 401').toBe(303);
      expect.soft(response.headers()['location'] ?? '').toContain('/login');
      const cookies = setCookieHeaders(response);
      expectClearedCookie(cookies, 'auth_token');
      expectClearedCookie(cookies, 'session_token');

      expect(await refreshStatus(refreshToken), 'the refresh session must be revoked by logout').toBe(401);

      const repeated = await logoutWithCookies(`session_token=${encodeURIComponent(refreshToken)}`);
      expect(repeated.status(), 'a logout with an already revoked refresh token stays a plain redirect').toBe(303);
      const repeatedCookies = setCookieHeaders(repeated);
      expectClearedCookie(repeatedCookies, 'auth_token');
      expectClearedCookie(repeatedCookies, 'session_token');
    } finally {
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('a logout carrying an unverifiable access token still revokes the remember-me session', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);
    let roleId: string | null = null;
    let userId: string | null = null;
    try {
      const fixture = await createLoginUser(request, adminToken, suffix);
      roleId = fixture.roleId;
      userId = fixture.userId;

      const refreshToken = await loginWithRememberMe(fixture.email);
      expect(await refreshStatus(refreshToken), 'the refresh token should work before logout').toBe(200);

      // A real token cannot expire mid-test, so a bad signature stands in: the dispatcher resolves both as `missing`; logout.test.ts covers a signed, expired JWT.
      const staleAccessToken = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.c3RhbGU';
      const response = await logoutWithCookies(
        `auth_token=${staleAccessToken}; session_token=${encodeURIComponent(refreshToken)}`,
      );
      expect.soft(response.status(), 'logout should redirect to /login instead of answering 401').toBe(303);
      const cookies = setCookieHeaders(response);
      expectClearedCookie(cookies, 'auth_token');
      expectClearedCookie(cookies, 'session_token');

      expect(await refreshStatus(refreshToken), 'the refresh session must be revoked by logout').toBe(401);
    } finally {
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('bearer-only logout revokes access and refresh credentials while preserving another session', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);
    let roleId: string | null = null;
    let userId: string | null = null;
    try {
      const fixture = await createLoginUser(request, adminToken, suffix);
      roleId = fixture.roleId;
      userId = fixture.userId;
      const credentials = await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.post('/api/auth/login', {
          data: new URLSearchParams({ email: fixture.email, password: PASSWORD, remember: 'on' }).toString(),
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        expect(response.status()).toBe(200);
        const body = await readJsonSafe<{ token?: string; refreshToken?: string }>(response);
        expect(typeof body?.token).toBe('string');
        expect(typeof body?.refreshToken).toBe('string');
        return { token: body?.token ?? '', refreshToken: body?.refreshToken ?? '' };
      });
      const otherRefreshToken = await loginWithRememberMe(fixture.email);
      const profile = () => withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.get('/api/auth/profile', {
          headers: { authorization: `Bearer ${credentials.token}` },
        });
        const body = await readJsonSafe<{ roles?: string[] }>(response);
        return { status: response.status(), roles: body?.roles };
      });
      const originalRole = `qa-auth-067-${suffix}`;
      const renamedRole = `${originalRole}-updated`;
      const started = Date.now();
      expect(await profile()).toEqual({ status: 200, roles: [originalRole] });
      const { tenantId } = getTokenContext(credentials.token);
      await withClient(async (client) => {
        const result = await client.query(
          'update roles set name = $1 where id = $2 and tenant_id = $3 and name = $4 returning id',
          [renamedRole, fixture.roleId, tenantId, originalRole],
        );
        expect(result.rows).toHaveLength(1);
      });
      const ttl = Number(process.env.OM_STAFF_AUTH_TTL_MS ?? 0);
      const repeated = await profile();
      expect(repeated.status).toBe(200);
      if (!Number.isSafeInteger(ttl) || ttl <= 0) {
        expect(repeated.roles).toEqual([renamedRole]);
      } else if (ttl >= 30000 || Date.now() - started < ttl) {
        expect(repeated.roles).toEqual([originalRole]);
      }
      await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.post('/api/auth/logout', {
          headers: { authorization: `Bearer ${credentials.token}` },
          maxRedirects: 0,
        });
        expect(response.status()).toBe(303);
      });
      expect((await profile()).status, 'the logged-out bearer session is rejected').toBe(401);
      expect(await refreshStatus(credentials.refreshToken), 'its refresh session is revoked').toBe(401);
      expect(await refreshStatus(otherRefreshToken), 'another session remains usable').toBe(200);
    } finally {
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('a logout without any session cookie, as a cross-site form sends it, is redirected without clearing cookies', async () => {
    const response = await logoutWithCookies('');
    expect(response.status(), 'a cookieless logout should redirect to /login').toBe(303);
    expect(setCookieHeaders(response), 'a cookieless logout must not set or clear any cookie').toEqual([]);
  });
  for (const signedIn of [false, true]) {
    test(`logout redirects a native form POST to GET and reloads as GET: signedIn=${signedIn}`, async ({ browser, request, baseURL }, testInfo) => {
      const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
      const page = await context.newPage();
      const adminToken = await getAuthToken(request, 'admin');
      let roleId: string | null = null;
      let userId: string | null = null;
      try {
        if (signedIn) {
          const fixture = await createLoginUser(request, adminToken, randomUUID().slice(0, 8));
          roleId = fixture.roleId;
          userId = fixture.userId;
          const token = await getAuthToken(request, fixture.email, PASSWORD);
          await context.addCookies([{ name: 'auth_token', value: token, url: baseURL! }]);
        }
        await page.goto('/login');
        const logoutUrl = new URL('/api/auth/logout', baseURL).href;
        await page.setContent(`<form method="POST" action="${logoutUrl}"><button type="submit">Sign out</button></form>`);
        const logoutResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/logout');
        const loginRequest = page.waitForRequest((entry) => entry.isNavigationRequest() && new URL(entry.url()).pathname === '/login');
        await page.getByRole('button', { name: 'Sign out' }).click();
        expect((await logoutResponse).status()).toBe(303);
        expect((await loginRequest).method()).toBe('GET');
        await expect(page).toHaveURL(/\/login(?:\?|$)/);
        await page.screenshot({ path: testInfo.outputPath(`logout-get-${signedIn}.png`), fullPage: true });
        const reloaded = await page.reload();
        expect(reloaded?.request().method()).toBe('GET');
      } finally {
        await context.close();
        await deleteUserIfExists(request, adminToken, userId);
        await deleteRoleIfExists(request, adminToken, roleId);
      }
    });
  }

});
