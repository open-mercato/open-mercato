import { describeNumericWideningMigrations } from '@open-mercato/core/__tests__/__fixtures__/numericWideningMigrationHarness'
import { Migration20261027113557_promotions } from '../Migration20261027113557_promotions'

describeNumericWideningMigrations('Promotions money columns widened to unconstrained numeric', [
  { migration: Migration20261027113557_promotions, legacy: { precision: 16, scale: 2 } },
])
