import {
  COMPANY_LINK_TYPE_LABELS_REQUIRED_MESSAGE_KEY,
  companyLinkCreateSchema,
  companyLinkDeleteSchema,
  companyLinkTypeCreateSchema,
  companyLinkTypeDeleteSchema,
  companyLinkTypeUpdateSchema,
  companyLinkUpdateSchema,
} from '../validators'

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const TYPE_ID = '33333333-3333-4333-8333-333333333333'
const SOURCE_ID = '44444444-4444-4444-8444-444444444444'
const TARGET_ID = '55555555-5555-4555-8555-555555555555'
const LINK_ID = '66666666-6666-4666-8666-666666666666'

const scope = { organizationId: ORGANIZATION_ID, tenantId: TENANT_ID }

function issuePaths(result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }) {
  return (result.error?.issues ?? []).map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
}

describe('companyLinkTypeCreateSchema', () => {
  it('requires both labels for a parent_child type', () => {
    const result = companyLinkTypeCreateSchema.safeParse({ ...scope, name: 'Franchise', dependencyType: 'parent_child', parentLabel: '  ' })
    expect(result.success).toBe(false)
    expect(issuePaths(result)).toEqual([
      { path: 'parentLabel', message: COMPANY_LINK_TYPE_LABELS_REQUIRED_MESSAGE_KEY },
      { path: 'childLabel', message: COMPANY_LINK_TYPE_LABELS_REQUIRED_MESSAGE_KEY },
    ])
  })

  it('trims the name and labels of a parent_child type', () => {
    expect(
      companyLinkTypeCreateSchema.parse({
        ...scope,
        name: '  Franchise ',
        dependencyType: 'parent_child',
        parentLabel: ' Franchisor ',
        childLabel: ' Franchisee',
      }),
    ).toEqual({ ...scope, name: 'Franchise', dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' })
  })

  it('nulls the labels of an equal type', () => {
    expect(
      companyLinkTypeCreateSchema.parse({ ...scope, name: 'Partner', dependencyType: 'equal', parentLabel: 'Ignored', childLabel: 'Ignored' }),
    ).toEqual({ ...scope, name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null })
    expect(companyLinkTypeCreateSchema.parse({ ...scope, name: 'Partner', dependencyType: 'equal' })).toMatchObject({
      parentLabel: null,
      childLabel: null,
    })
  })

  it('enforces the 150-character limits and a non-empty name', () => {
    const atLimit = 'x'.repeat(150)
    const overLimit = 'x'.repeat(151)
    expect(
      companyLinkTypeCreateSchema.safeParse({ ...scope, name: atLimit, dependencyType: 'parent_child', parentLabel: atLimit, childLabel: atLimit }).success,
    ).toBe(true)
    expect(companyLinkTypeCreateSchema.safeParse({ ...scope, name: overLimit, dependencyType: 'equal' }).success).toBe(false)
    expect(
      companyLinkTypeCreateSchema.safeParse({ ...scope, name: 'Franchise', dependencyType: 'parent_child', parentLabel: overLimit, childLabel: 'Child' }).success,
    ).toBe(false)
    expect(companyLinkTypeCreateSchema.safeParse({ ...scope, name: '   ', dependencyType: 'equal' }).success).toBe(false)
  })

  it('rejects an unknown dependency type and a missing scope', () => {
    expect(companyLinkTypeCreateSchema.safeParse({ ...scope, name: 'Partner', dependencyType: 'sibling' }).success).toBe(false)
    expect(companyLinkTypeCreateSchema.safeParse({ name: 'Partner', dependencyType: 'equal' }).success).toBe(false)
  })
})

describe('companyLinkTypeUpdateSchema', () => {
  it('accepts a partial update and normalizes blank labels to null', () => {
    expect(companyLinkTypeUpdateSchema.parse({ id: TYPE_ID, name: ' Renamed ', parentLabel: '  ' })).toEqual({
      id: TYPE_ID,
      name: 'Renamed',
      parentLabel: null,
    })
  })

  it('leaves labels undefined when they are omitted so the command keeps the stored ones', () => {
    const parsed = companyLinkTypeUpdateSchema.parse({ id: TYPE_ID, dependencyType: 'parent_child' })
    expect(parsed.parentLabel).toBeUndefined()
    expect(parsed.childLabel).toBeUndefined()
  })

  it('rejects an invalid id and over-long values', () => {
    expect(companyLinkTypeUpdateSchema.safeParse({ id: 'nope' }).success).toBe(false)
    expect(companyLinkTypeUpdateSchema.safeParse({ id: TYPE_ID, childLabel: 'x'.repeat(151) }).success).toBe(false)
  })
})

describe('company link schemas', () => {
  it('requires a type and both companies on create', () => {
    expect(companyLinkCreateSchema.parse({ ...scope, linkTypeId: TYPE_ID, sourceCompanyId: SOURCE_ID, targetCompanyId: TARGET_ID })).toEqual({
      ...scope,
      linkTypeId: TYPE_ID,
      sourceCompanyId: SOURCE_ID,
      targetCompanyId: TARGET_ID,
    })
    expect(companyLinkCreateSchema.safeParse({ ...scope, linkTypeId: TYPE_ID, sourceCompanyId: SOURCE_ID }).success).toBe(false)
    expect(companyLinkCreateSchema.safeParse({ ...scope, linkTypeId: TYPE_ID, sourceCompanyId: 'x', targetCompanyId: TARGET_ID }).success).toBe(false)
  })

  it('makes every field but the id optional on update', () => {
    expect(companyLinkUpdateSchema.parse({ id: LINK_ID })).toEqual({ id: LINK_ID })
    expect(companyLinkUpdateSchema.safeParse({ id: LINK_ID, sourceCompanyId: 'x' }).success).toBe(false)
  })

  it('requires a uuid id on delete', () => {
    expect(companyLinkDeleteSchema.safeParse({ id: LINK_ID }).success).toBe(true)
    expect(companyLinkDeleteSchema.safeParse({}).success).toBe(false)
    expect(companyLinkTypeDeleteSchema.safeParse({ id: 'nope' }).success).toBe(false)
  })
})
