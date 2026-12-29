/** @type {import('jest').Config} */
const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'node',
  watchman: false,
  rootDir: '.',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    '^@open-mercato/cache/(.*)$': '<rootDir>/../cache/src/$1',
    '^@open-mercato/queue$': '<rootDir>/../queue/src/index.ts',
    '^@open-mercato/events$': '<rootDir>/../events/src/index.ts',
    '^@open-mercato/enterprise-channel-google-calendar/(.*)$': '<rootDir>/src/$1',
    '^@open-mercato/calendar-sync$': '<rootDir>/../calendar-sync/src/index.ts',
    '^@open-mercato/calendar-sync/(.*)$': '<rootDir>/../calendar-sync/src/$1',
    '^@open-mercato/google-auth$': '<rootDir>/../google-auth/src/index.ts',
    '^@open-mercato/google-auth/(.*)$': '<rootDir>/../google-auth/src/$1',
    '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../ui/src/$1',
  },
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
      {
        tsconfig: {
          jsx: 'react-jsx',
          rootDir: '.',
          ignoreDeprecations: '6.0',
        },
      },
    ],
  },
  transformIgnorePatterns: ['node_modules/(?!(@mikro-orm|kysely)/)'],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'],
  passWithNoTests: true,
}
