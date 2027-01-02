/** Reserved JSON-RPC server error for a pre-dispatch verification throttle. */
export const MCP_VERIFICATION_THROTTLED = -32029

/** Keyed MCP writes reuse their approval across retries, even after resolution. */
export const MCP_EFFECT_ID_META = 'openmercato.com/effect-id'

/** Workers must not rely on an older server silently ignoring effect metadata. */
export function mcpEffectCapabilities(mode: string) {
  return mode === 'approval'
    ? { experimental: { [MCP_EFFECT_ID_META]: { version: 1 } } }
    : {}
}

/** Both SDK handler extras and raw tools/call params carry the original _meta. */
export function readMcpEffect(request: unknown): { effectId?: unknown } {
  if (!request || typeof request !== 'object') return {}
  const meta = (request as { _meta?: unknown })._meta
  if (!meta || typeof meta !== 'object' || !Object.hasOwn(meta, MCP_EFFECT_ID_META)) return {}
  return { effectId: (meta as Record<string, unknown>)[MCP_EFFECT_ID_META] }
}
