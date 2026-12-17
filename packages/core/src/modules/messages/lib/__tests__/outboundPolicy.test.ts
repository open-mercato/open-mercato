import {
  OUTBOUND_POLICY_DENIED_CODE,
  OutboundPolicyDeniedError,
  assertOutboundPoliciesAllowed,
  evaluateOutboundPolicies,
  getOutboundPolicyErrorResponse,
  hasOutboundPoliciesToEvaluate,
  listOutboundPolicies,
  normalizeOutboundRecipients,
  registerOutboundPolicy,
  unregisterOutboundPolicy,
  type OutboundPolicyDefinition,
} from '../outboundPolicy'

describe('messages outbound policy contract', () => {
  const registeredIds: string[] = []

  const register = (policy: OutboundPolicyDefinition) => {
    registeredIds.push(policy.id)
    registerOutboundPolicy(policy)
  }

  afterEach(() => {
    while (registeredIds.length > 0) {
      const id = registeredIds.pop()
      if (id) unregisterOutboundPolicy(id)
    }
  })

  it('normalizes to/cc/bcc recipients while preserving role and inputIndex', () => {
    expect(
      normalizeOutboundRecipients({
        to: ['  Alice@Example.COM ', ''],
        cc: ['Bob@Example.com'],
        bcc: ['Carol@Example.com', 'Dave@Example.com'],
      }),
    ).toEqual([
      { destination: 'alice@example.com', role: 'to', inputIndex: 0 },
      { destination: 'bob@example.com', role: 'cc', inputIndex: 0 },
      { destination: 'carol@example.com', role: 'bcc', inputIndex: 0 },
      { destination: 'dave@example.com', role: 'bcc', inputIndex: 1 },
    ])
  })

  it('allows sends when no policies are registered and none are required', async () => {
    const existing = listOutboundPolicies().map((p) => p.id)
    for (const id of existing) unregisterOutboundPolicy(id)

    expect(hasOutboundPoliciesToEvaluate()).toBe(false)
    const decision = await evaluateOutboundPolicies({
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      channel: 'email',
      recipients: [{ destination: 'user@example.com', role: 'to', inputIndex: 0 }],
    })
    expect(decision.allowed).toBe(true)
    expect(decision.reasonCode).toBe('ALLOWED')
  })

  it('fails closed when a required policy is missing from the registry', async () => {
    expect(hasOutboundPoliciesToEvaluate(['missing.policy'])).toBe(true)
    const decision = await evaluateOutboundPolicies({
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      channel: 'email',
      recipients: [{ destination: 'user@example.com', role: 'to', inputIndex: 0 }],
      requiredPolicyIds: ['missing.policy'],
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('POLICY_UNAVAILABLE')
  })

  it('fails closed when an active policy throws', async () => {
    register({
      id: 'test.throwing_policy',
      evaluate: async () => {
        throw new Error('database unreachable')
      },
    })

    const decision = await evaluateOutboundPolicies({
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      channel: 'email',
      recipients: [{ destination: 'user@example.com', role: 'to', inputIndex: 0 }],
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('POLICY_UNAVAILABLE')
  })

  it('merges multi-policy denials with SUPPRESSED_GLOBAL taking precedence over SUPPRESSED_CHANNEL', async () => {
    register({
      id: 'test.channel_deny',
      evaluate: async () => ({
        allowed: false,
        reasonCode: 'SUPPRESSED_CHANNEL',
        evaluatedAt: new Date().toISOString(),
        decisionRefs: [
          { policyId: 'test.channel_deny', resourceKind: 'customers.person', resourceId: 'p-1', updatedAt: null },
        ],
        deniedRecipients: [{ role: 'cc', inputIndex: 0, reasonCode: 'SUPPRESSED_CHANNEL' }],
      }),
    })
    register({
      id: 'test.global_deny',
      evaluate: async () => ({
        allowed: false,
        reasonCode: 'SUPPRESSED_GLOBAL',
        evaluatedAt: new Date().toISOString(),
        decisionRefs: [
          { policyId: 'test.global_deny', resourceKind: 'customers.person', resourceId: 'p-2', updatedAt: null },
        ],
        deniedRecipients: [{ role: 'to', inputIndex: 0, reasonCode: 'SUPPRESSED_GLOBAL' }],
      }),
    })

    let caught: unknown
    try {
      await assertOutboundPoliciesAllowed({
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        channel: 'email',
        recipients: [{ destination: 'user@example.com', role: 'to', inputIndex: 0 }],
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(OutboundPolicyDeniedError)
    const response = getOutboundPolicyErrorResponse(caught)
    expect(response).not.toBeNull()
    expect(response?.status).toBe(409)
    const body = await response?.json()
    expect(body).toMatchObject({
      code: OUTBOUND_POLICY_DENIED_CODE,
      reasonCode: 'SUPPRESSED_GLOBAL',
      recipients: [
        { role: 'cc', inputIndex: 0, reasonCode: 'SUPPRESSED_CHANNEL' },
        { role: 'to', inputIndex: 0, reasonCode: 'SUPPRESSED_GLOBAL' },
      ],
    })
  })
})
