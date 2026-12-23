import {
  isReservedExecutionPrincipalRoleName,
  isReservedRoleName,
  RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES,
} from '../reservedRoles'

describe('reserved role names and execution-principal prefixes (#13927)', () => {
  it('exports the reserved technical prefixes for workflow and agent principals', () => {
    expect(RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES).toEqual(['principal:', 'agent:'])
  })

  describe('isReservedExecutionPrincipalRoleName', () => {
    it.each([
      'principal:workflow:def-1',
      'PRINCIPAL:workflow:def-1',
      '  principal:workflow:def-1  ',
      'principal:',
      'agent:support@org-1',
      'AGENT:support@org-1',
      '  Agent:legacy-agent  ',
      'agent:',
    ])('identifies reserved execution-principal role name %j', (name) => {
      expect(isReservedExecutionPrincipalRoleName(name)).toBe(true)
    })

    it.each([
      'superadmin',
      'admin',
      'principal',
      'Principal Engineer',
      'agent',
      'Sales Agent',
      'my-principal:role',
      'sub-agent:role',
      '',
      '   ',
      null,
      undefined,
    ])('does not treat %j as an execution-principal role name', (name) => {
      expect(isReservedExecutionPrincipalRoleName(name)).toBe(false)
    })
  })

  describe('isReservedRoleName', () => {
    it.each([
      'superadmin',
      'SUPERADMIN',
      '  admin  ',
      'principal:workflow:11111111-1111-4111-8111-111111111111',
      'PRINCIPAL:workflow:11111111-1111-4111-8111-111111111111',
      '  principal:custom  ',
      'agent:support.policy@22222222-2222-4222-8222-222222222222',
      'AGENT:legacy',
    ])('reserves %j', (name) => {
      expect(isReservedRoleName(name)).toBe(true)
    })

    it.each([
      'employee',
      'manager',
      'Principal Engineer',
      'Sales Agent',
      'principal_lead',
      'agent_reviewer',
      '',
      '   ',
      null,
      undefined,
    ])('allows ordinary role name %j', (name) => {
      expect(isReservedRoleName(name)).toBe(false)
    })
  })
})
