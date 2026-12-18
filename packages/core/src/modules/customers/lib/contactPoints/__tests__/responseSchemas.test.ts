import { z } from 'zod'
import { changedPointSchema, contactPointItemSchema, contactPointWriteResponses, primaryEntrySchema } from '../responseSchemas'

const time = '2026-12-08T12:00:00.000Z'
const item = {
  id: '60c6117b-80f0-4660-9637-6252a65adbc0', entityId: 'f74f45ca-3483-450d-8608-263aa66260b1',
  type: null, typeEntry: null, kind: 'email', value: 'primary@example.com', normalizedValue: 'primary@example.com',
  normalizationState: 'valid', isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null,
  createdAt: time, updatedAt: time, deletedAt: null,
}

describe('contact point response schemas', () => {
  const pending = { id: null, kind: 'email', value: item.value, pending: true }
  it('distinguishes stored primaries and projection-only stubs', () => {
    expect(primaryEntrySchema.parse(pending)).toEqual(pending)
    expect(primaryEntrySchema.parse({ ...item, pending: false })).toEqual({ ...item, pending: false })
    expect(primaryEntrySchema.safeParse({ ...pending, type: null }).success).toBe(false)
    expect(primaryEntrySchema.safeParse({ ...pending, pending: false }).success).toBe(false)
  })

  it('rejects private delivery provenance and missing nullable fields', () => {
    expect(contactPointItemSchema.safeParse({ ...item, deliverySource: 'private' }).success).toBe(false)
    expect(contactPointItemSchema.safeParse({ ...item, typeEntry: undefined }).success).toBe(false)
    expect(changedPointSchema.safeParse({ ...item, change: 'updated', deliverySource: null }).success).toBe(false)
    expect(changedPointSchema.parse({ ...item, change: 'deleted', deletedAt: time }).deletedAt).toBe(time)
  })

  it('documents custom guard rejections on every explicit guard status', () => {
    const custom = { error: 'Blocked by policy', code: 'CUSTOM_GUARD' }
    for (const undoable of [true, false]) {
      const { errors } = contactPointWriteResponses(200, z.object({ ok: z.literal(true) }), undoable)
      const conflict = errors.find(({ status }) => status === 409)
      expect(conflict?.schema.safeParse(custom).success).toBe(true)
      const invalid = errors.find(({ status }) => status === 422)
      if (undoable) expect(invalid?.schema.safeParse(custom).success).toBe(true)
      else expect(invalid).toBeUndefined()
      const locked = errors.find(({ status }) => status === 423)
      for (const body of [{ code: 'record_locked' }, { error: 'Locked', code: 'record_locked', lockedBy: 'user' }, custom]) {
        expect(locked?.schema.safeParse(body).success).toBe(true)
      }
    }
  })
})
