import { describe, expect, test } from '@jest/globals'
import { Migration20261215013000_customers_person_suppression_flags } from '../Migration20261215013000_customers_person_suppression_flags'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261215013000_customers_person_suppression_flags.prototype,
  ) as Migration20261215013000_customers_person_suppression_flags
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  migration[direction]()
  return statements
}

describe('Migration20261215013000_customers_person_suppression_flags', () => {
  test('adds non-null boolean do_not_contact and do_not_email columns defaulting to false', () => {
    expect(collectSql('up')).toEqual([
      'alter table "customer_people" add column if not exists "do_not_contact" boolean not null default false;',
      'alter table "customer_people" add column if not exists "do_not_email" boolean not null default false;',
    ])
  })

  test('down drops both suppression columns cleanly', () => {
    expect(collectSql('down')).toEqual([
      'alter table "customer_people" drop column if exists "do_not_email";',
      'alter table "customer_people" drop column if exists "do_not_contact";',
    ])
  })
})
