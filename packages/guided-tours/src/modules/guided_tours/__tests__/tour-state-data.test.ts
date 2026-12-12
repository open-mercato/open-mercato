import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GuidedTourState } from '../data/entities'
import { saveTourStateInputSchema, tourStateResponseSchema, tourStateStatusSchema } from '../data/validators'

describe('guided tour state validators', () => {
  it('accepts the three statuses only', () => {
    expect(tourStateStatusSchema.safeParse('in_progress').success).toBe(true)
    expect(tourStateStatusSchema.safeParse('completed').success).toBe(true)
    expect(tourStateStatusSchema.safeParse('dismissed').success).toBe(true)
    expect(tourStateStatusSchema.safeParse('paused').success).toBe(false)
  })

  it('validates save input bounds', () => {
    expect(saveTourStateInputSchema.safeParse({ tourVersion: 1, status: 'in_progress', stepKey: 'a' }).success).toBe(true)
    expect(saveTourStateInputSchema.safeParse({ tourVersion: 1, status: 'completed' }).success).toBe(true)
    expect(saveTourStateInputSchema.safeParse({ tourVersion: 0, status: 'completed' }).success).toBe(false)
    expect(saveTourStateInputSchema.safeParse({ tourVersion: 1.5, status: 'completed' }).success).toBe(false)
    expect(saveTourStateInputSchema.safeParse({ tourVersion: 1, status: 'completed', stepKey: 'x'.repeat(129) }).success).toBe(false)
  })

  it('validates the response shape', () => {
    const value = {
      tourId: 'workflows.first-run',
      tourVersion: 1,
      status: 'dismissed',
      stepKey: null,
      startedAt: null,
      completedAt: null,
      dismissedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    }
    expect(tourStateResponseSchema.safeParse(value).success).toBe(true)
    expect(tourStateResponseSchema.safeParse({ ...value, updatedAt: undefined }).success).toBe(false)
  })
})

describe('GuidedTourState entity and migration', () => {
  it('exposes an optimistic-lock updatedAt and no module relations', () => {
    const entity = new GuidedTourState()
    expect(entity.updatedAt).toBeInstanceOf(Date)
    expect(entity).not.toHaveProperty('user')
  })

  it('declares the partial unique index in the migration and snapshot', () => {
    const dir = join(__dirname, '..', 'migrations')
    const migration = readFileSync(join(dir, 'Migration20261210120000_guided_tours.ts'), 'utf8')
    const snapshot = readFileSync(join(dir, '.snapshot-open-mercato.json'), 'utf8')
    const expected = '("tenant_id", "organization_id", "user_id", "tour_id") where deleted_at is null'
    expect(migration).toContain(`create unique index "guided_tour_states_scope_user_tour_uq"`)
    expect(migration).toContain(expected)
    expect(snapshot).toContain('guided_tour_states_scope_user_tour_uq')
    expect(migration).toContain('drop table if exists "guided_tour_states"')
  })
})
