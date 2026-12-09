import { describe, expect, it } from '@jest/globals'
import type { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import { exceedsNonPrimaryLimit, planContactPointMutation, planReconciliation } from '../plan'

const first = { id: 'first', isPrimary: true, value: 'A@Example.com', normalizedValue: 'a@example.com', normalizationState: 'valid' as const }
const second = { id: 'second', isPrimary: false, value: 'B@Example.com', normalizedValue: 'b@example.com', normalizationState: 'valid' as const }
const state = {
  parentKind: 'person' as const, entityId: 'parent', kind: 'email' as const,
  projection: first.normalizedValue, primary: first, target: second,
}

describe('planContactPointMutation', () => {
  it('creates a secondary by default, preserving the projection', () => {
    expect(planContactPointMutation({ ...state, target: null }, { op: 'create', identity: second })).toEqual({
      op: 'create', entityId: 'parent', kind: 'email', targetId: null, affected: [], projection: null,
    })
  })

  it('plans creation of a primary for a company with its display spelling', () => {
    expect(planContactPointMutation({ ...state, parentKind: 'company', target: null }, {
      op: 'create', isPrimary: true, identity: second,
    })).toMatchObject({
      targetId: null, affected: [{ id: first.id, action: 'update' }],
      projection: { kind: 'email', before: state.projection, after: second.value },
    })
  })

  it('promotes only the addressed row and demotes the previous primary', () => {
    const plan = planContactPointMutation(state, { op: 'update', targetId: second.id, isPrimary: true })
    expect(plan).toMatchObject({
      targetId: second.id, affected: [{ id: first.id, action: 'update' }],
      projection: { kind: 'email', before: state.projection, after: second.normalizedValue },
    })
  })

  it('promotes an unparsed legacy person email using its value when there is no primary', () => {
    const target = { ...second, value: ' legacy ', normalizedValue: null, normalizationState: 'legacy_unparsed' as const }
    expect(planContactPointMutation({ ...state, projection: null, primary: null, target }, {
      op: 'update', targetId: target.id, isPrimary: true,
    })).toMatchObject({ affected: [], projection: { before: null, after: 'legacy' } })
  })

  it('clears the projection for a primary demotion or deletion without electing a replacement', () => {
    const primaryState = { ...state, target: first }
    const demotion = planContactPointMutation(primaryState, { op: 'update', targetId: first.id, isPrimary: false })
    const deletion = planContactPointMutation(primaryState, { op: 'delete', targetId: first.id })
    for (const plan of [demotion, deletion]) {
      expect(plan.affected).toEqual([])
      expect(plan.projection).toEqual({ kind: 'email', before: state.projection, after: null })
    }
  })

  it('keeps the projection on every non-primary operation except promotion', () => {
    expect(planContactPointMutation(state, { op: 'update', targetId: second.id, identity: first }).projection).toBeNull()
    expect(planContactPointMutation(state, { op: 'update', targetId: second.id, isPrimary: false }).projection).toBeNull()
    expect(planContactPointMutation(state, { op: 'delete', targetId: second.id }).projection).toBeNull()
  })

  it('assigns the new spelling only when the primary value changes', () => {
    const primaryState = { ...state, target: first }
    expect(planContactPointMutation(primaryState, { op: 'update', targetId: first.id, identity: second }).projection)
      .toEqual({ kind: 'email', before: state.projection, after: second.normalizedValue })
    const phone = { ...first, value: '+48600100200', normalizedValue: '+48600100200' }
    const formatted = { ...state, primary: phone, target: phone, kind: 'phone' as const, projection: '+48 600 100 200' }
    expect(planContactPointMutation(formatted, { op: 'update', targetId: phone.id, isPrimary: true }).projection).toBeNull()
    expect(planContactPointMutation(formatted, { op: 'update', targetId: phone.id, identity: phone }).projection)
      .toEqual({ kind: 'phone', before: formatted.projection, after: phone.value })
  })
})

describe('planReconciliation', () => {
  const parent = { id: 'parent', primaryEmail: second.value, primaryPhone: '+48 600 100 200' } as CustomerEntity
  const rows = [
    { ...first, kind: 'email' }, { ...second, kind: 'email' },
    { ...first, id: 'deleted-phone', kind: 'phone', deletedAt: new Date() },
  ] as CustomerContactPoint[]

  it('lists demotion before promotion and independently plans a primary creation', () => {
    expect(planReconciliation({ parent, rows }, ['phone', 'email'])).toEqual({
      op: 'reconcile', entityId: parent.id, actions: [
        { kind: 'email', id: first.id, action: 'update' }, { kind: 'email', id: second.id, action: 'update' },
        { kind: 'phone', id: null, action: 'create' },
      ],
    })
  })

  it('respects requested kinds and plans no changes for an empty list', () => {
    expect(planReconciliation({ parent, rows }, []).actions).toEqual([])
    expect(planReconciliation({ parent, rows }, ['phone']).actions).toEqual([{ kind: 'phone', id: null, action: 'create' }])
  })
})

it('rejects only increases above the non-primary limit', () => {
  expect(exceedsNonPrimaryLimit({ before: 49, after: 50 })).toBe(false)
  expect(exceedsNonPrimaryLimit({ before: 50, after: 51 })).toBe(true)
  expect(exceedsNonPrimaryLimit({ before: 51, after: 51 })).toBe(false)
  expect(exceedsNonPrimaryLimit({ before: 52, after: 51 })).toBe(false)
})
