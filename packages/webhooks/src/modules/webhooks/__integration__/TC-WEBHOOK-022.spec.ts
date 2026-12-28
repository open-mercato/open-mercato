import { createHmac, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';
const MOCK_INBOUND_WEBHOOK_SECRET =
  process.env.MOCK_INBOUND_WEBHOOK_SECRET?.trim() || 'open-mercato-mock-dev-inbound-webhook-secret';

function signMockInboundWebhook(rawBody: string): string {
  return createHmac('sha256', MOCK_INBOUND_WEBHOOK_SECRET).update(rawBody, 'utf-8').digest('hex');
}

async function postSignedMockInbound(
  request: APIRequestContext,
  options: {
    messageId: string;
    signature?: string;
    extraHeaders?: Record<string, string>;
  },
) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify({
    type: 'mock.inbound.received',
    timestamp: new Date().toISOString(),
    data: { externalId: options.messageId },
  });
  return request.fetch(`${BASE_URL}/api/webhooks/inbound/mock_inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-mock-webhook-signature': options.signature ?? signMockInboundWebhook(rawBody),
      'webhook-id': options.messageId,
      'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,mock',
      ...(options.extraHeaders ?? {}),
    },
    data: rawBody,
  });
}

/**
 * TC-WEBHOOK-022: Configurable inbound webhook rate limits (issue #10973)
 *
 * Verifies `/api/webhooks/inbound/[endpointId]` admission behavior against the live app:
 * - In default integration runs (`OM_TEST_RATE_LIMIT_MODE !== 'enabled'`), the global
 *   integration bypass keeps signed deliveries unthrottled.
 * - When booted with `OM_TEST_RATE_LIMIT_MODE=enabled` and `RATE_LIMIT_WEBHOOKS_INBOUND_*`,
 *   enforces the configured quota, returns 429 with `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
 *   and `Retry-After` before signature verification, and isolates independent buckets when
 *   trusted proxy depth is enabled.
 */
test.describe('TC-WEBHOOK-022: Inbound webhook configurable rate limits', () => {
  test('keeps signed inbound deliveries unthrottled under the default integration bypass', async ({ request }) => {
    test.skip(
      process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled',
      'Covered by the rate-limit-enabled fixture test below',
    );

    for (let i = 0; i < 5; i += 1) {
      const response = await postSignedMockInbound(request, {
        messageId: `tc-webhook-022-bypass-${i}-${randomUUID()}`,
      });
      expect(response.status()).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
    }
  });

  test('enforces configured RATE_LIMIT_WEBHOOKS_INBOUND_* quotas, Retry-After, and pre-verification 429', async ({ request }) => {
    test.skip(
      process.env.OM_TEST_RATE_LIMIT_MODE !== 'enabled',
      'Requires an app started with OM_TEST_RATE_LIMIT_MODE=enabled and low RATE_LIMIT_WEBHOOKS_INBOUND_POINTS',
    );

    const parsedPoints = Number(process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS ?? '60');
    const points = Number.isInteger(parsedPoints) && parsedPoints > 0 ? parsedPoints : 60;
    const parsedBlock = Number(process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION ?? '0');
    const blockDuration = Number.isInteger(parsedBlock) && parsedBlock > 0 ? parsedBlock : 0;
    const trustProxyDepth = Number(process.env.RATE_LIMIT_TRUST_PROXY_DEPTH ?? '0');
    const hasTrustedProxy = Number.isInteger(trustProxyDepth) && trustProxyDepth >= 1;

    const bucketHeaders = hasTrustedProxy ? { 'x-forwarded-for': '203.0.113.41' } : undefined;

    for (let i = 0; i < points; i += 1) {
      const allowed = await postSignedMockInbound(request, {
        messageId: `tc-webhook-022-ok-${i}-${randomUUID()}`,
        extraHeaders: bucketHeaders,
      });
      expect(allowed.status(), `request ${i + 1} of ${points} should pass`).toBe(200);
      await expect(allowed.json()).resolves.toEqual({ ok: true });
    }

    const throttled = await postSignedMockInbound(request, {
      messageId: `tc-webhook-022-limit-${randomUUID()}`,
      extraHeaders: bucketHeaders,
    });
    expect(throttled.status()).toBe(429);
    expect(throttled.headers()['x-ratelimit-limit']).toBe(String(points));
    expect(throttled.headers()['x-ratelimit-remaining']).toBe('0');
    const retryAfter = Number(throttled.headers()['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    if (blockDuration > 0) {
      expect(retryAfter).toBeLessThanOrEqual(blockDuration);
    }
    await expect(throttled.json()).resolves.toEqual(expect.objectContaining({ error: expect.any(String) }));

    // Exhausted bucket rejects before signature verification (429 instead of 400)
    const throttledBadSig = await postSignedMockInbound(request, {
      messageId: `tc-webhook-022-badsig-${randomUUID()}`,
      signature: 'invalid-signature',
      extraHeaders: bucketHeaders,
    });
    expect(throttledBadSig.status()).toBe(429);

    if (hasTrustedProxy) {
      const otherIpResponse = await postSignedMockInbound(request, {
        messageId: `tc-webhook-022-other-ip-${randomUUID()}`,
        extraHeaders: { 'x-forwarded-for': '203.0.113.42' },
      });
      expect(otherIpResponse.status()).toBe(200);
      await expect(otherIpResponse.json()).resolves.toEqual({ ok: true });
    }
  });
});
