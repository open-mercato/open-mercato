const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  rootDir: '.',
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'],
  watchman: false,
  transformIgnorePatterns: ['node_modules/(?!(?:@mikro-orm|kysely|hucre|@tanstack)/)'],
  setupFilesAfterEnv: ['@testing-library/jest-dom'],
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
      { tsconfig: { jsx: 'react-jsx', rootDir: '.', ignoreDeprecations: '6.0' } },
    ],
  },
  moduleNameMapper: {
    '^#generated/entities\\.ids\\.generated$': '<rootDir>/../core/jest.mocks/entities.ids.generated.js',
    '^@open-mercato/core/generated/entities\\.ids\\.generated$': '<rootDir>/../core/jest.mocks/entities.ids.generated.js',
    '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1',
    '^@open-mercato/cart/(.*)$': '<rootDir>/../cart/src/$1',
    '^@open-mercato/promotions/(.*)$': '<rootDir>/../promotions/src/$1',
    '^@open-mercato/ecommerce/(.*)$': '<rootDir>/../ecommerce/src/$1',
    '^@open-mercato/customer-groups/(.*)$': '<rootDir>/../customer-groups/src/$1',
    '^@open-mercato/availability/(.*)$': '<rootDir>/../availability/src/$1',
    '^@open-mercato/assisted-selling/(.*)$': '<rootDir>/../assisted-selling/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../ui/src/$1',
  },
}
