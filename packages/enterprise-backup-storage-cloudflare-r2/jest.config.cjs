/** @type {import('jest').Config} */
const base = require('../../jest.config.base.cjs')

const transformer = [
  '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
  {
    tsconfig: {
      rootDir: '.',
      ignoreDeprecations: '6.0',
    },
  },
]

module.exports = {
  ...base,
  testEnvironment: 'node',
  watchman: false,
  rootDir: '.',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/enterprise-backup-storage-kit$': '<rootDir>/../enterprise-backup-storage-kit/src/index.ts',
    '^@open-mercato/enterprise-backup-storage-kit/conformance$': '<rootDir>/../enterprise-backup-storage-kit/src/conformance.ts',
  },
  transform: {
    '^.+\\.(t|j)sx?$': transformer,
  },
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'],
  passWithNoTests: true,
}
