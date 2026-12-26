import { fetchWithTimeout, resolveTimeoutMs } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'

export interface McpHealthResult {
  healthy: boolean
  status?: string
  tools?: number
}

/**
 * Probe the MCP HTTP server's own health endpoint (GET {mcpUrl}/health).
 */
export async function checkMcpHealth(mcpUrl: string): Promise<McpHealthResult> {
  const base = mcpUrl.replace(/\/+$/, '')
  try {
    const res = await fetchWithTimeout(`${base}/health`, {
      timeoutMs: resolveTimeoutMs(
        process.env.MCP_HEALTH_TIMEOUT_MS ? Number.parseInt(process.env.MCP_HEALTH_TIMEOUT_MS, 10) : undefined,
        5_000,
      ),
    })
    if (!res.ok) return { healthy: false }
    const data = await readJsonSafe<{ status?: string; tools?: number }>(res, null)
    if (!data) return { healthy: false }
    return {
      healthy: data.status === 'ok',
      status: typeof data.status === 'string' ? data.status : undefined,
      tools: typeof data.tools === 'number' ? data.tools : undefined,
    }
  } catch {
    return { healthy: false }
  }
}
