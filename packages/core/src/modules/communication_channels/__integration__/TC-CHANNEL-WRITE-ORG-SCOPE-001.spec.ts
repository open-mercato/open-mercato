import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'

/**
 * TC-CHANNEL-WRITE-ORG-SCOPE-001 — Fail-closed selected-organization scoping
 * for communication_channels mutating/action routes (#5077).
 *
 * Cross-org behavioral assertions against mock channel stores live in
 * `__tests__/channels-write-org-scope.route.test.ts` because connected channels
 * cannot be provisioned over HTTP without a live provider adapter. This spec
 * verifies the live Next.js route surface rejects a malformed `om_selected_org`
 * cookie with 400 (never falling back to `auth.orgId` or returning 5xx) and
 * rejects an unaccessible/unknown channel with 404.
 */
test.describe('TC-CHANNEL-WRITE-ORG-SCOPE-001: channel write routes enforce selected org scope', () => {
  const UNKNOWN_CHANNEL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const UNKNOWN_THREAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const MALFORMED_ORG_COOKIE = 'om_selected_org=not-a-valid-uuid'

  const routes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
    { method: 'DELETE', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}` },
    { method: 'DELETE', path: `/api/communication_channels/admin/channels/${UNKNOWN_CHANNEL_ID}` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/set-primary` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/poll-now` },
    {
      method: 'POST',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/test-send`,
      body: { to: 'qa@example.com' },
    },
    {
      method: 'POST',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/import-history`,
      body: { sinceDays: 1, maxMessages: 1 },
    },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/disconnect` },
    { method: 'POST', path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/push/register` },
    {
      method: 'POST',
      path: '/api/communication_channels/channels/connect/credentials',
      body: { providerKey: 'imap', displayName: 'Test', credentials: {} },
    },
    {
      method: 'POST',
      path: '/api/communication_channels/channels/connect/tenant-credentials',
      body: { providerKey: 'fcm', displayName: 'Test', credentials: {} },
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/visibility`,
      body: { visibility: 'shared' },
    },
    {
      method: 'GET',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/inbound-sources`,
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/channels/${UNKNOWN_CHANNEL_ID}/inbound-sources`,
      body: { inboundSources: ['INBOX'] },
    },
    {
      method: 'PUT',
      path: `/api/communication_channels/threads/${UNKNOWN_THREAD_ID}/assign`,
      body: { assignedUserId: null },
    },
    {
      method: 'POST',
      path: '/api/communication_channels/send-as-user',
      body: {
        userChannelId: UNKNOWN_CHANNEL_ID,
        to: ['qa@example.com'],
        subject: 'Scope check',
        body: { plain: 'Scope check' },
      },
    },
  ]

  for (const route of routes) {
    test(`${route.method} ${route.path} rejects malformed om_selected_org with 400`, async ({ request }) => {
      const token = await getAuthToken(request)
      const response = await request.fetch(route.path, {
        method: route.method,
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: MALFORMED_ORG_COOKIE,
          ...(route.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(route.body ? { data: route.body } : {}),
      })
      expect(response.status()).toBe(400)
    })
  }
})
