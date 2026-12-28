import type { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'

export const DEFAULT_MCP_KEY_NAME = '__mcp_server__'

/** Issuance shape only. The HTTP server must also verify the configured secret and live owner. */
export function isRolelessMcpTransportKey(key: ApiKey, keyName = DEFAULT_MCP_KEY_NAME): boolean {
  return key.name === keyName
    && Boolean(key.sessionUserId && key.tenantId && key.organizationId)
    && !key.sessionTokenHash
    && Array.isArray(key.rolesJson)
    && key.rolesJson.length === 0
}
