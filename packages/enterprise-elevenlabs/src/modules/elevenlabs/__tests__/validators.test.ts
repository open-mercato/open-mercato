import { bindingCreateSchema, bindingUpdateSchema, looksLikeSecret, variableMappingSchema } from '../data/validators'
import { slugifyBindingKey } from '../components/bindingForm'

describe('binding validators', () => {
  const valid = { key: 'support-line', name: 'Support', remoteAgentId: 'agent_1' }

  it('accepts a minimal binding', () => {
    expect(bindingCreateSchema.safeParse(valid).success).toBe(true)
  })

  it('rejects malformed keys and out-of-range durations', () => {
    expect(bindingCreateSchema.safeParse({ ...valid, key: 'Support Line' }).success).toBe(false)
    expect(bindingCreateSchema.safeParse({ ...valid, key: 'a' }).success).toBe(false)
    expect(bindingCreateSchema.safeParse({ ...valid, maxDurationSeconds: 10 }).success).toBe(false)
    expect(bindingCreateSchema.safeParse({ ...valid, ringTimeoutSeconds: 5000 }).success).toBe(false)
    expect(bindingCreateSchema.safeParse({ ...valid, channels: ['phone'] }).success).toBe(false)
  })

  it('accepts the subject note switch only as a boolean', () => {
    expect(bindingCreateSchema.parse({ ...valid, writeSubjectNote: false }).writeSubjectNote).toBe(false)
    expect(bindingUpdateSchema.safeParse({ id: '33333333-3333-4333-8333-333333333333', writeSubjectNote: 'yes' }).success).toBe(false)
  })

  it('does not allow changing key or remote agent on update', () => {
    const parsed = bindingUpdateSchema.parse({ id: '33333333-3333-4333-8333-333333333333', key: 'other', remoteAgentId: 'x', name: 'n' })
    expect(parsed).not.toHaveProperty('key')
    expect(parsed).not.toHaveProperty('remoteAgentId')
  })
})

describe('variable mapping', () => {
  it('accepts subject, input and literal sources', () => {
    const result = variableMappingSchema.safeParse({
      customer_name: { kind: 'subject', field: 'display_name' },
      order_number: { kind: 'input', path: 'order.number' },
      tone: { kind: 'literal', value: 'friendly' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects system variables, invalid names and secret-looking literals', () => {
    expect(variableMappingSchema.safeParse({ system__conversation_id: { kind: 'literal', value: 'x' } }).success).toBe(false)
    expect(variableMappingSchema.safeParse({ 'bad-name': { kind: 'literal', value: 'x' } }).success).toBe(false)
    expect(variableMappingSchema.safeParse({ token: { kind: 'literal', value: 'sk_live_abc' } }).success).toBe(false)
    expect(variableMappingSchema.safeParse({ path: { kind: 'input', path: '__proto__..x' } }).success).toBe(false)
  })

  it('caps the number of variables', () => {
    const mapping = Object.fromEntries(Array.from({ length: 51 }, (_unused, index) => [`v${index}`, { kind: 'literal', value: 'x' }]))
    expect(variableMappingSchema.safeParse(mapping).success).toBe(false)
  })

  it('flags secret-looking values', () => {
    expect(looksLikeSecret('omts_abc')).toBe(true)
    expect(looksLikeSecret('whsec_abc')).toBe(true)
    expect(looksLikeSecret('A'.repeat(48))).toBe(true)
    expect(looksLikeSecret('friendly')).toBe(false)
    expect(looksLikeSecret(42)).toBe(false)
  })
})

describe('slugifyBindingKey', () => {
  it('derives a valid key from the agent name', () => {
    expect(slugifyBindingKey('Support Line (EU)')).toBe('support-line-eu')
    expect(slugifyBindingKey('!')).toBe('')
  })
})
