import { test, expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import { fetchWithApiKeyVerificationRetry } from '@open-mercato/shared/lib/auth/apiKeyVerificationFetch';
import {
  ACCESS_LOGS_PATH,
  CORRELATION_ID_HEADER,
  MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
  uniqueStamp,
} from './helpers/mcpFixtures';
import { startMcpHttpServer, type McpHttpServerHandle } from './helpers/mcpHttpServer';

/**
 * TC-AI-MCP-AUDIT-017 — Verified-key transport-auth rejections on `mcp:serve-http`
 * (`session_token_invalid` and `tenant_inactive`) leave rate-limited, tenant-scoped
 * audit rows in `access_logs` without leaking credentials.
 * Source: issue #12601 & G41 / spec `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` (§5 Audit).
 *
 * Surfaces under test:
 *   - `mcp:serve-http` `/mcp`                 (POST, valid `x-api-key` + invalid `x-om-session-token`; verified `x-api-key` for suspended tenant)
 *   - /api/audit_logs/audit-logs/access        (GET, filtered by `ai_assistant.mcp_transport_auth`)
 */

type AccessLogItem = {
  resourceKind: string;
  resourceId: string;
  accessType: string;
  context: Record<string, unknown> | null;
};

const SERVER_KEY_FEATURES = ['ai_assistant.view'];
const ISOLATED_STAFF_PASSWORD = 'StrongSecret123!';
const ISOLATED_STAFF_FEATURES = ['api_keys.create', 'audit_logs.view_self', 'audit_logs.view_tenant'];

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

async function listTransportAuthAuditItems(
  request: APIRequestContext,
  token: string,
  query = '',
): Promise<AccessLogItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${ACCESS_LOGS_PATH}?resourceKind=${encodeURIComponent(MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND)}&pageSize=50${query}`,
    { token },
  );
  expect(response.status(), `access log listing should return 200`).toBe(200);
  const body = await readJsonSafe<{ items?: AccessLogItem[] }>(response);
  return body?.items ?? [];
}

test.describe('TC-AI-MCP-AUDIT-017: MCP transport auth audit rows', () => {
  test('an invalid x-om-session-token header on a valid API key writes a rate-limited access-log row without the token', async ({ request }) => {
    test.setTimeout(300_000);
    const adminToken = await getAuthToken(request, 'admin');
    const correlationId = `it-mcp-transport-auth-${uniqueStamp()}`;
    const suppressedCorrelationId = `it-mcp-transport-auth-suppressed-${uniqueStamp()}`;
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

      const repeatedRejected = await fetchWithApiKeyVerificationRetry(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': serverKey.secret,
          'x-om-session-token': invalidSessionToken,
          [CORRELATION_ID_HEADER]: suppressedCorrelationId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });

      expect(repeatedRejected.status, 'repeated invalid x-om-session-token header should still return 401').toBe(401);
      expect(await repeatedRejected.json()).toEqual({ error: 'Invalid or expired session token' });

      let auditRow: AccessLogItem | undefined;
      await expect
        .poll(
          async () => {
            const items = await listTransportAuthAuditItems(request, adminToken);
            auditRow = items.find((item) => item.context?.correlationId === correlationId);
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
        suppressedCount: 0,
      });
      expect(JSON.stringify(auditRow), 'session token must never appear in the audit row').not.toContain(
        invalidSessionToken,
      );

      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const itemsAfterBurst = await listTransportAuthAuditItems(request, adminToken);
      expect(
        itemsAfterBurst.find((item) => item.context?.correlationId === suppressedCorrelationId),
        'a repeated invalid session token within the rate-limit window should not write a second DB row',
      ).toBeUndefined();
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

  test('a verified API key for an inactive tenant writes one rate-limited, tenant-scoped access-log row without leaking the secret', async ({ request }) => {
    test.setTimeout(300_000);
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const firstCorrelationId = `it-mcp-tenant-inactive-1-${stamp}`;
    const secondCorrelationId = `it-mcp-tenant-inactive-2-${stamp}`;
    const staffEmail = `qa-mcp-audit-017-${stamp}@example.com`;

    let serverRoleId: string | null = null;
    let serverKeyId: string | null = null;
    let server: McpHttpServerHandle | null = null;
    let isolatedTenantId: string | null = null;
    let isolatedOrgId: string | null = null;
    let isolatedRoleId: string | null = null;
    let isolatedUserId: string | null = null;
    let isolatedKeyId: string | null = null;
    let selectedScopeCookie = '';

    try {
      serverRoleId = await createRoleFixture(request, adminToken, {
        name: `IT MCP transport inactive server ${stamp}`,
      });
      await setRoleAclFeatures(request, adminToken, {
        roleId: serverRoleId,
        features: SERVER_KEY_FEATURES,
        organizations: null,
      });
      const serverKey = await createServerApiKey(request, adminToken, serverRoleId);
      serverKeyId = serverKey.id;
      server = await startMcpHttpServer(serverKey.secret);

      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `IT MCP Audit 017 Tenant ${stamp}` },
      });
      expect(tenantResponse.status(), 'isolated tenant creation should return 201').toBe(201);
      isolatedTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'isolated tenant id');
      isolatedOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `IT MCP Audit 017 Org ${stamp}`,
        tenantId: isolatedTenantId,
      });
      selectedScopeCookie = `om_selected_tenant=${isolatedTenantId}; om_selected_org=${isolatedOrgId}`;
      isolatedRoleId = await createRoleFixture(request, superadminToken, {
        name: `it-mcp-audit-017-${stamp}`,
        tenantId: isolatedTenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: isolatedRoleId,
        features: ISOLATED_STAFF_FEATURES,
        organizations: [isolatedOrgId],
      });
      isolatedUserId = await createUserFixture(request, superadminToken, {
        email: staffEmail,
        password: ISOLATED_STAFF_PASSWORD,
        organizationId: isolatedOrgId,
        roles: [isolatedRoleId],
      });

      const loginStaff = async (): Promise<string> => {
        const loginResponse = await postForm(
          request,
          '/api/auth/login',
          { email: staffEmail, password: ISOLATED_STAFF_PASSWORD, tenantId: isolatedTenantId! },
          { headers: { Cookie: '' } },
        );
        expect(loginResponse.status(), 'isolated staff login should return 200').toBe(200);
        const loginBody = await readJsonSafe<{ token?: string }>(loginResponse);
        return expectId(loginBody?.token, 'isolated staff token');
      };

      const isolatedStaffToken = await loginStaff();
      const isolatedKeyResponse = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: isolatedStaffToken,
        data: {
          name: `it-mcp-inactive-key-${stamp}`,
          tenantId: isolatedTenantId,
          organizationId: isolatedOrgId,
        },
      });
      expect(isolatedKeyResponse.status(), 'isolated tenant API key creation should return 201').toBe(201);
      const isolatedKeyBody = await readJsonSafe<{ id?: string; secret?: string }>(isolatedKeyResponse);
      isolatedKeyId = expectId(isolatedKeyBody?.id, 'isolated API key id');
      const isolatedKeySecret = expectId(isolatedKeyBody?.secret, 'isolated API key secret');

      const suspendResponse = await apiRequest(request, 'PUT', '/api/directory/tenants', {
        token: superadminToken,
        data: { id: isolatedTenantId, isActive: false },
      });
      expect(suspendResponse.status(), 'isolated tenant suspension should return 200').toBe(200);

      const firstRejected = await fetchWithApiKeyVerificationRetry(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': isolatedKeySecret,
          [CORRELATION_ID_HEADER]: firstCorrelationId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(firstRejected.status, 'verified API key for inactive tenant should return 401').toBe(401);
      expect(await firstRejected.json()).toEqual({ error: 'Invalid or expired API key' });

      const secondRejected = await fetchWithApiKeyVerificationRetry(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': isolatedKeySecret,
          [CORRELATION_ID_HEADER]: secondCorrelationId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(secondRejected.status, 'repeated inactive-tenant rejection should still return 401').toBe(401);
      expect(await secondRejected.json()).toEqual({ error: 'Invalid or expired API key' });

      const acmeItems = await listTransportAuthAuditItems(request, adminToken, '&actorScope=all');
      expect(
        acmeItems.find((item) => item.context?.correlationId === firstCorrelationId),
        'another tenant must not see the inactive tenant audit row',
      ).toBeUndefined();

      const reactivateResponse = await apiRequest(request, 'PUT', '/api/directory/tenants', {
        token: superadminToken,
        data: { id: isolatedTenantId, isActive: true },
      });
      expect(reactivateResponse.status(), 'isolated tenant reactivation should return 200').toBe(200);
      const reactivatedStaffToken = await loginStaff();

      let auditRow: AccessLogItem | undefined;
      await expect
        .poll(
          async () => {
            const items = await listTransportAuthAuditItems(request, reactivatedStaffToken, '&actorScope=all');
            auditRow = items.find((item) => item.context?.correlationId === firstCorrelationId);
            return Boolean(auditRow);
          },
          { timeout: 15_000, message: 'tenant_inactive transport auth audit row should be persisted for the key tenant' },
        )
        .toBe(true);

      expect(auditRow!.resourceKind).toBe(MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND);
      expect(auditRow!.resourceId).toBe(isolatedKeyId);
      expect(auditRow!.accessType).toBe('auth');
      expect(auditRow!.context).toMatchObject({
        channel: 'mcp',
        mcpServer: 'http',
        apiKeyId: isolatedKeyId,
        principal: 'api_key',
        outcome: 'denied',
        reason: 'tenant_inactive',
        correlationId: firstCorrelationId,
        suppressedCount: 0,
      });
      expect(JSON.stringify(auditRow), 'API key secret must never appear in the audit row').not.toContain(
        isolatedKeySecret,
      );

      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const itemsAfterBurst = await listTransportAuthAuditItems(request, reactivatedStaffToken, '&actorScope=all');
      expect(
        itemsAfterBurst.find((item) => item.context?.correlationId === secondCorrelationId),
        'a repeated tenant_inactive rejection within the rate-limit window should not write a second DB row',
      ).toBeUndefined();
    } finally {
      await server?.stop();
      if (isolatedTenantId) {
        await apiRequest(request, 'PUT', '/api/directory/tenants', {
          token: superadminToken,
          data: { id: isolatedTenantId, isActive: true },
        }).catch(() => null);
      }
      if (isolatedKeyId) {
        const keyCleanup = await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(isolatedKeyId)}`, {
          token: superadminToken,
          headers: { Cookie: selectedScopeCookie },
        }).catch(() => null);
        expect.soft(keyCleanup?.status(), 'isolated API key cleanup should succeed').toBe(200);
      }
      await deleteUserIfExists(request, superadminToken, isolatedUserId);
      await deleteRoleIfExists(request, superadminToken, isolatedRoleId);
      await deleteOrganizationIfExists(request, superadminToken, isolatedOrgId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', isolatedTenantId);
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
