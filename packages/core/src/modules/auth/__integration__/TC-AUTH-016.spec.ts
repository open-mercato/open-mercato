import { test, expect } from '@playwright/test';
import { randomInt, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { postForm } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import { DEFAULT_CREDENTIALS } from '@open-mercato/core/modules/core/__integration__/helpers/auth';

export const integrationMeta = {
  optionalModules: ['sales', 'shipping_carriers'],
};

/**
 * TC-AUTH-016: Rate Limiting on Authentication Endpoints
 *
 * API tests verifying that auth endpoints enforce rate limits and return
 * proper 429 responses with rate-limit headers when limits are exceeded.
 *
 * Default compound limits: login = 5 pts/60s, reset = 3 pts/60s.
 * Each test uses a unique email to avoid cross-test compound key pollution.
 */
test.describe('TC-AUTH-016: Rate Limiting on Authentication Endpoints', () => {
  test.skip(process.env.OM_INTEGRATION_AUTH_RATE_LIMIT_FIXTURE === '1', 'Uses the default endpoint quotas');

  let forwardedIpSequence = randomInt(10_000);
  let authRateLimitingEnabled = true;

  function createRateLimitHeaders(): Record<string, string> {
    forwardedIpSequence += 1;
    const thirdOctet = Math.floor(forwardedIpSequence / 250) % 250 + 1;
    const fourthOctet = forwardedIpSequence % 250 + 1;
    return {
      'x-om-test-rate-limit': 'on',
      'x-forwarded-for': `203.0.${thirdOctet}.${fourthOctet}`,
    };
  }

  test.beforeAll(async ({ request }) => {
    const email = `ratelimit-probe-${Date.now()}@test.invalid`;
    const rateLimitHeaders = createRateLimitHeaders();
    let lastResponse;

    for (let i = 0; i < 6; i++) {
      lastResponse = await postForm(request, '/api/auth/login', {
        email,
        password: 'wrong-password',
      }, { headers: rateLimitHeaders });
    }

    authRateLimitingEnabled = lastResponse?.status() === 429;
  });

  test('login rate limit — returns 429 after exceeding compound limit', async ({ request }) => {
    test.skip(!authRateLimitingEnabled, 'Auth rate limiting is disabled in this runtime');

    const email = `ratelimit-login-${Date.now()}@test.invalid`;
    const rateLimitHeaders = createRateLimitHeaders();
    const attempts = 6; // compound limit is 5
    let lastResponse;

    for (let i = 0; i < attempts; i++) {
      lastResponse = await postForm(request, '/api/auth/login', {
        email,
        password: 'wrong-password',
      }, { headers: rateLimitHeaders });
    }

    expect(lastResponse!.status()).toBe(429);

    const headers = lastResponse!.headers();
    expect(headers['retry-after']).toBeDefined();
    expect(headers['x-ratelimit-limit']).toBe('5');
    expect(headers['x-ratelimit-remaining']).toBe('0');

    const body = await lastResponse!.json();
    expect(body).toHaveProperty('error');
  });

  test('login rate limit — different emails get independent limits', async ({ request }) => {
    test.skip(!authRateLimitingEnabled, 'Auth rate limiting is disabled in this runtime');

    const emailA = `ratelimit-indep-a-${Date.now()}@test.invalid`;
    const emailB = `ratelimit-indep-b-${Date.now()}@test.invalid`;
    const rateLimitHeaders = createRateLimitHeaders();

    // Exhaust 5 attempts for email-A (at the compound limit)
    for (let i = 0; i < 5; i++) {
      await postForm(request, '/api/auth/login', {
        email: emailA,
        password: 'wrong-password',
      }, { headers: rateLimitHeaders });
    }

    // email-B should still be allowed (its own compound bucket is fresh)
    const responseB = await postForm(request, '/api/auth/login', {
      email: emailB,
      password: 'wrong-password',
    }, { headers: rateLimitHeaders });

    // email-B should get 401 (invalid credentials), not 429
    expect(responseB.status()).not.toBe(429);
  });

  test('password reset rate limit — returns 429 after exceeding compound limit', async ({ request }) => {
    test.skip(!authRateLimitingEnabled, 'Auth rate limiting is disabled in this runtime');

    const email = `ratelimit-reset-${Date.now()}@test.invalid`;
    const rateLimitHeaders = createRateLimitHeaders();
    const attempts = 4; // compound limit is 3
    let lastResponse;

    for (let i = 0; i < attempts; i++) {
      lastResponse = await postForm(request, '/api/auth/reset', {
        email,
      }, { headers: rateLimitHeaders });
    }

    expect(lastResponse!.status()).toBe(429);

    const headers = lastResponse!.headers();
    expect(headers['retry-after']).toBeDefined();
    expect(headers['x-ratelimit-limit']).toBe('3');
    expect(headers['x-ratelimit-remaining']).toBe('0');

    const body = await lastResponse!.json();
    expect(body).toHaveProperty('error');
  });

  test('login — successful login resets compound counter', async ({ request }) => {
    test.skip(!authRateLimitingEnabled, 'Auth rate limiting is disabled in this runtime');

    const { email, password } = DEFAULT_CREDENTIALS.admin;
    const rateLimitHeaders = createRateLimitHeaders();

    // Send 4 failed attempts (under the compound limit of 5)
    for (let i = 0; i < 4; i++) {
      await postForm(request, '/api/auth/login', {
        email,
        password: 'wrong-password',
      }, { headers: rateLimitHeaders });
    }

    // Successful login should reset the compound counter
    const successResponse = await postForm(request, '/api/auth/login', {
      email,
      password,
    }, { headers: rateLimitHeaders });
    expect(successResponse.status()).toBe(200);

    // After reset, another failed attempt should NOT be 429
    const postResetResponse = await postForm(request, '/api/auth/login', {
      email,
      password: 'wrong-password',
    }, { headers: rateLimitHeaders });
    expect(postResetResponse.status()).not.toBe(429);
  });
});

test.describe('TC-AUTH-016: default proxy depth rate-limit fixture', () => {
  test.skip(process.env.OM_INTEGRATION_AUTH_RATE_LIMIT_FIXTURE !== '1', 'Requires the dedicated auth rate-limit fixture');

  for (const audience of ['staff', 'portal'] as const) {
    test(`${audience} login enforces the shared fallback quota across identifiers`, async ({ request }, testInfo) => {
      const statePath = path.join(process.cwd(), '.ai/qa/ephemeral-env.json');
      expect(existsSync(statePath), 'The dedicated fixture requires its managed environment').toBe(true);
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as { baseUrl?: string; ownerPid?: number };
      expect(state.baseUrl).toBe(process.env.BASE_URL);
      expect(typeof state.ownerPid).toBe('number');
      const probeStartedAt = Date.now();
      const reuse = await promisify(execFile)(process.execPath, [
        path.join(process.cwd(), 'packages/cli/dist/bin.js'), 'test:ephemeral', '--detach', '--json',
      ], { timeout: 30_000 });
      const reused = JSON.parse(reuse.stdout) as { reused?: boolean; pid?: number; baseUrl?: string };
      expect(reused).toMatchObject({ reused: true, pid: state.ownerPid, baseUrl: state.baseUrl });
      await testInfo.attach('native-readiness-reuse', { body: reuse.stdout, contentType: 'application/json' });
      const tenantId = randomUUID();
      const headers = { 'x-om-test-rate-limit': 'on' };
      const login = (email: string) => {
        const data = { email, password: 'fixture-password' };
        return audience === 'staff'
          ? postForm(request, '/api/auth/login', data, { headers })
          : request.post('/api/customer_accounts/login', { data: { ...data, tenantId }, headers });
      };

      const firstIdentifier = `rate-limit-${randomUUID()}@test.invalid`;
      expect((await login(firstIdentifier)).status()).toBe(401);

      const identifierPoints = audience === 'staff'
        ? process.env.RATE_LIMIT_LOGIN_POINTS
        : process.env.RATE_LIMIT_CUSTOMER_LOGIN_POINTS;
      if (identifierPoints === '1') {
        const identifierLimited = await login(firstIdentifier);
        expect(identifierLimited.status()).toBe(429);
        expect(identifierLimited.headers()['x-ratelimit-limit']).toBe('1');
      }

      expect((await login(`rate-limit-${randomUUID()}@test.invalid`)).status()).toBe(401);

      const limited = await login(`rate-limit-${randomUUID()}@test.invalid`);
      expect(limited.status(), 'The dedicated fixture must enforce the shared two-attempt quota').toBe(429);
      expect(limited.headers()['retry-after']).toMatch(/^[1-9]\d*$/);
      expect(limited.headers()['x-ratelimit-limit']).toBe('2');
      expect(limited.headers()['x-ratelimit-remaining']).toBe('0');
      const duration = Number(audience === 'staff'
        ? process.env.RATE_LIMIT_LOGIN_IP_DURATION ?? '60'
        : process.env.RATE_LIMIT_CUSTOMER_LOGIN_IP_DURATION ?? '60');
      expect(Number.isFinite(duration) && duration > 0).toBe(true);
      expect(Date.now() - probeStartedAt, 'The quota must not expire between native readiness and the assertions').toBeLessThan(duration * 1000);
    });
  }

  test('non-auth enforceIpRateLimit routes stay enforced without the auth opt-in header', async ({ request }) => {
    const origin = new URL(process.env.BASE_URL || 'http://localhost:3000').origin;

    // 1. Fail-closed sales quote accept (bootstrap setRateLimiterResolver + fallback bucket under trustProxyDepth=0).
    // Must enforce 429 WITHOUT x-om-test-rate-limit: on even though OM_TEST_AUTH_RATE_LIMIT_MODE=opt-in.
    const quotePoints = Number(process.env.RATE_LIMIT_SALES_QUOTES_ACCEPT_POINTS ?? 10);
    const quoteProbe = await request.post('/api/sales/quotes/accept', {
      headers: { 'content-type': 'application/json', origin },
      data: { token: randomUUID() },
    });
    const quoteProbeBody = await quoteProbe.json().catch(() => null) as { error?: string } | null;
    if (quoteProbe.status() === 404 && quoteProbeBody?.error && quoteProbeBody.error !== 'Not Found') {
      for (let i = 1; i < quotePoints; i += 1) {
        const res = await request.post('/api/sales/quotes/accept', {
          headers: { 'content-type': 'application/json', origin },
          data: { token: randomUUID() },
        });
        expect(res.status(), `quote accept attempt ${i + 1} should not 429 or 503`).toBe(404);
      }
      const quoteLimited = await request.post('/api/sales/quotes/accept', {
        headers: { 'content-type': 'application/json', origin },
        data: { token: randomUUID() },
      });
      expect(quoteLimited.status()).toBe(429);
      expect(quoteLimited.headers()['retry-after']).toMatch(/^[1-9]\d*$/);
      expect(quoteLimited.headers()['x-ratelimit-limit']).toBe(String(quotePoints));
      expect(quoteLimited.headers()['x-ratelimit-remaining']).toBe('0');
      expect(quoteLimited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/);
    }

    // 2. Carrier webhook route (DI container rateLimiterService + enforceIpRateLimit).
    const webhookProbe = await request.post('/api/shipping-carriers/webhook/mock_carrier', {
      headers: { 'content-type': 'application/json' },
      data: { shipmentId: `rl-fixture-${randomUUID()}`, eventType: 'shipment.in_transit', data: {} },
    });
    if (webhookProbe.status() !== 404) {
      expect(webhookProbe.status()).toBe(401);
      for (let i = 1; i < 60; i += 1) {
        const res = await request.post('/api/shipping-carriers/webhook/mock_carrier', {
          headers: { 'content-type': 'application/json' },
          data: { shipmentId: `rl-fixture-${randomUUID()}`, eventType: 'shipment.in_transit', data: {} },
        });
        expect(res.status(), `carrier webhook attempt ${i + 1} should stay 401 before limit`).toBe(401);
      }
      const webhookLimited = await request.post('/api/shipping-carriers/webhook/mock_carrier', {
        headers: { 'content-type': 'application/json' },
        data: { shipmentId: `rl-fixture-${randomUUID()}`, eventType: 'shipment.in_transit', data: {} },
      });
      expect(webhookLimited.status()).toBe(429);
      expect(webhookLimited.headers()['retry-after']).toMatch(/^[1-9]\d*$/);
      expect(webhookLimited.headers()['x-ratelimit-limit']).toBe('60');
      expect(webhookLimited.headers()['x-ratelimit-remaining']).toBe('0');
      expect(webhookLimited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/);
    }

    // 3. Domain-resolve/all route preserves X-Open-Mercato-Origin and enforces 429 when secret is configured.
    const domainProbe = await request.get('/api/customer_accounts/domain-resolve/all', {
      headers: { 'x-domain-resolve-secret': 'wrong-secret' },
    });
    expect(domainProbe.headers()['x-open-mercato-origin']).toBe('1');
    if (domainProbe.status() === 403) {
      const domainPoints = Number(process.env.RATE_LIMIT_DOMAIN_RESOLVE_ALL_IP_POINTS ?? 30);
      for (let i = 1; i < domainPoints; i += 1) {
        const res = await request.get('/api/customer_accounts/domain-resolve/all', {
          headers: { 'x-domain-resolve-secret': 'wrong-secret' },
        });
        expect(res.status()).toBe(403);
      }
      const domainLimited = await request.get('/api/customer_accounts/domain-resolve/all', {
        headers: { 'x-domain-resolve-secret': 'wrong-secret' },
      });
      expect(domainLimited.status()).toBe(429);
      expect(domainLimited.headers()['x-open-mercato-origin']).toBe('1');
      expect(domainLimited.headers()['retry-after']).toMatch(/^[1-9]\d*$/);
      expect(domainLimited.headers()['x-ratelimit-limit']).toBe(String(domainPoints));
      expect(domainLimited.headers()['x-ratelimit-remaining']).toBe('0');
      expect(domainLimited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/);
    } else {
      expect(domainProbe.status()).toBe(503);
    }
  });
});
