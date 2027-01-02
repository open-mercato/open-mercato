import { afterEach } from '@jest/globals'
import { mapAgentResultToContext } from '../agent-result-mapping'
import { invokeAgentConfigSchema } from '../../data/validators'

describe('mapAgentResultToContext', () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>).workflowPolluted
  })

  describe('no mapping declared (legacy fallback)', () => {
    test('returns null when outputMapping is undefined', () => {
      const result = mapAgentResultToContext(
        { kind: 'auto_approved', agentId: 'a1', proposalId: 'p1', proposalPayload: { riskScore: 7 } },
        undefined,
      )
      expect(result).toBeNull()
    })

    test('returns null when outputMapping is empty', () => {
      const result = mapAgentResultToContext(
        { kind: 'auto_approved', agentId: 'a1', proposalId: 'p1', proposalPayload: { riskScore: 7 } },
        {},
      )
      expect(result).toBeNull()
    })
  })

  describe('mapping declared', () => {
    test('routes proposal payload paths, selectedOptionId, and disposition into chosen keys', () => {
      const result = mapAgentResultToContext(
        {
          kind: 'auto_approved',
          agentId: 'a1',
          proposalId: 'p1',
          selectedOptionId: 'primary_2',
          proposalPayload: { riskScore: 7 },
        },
        {
          dealRisk: 'proposalPayload.riskScore',
          decision: 'disposition',
          pid: 'proposalId',
          optionId: 'selectedOptionId',
        },
      )
      expect(result).toEqual({ dealRisk: 7, decision: 'auto_approved', pid: 'p1', optionId: 'primary_2' })
    })

    test('maps research data and normalizes disposition to "researcher"', () => {
      const result = mapAgentResultToContext(
        { kind: 'research', agentId: 'a1', data: { summary: 'all good' } },
        { note: 'data.summary', decision: 'disposition' },
      )
      expect(result).toEqual({ note: 'all good', decision: 'researcher' })
    })

    test('supports nested target keys via dot notation', () => {
      const result = mapAgentResultToContext(
        { kind: 'auto_approved', proposalId: 'p1', proposalPayload: { riskScore: 7 } },
        { 'agent.risk': 'proposalPayload.riskScore' },
      )
      expect(result).toEqual({ agent: { risk: 7 } })
    })

    test('skips unresolved source paths (undefined) without writing the key', () => {
      const result = mapAgentResultToContext(
        { kind: 'auto_approved', proposalId: 'p1', proposalPayload: {} },
        { missing: 'proposalPayload.doesNotExist', pid: 'proposalId' },
      )
      expect(result).toEqual({ pid: 'p1' })
      expect(result).not.toHaveProperty('missing')
    })

    test('reads legitimate own constructor and prototype fields from result payloads', () => {
      const proposalPayload = JSON.parse(
        '{"constructor":{"value":"ctor"},"prototype":{"value":"proto"}}',
      )
      const result = mapAgentResultToContext(
        { kind: 'auto_approved', proposalPayload },
        { constructorValue: 'proposalPayload.constructor.value', prototypeValue: 'proposalPayload.prototype.value' },
      )

      expect(result).toEqual({ constructorValue: 'ctor', prototypeValue: 'proto' })
    })

    test('ignores prototype-bearing targets without polluting Object.prototype', () => {
      const outputMapping = JSON.parse(
        '{"safe":"proposalId","__proto__.workflowPolluted":"proposalId","constructor.prototype.workflowPolluted":"proposalId"}',
      ) as Record<string, string>

      const result = mapAgentResultToContext(
        { kind: 'auto_approved', proposalId: 'p1' },
        outputMapping,
      )

      expect(result).toEqual({ safe: 'p1' })
      expect(Object.prototype).not.toHaveProperty('workflowPolluted')
    })

    test('cannot alias an inherited source and mutate it through a later target', () => {
      const outputMapping = JSON.parse(
        '{"alias":"__proto__","alias.workflowPolluted":"proposalId","safe":"proposalId"}',
      ) as Record<string, string>

      const result = mapAgentResultToContext(
        { kind: 'auto_approved', proposalId: 'p1' },
        outputMapping,
      )

      expect(result).toEqual({ alias: { workflowPolluted: 'p1' }, safe: 'p1' })
      expect(Object.prototype).not.toHaveProperty('workflowPolluted')
    })
  })
})

describe('invokeAgentConfigSchema.outputMapping', () => {
  test('accepts a config with outputMapping', () => {
    const parsed = invokeAgentConfigSchema.safeParse({
      agentId: 'deals_health_check',
      input: { dealId: '{{deal.id}}' },
      onResult: { autoApproveThreshold: 0.8 },
      outputMapping: { dealRisk: 'proposalPayload.riskScore' },
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.outputMapping).toEqual({ dealRisk: 'proposalPayload.riskScore' })
    }
  })

  test('remains valid (backward compatible) without outputMapping', () => {
    const parsed = invokeAgentConfigSchema.safeParse({
      agentId: 'deals_health_check',
      onResult: { alwaysAsk: true },
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.outputMapping).toBeUndefined()
    }
  })

  test('rejects a non-string mapping value', () => {
    const parsed = invokeAgentConfigSchema.safeParse({
      agentId: 'deals_health_check',
      onResult: { autoApproveThreshold: 0.5 },
      outputMapping: { dealRisk: 123 },
    })
    expect(parsed.success).toBe(false)
  })

  test.each([
    ['unsafe target', { '__proto__.workflowPolluted': 'proposalId' }],
    ['unsafe nested target', { 'result.constructor.value': 'proposalId' }],
    ['unsafe source', { result: 'constructor.prototype' }],
  ])('preserves legacy %s paths at the exported schema boundary', (_label, outputMapping) => {
    const parsed = invokeAgentConfigSchema.safeParse({
      agentId: 'deals_health_check',
      onResult: { alwaysAsk: true },
      outputMapping,
    })

    expect(parsed.success).toBe(true)
  })
})
