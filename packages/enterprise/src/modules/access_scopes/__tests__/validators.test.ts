/** @jest-environment node */

import { describe, test, expect } from '@jest/globals'
import {
  accessScopeGrantCreateSchema,
  accessScopeGrantUpdateSchema,
  accessScopeGrantListQuerySchema,
} from '../data/validators'

const SUBJECT_ID = '7b0f0b8e-6f2c-4b8e-9a51-0c2f4d6e8a10'
const ORG_A = '1c9f3f0e-2a4b-4c6d-8e0f-1a2b3c4d5e6f'
const ORG_B = '2d0a4a1f-3b5c-4d7e-9f10-2b3c4d5e6f70'

describe('access scope grant validators', () => {
  test('accepts a minimal grant that inherits everything', () => {
    const parsed = accessScopeGrantCreateSchema.parse({ subjectKind: 'role_assignment', subjectId: SUBJECT_ID, roleId: ORG_A })
    expect(parsed.featurePatterns).toBeUndefined()
    expect(parsed.organizationIds).toBeUndefined()
  })

  test('keys a role assignment grant on the user and the role', () => {
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'role_assignment', subjectId: SUBJECT_ID }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'role', subjectId: SUBJECT_ID, roleId: ORG_A }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, roleId: ORG_A }).success).toBe(false)
    expect(accessScopeGrantListQuerySchema.safeParse({ subjectKind: 'role_assignment', subjectId: SUBJECT_ID }).success).toBe(false)
    expect(accessScopeGrantListQuerySchema.safeParse({ subjectKind: 'role_assignment', subjectId: SUBJECT_ID, roleId: ORG_A }).success).toBe(true)
  })

  test('accepts null inheritance, companies, patterns and restrictions', () => {
    const parsed = accessScopeGrantCreateSchema.parse({
      subjectKind: 'user',
      subjectId: SUBJECT_ID,
      featurePatterns: ['transport.*', 'sales.orders.view'],
      organizationIds: [ORG_A, ORG_B],
      includeDescendants: true,
      replacesGeneral: true,
      restrictions: { region: ['north', 'south'], 'custom.brand': ['__all__'] },
      source: 'sso',
      note: null,
    })
    expect(parsed.restrictions).toEqual({ region: ['north', 'south'], 'custom.brand': ['__all__'] })
    expect(accessScopeGrantCreateSchema.parse({ subjectKind: 'role', subjectId: SUBJECT_ID, organizationIds: null }).organizationIds).toBeNull()
  })

  test('accepts the unrestricted organization marker alone', () => {
    expect(() =>
      accessScopeGrantCreateSchema.parse({ subjectKind: 'role', subjectId: SUBJECT_ID, organizationIds: ['__all__'] }),
    ).not.toThrow()
  })

  test('rejects the unrestricted marker mixed with companies or restriction values', () => {
    expect(
      accessScopeGrantCreateSchema.safeParse({ subjectKind: 'role', subjectId: SUBJECT_ID, organizationIds: ['__all__', ORG_A] }).success,
    ).toBe(false)
    expect(
      accessScopeGrantCreateSchema.safeParse({ subjectKind: 'role', subjectId: SUBJECT_ID, restrictions: { region: ['__all__', 'north'] } }).success,
    ).toBe(false)
  })

  test('rejects unknown subject kinds, invalid ids, empty lists and bad dimension codes', () => {
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'team', subjectId: SUBJECT_ID }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: 'not-a-uuid' }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, organizationIds: ['org-a'] }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, featurePatterns: [] }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, restrictions: { Region: ['north'] } }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, restrictions: { region: [] } }).success).toBe(false)
    expect(accessScopeGrantCreateSchema.safeParse({ subjectKind: 'user', subjectId: SUBJECT_ID, source: 'scim' }).success).toBe(false)
  })

  test('update requires an id and never changes the subject', () => {
    expect(accessScopeGrantUpdateSchema.safeParse({ replacesGeneral: true }).success).toBe(false)
    const parsed = accessScopeGrantUpdateSchema.parse({ id: SUBJECT_ID, subjectId: ORG_A, replacesGeneral: true })
    expect(parsed).toEqual({ id: SUBJECT_ID, replacesGeneral: true })
  })

  test('list query requires a subject', () => {
    expect(accessScopeGrantListQuerySchema.safeParse({ subjectKind: 'role' }).success).toBe(false)
    expect(accessScopeGrantListQuerySchema.safeParse({ subjectKind: 'role', subjectId: SUBJECT_ID }).success).toBe(true)
  })
})
