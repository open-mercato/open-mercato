import type { ApiKey } from '../data/entities'

/** Reserved for the key that connects the app to its MCP server. */
export const MCP_TRANSPORT_KEY_NAME = '__mcp_server__'

/** Issuance shape without the name, which `mcp:ensure-api-key --name` can change. */
export function hasMcpTransportKeyShape(key: ApiKey): boolean {
  return Boolean(key.sessionUserId && key.tenantId && key.organizationId)
    && !key.sessionTokenHash
    && !key.sessionToken
    && Array.isArray(key.rolesJson)
    && key.rolesJson.length === 0
}

/** Issuance shape only. The HTTP server must also verify the configured secret and live owner. */
export function isRolelessMcpTransportKey(key: ApiKey, keyName = MCP_TRANSPORT_KEY_NAME): boolean {
  return key.name === keyName && hasMcpTransportKeyShape(key)
}
