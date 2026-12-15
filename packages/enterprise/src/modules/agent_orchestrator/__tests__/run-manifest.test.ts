import {
  RUN_MANIFEST_MAX_CHARS,
  RUN_MANIFEST_TOOL_ACL_DENIED_MAX,
  RUN_MANIFEST_SPAN_NAME,
  buildRunManifestAttributes,
  computeManifestSha256,
  measureRunManifest,
  runManifestExternalSpanId,
  type RunManifestInput,
} from '../lib/trace/runManifest'

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/

function codeAgentInput(overrides: Partial<RunManifestInput> = {}): RunManifestInput {
  return {
    runtime: 'native',
    agentId: 'deals.health_check',
    definitionHash: computeManifestSha256('definition'),
    agentSource: 'code',
    ctx: { userId: 'user-1' },
    promptOverride: { id: 'override-1', version: 4 },
    systemPromptSha256: computeManifestSha256('system prompt'),
    skills: [
      { id: 'stage_playbook', sha256: computeManifestSha256('playbook') },
      { id: 'pricing_rules', sha256: computeManifestSha256('pricing') },
    ],
    toolsSha256: computeManifestSha256('tools'),
    toolNames: ['customers.get_deal', 'catalog.get_product'],
    modelDeclared: 'model-declared',
    modelResolved: 'model-resolved',
    provider: 'provider-a',
    observation: { knowledge: { 'rules.rule_set': { version: '2026-10-20.3' } } },
    invoker: { kind: 'api_key', userId: null, apiKeyId: 'key-1', ownerUserId: 'owner-1' },
    entryPoint: 'ai_assistant',
    channel: 'chat',
    correlationId: 'corr-1',
    runAs: { agentPrincipalId: 'principal-1', agentUserId: 'agent-user-1', onBehalfOfUserId: 'user-1' },
    traceparent: '00-trace-span-01',
    ...overrides,
  }
}

describe('run manifest builder', () => {
  it('exposes the span name and external span id', () => {
    expect(RUN_MANIFEST_SPAN_NAME).toBe('run.manifest')
    expect(runManifestExternalSpanId('run-42')).toBe('run-42:manifest')
  })

  it('emits the full key set for a code agent', () => {
    const attributes = buildRunManifestAttributes(codeAgentInput())
    expect(Object.keys(attributes).sort((left, right) => left.localeCompare(right))).toEqual(
      [
        'om.agent.definition_hash',
        'om.agent.id',
        'om.agent.source',
        'om.channel',
        'om.correlation_id',
        'om.entry_point',
        'om.invoker',
        'om.knowledge',
        'om.manifest.version',
        'om.model.declared',
        'om.model.resolved',
        'om.platform_trace',
        'om.principal',
        'om.prompt.override',
        'om.prompt.system.sha256',
        'om.provider',
        'om.runtime',
        'om.skills',
        'om.tools.names',
        'om.tools.sha256',
      ].sort((left, right) => left.localeCompare(right)),
    )
    expect(attributes['om.manifest.version']).toBe(1)
    expect(attributes['om.agent.definition_hash']).toMatch(HASH_PATTERN)
    expect(attributes['om.prompt.system.sha256']).toMatch(HASH_PATTERN)
    expect(attributes['om.tools.sha256']).toMatch(HASH_PATTERN)
    expect(attributes['om.skills'].map((skill) => skill.id)).toEqual(['pricing_rules', 'stage_playbook'])
    expect(attributes['om.tools.names']).toEqual(['catalog.get_product', 'customers.get_deal'])
    expect(attributes['om.knowledge']).toEqual({ 'rules.rule_set': '2026-10-20.3' })
    expect(attributes['om.invoker']).toEqual({ kind: 'api_key', userId: null, apiKeyId: 'key-1', ownerUserId: 'owner-1' })
    expect(attributes['om.principal']).toEqual({
      agentPrincipalId: 'principal-1',
      agentUserId: 'agent-user-1',
      onBehalfOfUserId: 'user-1',
    })
    expect(attributes['om.capture']).toBeUndefined()
    expect(attributes['om.platform_trace']).toEqual({ traceparent: '00-trace-span-01' })
    expect(attributes['om.manifest.truncated']).toBeUndefined()
  })

  it('normalizes plain hex hashes to the sha256 prefix', () => {
    const plainHex = computeManifestSha256('plain').slice('sha256:'.length)
    const attributes = buildRunManifestAttributes(codeAgentInput({ systemPromptSha256: plainHex }))
    expect(attributes['om.prompt.system.sha256']).toBe(`sha256:${plainHex}`)
  })

  it('falls back to a user invoker derived from ctx.userId', () => {
    const attributes = buildRunManifestAttributes(codeAgentInput({ invoker: undefined }))
    expect(attributes['om.invoker']).toEqual({ kind: 'user', userId: 'user-1', apiKeyId: null, ownerUserId: null })
  })

  it('omits entry point, channel, principal, override and trace carrier when absent', () => {
    const attributes = buildRunManifestAttributes(
      codeAgentInput({
        entryPoint: undefined,
        channel: 'chat',
        runAs: null,
        promptOverride: null,
        traceparent: null,
        correlationId: undefined,
      }),
    )
    expect(attributes).not.toHaveProperty('om.entry_point')
    expect(attributes).not.toHaveProperty('om.channel')
    expect(attributes).not.toHaveProperty('om.principal')
    expect(attributes).not.toHaveProperty('om.prompt.override')
    expect(attributes).not.toHaveProperty('om.platform_trace')
    expect(attributes['om.correlation_id']).toBeNull()
  })

  it('records the channel only for ai_assistant and tool entry points', () => {
    expect(buildRunManifestAttributes(codeAgentInput({ entryPoint: 'tool', channel: 'mcp' }))['om.channel']).toBe('mcp')
    const workflowRun = buildRunManifestAttributes(codeAgentInput({ entryPoint: 'workflow', channel: 'internal' }))
    expect(workflowRun['om.entry_point']).toBe('workflow')
    expect(workflowRun).not.toHaveProperty('om.channel')
  })

  it('applies provided capture settings over the defaults', () => {
    const attributes = buildRunManifestAttributes(codeAgentInput({ capture: { level: 'full', source: 'agent', redactPii: true } }))
    expect(attributes['om.capture']).toEqual({ level: 'full', source: 'agent', retentionDays: 30, redactPii: true })
  })

  it('trims tool names, then knowledge, then skills to stay within the size cap', () => {
    const toolNames = Array.from({ length: 300 }, (_entry, index) => `module_${index}.tool_with_a_long_name_${index}`)
    const knowledge = Object.fromEntries(
      Array.from({ length: 50 }, (_entry, index) => [`rules.key_${String(index).padStart(2, '0')}`, { version: `v${index}` }]),
    )
    const attributes = buildRunManifestAttributes(codeAgentInput({ toolNames, observation: { knowledge } }))
    expect(measureRunManifest(attributes)).toBeLessThanOrEqual(RUN_MANIFEST_MAX_CHARS)
    expect(attributes['om.manifest.truncated']).toBe(true)
    expect(attributes['om.tools.names'].length).toBeLessThan(toolNames.length)
    expect(Object.keys(attributes['om.knowledge'])).toHaveLength(50)
    expect(attributes['om.skills']).toHaveLength(2)
  })

  it('drops knowledge keys in reverse sorted order once tool names are exhausted', () => {
    const knowledge = Object.fromEntries(
      Array.from({ length: 200 }, (_entry, index) => [
        `rules.knowledge_key_${String(index).padStart(3, '0')}`,
        { version: `version-${index}` },
      ]),
    )
    const attributes = buildRunManifestAttributes(codeAgentInput({ observation: { knowledge } }))
    expect(measureRunManifest(attributes)).toBeLessThanOrEqual(RUN_MANIFEST_MAX_CHARS)
    expect(attributes['om.manifest.truncated']).toBe(true)
    expect(attributes['om.tools.names']).toEqual([])
    const keptKeys = Object.keys(attributes['om.knowledge'])
    expect(keptKeys.length).toBeGreaterThan(0)
    expect(keptKeys.length).toBeLessThan(200)
    expect(keptKeys[0]).toBe('rules.knowledge_key_000')
    expect(attributes['om.skills']).toHaveLength(2)
  })

  it('records the integrity raw output key only when one is provided', () => {
    const withKey = buildRunManifestAttributes(
      codeAgentInput({ integrityRawOutputKey: 'agent-trace-artifacts/raw-output.json' }),
    )
    expect(withKey['om.integrity.raw_output_key']).toBe('agent-trace-artifacts/raw-output.json')
    expect(buildRunManifestAttributes(codeAgentInput())).not.toHaveProperty('om.integrity.raw_output_key')
    expect(buildRunManifestAttributes(codeAgentInput({ integrityRawOutputKey: null }))).not.toHaveProperty(
      'om.integrity.raw_output_key',
    )
  })

  it('keeps the integrity raw output key while trimming to the size cap', () => {
    const toolNames = Array.from({ length: 300 }, (_entry, index) => `module_${index}.tool_with_a_long_name_${index}`)
    const attributes = buildRunManifestAttributes(
      codeAgentInput({ toolNames, integrityRawOutputKey: 'agent-trace-artifacts/raw-output.json' }),
    )
    expect(measureRunManifest(attributes)).toBeLessThanOrEqual(RUN_MANIFEST_MAX_CHARS)
    expect(attributes['om.manifest.truncated']).toBe(true)
    expect(attributes['om.integrity.raw_output_key']).toBe('agent-trace-artifacts/raw-output.json')
  })

  it('records principal-denied tools and explicit fallback metadata in intersect mode', () => {
    const withAcl = buildRunManifestAttributes(
      codeAgentInput({
        toolAcl: { mode: 'intersect', deniedByPrincipal: ['sales.update_order', 'customers.update_deal', 'sales.update_order'] },
      }),
    )
    expect(withAcl['om.tool_acl']).toEqual({
      mode: 'intersect',
      effective_mode: 'intersect',
      denied_by_principal: ['customers.update_deal', 'sales.update_order'],
      denied_count: 2,
    })
    expect(
      buildRunManifestAttributes(codeAgentInput({ toolAcl: { mode: 'intersect', deniedByPrincipal: [] } }))['om.tool_acl'],
    ).toEqual({ mode: 'intersect', effective_mode: 'intersect', denied_by_principal: [], denied_count: 0 })
    expect(
      buildRunManifestAttributes(
        codeAgentInput({
          toolAcl: {
            mode: 'intersect',
            effectiveMode: 'caller',
            fallbackReason: 'no_principal',
            deniedByPrincipal: [],
          },
        }),
      )['om.tool_acl'],
    ).toEqual({
      mode: 'intersect',
      effective_mode: 'caller',
      fallback_reason: 'no_principal',
      denied_by_principal: [],
      denied_count: 0,
    })
    expect(buildRunManifestAttributes(codeAgentInput())).not.toHaveProperty('om.tool_acl')
    expect(buildRunManifestAttributes(codeAgentInput({ toolAcl: null }))).not.toHaveProperty('om.tool_acl')
  })

  it('caps the principal-denied tool list and keeps the full count', () => {
    const deniedByPrincipal = Array.from({ length: 60 }, (_entry, index) => `module.tool_${String(index).padStart(2, '0')}`)
    const attributes = buildRunManifestAttributes(codeAgentInput({ toolAcl: { mode: 'intersect', deniedByPrincipal } }))
    expect(attributes['om.tool_acl']?.denied_by_principal).toHaveLength(RUN_MANIFEST_TOOL_ACL_DENIED_MAX)
    expect(attributes['om.tool_acl']?.denied_by_principal[0]).toBe('module.tool_00')
    expect(attributes['om.tool_acl']?.denied_count).toBe(60)
  })

  it('trims the principal-denied list last to stay within the size cap', () => {
    const longName = (index: number) => `module_${index}.${'x'.repeat(300)}`
    const deniedByPrincipal = Array.from({ length: 20 }, (_entry, index) => longName(index))
    const toolNames = Array.from({ length: 300 }, (_entry, index) => `module_${index}.tool_with_a_long_name_${index}`)
    const attributes = buildRunManifestAttributes(
      codeAgentInput({ toolNames, toolAcl: { mode: 'intersect', deniedByPrincipal } }),
    )
    expect(measureRunManifest(attributes)).toBeLessThanOrEqual(RUN_MANIFEST_MAX_CHARS)
    expect(attributes['om.manifest.truncated']).toBe(true)
    expect(attributes['om.tools.names']).toHaveLength(0)
    expect(attributes['om.skills']).toHaveLength(0)
    expect(attributes['om.tool_acl']?.denied_by_principal.length).toBeLessThan(20)
    expect(attributes['om.tool_acl']?.denied_count).toBe(20)
  })

  it('produces deterministic output for the same input', () => {
    const first = JSON.stringify(buildRunManifestAttributes(codeAgentInput()))
    const second = JSON.stringify(
      buildRunManifestAttributes(
        codeAgentInput({
          toolNames: ['customers.get_deal', 'catalog.get_product', 'customers.get_deal'],
          skills: [
            { id: 'pricing_rules', sha256: computeManifestSha256('pricing') },
            { id: 'stage_playbook', sha256: computeManifestSha256('playbook') },
          ],
        }),
      ),
    )
    expect(second).toBe(first)
  })
})
