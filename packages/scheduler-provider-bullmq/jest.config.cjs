/** @type {import('jest').Config} */
const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'node',
  watchman: false,
  rootDir: '.',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: {
    '^@open-mercato/scheduler/trigger-provider$': '<rootDir>/../scheduler/src/trigger-provider.ts',
    '^@open-mercato/scheduler/(.*)$': '<rootDir>/../scheduler/src/$1',
    '^@open-mercato/scheduler$': '<rootDir>/../scheduler/src/index.ts',
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
      {
        tsconfig: {
          rootDir: '.',
          ignoreDeprecations: '6.0',
          esModuleInterop: true,
          allowJs: true,
        },
      },
    ],
  },
  passWithNoTests: true,
}
