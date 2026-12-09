import { describe, expect, it } from '@jest/globals'
import {
  contactPointCreateRequestSchema,
  contactPointCreateSchema,
  contactPointDeleteQuerySchema,
  contactPointDeleteSchema,
  contactPointListQuerySchema,
  contactPointReconcileRequestSchema,
  contactPointReconcileSchema,
  contactPointTypeOptionsQuerySchema,
  contactPointUpdateRequestSchema,
  contactPointUpdateSchema,
} from '../validators'

const entityId = 'c60408a7-6b00-4bd0-8d01-bbc81f059da6'
const id = 'bf9c07cb-dbe1-48d6-ba2e-6ebe53ef8321'
const scope = {
  tenantId: '79f6baa8-2aa7-460e-b597-a535e666f6f5',
  organizationId: '16a0bc0a-51da-4fee-94b6-ee4aaffc339c',
}
const create = { entityId, kind: 'email', value: 'hello@example.com' }
const entityUpdatedAt = '2026-12-08T12:00:00.001Z'

describe('contact point writes', () => {
  it.each([
    ['create', contactPointCreateRequestSchema, create],
    ['update', contactPointUpdateRequestSchema, { id }],
    ['delete', contactPointDeleteQuerySchema, { id }],
  ] as const)('%s accepts an optional nonempty parent version', (_name, schema, payload) => {
    expect(schema.parse(payload)).toEqual(payload)
    expect(schema.parse({ ...payload, entityUpdatedAt })).toEqual({ ...payload, entityUpdatedAt })
    expect(schema.safeParse({ ...payload, entityUpdatedAt: '' }).success).toBe(false)
  })

  it.each([
    ['create', contactPointCreateRequestSchema, create],
    ['update', contactPointUpdateRequestSchema, { id }],
    ['delete', contactPointDeleteQuerySchema, { id }],
    ['reconcile', contactPointReconcileRequestSchema, { entityId }],
    ['type options', contactPointTypeOptionsQuerySchema, { entityId }],
  ] as const)('%s rejects scope and unknown request fields', (_name, schema, payload) => {
    for (const extra of [{ organizationId: scope.organizationId }, { tenantId: scope.tenantId }, { approval: {} }]) {
      expect(schema.safeParse({ ...payload, ...extra }).success).toBe(false)
    }
  })

  it('pins the update target to the row ID and limits delete to ID and parent version', () => {
    expect(contactPointUpdateRequestSchema.safeParse({ id, kind: 'phone' }).success).toBe(false)
    expect(contactPointUpdateRequestSchema.safeParse({ id, entityId }).success).toBe(false)
    expect(contactPointDeleteQuerySchema.safeParse({ entityId }).success).toBe(false)
    expect(contactPointDeleteQuerySchema.safeParse({ id, value: 'changed' }).success).toBe(false)
    expect(contactPointDeleteQuerySchema.safeParse({ id: 'invalid' }).success).toBe(false)
  })

  it('trims types, keeps raw values, allows type clearing and leaves semantic validity to commands', () => {
    expect(contactPointCreateRequestSchema.parse({ ...create, type: ' work ', value: ' unparsed ' }))
      .toEqual({ ...create, type: 'work', value: ' unparsed ' })
    expect(contactPointUpdateRequestSchema.parse({ id, type: '  ' })).toEqual({ id, type: null })
    expect(contactPointUpdateRequestSchema.parse({ id, type: null })).toEqual({ id, type: null })
    expect(contactPointCreateRequestSchema.safeParse({ ...create, type: 'x'.repeat(151) }).success).toBe(false)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, value: ' ' }).success).toBe(true)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, value: 'x'.repeat(321) }).success).toBe(true)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, value: 'x'.repeat(1024) }).success).toBe(true)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, value: 'x'.repeat(1025) }).success).toBe(false)
    expect(contactPointUpdateRequestSchema.safeParse({ id, value: 'x'.repeat(1025) }).success).toBe(false)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, value: 42 }).success).toBe(false)
    expect(contactPointCreateRequestSchema.safeParse({ ...create, kind: 'phone', value: '1'.repeat(51) }).success).toBe(true)
  })

  it.each([
    ['create', contactPointCreateSchema, create],
    ['update', contactPointUpdateSchema, { id }],
    ['delete', contactPointDeleteSchema, { id }],
    ['reconcile', contactPointReconcileSchema, { entityId, kinds: [] }],
  ] as const)('%s command requires both scope fields and rejects guard metadata', (_name, schema, payload) => {
    expect(schema.safeParse({ ...payload, tenantId: scope.tenantId }).success).toBe(false)
    expect(schema.safeParse({ ...payload, organizationId: scope.organizationId }).success).toBe(false)
    expect(schema.parse({ ...payload, ...scope })).toEqual({ ...payload, ...scope })
    expect(schema.safeParse({ ...payload, ...scope, plan: {} }).success).toBe(false)
  })
})

describe('reconcile kinds', () => {
  it('leaves omitted kinds for the route to default and accepts distinct requested kinds', () => {
    expect(contactPointReconcileRequestSchema.parse({ entityId })).toEqual({ entityId })
    for (const kinds of [['phone'], ['email', 'phone'], ['phone', 'email']]) {
      expect(contactPointReconcileRequestSchema.parse({ entityId, kinds })).toEqual({ entityId, kinds })
    }
    expect(contactPointReconcileRequestSchema.safeParse({ entityId, entityUpdatedAt }).success).toBe(false)
    expect(contactPointReconcileRequestSchema.safeParse({ entityId, kinds: [] }).success).toBe(false)
  })

  it('requires explicit kinds in commands and preserves an empty selection for transactional binding', () => {
    expect(contactPointReconcileSchema.safeParse({ ...scope, entityId }).success).toBe(false)
    expect(contactPointReconcileSchema.parse({ ...scope, entityId, kinds: [] }).kinds).toEqual([])
  })

  it('rejects unknown, duplicate and oversized selections in requests and commands', () => {
    for (const kinds of [['fax'], ['email', 'email'], ['phone', 'email', 'phone']]) {
      expect(contactPointReconcileRequestSchema.safeParse({ entityId, kinds }).success).toBe(false)
      expect(contactPointReconcileSchema.safeParse({ ...scope, entityId, kinds }).success).toBe(false)
    }
  })
})

describe('contact point queries', () => {
  it('retains the combined list filters and rejects unrelated query keys', () => {
    expect(contactPointListQuerySchema.parse({ entityId, id, kind: 'phone' }))
      .toEqual({ entityId, id, kind: 'phone', page: 1, pageSize: 20 })
    expect(contactPointListQuerySchema.safeParse({ entityId, ...scope }).success).toBe(false)
  })

  it('trims type option searches and enforces the query length limit', () => {
    expect(contactPointTypeOptionsQuerySchema.parse({ entityId, q: '  work  ' }))
      .toEqual({ entityId, q: 'work', page: 1, pageSize: 50 })
    expect(contactPointTypeOptionsQuerySchema.safeParse({ entityId, q: 'x'.repeat(151) }).success).toBe(false)
  })

  it.each([
    ['list', contactPointListQuerySchema],
    ['type options', contactPointTypeOptionsQuerySchema],
  ] as const)('%s requires a parent and bounds pagination', (_name, schema) => {
    expect(schema.safeParse({}).success).toBe(false)
    expect(schema.parse({ entityId, page: '2', pageSize: '100' })).toMatchObject({ page: 2, pageSize: 100 })
    expect(schema.safeParse({ entityId, pageSize: '101' }).success).toBe(false)
    expect(schema.safeParse({ entityId, pageSize: '1.5' }).success).toBe(false)
    expect(schema.safeParse({ entityId, page: '0' }).success).toBe(false)
  })
})
