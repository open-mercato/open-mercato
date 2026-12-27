import { test, expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { createDealFixture } from '@open-mercato/core/helpers/integration/crmFixtures';
import { getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { fetchWithApiKeyVerificationRetry } from '@open-mercato/shared/lib/auth/apiKeyVerificationFetch';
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
  deleteSessionKeysInDb,
  issueSessionToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
} from './helpers/mcpHttpServer';

export const integrationMeta = { dependsOnModules: ['customers'] };

/**
 * TC-AI-MCP-SERVER-019 — a real `mcp:serve-http` process filters `tools/list`
 * per principal and enforces the session user's ACL on every call.
 * Source: spec `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`.
 *
 * TC-AI-MCP-EXPOSURE-010 covers the same ACL filter through the app's
 * `/api/ai_assistant/tools` routes, and the unit suite
 * `lib/__tests__/http-server.list-filter.test.ts` covers it against a mocked
 * server. This spec runs the server as its own process
 * (`helpers/mcpHttpServer.ts`, shared with TC-AI-ATTACHMENT-OWNER-MCP-001) and
 * talks JSON-RPC to `/mcp`. No model is involved, so it needs no provider key.
 *
 * Fixtures: a server API key the server trusts as `MCP_SERVER_API_KEY`, whose
 * role grants deal and people reads, and a user whose role grants deal reads
 * only. Checked:
 *   - `/mcp` refuses a request without `x-api-key` and one with an unknown
 *     session header (401).
 *   - `tools/list` follows the server key's ACL without a session header, and
 *     the session user's ACL with one.
 *   - With the user's `_sessionToken`, a permitted read tool returns the fixture
 *     deal, and a tool the server key lists but the user's role lacks is refused.
 */

const PEOPLE_READ_TOOL = 'customers.list_people';
const SERVER_KEY_FEATURES = ['ai_assistant.view', 'customers.deals.view', 'customers.people.view'];
const USER_FEATURES = ['ai_assistant.view', 'customers.deals.view'];
const UNKNOWN_SESSION_TOKEN = 'sess_00000000000000000000000000000000';

async function postMcp(url: string, method: string, headers: Record<string, string>): Promise<Response> {
  return fetchWithApiKeyVerificationRetry(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
  });
}

async function listToolNames(url: string, headers: Record<string, string>): Promise<string[]> {
  const response = await postMcp(url, 'tools/list', headers);
  expect(response.status, 'tools/list should return 200').toBe(200);
  const body = (await response.json()) as { result?: { tools?: Array<{ name?: string }> } };
  return (body.result?.tools ?? []).map((tool) => tool.name ?? '');
}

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

test('TC-AI-MCP-SERVER-019: real MCP HTTP server filters tools per principal and checks ACL per call', async ({ request }) => {
  test.setTimeout(300_000);
  const adminToken = await getAuthToken(request, 'admin');
  const { tenantId } = getTokenContext(adminToken);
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
    const sessionToken = await issueSessionToken(request, user.token);
    server = await startMcpHttpServer(serverKey.secret, { useRequestLanguage: true });
    const keyHeaders = { 'x-api-key': serverKey.secret };

    expect((await postMcp(server.url, 'tools/list', {})).status, '/mcp without x-api-key is refused').toBe(401);
    expect(
      (await postMcp(server.url, 'tools/list', { ...keyHeaders, 'x-om-session-token': UNKNOWN_SESSION_TOKEN })).status,
      'an unknown session header is refused',
    ).toBe(401);

    const keyNames = await listToolNames(server.url, keyHeaders);
    expect(keyNames, 'server key lists the deal read tool').toContain(DEAL_READ_TOOL);
    expect(keyNames, 'server key lists the people read tool').toContain(PEOPLE_READ_TOOL);
    expect(keyNames, 'server key role has no deal write feature').not.toContain(DEAL_MUTATION_TOOL);

    const sessionNames = await listToolNames(server.url, { ...keyHeaders, 'x-om-session-token': sessionToken });
    expect(sessionNames, 'session user lists the deal read tool').toContain(DEAL_READ_TOOL);
    expect(sessionNames, 'session user role has no people read feature').not.toContain(PEOPLE_READ_TOOL);

    const permitted = await server.callTool(serverKey.secret, DEAL_READ_TOOL, { q: dealTitle, _sessionToken: sessionToken });
    expect(permitted.isError, `deal read call failed: ${JSON.stringify(permitted.payload)}`).toBe(false);
    expect(JSON.stringify(permitted.payload), 'the deal read returns the fixture deal').toContain(dealId);

    // The range passes schema validation. Its handler must still see the
    // negotiated language, independently for each concurrent request.
    const reversed = { closedAtFrom: '2026-03-02T00:00:00Z', closedAtTo: '2026-03-01T00:00:00Z', _sessionToken: sessionToken };
    const [polish, english] = await Promise.all([
      server.callTool(serverKey.secret, DEAL_READ_TOOL, reversed, 'pl-PL, en;q=0.5'),
      server.callTool(serverKey.secret, DEAL_READ_TOOL, reversed, 'en'),
    ]);
    expect(polish.isError).toBe(true);
    expect(english.isError).toBe(true);
    expect(JSON.stringify(polish.payload)).toContain('Początek zakresu dat zamknięcia');
    expect(JSON.stringify(english.payload)).toContain('The start of a close-date range');

    const forbidden = await server.callTool(serverKey.secret, PEOPLE_READ_TOOL, { _sessionToken: sessionToken });
    expect(forbidden.isError, 'a tool outside the session user role is refused').toBe(true);
    expect(JSON.stringify(forbidden.payload)).toContain('Insufficient permissions');
  } finally {
    await server?.stop();
    if (user) await deleteSessionKeysInDb([user.userId], tenantId);
    await deleteDeal(request, adminToken, dealId);
    await deleteScopedUser(request, adminToken, user);
    try {
      if (serverKeyId) {
        const response = await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(serverKeyId)}`, {
          token: adminToken,
        });
        expect(response.ok(), `server API key cleanup failed: ${response.status()}`).toBeTruthy();
      }
    } finally {
      await deleteRoleIfExists(request, adminToken, serverRoleId);
    }
  }
});
