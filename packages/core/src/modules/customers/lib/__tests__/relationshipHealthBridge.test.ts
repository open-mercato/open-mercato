import { resolveCompanyRelationshipHealthBridge } from '../relationshipHealthBridge'
import { companyCreateSchema, companyUpdateSchema, personCreateSchema, personUpdateSchema } from '../../data/validators'

const request = {
  nativePresent: false,
  nativeValue: undefined,
  legacyPresent: false,
  legacyValue: undefined,
  storedMirror: 'healthy',
  legacyDefinitionPresent: true,
  allowedLegacyOptions: ['healthy', 'Monitor', 'at_risk'],
}
const unchanged = { native: { write: false }, legacy: { action: 'keep' } }
const resent = { native: { write: false }, legacy: { action: 'drop' } }
const legacyOnly = { native: { write: false }, legacy: { action: 'keep' } }

describe('company relationship health bridge', () => {
  it('does nothing when both fields are omitted', () => {
    expect(resolveCompanyRelationshipHealthBridge(request)).toEqual(unchanged)
  })

  it.each([false, true])('uses the exact allowed option and preserves native case with legacy present = %s', (legacyPresent) => {
    expect(resolveCompanyRelationshipHealthBridge({
      ...request, nativePresent: true, nativeValue: ' MONITOR ', legacyPresent, legacyValue: 'at_risk',
    })).toEqual({ native: { write: true, value: 'MONITOR' }, legacy: { action: 'set', value: 'Monitor' } })
  })

  it.each([null, '   '])('clears both fields on native %j even if a legacy value is submitted', (nativeValue) => {
    expect(resolveCompanyRelationshipHealthBridge({
      ...request, nativePresent: true, nativeValue, legacyPresent: true, legacyValue: 'at_risk',
    })).toEqual({ native: { write: true, value: null }, legacy: { action: 'set', value: null } })
  })

  it.each(['healthy', null])('skips the mirror for native %j when the definition is missing', (nativeValue) => {
    expect(resolveCompanyRelationshipHealthBridge({
      ...request,
      nativePresent: true,
      nativeValue,
      legacyPresent: true,
      legacyValue: 'at_risk',
      legacyDefinitionPresent: false,
      allowedLegacyOptions: null,
    })).toEqual({ native: { write: true, value: nativeValue }, legacy: { action: 'drop' } })
  })

  it('clears the mirror of a routed definition without options when native is cleared', () => {
    expect(resolveCompanyRelationshipHealthBridge({
      ...request, nativePresent: true, nativeValue: null, allowedLegacyOptions: null,
    })).toEqual({ native: { write: true, value: null }, legacy: { action: 'set', value: null } })
  })

  it('keeps the mirror of a routed definition without options when native gets a value', () => {
    expect(resolveCompanyRelationshipHealthBridge({
      ...request, nativePresent: true, nativeValue: 'healthy', allowedLegacyOptions: null,
    })).toEqual({ native: { write: true, value: 'healthy' }, legacy: { action: 'drop' } })
  })

  it.each(['healthy', 'HEALTHY', ' healthy ', ['healthy'], [' HEALTHY ']])('drops a re-sent mirror %j as a no-op for both fields', (legacyValue) => {
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue })).toEqual(resent)
  })

  it.each(['healthy', null])('leaves both fields alone when the legacy key arrives without a value over %j', (storedMirror) => {
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue: undefined, storedMirror })).toEqual(unchanged)
  })

  it.each([null, undefined, '', []])('treats a legacy clear against %j as a re-sent mirror', (storedMirror) => {
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue: null, storedMirror })).toEqual(resent)
  })

  it.each([
    ['x'.repeat(151), 'healthy', 'a value longer than the native limit'],
    [['at_risk'], 'healthy', 'a multi-value array'],
    [['at_risk'], null, 'a multi-value array against an empty mirror'],
    [42, null, 'a non-text value against an empty mirror'],
    [{ value: 'at_risk' }, 'healthy', 'an object value'],
    [[' '], null, 'a blank array entry against an empty mirror'],
    [[' HEALTHY ', ''], 'healthy', 'the mirror token next to a blank entry'],
  ] as const)('keeps a legacy change to %j over %j for today\'s write and validation without touching native (%s)', (legacyValue, storedMirror) => {
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue, storedMirror })).toEqual(legacyOnly)
  })

  it.each([[' at_risk ', 'at_risk'], [null, null], [[], null], ['x'.repeat(150), 'x'.repeat(150)]] as const)('promotes a legacy change to %j', (legacyValue, value) => {
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue }))
      .toEqual({ native: { write: true, value }, legacy: { action: 'keep' } })
  })

  it('drops a conflicting legacy change and preserves the tenant token when the stale mirror is re-sent', () => {
    const change = resolveCompanyRelationshipHealthBridge({
      ...request, nativePresent: true, nativeValue: ' Tenant token ', legacyPresent: true, legacyValue: 'at_risk',
    })
    expect(change).toEqual({ native: { write: true, value: 'Tenant token' }, legacy: { action: 'drop' } })
    expect(resolveCompanyRelationshipHealthBridge({ ...request, legacyPresent: true, legacyValue: request.storedMirror }))
      .toEqual(resent)
  })
})

describe('relationship health command inputs', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'
  const id = '33333333-3333-4333-8333-333333333333'

  it.each([
    ['person create', personCreateSchema, { tenantId, organizationId, firstName: 'Alex', lastName: 'Lee' }],
    ['person update', personUpdateSchema, { id }],
    ['company create', companyCreateSchema, { tenantId, organizationId, displayName: 'Acme' }],
    ['company update', companyUpdateSchema, { id }],
  ] as const)('trims, bounds and clears the optional %s token', (_name, schema, input) => {
    const token = 'A'.repeat(150)
    expect(schema.parse(input).relationshipHealth).toBeUndefined()
    expect(schema.parse({ ...input, relationshipHealth: null }).relationshipHealth).toBeNull()
    expect(schema.parse({ ...input, relationshipHealth: '  ' }).relationshipHealth).toBeNull()
    expect(schema.parse({ ...input, relationshipHealth: ` ${token} ` }).relationshipHealth).toBe(token)
    expect(schema.safeParse({ ...input, relationshipHealth: `${token}a` }).success).toBe(false)
  })
})
