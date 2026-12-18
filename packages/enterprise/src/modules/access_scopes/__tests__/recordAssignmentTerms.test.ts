/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import { defineRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  buildRowAccessDecision,
  RECORD_ASSIGNMENT_ENTITY_ID,
  REPORTING_CLOSURE_ENTITY_ID,
  STAFF_TEAM_MEMBER_ENTITY_ID,
  type RelationshipAccess,
} from '../lib/rowAccess'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ME = '00000000-0000-4000-8000-000000000002'
const PRODUCT = 'catalog:catalog_product'

const bindings: AccessScopeEntityBindings = {
  entityId: PRODUCT,
  restrictions: [],
  relationship: { ...defineRelationshipBinding({ entityId: PRODUCT, team: { kind: 'assignments' }, hierarchy: true }), moduleId: 'test' },
  parent: null,
  fields: [],
}

const TABLES: Record<string, string> = {
  [PRODUCT]: 'catalog_products',
  [RECORD_ASSIGNMENT_ENTITY_ID]: 'access_scope_record_assignments',
  [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure',
  [STAFF_TEAM_MEMBER_ENTITY_ID]: 'staff_team_members',
}

function decide(access: RelationshipAccess | null, tables: Record<string, string> = TABLES) {
  return buildRowAccessDecision(PRODUCT, {
    scope: { organizations: null, restrictions: {} },
    bindingsOf: (entityId) => (entityId === PRODUCT ? bindings : null),
    tableOf: (entityId) => tables[entityId] ?? null,
    relationshipOf: () => access,
  })
}

const own: RelationshipAccess = { userId: ME, tenantId: TENANT, team: false, subordinates: false, broadOrganizationIds: [] }
const liveRows = [
  { op: 'eq', column: 'entity_id', value: PRODUCT },
  { op: 'eq', column: 'tenant_id', value: TENANT },
  { op: 'isNull', column: 'deleted_at' },
]

describe('record assignments term', () => {
  it('switches on once the assignments table resolves', () => {
    expect(decide(own)).toMatchObject({
      kind: 'terms',
      terms: [{
        op: 'or',
        terms: [{
          op: 'exists',
          table: 'access_scope_record_assignments',
          joinColumn: 'record_id',
          parentColumn: 'id',
          where: [...liveRows, { op: 'eq', column: 'user_id', value: ME }],
        }],
      }],
    })
  })

  it('adds team and subordinate assignment terms when the rule includes them', () => {
    const decision = decide({ ...own, team: true, subordinates: true, hierarchy: { depthCap: 1, cappedDescendantIds: null } })
    if (decision.kind !== 'terms') throw new Error('[internal] expected terms')
    const members = (decision.terms[0] as { terms: Array<{ where: unknown[] }> }).terms
    expect(members).toHaveLength(3)
    expect(members[1].where[3]).toMatchObject({ op: 'and', terms: [{ op: 'isNull', column: 'team_id', negate: true }, { op: 'exists', table: 'staff_team_members' }] })
    expect(members[2].where[3]).toEqual({
      op: 'exists',
      table: 'access_scope_reporting_closure',
      joinColumn: 'descendant_user_id',
      parentColumn: 'user_id',
      where: [
        { op: 'eq', column: 'ancestor_user_id', value: ME },
        { op: 'eq', column: 'tenant_id', value: TENANT },
        { op: 'in', column: 'depth', values: [1] },
      ],
    })
  })

  it('is inert by data: an open rule adds no term, and a missing table fails closed', () => {
    expect(decide(null)).toEqual({ kind: 'unrestricted' })
    const { [RECORD_ASSIGNMENT_ENTITY_ID]: _assignments, ...withoutAssignments } = TABLES
    expect(decide(own, withoutAssignments)).toMatchObject({ kind: 'terms', terms: [{ op: 'or', terms: [] }] })
  })
})
