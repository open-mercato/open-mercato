import {
  assertValidMcpExposureConfig,
  buildDirectMutationModeWarning,
  buildMcpPerToolOverrideStartupNotice,
  collectMcpExposureWarnings,
  describeMcpExposureConfig,
  findMcpExposureConfigError,
  inspectMcpListCallerBreadth,
  isMutationModeWithinCeiling,
  listExposedMutationToolNames,
  filterToolsForCaller,
  isMcpMutationMode,
  isToolExposed,
  matchesToolPattern,
  mutationModeRank,
  resolveClampedDeploymentMutationMode,
  resolveMcpExposureConfig,
  resolveToolHiddenReason,
  resolveToolMutationMode,
  type McpExposableTool,
  type McpExposureConfig,
} from '../mcp-exposure'

const baseConfig: McpExposureConfig = {
  allow: null,
  deny: [],
  mutationMode: 'approval',
  includeAgentTools: true,
  maxMutationMode: null,
  mutationModeSource: 'default',
  maxMutationModeSource: null,
}

const directConfig: McpExposureConfig = {
  ...baseConfig,
  mutationMode: 'direct',
}

function tool(name: string, extra: Partial<McpExposableTool> = {}): McpExposableTool {
  return { name, ...extra }
}

function names(tools: McpExposableTool[]): string[] {
  return tools.map((entry) => entry.name)
}

describe('resolveMcpExposureConfig', () => {
  it('returns defaults when nothing is set', () => {
    expect(resolveMcpExposureConfig({}, {})).toEqual(baseConfig)
  })

  it('reads env values', () => {
    const config = resolveMcpExposureConfig(
      {
        OM_MCP_TOOL_ALLOWLIST: 'customers.*, search ,execute',
        OM_MCP_TOOL_DENYLIST: 'customers.delete_person',
        OM_MCP_MUTATION_MODE: 'approval',
        OM_MCP_AGENT_TOOLS: 'off',
      },
      {},
    )
    expect(config).toEqual({
      allow: ['customers.*', 'search', 'execute'],
      deny: ['customers.delete_person'],
      mutationMode: 'approval',
      includeAgentTools: false,
      maxMutationMode: null,
      mutationModeSource: 'env',
      maxMutationModeSource: null,
    })
  })

  it('prefers CLI args over env', () => {
    const config = resolveMcpExposureConfig(
      {
        OM_MCP_TOOL_ALLOWLIST: 'customers.*',
        OM_MCP_TOOL_DENYLIST: 'customers.delete_person',
        OM_MCP_MUTATION_MODE: 'approval',
        OM_MCP_AGENT_TOOLS: 'on',
      },
      {
        tools: 'catalog.*',
        'exclude-tools': 'catalog.delete_product',
        'mutation-mode': 'deny',
        'no-agent-tools': true,
      },
    )
    expect(config).toEqual({
      allow: ['catalog.*'],
      deny: ['catalog.delete_product'],
      mutationMode: 'deny',
      includeAgentTools: false,
      maxMutationMode: 'deny',
      mutationModeSource: 'cli',
      maxMutationModeSource: 'cli',
    })
  })

  it('accepts camelCase CLI keys', () => {
    const config = resolveMcpExposureConfig(
      {},
      { excludeTools: 'search', mutationMode: 'approval', noAgentTools: 'true' },
    )
    expect(config.deny).toEqual(['search'])
    expect(config.mutationMode).toBe('approval')
    expect(config.includeAgentTools).toBe(false)
  })

  it('lets an explicit CLI no-agent-tools=false re-enable agent tools', () => {
    const config = resolveMcpExposureConfig({ OM_MCP_AGENT_TOOLS: 'off' }, { 'no-agent-tools': 'false' })
    expect(config.includeAgentTools).toBe(true)
  })

  it('treats blank env lists as unset', () => {
    const config = resolveMcpExposureConfig({ OM_MCP_TOOL_ALLOWLIST: '  ', OM_MCP_TOOL_DENYLIST: '' }, {})
    expect(config.allow).toBeNull()
    expect(config.deny).toEqual([])
  })

  it('treats an explicit empty CLI tools value as an empty allowlist', () => {
    const config = resolveMcpExposureConfig({ OM_MCP_TOOL_ALLOWLIST: 'customers.*' }, { tools: '' })
    expect(config.allow).toEqual([])
  })

  it('fails closed to deny for unknown mutation modes', () => {
    expect(resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'yolo' }, {}).mutationMode).toBe('deny')
    expect(resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'aproval' }, {}).mutationMode).toBe('deny')
    expect(
      resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' }, { 'mutation-mode': 'nope' }).mutationMode,
    ).toBe('deny')
  })

  it('normalizes mutation mode case', () => {
    expect(resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: ' DENY ' }, {}).mutationMode).toBe('deny')
  })

  it('defaults mutation mode to approval across all environments when unset or blank', () => {
    expect(resolveMcpExposureConfig({ NODE_ENV: 'production' }, {})).toEqual(baseConfig)
    expect(resolveMcpExposureConfig({ NODE_ENV: ' PRODUCTION ', OM_MCP_MUTATION_MODE: '  ' }, {}).mutationMode).toBe(
      'approval',
    )
    expect(resolveMcpExposureConfig({ NODE_ENV: 'development' }, {}).mutationMode).toBe('approval')
    expect(resolveMcpExposureConfig({ NODE_ENV: 'test' }, {}).mutationMode).toBe('approval')
    expect(resolveMcpExposureConfig({}, {}).mutationMode).toBe('approval')
  })

  it('honors explicit env and CLI overrides in production', () => {
    expect(resolveMcpExposureConfig({ NODE_ENV: 'production', OM_MCP_MUTATION_MODE: 'deny' }, {}).mutationMode).toBe(
      'deny',
    )
    expect(resolveMcpExposureConfig({ NODE_ENV: 'production', OM_MCP_MUTATION_MODE: 'direct' }, {})).toEqual({
      ...baseConfig,
      mutationMode: 'direct',
      explicitDirectMode: true,
      mutationModeSource: 'env',
    })
    expect(resolveMcpExposureConfig({ NODE_ENV: 'production' }, { 'mutation-mode': 'direct' })).toEqual({
      ...baseConfig,
      mutationMode: 'direct',
      explicitDirectMode: true,
      mutationModeSource: 'cli',
    })
    expect(resolveMcpExposureConfig({ NODE_ENV: 'production' }, { 'mutation-mode': 'deny' }).mutationMode).toBe('deny')
  })
})

describe('explicit direct tool exposure', () => {
  const execute = tool('execute', {
    isMutation: true,
    mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
  })

  it('preserves typed tools and discovery in default mode', () => {
    const config = resolveMcpExposureConfig({})
    expect(filterToolsForCaller(
      [tool('search'), tool('customers.get_person'), tool('customers.create_person', { isMutation: true }), execute],
      config,
      { features: [], isSuperAdmin: true },
    ).map((entry) => entry.name)).toEqual(['search', 'customers.get_person', 'customers.create_person'])
  })

  it('requires an explicit direct mode even on an allowlist', () => {
    const config = resolveMcpExposureConfig({ OM_MCP_TOOL_ALLOWLIST: 'execute' })
    expect(resolveToolHiddenReason(execute, config)).toBe('mutation_mode')
  })

  it('supports deliberate direct mode via environment or CLI and keeps CLI precedence', () => {
    expect(isToolExposed(execute, resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: ' direct ' }))).toBe(true)
    expect(isToolExposed(execute, resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'deny' }, { 'mutation-mode': 'direct' }))).toBe(true)
    expect(isToolExposed(execute, resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' }, { 'mutation-mode': 'approval' }))).toBe(false)
    expect(isToolExposed(execute, resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'deny' }))).toBe(false)
  })
})

describe('isMcpMutationMode', () => {
  it('accepts only the known modes', () => {
    expect(isMcpMutationMode('direct')).toBe(true)
    expect(isMcpMutationMode('deny')).toBe(true)
    expect(isMcpMutationMode('approval')).toBe(true)
    expect(isMcpMutationMode('aproval')).toBe(false)
    expect(isMcpMutationMode('APPROVAL')).toBe(false)
    expect(isMcpMutationMode(true)).toBe(false)
  })
})

describe('collectMcpExposureWarnings', () => {
  it('returns no warnings for unset, blank or valid env mutation modes', () => {
    expect(collectMcpExposureWarnings({})).toEqual([])
    expect(collectMcpExposureWarnings({ OM_MCP_MUTATION_MODE: '  ' })).toEqual([])
    expect(collectMcpExposureWarnings({ OM_MCP_MUTATION_MODE: ' Approval ' })).toEqual([])
  })

  it('reports an invalid env mutation mode with the allowed values', () => {
    const warnings = collectMcpExposureWarnings({ OM_MCP_MUTATION_MODE: 'aproval' })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('OM_MCP_MUTATION_MODE "aproval"')
    expect(warnings[0]).toContain('direct, deny, approval')
    expect(warnings[0]).toContain('"deny"')
  })
})

describe('findMcpExposureConfigError', () => {
  it('accepts unset, blank and valid mutation modes', () => {
    expect(findMcpExposureConfigError({}, {})).toBeNull()
    expect(findMcpExposureConfigError({ OM_MCP_MUTATION_MODE: '  ' }, {})).toBeNull()
    expect(findMcpExposureConfigError({ OM_MCP_MUTATION_MODE: ' Approval ' }, {})).toBeNull()
    expect(findMcpExposureConfigError({}, { 'mutation-mode': 'DENY' })).toBeNull()
  })

  it('rejects an invalid env mutation mode', () => {
    const error = findMcpExposureConfigError({ OM_MCP_MUTATION_MODE: 'aproval' }, {})
    expect(error).toContain('Invalid OM_MCP_MUTATION_MODE "aproval"')
    expect(error).toContain('direct, deny, approval')
  })

  it('rejects an invalid or missing CLI mutation mode', () => {
    expect(findMcpExposureConfigError({}, { 'mutation-mode': 'nope' })).toContain('Invalid --mutation-mode "nope"')
    expect(findMcpExposureConfigError({}, { 'mutation-mode': true })).toContain('Invalid --mutation-mode (missing value)')
  })

  it('ignores an invalid env value when a valid CLI flag overrides it', () => {
    expect(findMcpExposureConfigError({ OM_MCP_MUTATION_MODE: 'yolo' }, { 'mutation-mode': 'approval' })).toBeNull()
  })
})

describe('assertValidMcpExposureConfig', () => {
  it('throws on an invalid env mutation mode and passes otherwise', () => {
    expect(() => assertValidMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'yolo' })).toThrow(
      'Invalid OM_MCP_MUTATION_MODE "yolo"',
    )
    expect(() => assertValidMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' })).not.toThrow()
  })
})

describe('matchesToolPattern', () => {
  it('matches exact names and trailing globs', () => {
    expect(matchesToolPattern('customers.list_people', 'customers.list_people')).toBe(true)
    expect(matchesToolPattern('customers.list_people', 'customers.*')).toBe(true)
    expect(matchesToolPattern('catalog.list_products', 'customers.*')).toBe(false)
    expect(matchesToolPattern('customers.list_people', 'customers.list')).toBe(false)
    expect(matchesToolPattern('anything', '*')).toBe(true)
  })
})

describe('isToolExposed', () => {
  it('exposes everything with default config', () => {
    expect(isToolExposed(tool('customers.list_people'), baseConfig)).toBe(true)
  })

  it('hides tools that opt out via mcp.expose = false', () => {
    expect(isToolExposed(tool('customers.list_people', { mcp: { expose: false } }), baseConfig)).toBe(false)
    expect(isToolExposed(tool('customers.list_people', { mcp: { expose: true } }), baseConfig)).toBe(true)
    expect(isToolExposed(tool('customers.list_people', { mcp: {} }), baseConfig)).toBe(true)
  })

  it('applies the allowlist with globs', () => {
    const config = { ...baseConfig, allow: ['customers.*', 'catalog.list_products'] }
    expect(isToolExposed(tool('customers.list_people'), config)).toBe(true)
    expect(isToolExposed(tool('catalog.list_products'), config)).toBe(true)
    expect(isToolExposed(tool('catalog.update_product'), config)).toBe(false)
  })

  it('hides everything with an empty allowlist', () => {
    const config = { ...baseConfig, allow: [] }
    expect(isToolExposed(tool('customers.list_people'), config)).toBe(false)
    expect(isToolExposed(tool('search'), config)).toBe(false)
  })

  it('applies the denylist after the allowlist', () => {
    const config = { ...baseConfig, allow: ['customers.*'], deny: ['customers.delete_*'] }
    expect(isToolExposed(tool('customers.list_people'), config)).toBe(true)
    expect(isToolExposed(tool('customers.delete_person'), config)).toBe(false)
  })

  it('hides mutations only in deny mutation mode', () => {
    const mutation = tool('customers.update_person', { isMutation: true })
    const read = tool('customers.list_people', { isMutation: false })
    expect(isToolExposed(mutation, { ...baseConfig, mutationMode: 'deny' })).toBe(false)
    expect(isToolExposed(read, { ...baseConfig, mutationMode: 'deny' })).toBe(true)
    expect(isToolExposed(mutation, { ...baseConfig, mutationMode: 'direct' })).toBe(true)
    expect(isToolExposed(mutation, { ...baseConfig, mutationMode: 'approval' })).toBe(true)
  })

  it('hides tools marked approvalMode refuse only in approval mutation mode', () => {
    const refused = tool('execute', { isMutation: true, mcp: { approvalMode: 'refuse' } })
    const queued = tool('customers.update_person', { isMutation: true, mcp: { approvalMode: 'queue' } })
    expect(isToolExposed(refused, { ...baseConfig, mutationMode: 'approval' })).toBe(false)
    expect(isToolExposed(refused, { ...baseConfig, mutationMode: 'direct' })).toBe(true)
    expect(isToolExposed(queued, { ...baseConfig, mutationMode: 'approval' })).toBe(true)
  })

  it('hides agent tools when includeAgentTools is false', () => {
    const agentTool = tool('agent.customers.account_assistant', {
      agentRef: { agentId: 'customers.account_assistant', engine: 'ai-assistant' },
    })
    expect(isToolExposed(agentTool, baseConfig)).toBe(true)
    expect(isToolExposed(agentTool, { ...baseConfig, includeAgentTools: false })).toBe(false)
    expect(isToolExposed(tool('customers.list_people'), { ...baseConfig, includeAgentTools: false })).toBe(true)
  })

  it('matches Code Mode tool names like any other tool', () => {
    const config = { ...baseConfig, allow: ['customers.*', 'search'] }
    expect(isToolExposed(tool('search'), config)).toBe(true)
    expect(isToolExposed(tool('execute'), config)).toBe(false)
    expect(isToolExposed(tool('context_whoami'), config)).toBe(false)
    expect(isToolExposed(tool('execute'), { ...baseConfig, deny: ['execute'] })).toBe(false)
  })
})

describe('resolveToolHiddenReason', () => {
  it('returns null for an exposed tool', () => {
    expect(resolveToolHiddenReason(tool('customers.list_people'), baseConfig)).toBeNull()
  })

  it('reports the first failing check in evaluation order', () => {
    expect(
      resolveToolHiddenReason(tool('customers.list_people', { mcp: { expose: false } }), {
        ...baseConfig,
        deny: ['customers.*'],
      }),
    ).toBe('expose_false')
    expect(resolveToolHiddenReason(tool('catalog.list_products'), { ...baseConfig, allow: ['customers.*'] })).toBe(
      'not_allowlisted',
    )
    expect(resolveToolHiddenReason(tool('customers.delete_person'), { ...baseConfig, deny: ['customers.delete_*'] })).toBe(
      'denylist',
    )
    expect(
      resolveToolHiddenReason(tool('customers.update_person', { isMutation: true }), { ...baseConfig, mutationMode: 'deny' }),
    ).toBe('mutation_mode')
    expect(
      resolveToolHiddenReason(tool('execute', { isMutation: true, mcp: { approvalMode: 'refuse' } }), {
        ...baseConfig,
        mutationMode: 'approval',
      }),
    ).toBe('mutation_mode')
    expect(
      resolveToolHiddenReason(
        tool('customers.account_assistant.run', {
          agentRef: { agentId: 'customers.account_assistant', engine: 'ai-assistant' },
        }),
        { ...baseConfig, includeAgentTools: false },
      ),
    ).toBe('agent_tools_off')
  })
})

describe('filterToolsForCaller', () => {
  const tools: McpExposableTool[] = [
    tool('customers.list_people', { requiredFeatures: ['customers.people.view'] }),
    tool('customers.update_person', { requiredFeatures: ['customers.people.manage'], isMutation: true }),
    tool('catalog.list_products', { requiredFeatures: ['catalog.products.view'] }),
    tool('context_whoami'),
  ]

  it('filters by caller features', () => {
    const result = filterToolsForCaller(tools, baseConfig, {
      features: ['customers.people.view'],
      isSuperAdmin: false,
    })
    expect(names(result)).toEqual(['customers.list_people', 'context_whoami'])
  })

  it('honours wildcard features', () => {
    const result = filterToolsForCaller(tools, baseConfig, { features: ['customers.*'], isSuperAdmin: false })
    expect(names(result)).toEqual(['customers.list_people', 'customers.update_person', 'context_whoami'])
  })

  it('lets superadmins see every exposed tool', () => {
    const result = filterToolsForCaller(tools, { ...baseConfig, mutationMode: 'deny' }, {
      features: [],
      isSuperAdmin: true,
    })
    expect(names(result)).toEqual(['customers.list_people', 'catalog.list_products', 'context_whoami'])
  })

  it('combines exposure config with caller features', () => {
    const result = filterToolsForCaller(tools, { ...baseConfig, allow: ['catalog.*', 'customers.*'] }, {
      features: ['catalog.*'],
      isSuperAdmin: false,
    })
    expect(names(result)).toEqual(['catalog.list_products'])
  })
})

describe('direct mutation mode startup warning', () => {
  const tools: McpExposableTool[] = [
    tool('customers.update_person', { isMutation: true }),
    tool('catalog.delete_product', { isMutation: true }),
    tool('customers.list_people'),
    tool('sales.cancel_order', { isMutation: true, mcp: { expose: false } }),
  ]

  it('lists exposed mutation tool names sorted, excluding hidden and read tools', () => {
    expect(listExposedMutationToolNames(directConfig, tools)).toEqual([
      'catalog.delete_product',
      'customers.update_person',
    ])
  })

  it('warns in direct mode with the tool names and the approval hint', () => {
    const warning = buildDirectMutationModeWarning(directConfig, tools)
    expect(warning).toContain('catalog.delete_product, customers.update_person')
    expect(warning).toContain('OM_MCP_MUTATION_MODE=approval')
    expect(warning).toContain('run without approval over MCP:')
    expect(warning).toContain('tools/execute refuses mutation tools in every mode')
    expect(warning).not.toContain('sales.cancel_order')
  })

  it('does not warn outside direct mode or without exposed mutation tools', () => {
    expect(buildDirectMutationModeWarning({ ...baseConfig, mutationMode: 'approval' }, tools)).toBeNull()
    expect(buildDirectMutationModeWarning({ ...baseConfig, mutationMode: 'deny' }, tools)).toBeNull()
    expect(buildDirectMutationModeWarning(directConfig, [tool('customers.list_people')])).toBeNull()
  })
})

describe('inspectMcpListCallerBreadth', () => {
  it('flags isSuperAdmin and global wildcard "*" callers without flagging narrow wildcards', () => {
    expect(inspectMcpListCallerBreadth({ features: [], isSuperAdmin: true })).toEqual({
      isBroad: true,
      isSuperAdmin: true,
      hasWildcard: false,
    })
    expect(inspectMcpListCallerBreadth({ features: [' * ', 'customers.people.view'], isSuperAdmin: false })).toEqual({
      isBroad: true,
      isSuperAdmin: false,
      hasWildcard: true,
    })
    expect(inspectMcpListCallerBreadth({ features: ['*'], isSuperAdmin: true })).toEqual({
      isBroad: true,
      isSuperAdmin: true,
      hasWildcard: true,
    })
    expect(inspectMcpListCallerBreadth({ features: ['customers.*', 'catalog.products.view'], isSuperAdmin: false })).toEqual({
      isBroad: false,
      isSuperAdmin: false,
      hasWildcard: false,
    })
  })
})

describe('characterization: scalar mutationMode baseline', () => {
  it('governs all mutation tools uniformly from scalar config and exposes description fields', () => {
    const tools: McpExposableTool[] = [
      tool('customers.list_people'),
      tool('staff.start_timer', { isMutation: true }),
      tool('catalog.update_product', { isMutation: true }),
      tool('execute', { isMutation: true, mcp: { approvalMode: 'refuse', explicitDirectOnly: true } }),
    ]

    const approvalCfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' })
    expect(isToolExposed(tools[1], approvalCfg)).toBe(true)
    expect(isToolExposed(tools[2], approvalCfg)).toBe(true)
    expect(isToolExposed(tools[3], approvalCfg)).toBe(false)
    expect(describeMcpExposureConfig(approvalCfg, tools)).toMatchObject({
      allowlist: null,
      denylist: '',
      mutationMode: 'approval',
      includeAgentTools: true,
      exposedToolCount: 3,
    })

    const denyCfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'deny' })
    expect(isToolExposed(tools[0], denyCfg)).toBe(true)
    expect(isToolExposed(tools[1], denyCfg)).toBe(false)
    expect(isToolExposed(tools[2], denyCfg)).toBe(false)
    expect(isToolExposed(tools[3], denyCfg)).toBe(false)

    const directCfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' })
    expect(isToolExposed(tools[3], directCfg)).toBe(true)
    expect(describeMcpExposureConfig(directCfg, tools).exposedToolCount).toBe(4)
  })
})

describe('server ceiling and per-tool mutation mode resolution', () => {
  const writeTool = tool('staff.start_timer', { isMutation: true })
  const readTool = tool('customers.list_people', { isMutation: false })
  const executeTool = tool('execute', {
    isMutation: true,
    mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
  })
  const nonMutationExplicitDirect = tool('meta.direct_diagnostic', {
    isMutation: false,
    mcp: { explicitDirectOnly: true },
  })

  it('computes mode rank and ceiling bounds consistently', () => {
    expect(mutationModeRank('deny')).toBe(0)
    expect(mutationModeRank('approval')).toBe(1)
    expect(mutationModeRank('direct')).toBe(2)
    expect(isMutationModeWithinCeiling('direct', null)).toBe(true)
    expect(isMutationModeWithinCeiling('direct', 'direct')).toBe(true)
    expect(isMutationModeWithinCeiling('direct', 'approval')).toBe(false)
    expect(isMutationModeWithinCeiling('approval', 'approval')).toBe(true)
    expect(isMutationModeWithinCeiling('deny', 'deny')).toBe(true)
    expect(isMutationModeWithinCeiling('approval', 'deny')).toBe(false)
  })

  it('derives an implicit deny ceiling when OM_MCP_MUTATION_MODE=deny without an explicit ceiling', () => {
    const cfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'deny' }, {})
    expect(cfg.mutationMode).toBe('deny')
    expect(cfg.maxMutationMode).toBe('deny')
    expect(cfg.maxMutationModeSource).toBe('env_deny_implicit')
    expect(cfg.maxMutationModeInvalid).toBeUndefined()

    const resolved = resolveToolMutationMode(writeTool, {
      envConfig: cfg,
      orgOverrides: { 'staff.start_timer': 'direct' },
    })
    expect(resolved).toEqual({
      effective: 'deny',
      candidate: 'direct',
      storedOverride: 'direct',
      source: 'tool_override',
      cappedByCeiling: true,
      explicitDirect: false,
    })
    expect(isToolExposed(writeTool, cfg, { envConfig: cfg, orgOverrides: { 'staff.start_timer': 'direct' } })).toBe(false)
  })

  it('allows explicit opt-in to deny-by-default with per-tool overrides via OM_MCP_MAX_MUTATION_MODE', () => {
    const cfg = resolveMcpExposureConfig({
      OM_MCP_MUTATION_MODE: 'deny',
      OM_MCP_MAX_MUTATION_MODE: 'direct',
    }, {})
    expect(cfg.mutationMode).toBe('deny')
    expect(cfg.maxMutationMode).toBe('direct')
    expect(cfg.maxMutationModeSource).toBe('env')

    // Unconfigured tool defaults to deny
    expect(resolveToolMutationMode(writeTool, { envConfig: cfg })).toEqual({
      effective: 'deny',
      candidate: 'deny',
      storedOverride: null,
      source: 'env',
      cappedByCeiling: false,
      explicitDirect: false,
    })
    // Configured override up to explicit ceiling runs directly
    expect(resolveToolMutationMode(writeTool, {
      envConfig: cfg,
      orgOverrides: { 'staff.start_timer': 'direct' },
    })).toEqual({
      effective: 'direct',
      candidate: 'direct',
      storedOverride: 'direct',
      source: 'tool_override',
      cappedByCeiling: false,
      explicitDirect: true,
    })
  })

  it('enforces CLI --mutation-mode deny unconditionally even when --max-mutation-mode direct is passed', () => {
    const cfg = resolveMcpExposureConfig(
      { OM_MCP_MUTATION_MODE: 'direct', OM_MCP_MAX_MUTATION_MODE: 'direct' },
      { 'mutation-mode': 'deny', 'max-mutation-mode': 'direct' },
    )
    expect(cfg.maxMutationMode).toBe('deny')
    expect(cfg.maxMutationModeSource).toBe('cli')
    expect(resolveToolMutationMode(writeTool, {
      envConfig: cfg,
      orgOverrides: { 'staff.start_timer': 'direct' },
    })?.effective).toBe('deny')
  })

  it('picks the strictest (min rank) between CLI --max-mutation-mode and OM_MCP_MAX_MUTATION_MODE', () => {
    const envTighter = resolveMcpExposureConfig(
      { OM_MCP_MAX_MUTATION_MODE: 'approval' },
      { 'max-mutation-mode': 'direct' },
    )
    expect(envTighter.maxMutationMode).toBe('approval')
    expect(envTighter.maxMutationModeSource).toBe('env')

    const cliTighter = resolveMcpExposureConfig(
      { OM_MCP_MAX_MUTATION_MODE: 'direct' },
      { 'max-mutation-mode': 'approval' },
    )
    expect(cliTighter.maxMutationMode).toBe('approval')
    expect(cliTighter.maxMutationModeSource).toBe('cli')

    const equalCeilings = resolveMcpExposureConfig(
      { OM_MCP_MAX_MUTATION_MODE: 'approval' },
      { 'max-mutation-mode': 'approval' },
    )
    expect(equalCeilings.maxMutationMode).toBe('approval')
    expect(equalCeilings.maxMutationModeSource).toBe('cli')
  })

  it('treats blank/whitespace OM_MCP_MAX_MUTATION_MODE as unset', () => {
    const cfg = resolveMcpExposureConfig({ OM_MCP_MAX_MUTATION_MODE: '   ' }, {})
    expect(cfg.maxMutationMode).toBeNull()
    expect(cfg.maxMutationModeSource).toBeNull()
    expect(cfg.maxMutationModeInvalid).toBeUndefined()
    expect(findMcpExposureConfigError({ OM_MCP_MAX_MUTATION_MODE: '' }, {})).toBeNull()
    expect(findMcpExposureConfigError({ OM_MCP_MAX_MUTATION_MODE: '   ' }, {})).toBeNull()
  })

  it('fails closed on either invalid ceiling value while preserving valid CLI mode precedence over invalid env mode', () => {
    // Valid CLI --mutation-mode overrides invalid env OM_MCP_MUTATION_MODE
    expect(findMcpExposureConfigError({ OM_MCP_MUTATION_MODE: 'yolo' }, { 'mutation-mode': 'approval' })).toBeNull()

    // Either invalid ceiling value fails closed even if the other ceiling is valid
    expect(findMcpExposureConfigError({ OM_MCP_MAX_MUTATION_MODE: 'bogus' }, { 'max-mutation-mode': 'direct' })).toContain(
      'Invalid OM_MCP_MAX_MUTATION_MODE "bogus"',
    )
    expect(findMcpExposureConfigError({ OM_MCP_MAX_MUTATION_MODE: 'direct' }, { 'max-mutation-mode': 'bogus' })).toContain(
      'Invalid --max-mutation-mode "bogus"',
    )
    expect(findMcpExposureConfigError({}, { 'max-mutation-mode': true })).toContain(
      'Invalid --max-mutation-mode (missing value)',
    )
    expect(() => assertValidMcpExposureConfig({ OM_MCP_MAX_MUTATION_MODE: 'bogus' })).toThrow(
      'Invalid OM_MCP_MAX_MUTATION_MODE "bogus"',
    )

    const invalidEnvCeiling = resolveMcpExposureConfig({
      OM_MCP_MUTATION_MODE: 'direct',
      OM_MCP_MAX_MUTATION_MODE: 'bogus',
    })
    expect(invalidEnvCeiling.maxMutationMode).toBe('deny')
    expect(invalidEnvCeiling.maxMutationModeInvalid).toBe(true)
    expect(invalidEnvCeiling.explicitDirectMode).toBeUndefined()
    expect(resolveClampedDeploymentMutationMode(invalidEnvCeiling)).toEqual({
      mode: 'deny',
      explicitDirect: false,
      cappedByCeiling: true,
    })
    expect(resolveToolMutationMode(writeTool, {
      envConfig: invalidEnvCeiling,
      orgOverrides: { 'staff.start_timer': 'direct' },
    })?.effective).toBe('deny')
  })

  it('layers orgOverrides over tenantOverrides over env default', () => {
    const cfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' })
    expect(resolveToolMutationMode(writeTool, {
      envConfig: cfg,
      tenantOverrides: { 'staff.start_timer': 'direct' },
    })).toEqual({
      effective: 'direct',
      candidate: 'direct',
      storedOverride: 'direct',
      source: 'tenant_override',
      cappedByCeiling: false,
      explicitDirect: true,
    })

    expect(resolveToolMutationMode(writeTool, {
      envConfig: cfg,
      tenantOverrides: { 'staff.start_timer': 'direct' },
      orgOverrides: { 'staff.start_timer': 'deny' },
    })).toEqual({
      effective: 'deny',
      candidate: 'deny',
      storedOverride: 'deny',
      source: 'tool_override',
      cappedByCeiling: false,
      explicitDirect: false,
    })
  })

  it('preserves approvalMode=refuse and explicitDirectOnly invariants for execute and non-mutation tools', () => {
    const cfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' })
    // execute under approval default downgrades to deny
    expect(resolveToolMutationMode(executeTool, { envConfig: cfg })?.effective).toBe('deny')
    expect(resolveToolHiddenReason(executeTool, cfg)).toBe('mutation_mode')

    // execute explicitly overridden to direct becomes exposed when ceiling permits
    const policyDirect = { envConfig: cfg, orgOverrides: { execute: 'direct' as const } }
    expect(resolveToolMutationMode(executeTool, policyDirect)).toMatchObject({
      effective: 'direct',
      explicitDirect: true,
      source: 'tool_override',
    })
    expect(isToolExposed(executeTool, cfg, policyDirect)).toBe(true)

    // Ceiling approval caps execute override and approvalMode=refuse downgrades it to deny
    const cappedCfg = resolveMcpExposureConfig({
      OM_MCP_MUTATION_MODE: 'approval',
      OM_MCP_MAX_MUTATION_MODE: 'approval',
    })
    const cappedResolved = resolveToolMutationMode(executeTool, {
      envConfig: cappedCfg,
      orgOverrides: { execute: 'direct' },
    })
    expect(cappedResolved).toMatchObject({
      effective: 'deny',
      candidate: 'direct',
      storedOverride: 'direct',
      cappedByCeiling: true,
      explicitDirect: false,
    })
    expect(isToolExposed(executeTool, cappedCfg, { envConfig: cappedCfg, orgOverrides: { execute: 'direct' } })).toBe(false)

    // Non-mutation tool returns null from resolveToolMutationMode, but explicitDirectOnly is still enforced
    expect(resolveToolMutationMode(readTool, { envConfig: cfg })).toBeNull()
    expect(resolveToolMutationMode(nonMutationExplicitDirect, { envConfig: cfg })).toBeNull()
    expect(resolveToolHiddenReason(nonMutationExplicitDirect, cfg)).toBe('mutation_mode')
    const directCfg = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' })
    expect(resolveToolHiddenReason(nonMutationExplicitDirect, directCfg)).toBeNull()
    const directCappedCfg = resolveMcpExposureConfig({
      OM_MCP_MUTATION_MODE: 'direct',
      OM_MCP_MAX_MUTATION_MODE: 'approval',
    })
    expect(resolveToolHiddenReason(nonMutationExplicitDirect, directCappedCfg)).toBe('mutation_mode')
  })

  it('includes ceiling metadata in describeMcpExposureConfig and startup warnings/notices', () => {
    const cfg = resolveMcpExposureConfig({
      OM_MCP_MUTATION_MODE: 'approval',
      OM_MCP_MAX_MUTATION_MODE: 'direct',
    })
    expect(describeMcpExposureConfig(cfg, [writeTool, readTool])).toEqual({
      allowlist: null,
      denylist: '',
      mutationMode: 'approval',
      includeAgentTools: true,
      exposedToolCount: 2,
      maxMutationMode: 'direct',
      maxMutationModeSource: 'env',
    })
    expect(buildMcpPerToolOverrideStartupNotice(cfg)).toContain('ai_mcp_tool_policies')
    expect(
      buildMcpPerToolOverrideStartupNotice(
        resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval', OM_MCP_MAX_MUTATION_MODE: 'approval' }),
      ),
    ).toBeNull()
    expect(
      buildDirectMutationModeWarning(
        resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct', OM_MCP_MAX_MUTATION_MODE: 'approval' }),
        [writeTool],
      ),
    ).toBeNull()
  })
})
