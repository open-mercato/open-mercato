import { describeNumericWideningMigrations } from '@open-mercato/core/__tests__/__fixtures__/numericWideningMigrationHarness'
import { Migration20261027113555_cart } from '../Migration20261027113555_cart'

describeNumericWideningMigrations('Cart money columns widened to unconstrained numeric', [
  { migration: Migration20261027113555_cart, legacy: { precision: 16, scale: 4 } },
])
