import { test, expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { createDealFixture } from '@open-mercato/core/helpers/integration/crmFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  DEAL_MUTATION_TOOL,
  DEAL_READ_TOOL,
  createScopedUser,
  deleteDeal,
  deleteScopedUser,
  uniqueStamp,
  type ScopedUserFixture,
} from './helpers/mcpFixtures';
import {
  callMcp,
  listedToolNames,
  startMcpHttpServer,
  toolCallIsError,
  toolCallText,
  type McpHttpServerHandle,
} from './helpers/mcpHttpServer';

export const integrationMeta = { dependsOnModules: ['customers'] };

/**
 * TC-AI-MCP-SERVER-019 — a real `mcp:serve-http` process enforces its auth tiers.
 * Source: spec `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`.
 *
 * Every other MCP spec calls the app's `/api/ai_assistant/tools*` routes; this
 * one starts the HTTP MCP server itself (`helpers/mcpHttpServer.ts`) and talks
 * JSON-RPC to `/mcp`. No model is involved, so it needs no provider key.
 *
 * Fixtures: a server API key (its role grants deal and people reads) that the
 * server trusts as `MCP_SERVER_API_KEY`, and a user whose role grants deal
 * reads only. Checked:
 *   - `/mcp` refuses a request without `x-api-key` and one with an unknown
 *     session header (401).
 *   - `tools/list` follows the server key's ACL without a session header, and
 *     the session user's ACL with one.
 *   - `tools/call` without `_sessionToken` fails closed (`UNAUTHORIZED`, #5173).
 *   - `tools/call` with the user's session token runs a permitted read tool and
 *     refuses a tool outside the user's role, even though the server key lists it.
 *
 * Skips with the child's output when the server cannot start.
 */

const PEOPLE_READ_TOOL = 'customers.list_people';
const SERVER_KEY_FEATURES = ['ai_assistant.view', 'customers.deals.view', 'customers.people.view'];
const USER_FEATURES = ['ai_assistant.view', 'customers.deals.view'];

async function createServerApiKey(
  request: APIRequestContext,
  adminToken: string,
  roleId: string,
): Promise<{ id: string; secret: string }> {
  const { organizationId } = getTokenScope(adminToken);
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: adminToken,
    data: { name: `it-mcp-server-${uniqueStamp()}`, roles: [roleId], organizationId },
  });
  expect(response.ok(), `server API key creation failed: ${response.status()}`).toBeTruthy();
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response);
  expect(typeof body?.id === 'string' && typeof body?.secret === 'string').toBe(true);
  return { id: body!.id!, secret: body!.secret! };
}

async function createSessionToken(request: APIRequestContext, userToken: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/ai_assistant/session-key', { token: userToken });
  expect(response.status(), 'POST /api/ai_assistant/session-key should return 200').toBe(200);
  const body = await readJsonSafe<{ sessionToken?: string }>(response);
  expect(body?.sessionToken ?? '').toMatch(/^sess_/);
  return body!.sessionToken!;
}

test.describe('TC-AI-MCP-SERVER-019: real MCP HTTP server', () => {
  test('auth tiers, list filtering and per-call ACL', async ({ request }) => {
    test.setTimeout(300_000);
    const adminToken = await getAuthToken(request, 'admin');
    let serverRoleId: string | null = null;
    let serverKeyId: string | null = null;
    let user: ScopedUserFixture | null = null;
    let dealId: string | null = null;
    let server: McpHttpServerHandle | null = null;

    try {
      serverRoleId = await createRoleFixture(request, adminToken, { name: `IT MCP server ${uniqueStamp()}` });
      await setRoleAclFeatures(request, adminToken, {
        roleId: serverRoleId,
        features: SERVER_KEY_FEATURES,
        organizations: null,
      });
      const serverKey = await createServerApiKey(request, adminToken, serverRoleId);
      serverKeyId = serverKey.id;
      user = await createScopedUser(request, adminToken, { label: 'server-user', features: USER_FEATURES });
      const dealTitle = `IT MCP server deal ${uniqueStamp()}`;
      dealId = await createDealFixture(request, adminToken, { title: dealTitle, status: 'open' });
      const sessionToken = await createSessionToken(request, user.token);

      const started = await startMcpHttpServer(serverKey.secret);
      test.skip(!started.ok, started.ok ? '' : started.reason);
      if (!started.ok) return;
      server = started.server;
      const keyHeaders = { 'x-api-key': serverKey.secret };

      const noKey = await callMcp(server.baseUrl, 'tools/list', {}, {});
      expect(noKey.status, '/mcp without x-api-key is refused').toBe(401);

      const unknownSession = await callMcp(server.baseUrl, 'tools/list', {}, {
        ...keyHeaders,
        'x-om-session-token': 'sess_00000000000000000000000000000000',
      });
      expect(unknownSession.status, 'an unknown session header is refused').toBe(401);

      const keyList = await callMcp(server.baseUrl, 'tools/list', {}, keyHeaders);
      expect(keyList.status).toBe(200);
      const keyNames = listedToolNames(keyList);
      expect(keyNames, 'server key lists the deal read tool').toContain(DEAL_READ_TOOL);
      expect(keyNames, 'server key lists the people read tool').toContain(PEOPLE_READ_TOOL);
      expect(keyNames, 'server key role has no deal write feature').not.toContain(DEAL_MUTATION_TOOL);

      const sessionList = await callMcp(server.baseUrl, 'tools/list', {}, {
        ...keyHeaders,
        'x-om-session-token': sessionToken,
      });
      expect(sessionList.status).toBe(200);
      const sessionNames = listedToolNames(sessionList);
      expect(sessionNames, 'session user lists the deal read tool').toContain(DEAL_READ_TOOL);
      expect(sessionNames, 'session user role has no people read feature').not.toContain(PEOPLE_READ_TOOL);

      const noToken = await callMcp(server.baseUrl, 'tools/call', {
        name: DEAL_READ_TOOL,
        arguments: { q: dealTitle },
      }, keyHeaders);
      expect(noToken.status).toBe(200);
      expect(toolCallIsError(noToken), 'a call without _sessionToken fails closed').toBe(true);
      expect(toolCallText(noToken)).toContain('UNAUTHORIZED');

      const permitted = await callMcp(server.baseUrl, 'tools/call', {
        name: DEAL_READ_TOOL,
        arguments: { q: dealTitle, _sessionToken: sessionToken },
      }, keyHeaders);
      expect(permitted.status).toBe(200);
      expect(toolCallIsError(permitted), `deal read call failed: ${toolCallText(permitted)}`).toBe(false);
      expect(toolCallText(permitted), 'the deal read returns the fixture deal').toContain(dealId);

      const forbidden = await callMcp(server.baseUrl, 'tools/call', {
        name: PEOPLE_READ_TOOL,
        arguments: { _sessionToken: sessionToken },
      }, keyHeaders);
      expect(forbidden.status).toBe(200);
      expect(toolCallIsError(forbidden), 'a tool outside the session user role is refused').toBe(true);
      expect(toolCallText(forbidden)).toContain('Insufficient permissions');
    } finally {
      await server?.stop();
      await deleteDeal(request, adminToken, dealId);
      await deleteScopedUser(request, adminToken, user);
      if (serverKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(serverKeyId)}`, {
          token: adminToken,
        }).catch(() => undefined);
      }
      await deleteRoleIfExists(request, adminToken, serverRoleId);
    }
  });
});
