import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv';
import {
  createWebhookFixture,
  deleteWebhookIfExists,
  type WebhookTestDeliveryResponse,
} from './helpers/fixtures';

/**
 * TC-WEBHOOK-012: Outbound delivery bounds the receiver's response body
 * Source: https://github.com/open-mercato/open-mercato/issues/7226
 *
 * The delivery timeout covers reading the response body: a receiver that stalls
 * after its headers is classified by its status, with the body received so far.
 * Only the first 4 KiB of the body is read before the rest is cancelled.
 *
 * The app and test worker share loopback in the integration environment.
 * OM_WEBHOOKS_ALLOW_PRIVATE_URLS=1 allows these test-only receiver URLs.
 */
const RESPONSE_BODY_LIMIT_BYTES = 4096;
const LARGE_BODY_BYTES = 64 * 1024 * 1024;
const LARGE_BODY_CHUNK = Buffer.alloc(64 * 1024, 'x');
const DELIVERY_TIMEOUT_MS = 1_000;
const TEST_EVENT = 'webhooks.test.ping';

type ReceiverState = {
  largeBodyBytesWritten: number;
  largeBodyCompleted: boolean;
  largeBodyClosed: boolean;
};

async function startReceiver(): Promise<{ server: http.Server; baseUrl: string; state: ReceiverState }> {
  const state: ReceiverState = {
    largeBodyBytesWritten: 0,
    largeBodyCompleted: false,
    largeBodyClosed: false,
  };

  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/stall') {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-receiver': 'stall' });
      res.write('partial');
      return;
    }

    if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-receiver': 'large' });
      res.on('close', () => {
        state.largeBodyClosed = true;
      });
      const writeMore = () => {
        while (state.largeBodyBytesWritten < LARGE_BODY_BYTES) {
          state.largeBodyBytesWritten += LARGE_BODY_CHUNK.length;
          if (!res.write(LARGE_BODY_CHUNK)) {
            res.once('drain', writeMore);
            return;
          }
        }
        state.largeBodyCompleted = true;
        res.end();
      };
      writeMore();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}`, state };
}

async function stopReceiver(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

test.describe('TC-WEBHOOK-012: Outbound delivery bounds the response body read', () => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'Requires loopback webhook delivery (OM_WEBHOOKS_ALLOW_PRIVATE_URLS=1)');

  test('classifies a delivery by its status when the receiver stalls the body past the timeout', async ({ request }) => {
    const token = await getAuthToken(request);
    const { server, baseUrl } = await startReceiver();
    let webhookId: string | null = null;

    try {
      const created = await createWebhookFixture(request, token, {
        name: `Webhook Stalled Body ${randomUUID()}`,
        url: `${baseUrl}/stall`,
        timeoutMs: DELIVERY_TIMEOUT_MS,
        autoDisableThreshold: 0,
        subscribedEvents: [TEST_EVENT],
      });
      webhookId = created.id;

      const startedAt = Date.now();
      const response = await apiRequest(request, 'POST', `/api/webhooks/${created.id}/test`, {
        token,
        data: {},
        timeout: 8_000,
        retryTransport: false,
      });
      const elapsedMs = Date.now() - startedAt;

      expect(response.status()).toBe(200);
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(response);
      expect(elapsedMs).toBeLessThan(DELIVERY_TIMEOUT_MS + 5_000);
      expect(body?.delivery.status).toBe('delivered');
      expect(body?.delivery.deliveredAt).not.toBeNull();
      expect(body?.delivery.responseStatus).toBe(200);
      expect(body?.delivery.responseBody).toBe('partial');
      expect(body?.delivery.responseHeaders?.['x-receiver']).toBe('stall');
      expect(body?.delivery.errorMessage).toBeNull();
      expect(body?.delivery.attemptNumber).toBe(1);
    } finally {
      try {
        await deleteWebhookIfExists(request, token, webhookId);
      } finally {
        await stopReceiver(server);
      }
    }
  });

  test('stores at most 4 KiB and stops downloading a large response body', async ({ request }) => {
    const token = await getAuthToken(request);
    const { server, baseUrl, state } = await startReceiver();
    let webhookId: string | null = null;

    try {
      const created = await createWebhookFixture(request, token, {
        name: `Webhook Large Body ${randomUUID()}`,
        url: `${baseUrl}/large`,
        timeoutMs: 10_000,
        autoDisableThreshold: 0,
        subscribedEvents: [TEST_EVENT],
      });
      webhookId = created.id;

      const response = await apiRequest(request, 'POST', `/api/webhooks/${created.id}/test`, {
        token,
        data: {},
        timeout: 12_000,
        retryTransport: false,
      });

      expect(response.status()).toBe(200);
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(response);
      expect(body?.delivery.status).toBe('delivered');
      expect(body?.delivery.responseStatus).toBe(200);
      expect(body?.delivery.responseHeaders?.['x-receiver']).toBe('large');
      const storedBody = body?.delivery.responseBody ?? '';
      expect(storedBody.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(storedBody, 'utf8')).toBeLessThanOrEqual(RESPONSE_BODY_LIMIT_BYTES);

      await expect.poll(() => state.largeBodyClosed, { timeout: 2_000 }).toBe(true);
      expect(state.largeBodyCompleted).toBe(false);
      expect(state.largeBodyBytesWritten).toBeLessThan(LARGE_BODY_BYTES);
    } finally {
      try {
        await deleteWebhookIfExists(request, token, webhookId);
      } finally {
        await stopReceiver(server);
      }
    }
  });
});
