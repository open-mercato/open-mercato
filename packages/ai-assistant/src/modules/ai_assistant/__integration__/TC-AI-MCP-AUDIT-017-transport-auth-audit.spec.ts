import { test, expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { fetchWithApiKeyVerificationRetry } from '@open-mercato/shared/lib/auth/apiKeyVerificationFetch';
import {
  ACCESS_LOGS_PATH,
  CORRELATION_ID_HEADER,
  MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
  uniqueStamp,
} from './helpers/mcpFixtures';
import { startMcpHttpServer, type McpHttpServerHandle } from './helpers/mcpHttpServer';

/**
 * TC-AI-MCP-AUDIT-017 — Invalid `x-om-session-token` header on `mcp:serve-http`
 * leaves a tenant-scoped transport-auth audit row in `access_logs`.
 * Source: issue #12601 / spec `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` (§5 Audit).
 *
 * Surfaces under test:
 *   - `mcp:serve-http` `/mcp`                 (POST, valid `x-api-key` + invalid `x-om-session-token`)
 *   - /api/audit_logs/audit-logs/access        (GET, filtered by `ai_assistant.mcp_transport_auth`)
 */

type AccessLogItem = {
  resourceKind: string;
  resourceId: string;
  accessType: string;
  context: Record<string, unknown> | null;
};

const SERVER_KEY_FEATURES = ['ai_assistant.view'];

async function createServerApiKey(
  request: APIRequestContext,
  adminToken: string,
  roleId: string,
): Promise<{ id: string; secret: string }> {
  const { organizationId } = getTokenScope(adminToken);
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: adminToken,
    data: { name: `it-mcp-transport-audit-${uniqueStamp()}`, roles: [roleId], organizationId },
  });
  expect(response.ok(), `server API key creation failed: ${response.status()}`).toBeTruthy();
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response);
  expect(typeof body?.id === 'string' && typeof body?.secret === 'string').toBe(true);
  return { id: body!.id!, secret: body!.secret! };
}

test.describe('TC-AI-MCP-AUDIT-017: MCP transport auth audit rows', () => {
  test('an invalid x-om-session-token header on a valid API key writes a visible access-log row without the token', async ({ request }) => {
    test.setTimeout(300_000);
    const adminToken = await getAuthToken(request, 'admin');
    const correlationId = `it-mcp-transport-auth-${uniqueStamp()}`;
    const invalidSessionToken = `sess_invalid_${uniqueStamp()}`;
    let serverRoleId: string | null = null;
    let serverKeyId: string | null = null;
    let server: McpHttpServerHandle | null = null;

    try {
      serverRoleId = await createRoleFixture(request, adminToken, {
        name: `IT MCP transport audit ${uniqueStamp()}`,
      });
      await setRoleAclFeatures(request, adminToken, {
        roleId: serverRoleId,
        features: SERVER_KEY_FEATURES,
        organizations: null,
      });
      const serverKey = await createServerApiKey(request, adminToken, serverRoleId);
      serverKeyId = serverKey.id;
      server = await startMcpHttpServer(serverKey.secret);

      const rejected = await fetchWithApiKeyVerificationRetry(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': serverKey.secret,
          'x-om-session-token': invalidSessionToken,
          [CORRELATION_ID_HEADER]: correlationId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });

      expect(rejected.status, 'invalid x-om-session-token header should return 401').toBe(401);
      expect(await rejected.json()).toEqual({ error: 'Invalid or expired session token' });

      let auditRow: AccessLogItem | undefined;
      await expect
        .poll(
          async () => {
            const response = await apiRequest(
              request,
              'GET',
              `${ACCESS_LOGS_PATH}?resourceKind=${encodeURIComponent(MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND)}&pageSize=50`,
              { token: adminToken },
            );
            if (response.status() !== 200) return false;
            const body = await readJsonSafe<{ items?: AccessLogItem[] }>(response);
            auditRow = (body?.items ?? []).find((item) => item.context?.correlationId === correlationId);
            return Boolean(auditRow);
          },
          { timeout: 15_000, message: 'transport auth audit row with the request correlation id should be listed' },
        )
        .toBe(true);

      expect(auditRow!.resourceKind).toBe(MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND);
      expect(auditRow!.resourceId).toBe(serverKeyId);
      expect(auditRow!.accessType).toBe('auth');
      expect(auditRow!.context).toMatchObject({
        channel: 'mcp',
        mcpServer: 'http',
        apiKeyId: serverKeyId,
        principal: 'api_key',
        outcome: 'denied',
        reason: 'session_token_invalid',
        correlationId,
      });
      expect(JSON.stringify(auditRow), 'session token must never appear in the audit row').not.toContain(
        invalidSessionToken,
      );
    } finally {
      await server?.stop();
      try {
        if (serverKeyId) {
          const response = await apiRequest(
            request,
            'DELETE',
            `/api/api_keys/keys?id=${encodeURIComponent(serverKeyId)}`,
            { token: adminToken },
          );
          expect(response.ok(), `server API key cleanup failed: ${response.status()}`).toBeTruthy();
        }
      } finally {
        await deleteRoleIfExists(request, adminToken, serverRoleId);
      }
    }
  });
});
