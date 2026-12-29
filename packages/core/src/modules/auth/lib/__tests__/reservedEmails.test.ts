import {
  isReservedInternalEmail,
  isReservedInternalEmailDomain,
} from '../reservedEmails'

describe('reserved internal email addresses (#13873)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'

  describe('isReservedInternalEmailDomain', () => {
    it.each([
      ['agent.internal', null],
      ['AGENT.INTERNAL', null],
      ['sub.agent.internal', null],
      ['agent.internal.', null],
      [`${tenantId}.local`, null],
      [`${tenantId}.local.`, null],
      [`${tenantId.toUpperCase()}.LOCAL`, tenantId],
      ['custom-tenant.local', 'custom-tenant'],
    ])('identifies reserved domain %s (tenantId=%s)', (domain, tenant) => {
      expect(isReservedInternalEmailDomain(domain, tenant)).toBe(true)
    })

    it.each([
      ['example.com', tenantId],
      ['test.local', tenantId],
      ['test-seed.local', tenantId],
      ['notagent.internal', tenantId],
      ['agent.internal.example.com', tenantId],
      ['', tenantId],
    ])('allows non-reserved domain %s', (domain, tenant) => {
      expect(isReservedInternalEmailDomain(domain, tenant)).toBe(false)
    })
  })

  describe('isReservedInternalEmail', () => {
    it.each([
      [`system+communication_channels@${tenantId}.local`, tenantId],
      [`SYSTEM+COMMUNICATION_CHANNELS@${tenantId.toUpperCase()}.LOCAL`, tenantId],
      [`  system+communication_channels@${tenantId}.local.  `, tenantId],
      [`system+communication_channels@${tenantId}.local`, null],
      [`employee@${tenantId}.local`, tenantId],
      [`employee@${tenantId}.local`, null],
      ['employee@tenant-abc.local', 'tenant-abc'],
      ['system@anything.local', tenantId],
      ['system+anything@anything.local', tenantId],
      ['principal+workflow+org@agent.internal', tenantId],
      ['user@sub.agent.internal', tenantId],
    ])('rejects reserved email %s (tenantId=%s)', (email, tenant) => {
      expect(isReservedInternalEmail(email, tenant)).toBe(true)
    })

    it.each([
      ['employee@example.com', tenantId],
      ['system@example.com', tenantId],
      ['system+communication_channels@company.org', tenantId],
      ['admin@test-seed.local', tenantId],
      ['user@test.local', tenantId],
      ['user@notagent.internal', tenantId],
      ['invalid-no-at-sign', tenantId],
      ['', tenantId],
      [null, tenantId],
      [undefined, tenantId],
    ])('allows regular or non-system email %s', (email, tenant) => {
      expect(isReservedInternalEmail(email, tenant)).toBe(false)
    })
  })
})
