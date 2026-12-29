import { MetadataStorage } from '@mikro-orm/core'
import { CustomerUser } from '../entities'

/**
 * #13618 — before this fix `CustomerUser.updated_at` declared only `onUpdate`,
 * so a freshly created portal user persisted `updated_at = NULL`. Admin detail
 * and list endpoints exposed `updatedAt: null`, the page sent no lock header,
 * and `enforceCommandOptimisticLockWithGuards` treated a null `current` version
 * as unlockable — so the user's very first concurrent edit or delete skipped
 * the optimistic lock.
 *
 * This pins the fix: `updated_at` MUST also declare `onCreate`, and that hook
 * MUST produce a `Date` when MikroORM runs it during insert.
 */
describe('CustomerUser.updatedAt is initialized on create (#13618)', () => {
  void CustomerUser

  function updatedAtProperty() {
    const meta = Object.values(MetadataStorage.getMetadata()).find(
      (candidate) => candidate.className === 'CustomerUser',
    )
    return meta?.properties.updatedAt
  }

  it('declares an onCreate hook that stamps a Date', () => {
    const prop = updatedAtProperty()
    expect(typeof prop?.onCreate).toBe('function')
    const stamped = prop!.onCreate!({} as CustomerUser)
    expect(stamped).toBeInstanceOf(Date)
  })

  it('still declares an onUpdate hook (regression guard against losing the bump-on-save behavior)', () => {
    const prop = updatedAtProperty()
    expect(typeof prop?.onUpdate).toBe('function')
    const bumped = prop!.onUpdate!({} as CustomerUser)
    expect(bumped).toBeInstanceOf(Date)
  })

  it('remains nullable at the DB level (existing pre-fix rows may still be null)', () => {
    const prop = updatedAtProperty()
    expect(prop?.nullable).toBe(true)
  })
})
