import { describeNumericWideningMigrations } from '@open-mercato/core/__tests__/__fixtures__/numericWideningMigrationHarness'
import { Migration20261014082519_customer_groups } from '../Migration20261014082519_customer_groups'

describeNumericWideningMigrations('Customer groups money columns widened to unconstrained numeric', [
  { migration: Migration20261014082519_customer_groups, legacy: { precision: 16, scale: 2 } },
])
