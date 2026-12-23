import type { AwilixContainer } from 'awilix'
import type { ProvisioningToolCandidate } from './provisioning'

export type ExternalToolMutationMode = 'deny' | 'approval' | 'direct'

export type ToolCandidate = ProvisioningToolCandidate & {
  displayName: string
  requiredFeatures: string[]
  subjectArg: string | null
  writeActive: boolean
  effectiveMutationMode: ExternalToolMutationMode | null
}

export type ToolCandidateFilter = {
  userFeatures?: string[]
  isSuperAdmin?: boolean
  container?: AwilixContainer
  tenantId?: string | null
  organizationId?: string | null
  env?: Record<string, string | undefined>
}

export type ExternalWritesScopeOptions = {
  container?: AwilixContainer
  tenantId?: string | null
  organizationId?: string | null
  env?: Record<string, string | undefined>
}

function isScopeOptions(
  input: Record<string, string | undefined> | ExternalWritesScopeOptions | undefined,
): input is ExternalWritesScopeOptions {
  if (!input || typeof input !== 'object') return false
  return 'container' in input || 'tenantId' in input || 'organizationId' in input || 'env' in input
}

/**
 * Tools a binding may expose: exactly the ai-assistant `external-runtime` channel. Loaded lazily so
 * the module stays importable (and unit-testable) without booting the tool registry.
 */
export async function loadToolCandidates(filter?: ToolCandidateFilter): Promise<ToolCandidate[]> {
  const { listExternalRuntimeTools } = await import('@open-mercato/ai-assistant')
  const { resolveMcpExposureConfig, resolveToolMutationMode } = await import(
    '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-exposure'
  )
  const { loadEffectiveMcpPolicyContext } = await import(
    '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-tool-policies'
  )
  const descriptors = await listExternalRuntimeTools(
    filter
      ? {
          ...(filter.userFeatures !== undefined ? { userFeatures: filter.userFeatures } : {}),
          ...(filter.isSuperAdmin !== undefined ? { isSuperAdmin: filter.isSuperAdmin } : {}),
        }
      : undefined,
  )

  const envConfig = resolveMcpExposureConfig(filter?.env ?? process.env, {})
  const policyContext =
    filter?.container && filter?.tenantId
      ? await loadEffectiveMcpPolicyContext(filter.container, {
          tenantId: filter.tenantId,
          organizationId: filter.organizationId ?? null,
          envConfig,
          bypassCache: false,
        })
      : { ok: true, policy: { envConfig, orgOverrides: {}, tenantOverrides: {} } }

  return descriptors.map((descriptor) => {
    const resolved = descriptor.isMutation
      ? resolveToolMutationMode(
          {
            name: descriptor.name,
            isMutation: descriptor.isMutation,
            ...(descriptor.mcp ? { mcp: descriptor.mcp } : {}),
          },
          policyContext.policy,
        )
      : null
    const effectiveMutationMode = resolved?.effective ?? null
    const writeActive =
      policyContext.ok &&
      descriptor.isMutation &&
      descriptor.mutationAllowed &&
      effectiveMutationMode === 'direct' &&
      resolved?.explicitDirect === true

    return {
      name: descriptor.name,
      displayName: descriptor.displayName,
      description: descriptor.description,
      isMutation: descriptor.isMutation,
      mutationAllowed: descriptor.mutationAllowed,
      requiredFeatures: descriptor.requiredFeatures,
      timeoutMs: descriptor.timeoutMs,
      subjectArg: descriptor.subjectArg,
      inputJsonSchema: descriptor.inputJsonSchema,
      writeActive,
      effectiveMutationMode,
    }
  })
}

/**
 * True when at least one eligible external-runtime mutation tool is active (`Direct`)
 * for the given tenant/org scope (or when the deployment runs explicit `direct` mode
 * if no container/scope is passed).
 */
export async function areExternalWritesEnabled(
  optionsOrEnv: Record<string, string | undefined> | ExternalWritesScopeOptions = process.env,
): Promise<boolean> {
  if (isScopeOptions(optionsOrEnv)) {
    if (optionsOrEnv.container && optionsOrEnv.tenantId) {
      const candidates = await loadToolCandidates({
        container: optionsOrEnv.container,
        tenantId: optionsOrEnv.tenantId,
        organizationId: optionsOrEnv.organizationId ?? null,
        env: optionsOrEnv.env,
      })
      return candidates.some((candidate) => candidate.writeActive)
    }
    const { resolveMcpExposureConfig, resolveClampedDeploymentMutationMode } = await import(
      '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-exposure'
    )
    return resolveClampedDeploymentMutationMode(resolveMcpExposureConfig(optionsOrEnv.env ?? process.env, {})).explicitDirect
  }

  const { resolveMcpExposureConfig, resolveClampedDeploymentMutationMode } = await import(
    '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-exposure'
  )
  return resolveClampedDeploymentMutationMode(resolveMcpExposureConfig(optionsOrEnv, {})).explicitDirect
}
