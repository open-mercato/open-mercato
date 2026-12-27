import type { ProvisioningToolCandidate } from './provisioning'

export type ToolCandidate = ProvisioningToolCandidate & {
  displayName: string
  requiredFeatures: string[]
  subjectArg: string | null
}

export type ToolCandidateFilter = {
  userFeatures?: string[]
  isSuperAdmin?: boolean
}

/**
 * Tools a binding may expose: exactly the ai-assistant `external-runtime` channel. Loaded lazily so
 * the module stays importable (and unit-testable) without booting the tool registry.
 */
export async function loadToolCandidates(filter?: ToolCandidateFilter): Promise<ToolCandidate[]> {
  const { listExternalRuntimeTools } = await import('@open-mercato/ai-assistant')
  const descriptors = await listExternalRuntimeTools(filter)
  return descriptors.map((descriptor) => ({
    name: descriptor.name,
    displayName: descriptor.displayName,
    description: descriptor.description,
    isMutation: descriptor.isMutation,
    mutationAllowed: descriptor.mutationAllowed,
    requiredFeatures: descriptor.requiredFeatures,
    timeoutMs: descriptor.timeoutMs,
    subjectArg: descriptor.subjectArg,
    inputJsonSchema: descriptor.inputJsonSchema,
  }))
}

/** True when the deployment runs MCP writes directly (explicit `OM_MCP_MUTATION_MODE=direct`). */
export async function areExternalWritesEnabled(env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const { resolveMcpExposureConfig } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-exposure')
  return resolveMcpExposureConfig(env).explicitDirectMode === true
}
